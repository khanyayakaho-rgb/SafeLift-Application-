/* ============================================================================
 * SafeLift Voice — test suite for the signal-processing and diarization core.
 *
 *   node voice/test/run-tests.js
 *
 * The UI is exercised separately (voice/test/browser-check.js); this file
 * proves the maths: FFT, mel/MFCC, pitch, resampling, and end-to-end speaker
 * separation on synthetic multi-speaker audio with a known ground truth.
 * ========================================================================== */
'use strict';

const DSP = require('../dsp.js');
const DIA = require('../diarizer.js');
const synth = require('./synth.js');

let passed = 0, failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  \x1b[32mPASS\x1b[0m ' + name);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log('  \x1b[31mFAIL\x1b[0m ' + name + '\n        ' + err.message);
  }
}
function group(name) { console.log('\n\x1b[1m' + name + '\x1b[0m'); }
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function close(a, b, tol, msg) {
  if (Math.abs(a - b) > tol) throw new Error((msg || 'not close') + `: ${a} vs ${b} (tol ${tol})`);
}

/* ------------------------------------------------------------------- FFT */

group('FFT');

test('matches a naive DFT on random input', () => {
  const N = 64;
  const fft = new DSP.FFT(N);
  const x = new Float64Array(N);
  const rand = synth.mulberry32(3);
  for (let i = 0; i < N; i++) x[i] = rand() * 2 - 1;
  const got = Float64Array.from(fft.powerSpectrum(x));
  for (let k = 0; k <= N / 2; k++) {
    let re = 0, im = 0;
    for (let n = 0; n < N; n++) {
      re += x[n] * Math.cos((-2 * Math.PI * k * n) / N);
      im += x[n] * Math.sin((-2 * Math.PI * k * n) / N);
    }
    close(got[k], re * re + im * im, 1e-6, `bin ${k}`);
  }
});

test('puts a pure tone in the right bin', () => {
  const N = 512, sr = 16000, freq = (sr / N) * 40;   // exactly bin 40
  const fft = new DSP.FFT(N);
  const x = new Float64Array(N);
  for (let i = 0; i < N; i++) x[i] = Math.sin((2 * Math.PI * freq * i) / sr);
  const p = fft.powerSpectrum(x);
  let peak = 0, peakBin = -1;
  for (let k = 0; k <= N / 2; k++) if (p[k] > peak) { peak = p[k]; peakBin = k; }
  assert(peakBin === 40, `peak at bin ${peakBin}, expected 40`);
});

test('rejects non-power-of-two sizes', () => {
  let threw = false;
  try { new DSP.FFT(100); } catch (e) { threw = true; }
  assert(threw, 'expected a throw for size 100');
});

/* -------------------------------------------------------- mel filterbank */

group('Mel filterbank & MFCC');

test('mel scale round-trips', () => {
  for (const hz of [100, 440, 1000, 4000, 7600]) {
    close(DSP.melToHz(DSP.hzToMel(hz)), hz, 1e-6, `round trip ${hz}`);
  }
});

test('filters are contiguous, non-negative and centred in increasing order', () => {
  const bank = new DSP.MelFilterbank(16000, 512, 26, 80, 7600);
  assert(bank.filters.length === 26, 'filter count');
  let lastCenter = -1;
  for (const f of bank.filters) {
    assert(f.weights.length > 0, 'empty filter');
    let peak = 0, peakIdx = -1;
    for (let i = 0; i < f.weights.length; i++) {
      assert(f.weights[i] >= 0, 'negative weight');
      if (f.weights[i] > peak) { peak = f.weights[i]; peakIdx = i; }
    }
    const center = f.start + peakIdx;
    assert(center >= lastCenter, 'filter centres must increase');
    lastCenter = center;
  }
});

test('a tone excites the filter covering its frequency', () => {
  const N = 512, sr = 16000;
  const fft = new DSP.FFT(N);
  const bank = new DSP.MelFilterbank(sr, N, 26, 80, 7600);
  const x = new Float64Array(N);
  const freq = 1000;
  const win = DSP.hammingWindow(N);
  for (let i = 0; i < N; i++) x[i] = Math.sin((2 * Math.PI * freq * i) / sr) * win[i];
  const e = bank.apply(fft.powerSpectrum(x));
  let peakIdx = -1, peak = 0;
  for (let i = 0; i < e.length; i++) if (e[i] > peak) { peak = e[i]; peakIdx = i; }
  const bin = (freq * N) / sr;
  const f = bank.filters[peakIdx];
  assert(bin >= f.start - 1 && bin <= f.start + f.weights.length, 'peak filter does not cover 1 kHz');
});

test('DCT-II matches its definition', () => {
  const input = Float64Array.from([1, 2, 3, 4, 5, 6]);
  const out = DSP.dct2(input, 4);
  for (let k = 0; k < 4; k++) {
    let sum = 0;
    for (let m = 0; m < input.length; m++) sum += input[m] * Math.cos((Math.PI * k * (m + 0.5)) / input.length);
    close(out[k], sum * Math.sqrt(2 / input.length), 1e-9, `coeff ${k}`);
  }
});

test('MFCCs ignore loudness but follow timbre', () => {
  const sr = 16000;
  const quiet = synth.speak('alex', 1.0, sr, 11);
  const loud = Float32Array.from(quiet, (v) => v * 0.25);
  const other = synth.speak('robin', 1.0, sr, 11);

  const meanMfcc = (audio) => {
    const fe = new DSP.FeatureExtractor({ sampleRate: sr });
    const acc = [];
    fe.push(audio, (f) => acc.push(f.mfcc));
    const D = acc[0].length;
    const m = new Float64Array(D);
    for (const v of acc) for (let i = 0; i < D; i++) m[i] += v[i] / acc.length;
    return m;
  };
  const a = meanMfcc(quiet), b = meanMfcc(loud), c = meanMfcc(other);
  const simSame = DIA.cosine(a, b), simDiff = DIA.cosine(a, c);
  assert(simSame > 0.97, `same voice at two levels should stay similar (got ${simSame.toFixed(3)})`);
  assert(simDiff < simSame - 0.05, `different voices should separate (same ${simSame.toFixed(3)} vs diff ${simDiff.toFixed(3)})`);
});

/* ----------------------------------------------------------------- pitch */

group('Pitch tracking');

test('locks onto pure tones across the vocal range', () => {
  const sr = 16000, n = 2048;
  for (const f0 of [90, 120, 180, 240, 320]) {
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = Math.sin((2 * Math.PI * f0 * i) / sr);
    const { f0: est, clarity } = DSP.detectPitch(x, sr, 70, 350);
    close(est, f0, f0 * 0.03, `tone ${f0} Hz`);
    assert(clarity > 0.8, `clarity too low for ${f0} Hz: ${clarity}`);
  }
});

test('does not halve the pitch of a rich harmonic signal', () => {
  const sr = 16000, n = 2048, f0 = 110;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    // Second harmonic louder than the fundamental — the classic octave trap.
    x[i] = 0.3 * Math.sin((2 * Math.PI * f0 * i) / sr)
         + 1.0 * Math.sin((4 * Math.PI * f0 * i) / sr)
         + 0.5 * Math.sin((6 * Math.PI * f0 * i) / sr);
  }
  const { f0: est } = DSP.detectPitch(x, sr, 70, 350);
  assert(Math.abs(est - f0) < 6 || Math.abs(est - 2 * f0) < 6, `unexpected estimate ${est}`);
});

test('reports low clarity for noise', () => {
  const sr = 16000, n = 2048;
  const rand = synth.mulberry32(5);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = rand() * 2 - 1;
  const { clarity } = DSP.detectPitch(x, sr, 70, 350);
  assert(clarity < 0.55, `noise should not look voiced (clarity ${clarity.toFixed(3)})`);
});

test('tracks the fundamental of synthetic voices', () => {
  const sr = 16000;
  for (const [name, voice] of Object.entries(synth.VOICES)) {
    const audio = synth.speak(name, 1.5, sr, 21);
    const fe = new DSP.FeatureExtractor({ sampleRate: sr });
    const f0s = [];
    fe.push(audio, (f) => { if (f.pitched) f0s.push(f.f0); });
    assert(f0s.length > 20, `too few voiced frames for ${name}`);
    f0s.sort((a, b) => a - b);
    const med = f0s[f0s.length >> 1];
    close(med, voice.f0, voice.f0 * 0.12, `median F0 for ${name}`);
  }
});

/* ------------------------------------------------------------ resampling */

group('Resampler');

test('preserves a 400 Hz tone from 48 kHz down to 16 kHz', () => {
  const inRate = 48000, outRate = 16000, freq = 400;
  const x = new Float32Array(inRate);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * freq * i) / inRate);
  const rs = new DSP.Resampler(inRate, outRate);
  const chunks = [];
  for (let i = 0; i < x.length; i += 1024) chunks.push(rs.process(x.subarray(i, i + 1024)));
  const out = Float32Array.from(chunks.flatMap((c) => Array.from(c)));
  close(out.length, outRate, outRate * 0.02, 'output length');
  const { f0 } = DSP.detectPitch(out.subarray(4000, 8000), outRate, 200, 800);
  close(f0, freq, 8, 'tone survived resampling');
});

