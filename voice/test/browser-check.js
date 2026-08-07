/* ============================================================================
 * SafeLift Voice — end-to-end browser check.
 *
 *   node voice/test/browser-check.js
 *
 * Serves the app, plays a synthetic two-speaker conversation into it through a
 * real MediaStream, records it through the real UI, and asserts that the app
 * separated the voices and drew them.
 *
 * getUserMedia is stubbed to hand back a stream fed by an AudioBufferSource.
 * Chromium's own fake-microphone flags need an audio device on the host, which
 * a container does not have; stubbing that one call keeps everything that
 * matters — the worklet tap, resampling, MediaRecorder, the feature pipeline,
 * the diarizer and the UI — running exactly as it does with a real microphone.
 *
 * Requires Playwright (already present in this environment). The pure-DSP
 * suite in run-tests.js does not need a browser.
 * ========================================================================== */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const synth = require('./synth.js');

const ROOT = path.join(__dirname, '..');
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml',
};

function serve(port, fixture) {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    if (rel === 'fixture.wav') {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.end(fixture);
      return;
    }
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

let failed = 0;
function check(name, ok, detail) {
  console.log(`  ${ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? '\n        ' + detail : ''}`);
  if (!ok) failed++;
}

async function main() {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (err) {
    console.log('Playwright is not installed; skipping the browser check.');
    return;
  }

  // The conversation played into the app: two clearly distinct voices.
  const conv = synth.conversation([
    { voice: 'alex', seconds: 4 }, { voice: 'robin', seconds: 4 },
    { voice: 'alex', seconds: 4 }, { voice: 'robin', seconds: 4 },
  ], { gap: 0.6, sampleRate: 16000 });

  const port = 8731;
  const server = await serve(port, synth.toWav(conv.audio, conv.sampleRate));
  const browser = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required'],
  });

  const context = await browser.newContext({ permissions: ['microphone'] });
  const page = await context.newPage();

  // A stand-in for the browser's speech recogniser: the real one needs
  // Google's speech service, which a test box cannot reach. It emits an
  // interim result followed by a final one on a fixed cadence, which is all
  // the app consumes, so the transcript-to-speaker alignment is exercised for
  // real against the audio playing at the same time.
  await page.addInitScript(() => {
    class FakeRecognition {
      constructor() { this.items = []; this.timers = []; this.stopped = true; }
      start() {
        this.stopped = false;
        setTimeout(() => this.onstart && this.onstart(), 10);
        for (let i = 0; i < 10; i++) {
          const at = 2600 + i * 4600;
          this.timers.push(setTimeout(() => this.emit(i, `utterance ${i + 1}`, false), at));
          this.timers.push(setTimeout(() => this.emit(i, `utterance ${i + 1} complete`, true), at + 400));
        }
      }
      emit(index, transcript, isFinal) {
        if (this.stopped) return;
        const result = [{ transcript, confidence: 0.9 }];
        result.isFinal = isFinal;
        this.items[index] = result;
        this.onresult({ resultIndex: index, results: this.items.slice() });
      }
      stop() {
        this.stopped = true;
        this.timers.forEach(clearTimeout);
        this.timers = [];
        setTimeout(() => this.onend && this.onend(), 10);
      }
      abort() { this.stop(); }
    }
    // Chromium exposes the unprefixed name too, and the app prefers it, so
    // both have to be replaced for the stub to be picked up.
    window.SpeechRecognition = FakeRecognition;
    window.webkitSpeechRecognition = FakeRecognition;
  });

  // Feed the fixture in as a real MediaStream (see the header note).
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      if (ctx.state === 'suspended') await ctx.resume();
      const buffer = await ctx.decodeAudioData(
        await (await fetch('/fixture.wav')).arrayBuffer()
      );
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const destination = ctx.createMediaStreamDestination();
      source.connect(destination);
      source.start();
      window.__fixtureContext = ctx;
      return destination.stream;
    };
  });
  const errors = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

  console.log('\n\x1b[1mBrowser end-to-end\x1b[0m');
  await page.goto(`http://localhost:${port}/index.html`);
  await page.waitForFunction(() => !!window.VoiceDSP && !!window.VoiceDiarizer, null, { timeout: 15000 });

  check('app loads with all modules', await page.evaluate(
    () => !!(window.VoiceDSP && window.VoiceDiarizer && window.VoiceRecorder && window.VoiceStore)
  ));
  check('no errors during load', errors.length === 0, errors.join('\n        '));

  // Transcription is off: the speech service is unreachable from a test box,
  // and this check is about recording plus speaker separation.
  await page.click('.tab[data-view="settings"]');
  await page.uncheck('#set-transcribe');
  await page.click('.tab[data-view="record"]');

  await page.click('#btn-record');
  await page.waitForFunction(
    () => document.getElementById('btn-stop') && !document.getElementById('btn-stop').disabled,
    null, { timeout: 15000 }
  );
  check('recording starts and controls enable', true);

  // Let the fixture play through most of the conversation.
  await page.waitForTimeout(20000);

  const during = await page.evaluate(() => ({
    timer: document.getElementById('timer').textContent,
    chunks: document.querySelectorAll('.speaker-chip').length,
    calibrationHidden: document.getElementById('calibration').hidden,
  }));
  check('timer advances while recording', during.timer !== '00:00', 'timer=' + during.timer);
  check('calibration completes', during.calibrationHidden === true);
  check('speakers appear live', during.chunks >= 2, `${during.chunks} speaker chips`);

  await page.click('#btn-stop');
  await page.waitForFunction(
    () => document.getElementById('btn-record') && !document.getElementById('btn-record').classList.contains('is-recording'),
    null, { timeout: 20000 }
  );

  const after = await page.evaluate(() => {
    const canvas = document.getElementById('timeline');
    const ctx = canvas.getContext('2d');
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 200) colors.add(`${data[i]},${data[i + 1]},${data[i + 2]}`);
    }
    return {
      speakers: document.querySelectorAll('.speaker-chip').length,
      timelineColors: colors.size,
      hasAudio: !!document.getElementById('audio').getAttribute('src'),
      playerVisible: !document.getElementById('player-card').hidden,
    };
  });

  check('two speakers separated from live audio', after.speakers === 2, `${after.speakers} speakers`);
  check('timeline is drawn with distinct speaker colours', after.timelineColors >= 2,
    `${after.timelineColors} distinct colours`);
  check('recorded audio is attached to the player', after.hasAudio && after.playerVisible);

  // The recording should have been stored and be listable.
  await page.click('.tab[data-view="library"]');
  await page.waitForTimeout(500);
  const sessions = await page.evaluate(() => document.querySelectorAll('.session-row').length);
  check('recording is saved to the library', sessions >= 1, `${sessions} rows`);

  // Speaker rename should propagate to the transcript header and stick.
  await page.click('.tab[data-view="record"]');
  await page.evaluate(() => {
    const input = document.querySelector('.speaker-name');
    input.value = 'Site Manager';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(300);
  const renamed = await page.evaluate(
    () => document.querySelector('.speaker-name').value
  );
  check('speakers can be renamed', renamed === 'Site Manager', 'got ' + renamed);

  /* --- transcription on: does the text get attached to the right voices? --- */

  await page.click('.tab[data-view="settings"]');
  await page.check('#set-transcribe');
  await page.click('.tab[data-view="record"]');
  await page.click('#btn-record');
  await page.waitForFunction(
    () => !document.getElementById('btn-stop').disabled, null, { timeout: 15000 }
  );
  await page.waitForTimeout(22000);
  await page.click('#btn-stop');
  await page.waitForFunction(
    () => !document.getElementById('btn-record').classList.contains('is-recording'),
    null, { timeout: 20000 }
  );

  const transcript = await page.evaluate(() => ({
    turns: [...document.querySelectorAll('.turn')].map((t) => ({
      speaker: t.querySelector('.turn-speaker').textContent,
      text: t.querySelector('.turn-text').textContent,
      time: t.querySelector('.turn-time').textContent,
    })),
    interimHidden: document.getElementById('interim').hidden,
  }));

  check('live transcript produces turns', transcript.turns.length >= 2,
    `${transcript.turns.length} turns`);
  check('every transcript line is attributed to a speaker',
    transcript.turns.length > 0 && transcript.turns.every((t) => t.speaker && t.speaker !== 'Unassigned'),
    JSON.stringify(transcript.turns.slice(0, 4)));
  check('transcript text is captured',
    transcript.turns.every((t) => t.text.includes('utterance')));
  check('lines are spread across both voices',
    new Set(transcript.turns.map((t) => t.speaker)).size >= 2,
    'speakers seen: ' + [...new Set(transcript.turns.map((t) => t.speaker))].join(', '));
  check('interim line is cleared after stopping', transcript.interimHidden === true);

  const exported = await page.evaluate(() => {
    document.getElementById('btn-export-json').click();
    return true;
  });
  check('export runs without error', exported);

  /* --- edits made while reviewing a stored session must be written back --- */

  const openFirstSession = async () => {
    await page.click('.tab[data-view="library"]');
    await page.waitForSelector('.session-row', { timeout: 10000 });
    await page.click('.session-row .btn');
    await page.waitForSelector('.speaker-name', { timeout: 10000 });
  };

  await openFirstSession();
  await page.evaluate(() => {
    const input = document.querySelector('.speaker-name');
    input.value = 'Rigger A';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(1500);     // the write-back is debounced

  await page.reload();
  await page.waitForFunction(() => !!window.VoiceStore, null, { timeout: 15000 });
  await openFirstSession();
  const persisted = await page.evaluate(() => document.querySelector('.speaker-name').value);
  check('speaker renames on a saved session survive a reload',
    persisted === 'Rigger A', 'got ' + persisted);

  check('no errors during the session', errors.length === 0, errors.join('\n        '));

  await browser.close();
  server.close();

  console.log(failed ? `\n\x1b[31m${failed} browser check(s) failed\x1b[0m\n` : '\n\x1b[32mAll browser checks passed\x1b[0m\n');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