test('attenuates content above the new Nyquist instead of aliasing it', () => {
  const inRate = 48000, outRate = 16000;
  const x = new Float32Array(inRate / 2);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * 14000 * i) / inRate);
  const rs = new DSP.Resampler(inRate, outRate);
  let out = [];
  for (let i = 0; i < x.length; i += 1024) out = out.concat(Array.from(rs.process(x.subarray(i, i + 1024))));
  const tail = out.slice(2000);
  let rms = 0;
  for (const v of tail) rms += v * v;
  rms = Math.sqrt(rms / tail.length);
  assert(rms < 0.2, `14 kHz should be filtered out, residual rms ${rms.toFixed(3)}`);
});

test('passes audio through untouched when rates already match', () => {
  const rs = new DSP.Resampler(16000, 16000);
  const x = Float32Array.from([0.1, -0.2, 0.3]);
  assert(rs.process(x) === x, 'expected the same array back');
});

/* ------------------------------------------- feature extractor mechanics */

group('Feature extractor');

test('emits the same frames regardless of how the audio is chunked', () => {
  const sr = 16000;
  const audio = synth.speak('alex', 1.0, sr, 31);
  const collect = (blockSizes) => {
    const fe = new DSP.FeatureExtractor({ sampleRate: sr });
    const frames = [];
    let pos = 0, i = 0;
    while (pos < audio.length) {
      const n = blockSizes[i++ % blockSizes.length];
      fe.push(audio.subarray(pos, Math.min(pos + n, audio.length)), (f) => frames.push(f));
      pos += n;
    }
    return frames;
  };
  const a = collect([128]);
  const b = collect([1000, 37, 4096, 1]);
  assert(a.length === b.length, `frame counts differ: ${a.length} vs ${b.length}`);
  for (let i = 0; i < a.length; i++) {
    close(a[i].time, b[i].time, 1e-9, `frame ${i} time`);
    for (let d = 0; d < a[i].mfcc.length; d++) {
      close(a[i].mfcc[d], b[i].mfcc[d], 1e-4, `frame ${i} coeff ${d}`);
    }
  }
});

test('frame times advance by exactly one hop', () => {
  const sr = 16000;
  const fe = new DSP.FeatureExtractor({ sampleRate: sr });
  const times = [];
  fe.push(synth.speak('robin', 0.5, sr, 4), (f) => times.push(f.time));
  const hop = fe.hopSize / sr;
  for (let i = 1; i < times.length; i++) close(times[i] - times[i - 1], hop, 1e-9, `gap ${i}`);
  close(times[0], fe.frameSize / sr, 1e-9, 'first frame ends one window in');
});

test('keeps memory bounded on a long stream', () => {
  const sr = 16000;
  const fe = new DSP.FeatureExtractor({ sampleRate: sr });
  const block = synth.speak('alex', 1.0, sr, 9);
  for (let i = 0; i < 30; i++) fe.push(block, () => {});
  assert(fe.buf.length < fe.frameSize + fe.pitchWindow + fe.hopSize * 4,
    `retained buffer grew to ${fe.buf.length} samples`);
});

/* --------------------------------------------------------------- vectors */

group('Embeddings & clustering');

test('cosine similarity behaves', () => {
  close(DIA.cosine([1, 0], [1, 0]), 1, 1e-9);
  close(DIA.cosine([1, 0], [0, 1]), 0, 1e-9);
  close(DIA.cosine([1, 0], [-1, 0]), -1, 1e-9);
  close(DIA.cosine([2, 0], [5, 0]), 1, 1e-9, 'scale invariant');
});

test('agglomerative clustering finds well-separated groups', () => {
  const pts = [
    [1, 0, 0], [0.98, 0.05, 0], [0.99, -0.02, 0.01],
    [0, 1, 0], [0.03, 0.99, 0], [-0.01, 0.98, 0.02],
  ];
  const labels = DIA.agglomerate(pts, 0.8, 6);
  assert(labels[0] === labels[1] && labels[1] === labels[2], 'first group split apart');
  assert(labels[3] === labels[4] && labels[4] === labels[5], 'second group split apart');
  assert(labels[0] !== labels[3], 'the two groups were merged');
});

test('clustering honours the max-speaker cap', () => {
  const pts = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [-1, 0, 0]];
  const labels = DIA.agglomerate(pts, 0.9, 2);
  assert(new Set(labels).size <= 2, 'produced more clusters than allowed');
});

test('same voice embeds closer to itself than to another voice', () => {
  const sr = 16000;
  const embedOf = (name, seed) => {
    const fe = new DSP.FeatureExtractor({ sampleRate: sr });
    const frames = [];
    fe.push(synth.speak(name, 1.6, sr, seed), (f) => frames.push(f));
    return DIA.embed(frames, null);
  };
  const a1 = embedOf('alex', 101), a2 = embedOf('alex', 202);
  const r1 = embedOf('robin', 303);
  const s1 = embedOf('sam', 404);
  const same = DIA.cosine(a1, a2);
  assert(same > DIA.cosine(a1, r1) + 0.1, `alex/alex ${same.toFixed(3)} vs alex/robin ${DIA.cosine(a1, r1).toFixed(3)}`);
  assert(same > DIA.cosine(a1, s1) + 0.1, `alex/alex ${same.toFixed(3)} vs alex/sam ${DIA.cosine(a1, s1).toFixed(3)}`);
});

/* ------------------------------------------------------------ end to end */

group('End-to-end diarization');

/** Run a synthetic conversation through the real streaming pipeline. */
function diarize(conv, opts) {
  const fe = new DSP.FeatureExtractor({ sampleRate: conv.sampleRate });
  const dia = new DIA.Diarizer(opts);
  dia.frameHopSec = fe.hopSize / conv.sampleRate;
  // Feed in 20 ms blocks, the way the AudioWorklet delivers them live.
  const block = Math.round(conv.sampleRate * 0.02);
  for (let i = 0; i < conv.audio.length; i += block) {
    fe.push(conv.audio.subarray(i, Math.min(i + block, conv.audio.length)), (f) => dia.pushFrame(f));
  }
  dia.flush();
  return dia;
}

/** Fraction of chunk time whose speaker id agrees with the ground truth. */
function accuracy(dia, truth) {
  const votes = new Map();      // speakerId -> { voice -> seconds }
  for (const c of dia.chunks) {
    const t = truth.find((x) => Math.min(x.end, c.end) - Math.max(x.start, c.start) > (c.end - c.start) / 2);
    if (!t) continue;
    if (!votes.has(c.speakerId)) votes.set(c.speakerId, new Map());
    const m = votes.get(c.speakerId);
    m.set(t.voice, (m.get(t.voice) || 0) + (c.end - c.start));
  }
  // Best one-to-one-ish mapping: each cluster takes the voice it saw most.
  let correct = 0, total = 0;
  for (const [, m] of votes) {
    let top = 0, sum = 0;
    for (const [, sec] of m) { sum += sec; top = Math.max(top, sec); }
    correct += top; total += sum;
  }
  return total ? correct / total : 0;
}

test('detects speech and skips the silence between turns', () => {
  const conv = synth.conversation(
    [{ voice: 'alex', seconds: 2 }, { voice: 'robin', seconds: 2 }],
    { gap: 0.6 }
  );
  const dia = diarize(conv);
  assert(dia.chunks.length >= 2, `expected several chunks, got ${dia.chunks.length}`);
  for (const c of dia.chunks) {
    const inSpeech = conv.truth.some((t) => c.start >= t.start - 0.35 && c.end <= t.end + 0.35);
    assert(inSpeech, `chunk ${c.start.toFixed(2)}-${c.end.toFixed(2)}s falls outside any turn`);
  }
});

test('separates two clearly different voices', () => {
  const conv = synth.conversation([
    { voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 },
    { voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 },
  ], { gap: 0.5 });
  const dia = diarize(conv);
  assert(dia.speakers.length === 2, `expected 2 speakers, found ${dia.speakers.length}`);
  const acc = accuracy(dia, conv.truth);
  assert(acc > 0.95, `accuracy ${(acc * 100).toFixed(1)}%`);
});

test('separates three voices, two of them close in pitch', () => {
  const conv = synth.conversation([
    { voice: 'alex', seconds: 3 }, { voice: 'sam', seconds: 3 }, { voice: 'robin', seconds: 3 },
    { voice: 'sam', seconds: 3 }, { voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 },
  ], { gap: 0.5 });
  const dia = diarize(conv);
  const acc = accuracy(dia, conv.truth);
  assert(dia.speakers.length === 3, `expected 3 speakers, found ${dia.speakers.length}`);
  assert(acc > 0.9, `accuracy ${(acc * 100).toFixed(1)}%`);
});

test('refinement keeps or improves accuracy', () => {
  const conv = synth.conversation([
    { voice: 'robin', seconds: 2 }, { voice: 'alex', seconds: 2 }, { voice: 'sam', seconds: 2 },
    { voice: 'alex', seconds: 2 }, { voice: 'robin', seconds: 2 }, { voice: 'sam', seconds: 2 },
  ], { gap: 0.45 });
  const dia = diarize(conv);
  const before = accuracy(dia, conv.truth);
  dia.refine();
  const after = accuracy(dia, conv.truth);
  assert(after >= before - 0.02, `refine regressed: ${(before * 100).toFixed(1)}% -> ${(after * 100).toFixed(1)}%`);
  assert(after > 0.9, `post-refine accuracy ${(after * 100).toFixed(1)}%`);
});

test('a single speaker is not split into several', () => {
  const conv = synth.conversation([
    { voice: 'alex', seconds: 3 }, { voice: 'alex', seconds: 3 }, { voice: 'alex', seconds: 3 },
  ], { gap: 0.5 });
  const dia = diarize(conv);
  assert(dia.speakers.length === 1, `one voice became ${dia.speakers.length} speakers`);
});

test('never exceeds the configured speaker cap', () => {
  const conv = synth.conversation([
    { voice: 'alex', seconds: 2 }, { voice: 'robin', seconds: 2 }, { voice: 'sam', seconds: 2 },
  ], { gap: 0.5 });
  const dia = diarize(conv, { maxSpeakers: 2 });
  assert(dia.speakers.length <= 2, `cap of 2 exceeded: ${dia.speakers.length}`);
});

test('enrolled voices are recognised by name', () => {
  const sr = 16000;
  const fe = new DSP.FeatureExtractor({ sampleRate: sr });
  const sample = [];
  fe.push(synth.speak('robin', 4, sr, 777), (f) => sample.push(f));

  const dia = new DIA.Diarizer();
  dia.frameHopSec = fe.hopSize / sr;
  dia.noiseFloorDb = -70;
  const profile = dia.enrollFromFrames('Robin', sample);
  assert(profile, 'enrollment returned nothing');

  const conv = synth.conversation(
    [{ voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 }], { gap: 0.5 }
  );
  const fe2 = new DSP.FeatureExtractor({ sampleRate: conv.sampleRate });
  const block = Math.round(conv.sampleRate * 0.02);
  for (let i = 0; i < conv.audio.length; i += block) {
    fe2.push(conv.audio.subarray(i, Math.min(i + block, conv.audio.length)), (f) => dia.pushFrame(f));
  }
  dia.flush();

  const robin = dia.speakers.find((s) => s.label === 'Robin');
  assert(robin, 'enrolled speaker disappeared');
  const robinTruth = conv.truth.find((t) => t.voice === 'robin');
  const hits = dia.chunks.filter((c) => c.start >= robinTruth.start - 0.3 && c.end <= robinTruth.end + 0.3);
  assert(hits.length > 0, 'no chunks landed inside Robin\'s turn');
  const named = hits.filter((c) => c.speakerId === robin.id).length;
  assert(named / hits.length > 0.8, `only ${named}/${hits.length} of Robin's chunks matched the profile`);
});

test('merging two speakers rewrites their chunks', () => {
  const conv = synth.conversation(
    [{ voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 }], { gap: 0.5 }
  );
  const dia = diarize(conv);
  assert(dia.speakers.length === 2, 'setup expected 2 speakers');
  const [a, b] = dia.speakers;
  dia.mergeSpeakers(b.id, a.id);
  assert(dia.speakers.length === 1, 'merge did not remove the speaker');
  assert(dia.chunks.every((c) => c.speakerId === a.id), 'chunks still point at the merged-away speaker');
});

test('dominantSpeaker reports the floor holder and flags overlap', () => {
  const dia = new DIA.Diarizer();
  dia.chunks = [
    { start: 0, end: 2, speakerId: 1 },
    { start: 2, end: 4, speakerId: 2 },
  ];
  assert(dia.dominantSpeaker(0, 1.5).speakerId === 1, 'wrong speaker for a clean window');
  assert(dia.dominantSpeaker(2.1, 3.9).speakerId === 2, 'wrong speaker for the second turn');
  const straddle = dia.dominantSpeaker(1, 3);
  assert(straddle.mixed, 'a window spanning both turns should be flagged as mixed');
  assert(dia.dominantSpeaker(10, 12) === null, 'expected null outside the recording');
});

test('turns() merges adjacent chunks from the same speaker', () => {
  const dia = new DIA.Diarizer();
  dia.chunks = [
    { index: 0, start: 0, end: 1.5, speakerId: 1 },
    { index: 1, start: 1.6, end: 3.0, speakerId: 1 },
    { index: 2, start: 3.2, end: 4.5, speakerId: 2 },
  ];
  const turns = dia.turns();
  assert(turns.length === 2, `expected 2 turns, got ${turns.length}`);
  close(turns[0].end, 3.0, 1e-9, 'first turn should extend to 3.0s');
  assert(turns[1].speakerId === 2, 'second turn speaker');
});

test('silence alone produces no speakers', () => {
  const sr = 16000;
  const fe = new DSP.FeatureExtractor({ sampleRate: sr });
  const dia = new DIA.Diarizer();
  dia.frameHopSec = fe.hopSize / sr;
  fe.push(synth.silence(5, sr, 0.002, 3), (f) => dia.pushFrame(f));
  dia.flush();
  assert(dia.chunks.length === 0, `room tone produced ${dia.chunks.length} speech chunks`);
});

test('survives a noisier room', () => {
  const conv = synth.conversation([
    { voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 },
    { voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 },
  ], { gap: 0.5, noise: 0.01 });
  const dia = diarize(conv);
  const acc = accuracy(dia, conv.truth);
  assert(acc > 0.9, `accuracy with noise ${(acc * 100).toFixed(1)}%`);
});

test('works when the microphone runs at 48 kHz', () => {
  const conv = synth.conversation([
    { voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 },
    { voice: 'alex', seconds: 3 }, { voice: 'robin', seconds: 3 },
  ], { gap: 0.5, sampleRate: 48000 });

  const rs = new DSP.Resampler(48000, 16000);
  const fe = new DSP.FeatureExtractor({ sampleRate: 16000 });
  const dia = new DIA.Diarizer();
  dia.frameHopSec = fe.hopSize / 16000;
  const block = 960;   // 20 ms at 48 kHz
  for (let i = 0; i < conv.audio.length; i += block) {
    const down = rs.process(conv.audio.subarray(i, Math.min(i + block, conv.audio.length)));
    fe.push(down, (f) => dia.pushFrame(f));
  }
  dia.flush();
  assert(dia.speakers.length === 2, `expected 2 speakers at 48 kHz, found ${dia.speakers.length}`);
  assert(accuracy(dia, conv.truth) > 0.95, 'accuracy dropped after resampling');
});

/* ---------------------------------------------------------------- report */

console.log(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m\n`);
if (failed) {
  for (const f of failures) console.error(`\n--- ${f.name}\n${f.err.stack}`);
  process.exit(1);
}
