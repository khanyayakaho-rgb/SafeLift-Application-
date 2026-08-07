/* ============================================================================
 * SafeLift Voice — application shell
 *
 * Wires the four independent pieces together:
 *
 *   Recorder  --16 kHz PCM-->  FeatureExtractor  --frames-->  Diarizer
 *   Transcriber  --final text + wall-clock window-->  matched to the Diarizer
 *
 * The only genuinely fiddly part is that last arrow. The speech recogniser
 * reports text with wall-clock timing and a lag of up to a second or so, while
 * the diarizer works in audio time. `resolveSegment` reconciles the two.
 * ========================================================================== */
(function () {
  'use strict';

  const { FeatureExtractor } = window.VoiceDSP;
  const { Diarizer } = window.VoiceDiarizer;
  const { Recorder, TARGET_RATE } = window.VoiceRecorder;
  const { Transcriber, LANGUAGES } = window.VoiceTranscriber;
  const Store = window.VoiceStore;

  const $ = (id) => document.getElementById(id);

  /** Small DOM builder: el('div.cls', { attrs }, ...children) */
  function el(spec, attrs, ...children) {
    const [tag, ...classes] = spec.split('.');
    const node = document.createElement(tag || 'div');
    if (classes.length) node.className = classes.join(' ');
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'text') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k === 'style') Object.assign(node.style, v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  function fmtClock(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
    const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  function fmtDuration(sec) {
    if (sec < 60) return `${Math.round(sec)}s`;
    const m = Math.floor(sec / 60);
    return m < 60 ? `${m}m ${Math.round(sec % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function fmtBytes(n) {
    if (!n) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / Math.pow(1024, i)).toFixed(i ? 1 : 0)} ${units[i]}`;
  }

  const initials = (name) => name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/)
    .filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';

  /* ------------------------------------------------------------- state */

  const DEFAULT_SETTINGS = {
    lang: 'en-US',
    transcribe: true,
    threshold: 0.68,
    maxSpeakers: 6,
    autoRefine: true,
    echoCancellation: true,
    noiseSuppression: false,
    autoGainControl: false,
  };

  const state = {
    settings: Object.assign({}, DEFAULT_SETTINGS),
    mode: 'idle',             // idle | recording | paused | review
    segments: [],             // { id, text, start, end, speakerId, mixed, manual }
    speakers: [],
    chunks: [],
    nextSegmentId: 1,
    onsets: [],               // VAD speech onsets, in audio time
    recStartWall: 0,
    pausedTotalMs: 0,
    pauseStartedWall: 0,
    reviewSessionId: null,
    durationSec: 0,
    audioUrl: null,
    enrolling: false,
  };

  const diarizer = new Diarizer();
  let recorder = null;
  let extractor = null;
  let transcriber = null;
  let timerHandle = null;
  let renderQueued = false;

  /* ------------------------------------------------------------ toasts */

  function toast(message, isError) {
    const node = el('div.toast' + (isError ? '.is-error' : ''), { text: message });
    $('toasts').appendChild(node);
    setTimeout(() => node.remove(), isError ? 6000 : 3200);
  }

  function modal(title, bodyNodes, actions) {
    $('modal-title').textContent = title;
    const body = $('modal-body');
    body.replaceChildren(...[].concat(bodyNodes));
    $('modal-actions').replaceChildren(...actions);
    $('modal').hidden = false;
    return () => { $('modal').hidden = true; };
  }
  const closeModal = () => { $('modal').hidden = true; };

  function confirmModal(title, message, confirmLabel, onConfirm) {
    modal(title, el('p.hint', { text: message }), [
      el('button.btn', { onclick: closeModal }, 'Cancel'),
      el('button.btn.btn-danger', {
        onclick: () => { closeModal(); onConfirm(); },
      }, confirmLabel),
    ]);
  }

  /* ---------------------------------------------------------- settings */

  async function loadSettings() {
    state.settings = await Store.getSettings(DEFAULT_SETTINGS);
    applySettingsToUI();
    applySettingsToEngine();
  }

  function applySettingsToUI() {
    const s = state.settings;
    $('set-lang').value = s.lang;
    $('set-transcribe').checked = s.transcribe;
    $('set-threshold').value = s.threshold;
    $('set-threshold-out').value = Number(s.threshold).toFixed(2);
    $('set-max').value = s.maxSpeakers;
    $('set-max-out').value = s.maxSpeakers;
    $('set-autorefine').checked = s.autoRefine;
    $('set-ec').checked = s.echoCancellation;
    $('set-ns').checked = s.noiseSuppression;
    $('set-agc').checked = s.autoGainControl;
  }

  function applySettingsToEngine() {
    diarizer.setOptions({
      threshold: Number(state.settings.threshold),
      maxSpeakers: Number(state.settings.maxSpeakers),
    });
    if (transcriber) transcriber.setLanguage(state.settings.lang);
  }

  function updateSetting(key, value) {
    state.settings[key] = value;
    applySettingsToEngine();
    Store.setSetting(key, value).catch(() => {});
  }

  /* ------------------------------------------------- audio/wall mapping */

  /** Convert a wall-clock timestamp into seconds along the recorded audio. */
  function audioTimeOf(wallMs) {
    let paused = state.pausedTotalMs;
    if (state.pauseStartedWall) paused += Date.now() - state.pauseStartedWall;
    const t = (wallMs - state.recStartWall - paused) / 1000;
    const cap = recorder ? recorder.elapsed : Infinity;
    return Math.max(0, Math.min(t, cap));
  }

  /** The most recent moment speech started at or before `t`. */
  function onsetBefore(t) {
    for (let i = state.onsets.length - 1; i >= 0; i--) {
      if (state.onsets[i] <= t) return state.onsets[i];
    }
    return null;
  }

  /* ------------------------------------------------- speaker resolution */

  /**
   * Attach a speaker to a transcript segment.
   *
   * The recogniser hands us a window that is late at the end (text arrives
   * after the words) and vague at the start, so we snap the start back to the
   * nearest voice-activity onset and pull the end back to the last frame where
   * anyone was actually speaking. Whoever held the floor across that window
   * gets the line.
   */
  function resolveSegment(seg) {
    const verdict = diarizer.dominantSpeaker(seg.start, seg.end);
    if (!verdict) { seg.speakerId = null; seg.mixed = false; return false; }
    seg.speakerId = verdict.speakerId;
    seg.mixed = verdict.mixed;
    return true;
  }

  function resolvePending() {
    let changed = false;
    for (const seg of state.segments) {
      if (seg.speakerId === null && !seg.manual) changed = resolveSegment(seg) || changed;
    }
    if (changed) scheduleRender();
  }

  function resolveAll() {
    for (const seg of state.segments) if (!seg.manual) resolveSegment(seg);
    scheduleRender();
  }

  function addSegment(text, startWall, endWall) {
    const rawStart = audioTimeOf(startWall);
    const onset = onsetBefore(rawStart + 0.25);
    // Prefer a real speech onset; fall back to nudging the window earlier,
    // since interim results always land after the words were spoken.
    let start = (onset !== null && rawStart - onset < 4) ? onset : Math.max(0, rawStart - 0.7);
    const lastSpeech = diarizer.lastSpeechTime || audioTimeOf(endWall);
    const end = Math.max(start + 0.3, Math.min(audioTimeOf(endWall), lastSpeech));

    const seg = {
      id: state.nextSegmentId++,
      text, start, end,
      speakerId: null, mixed: false, manual: false,
    };
    resolveSegment(seg);
    state.segments.push(seg);
    scheduleRender();
  }

  /* -------------------------------------------------------- diarizer IO */

  diarizer.on('speechstart', (t) => {
    state.onsets.push(t);
    if (state.onsets.length > 60) state.onsets.shift();
  });

  diarizer.on('chunk', () => {
    state.chunks = diarizer.chunks;
    resolvePending();
    scheduleRender();
  });

  diarizer.on('speakerschanged', () => {
    state.speakers = diarizer.speakers;
    scheduleRender();
  });

  diarizer.on('relabel', () => {
    state.chunks = diarizer.chunks;
    state.speakers = diarizer.speakers;
    resolveAll();
  });

  diarizer.on('calibrated', () => {
    $('calibration').hidden = true;
    toast('Microphone calibrated — speaker labels are now stable.');
  });

  /* ----------------------------------------------------------- recording */

  async function startRecording() {
    if (state.enrolling) { toast('Finish enrolling the voice first.', true); return; }
    if (!Recorder.supported) { toast('This browser cannot access the microphone.', true); return; }

    // Leaving review mode: clear whatever session was loaded.
    resetSession();

    recorder = new Recorder({
      echoCancellation: state.settings.echoCancellation,
      noiseSuppression: state.settings.noiseSuppression,
      autoGainControl: state.settings.autoGainControl,
    });
    extractor = new FeatureExtractor({ sampleRate: TARGET_RATE });
    diarizer.frameHopSec = extractor.hopSize / TARGET_RATE;

    recorder.on('audio', (samples) => {
      extractor.push(samples, (frame) => diarizer.pushFrame(frame));
      updateCalibration();
    });
    recorder.on('level', (level) => {
      $('meter-fill').style.width = Math.min(100, Math.round(level * 140)) + '%';
    });
    recorder.on('warning', (message) => toast(message, true));

    try {
      await recorder.start();
    } catch (err) {
      recorder = null;
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
      toast(denied
        ? 'Microphone access was denied. Allow it in the browser address bar and try again.'
        : 'Could not open the microphone: ' + (err && err.message ? err.message : err), true);
      return;
    }

    state.mode = 'recording';
    state.recStartWall = Date.now();
    state.pausedTotalMs = 0;
    state.pauseStartedWall = 0;

    if (state.settings.transcribe) {
      transcriber = new Transcriber({ lang: state.settings.lang });
      transcriber.on('partial', ({ text }) => {
        $('interim').hidden = !text;
        $('interim-text').textContent = text;
      });
      transcriber.on('final', ({ text, startedAt, endedAt }) => {
        $('interim').hidden = true;
        $('interim-text').textContent = '';
        addSegment(text, startedAt, endedAt);
      });
      transcriber.on('error', ({ fatal, message }) => {
        toast(message, true);
        if (fatal) { transcriber = null; updateStatus(); }
      });
      transcriber.start();
    }

    $('calibration').hidden = diarizer.calibrated;
    $('speakers-card').hidden = false;
    $('player-card').hidden = true;
    timerHandle = setInterval(tick, 200);
    updateControls();
    updateStatus();
  }

  function togglePause() {
    if (!recorder) return;
    if (state.mode === 'recording') {
      recorder.pause();
      state.pauseStartedWall = Date.now();
      state.mode = 'paused';
      if (transcriber) transcriber.stop();
    } else if (state.mode === 'paused') {
      recorder.resume();
      state.pausedTotalMs += Date.now() - state.pauseStartedWall;
      state.pauseStartedWall = 0;
      state.mode = 'recording';
      if (transcriber) transcriber.start();
    }
    updateControls();
    updateStatus();
  }

  async function stopRecording() {
    if (!recorder) return;
    if (transcriber) { transcriber.stop(); transcriber = null; }
    clearInterval(timerHandle);
    timerHandle = null;

    const result = await recorder.stop();
    diarizer.flush();
    state.chunks = diarizer.chunks;
    state.speakers = diarizer.speakers;
    recorder = null;
    state.mode = 'review';
    $('calibration').hidden = true;
    $('interim').hidden = true;

    if (state.settings.autoRefine && diarizer.chunks.length > 2) {
      diarizer.refine();
      state.chunks = diarizer.chunks;
      state.speakers = diarizer.speakers;
      resolveAll();
    }

    const durationSec = result ? result.durationSec : 0;
    state.durationSec = durationSec;
    if (result && result.blob) {
      showAudio(result.blob, 'This recording');
    }

    if (!state.segments.length && !state.chunks.length) {
      toast('Nothing was recorded — no speech was detected.');
    } else {
      await saveCurrentSession(result, durationSec);
    }

    updateControls();
    updateStatus();
    scheduleRender();
  }

  async function saveCurrentSession(result, durationSec) {
    const when = new Date();
    const session = {
      title: `Recording — ${when.toLocaleDateString()} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      createdAt: when.toISOString(),
      durationSec,
      lang: state.settings.lang,
      mimeType: result ? result.mimeType : null,
      audio: result ? result.blob : null,
      segments: state.segments.map((s) => ({
        id: s.id, text: s.text, start: s.start, end: s.end,
        speakerId: s.speakerId, mixed: s.mixed, manual: s.manual,
      })),
      speakers: state.speakers.map((s) => ({
        id: s.id, label: s.label, color: s.color, totalSec: s.totalSec, locked: s.locked,
      })),
      chunks: state.chunks.map((c) => ({
        start: c.start, end: c.end, speakerId: c.speakerId, confidence: c.confidence,
      })),
    };
    try {
      state.reviewSessionId = await Store.saveSession(session);
      toast('Recording saved to this device.');
      refreshLibrary();
    } catch (err) {
      toast('Could not save the recording: ' + err.message, true);
    }
  }

  function tick() {
    if (!recorder) return;
    $('timer').textContent = fmtClock(recorder.elapsed);
  }

  function updateCalibration() {
    if (diarizer.calibrated) { $('calibration').hidden = true; return; }
    $('calibration-fill').style.width = Math.round(diarizer.calibrationProgress * 100) + '%';
  }

  function resetSession() {
    state.segments = [];
    state.chunks = [];
    state.speakers = [];
    state.onsets = [];
    state.nextSegmentId = 1;
    state.reviewSessionId = null;
    state.durationSec = 0;
    diarizer.reset();
    state.speakers = diarizer.speakers;
    if (state.audioUrl) { URL.revokeObjectURL(state.audioUrl); state.audioUrl = null; }
    $('player-card').hidden = true;
    $('audio').removeAttribute('src');
    $('timer').textContent = '00:00';
    $('meter-fill').style.width = '0%';
    scheduleRender();
  }

  /**
   * Seek playback, coping with WebM blobs whose duration is not yet known.
   *
   * MediaRecorder writes no duration into the WebM header, so Chrome reports
   * Infinity until the file has been played or seeked to its end. Nudging
   * currentTime past the end once makes the browser scan the file and settle
   * on a real duration, after which ordinary seeking works.
   */
  function seekTo(seconds) {
    const audio = $('audio');
    if (!audio.getAttribute('src')) return;
    const target = Math.max(0, Math.min(seconds, totalSeconds()));
    if (!isFinite(audio.duration) && !audio.dataset.durationFixed) {
      audio.dataset.durationFixed = '1';
      const onSeeked = () => {
        audio.removeEventListener('seeked', onSeeked);
        audio.currentTime = target;
        audio.play().catch(() => {});
        scheduleRender();
      };
      audio.addEventListener('seeked', onSeeked);
      audio.currentTime = 1e6;
      return;
    }
    audio.currentTime = target;
    audio.play().catch(() => {});
  }

  function showAudio(blob, name) {
    if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
    state.audioUrl = URL.createObjectURL(blob);
    delete $('audio').dataset.durationFixed;
    $('audio').src = state.audioUrl;
    $('player-name').textContent = name || '';
    $('player-card').hidden = false;
  }

  /* ------------------------------------------------------------- render */

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  /**
   * Speaker edits have to work in two situations: while recording, where the
   * diarizer owns the speaker table and can re-cluster, and while reviewing a
   * saved session, where all we have is the stored copy. These helpers pick
   * the right path and write the result back to storage when reviewing.
   */
  function renameSpeaker(id, label) {
    if (diarizer.getSpeaker(id)) {
      diarizer.renameSpeaker(id, label);
    } else {
      const speaker = state.speakers.find((s) => s.id === id);
      if (!speaker) return;
      speaker.label = label;
      scheduleRender();
    }
    persistReview();
  }

  function mergeSpeakers(fromId, toId) {
    if (diarizer.getSpeaker(fromId) && diarizer.getSpeaker(toId)) {
      diarizer.mergeSpeakers(fromId, toId);
      state.speakers = diarizer.speakers;
      state.chunks = diarizer.chunks;
      resolveAll();
    } else {
      const from = state.speakers.find((s) => s.id === fromId);
      const to = state.speakers.find((s) => s.id === toId);
      if (!from || !to) return;
      to.totalSec = (to.totalSec || 0) + (from.totalSec || 0);
      state.speakers = state.speakers.filter((s) => s.id !== fromId);
      for (const c of state.chunks) if (c.speakerId === fromId) c.speakerId = toId;
      for (const seg of state.segments) if (seg.speakerId === fromId) seg.speakerId = toId;
      scheduleRender();
    }
    persistReview();
  }

  /** Save edits made while reviewing back over the stored session. */
  let persistTimer = null;
  function persistReview() {
    if (state.mode !== 'review' || !state.reviewSessionId) return;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(async () => {
      try {
        const session = await Store.getSession(state.reviewSessionId);
        if (!session) return;
        session.segments = state.segments.map((s) => ({
          id: s.id, text: s.text, start: s.start, end: s.end,
          speakerId: s.speakerId, mixed: s.mixed, manual: s.manual,
        }));
        session.speakers = state.speakers.map((s) => ({
          id: s.id, label: s.label, color: s.color, totalSec: s.totalSec, locked: s.locked,
        }));
        session.chunks = state.chunks.map((c) => ({
          start: c.start, end: c.end, speakerId: c.speakerId, confidence: c.confidence,
        }));
        await Store.saveSession(session);
        refreshLibrary();
      } catch (err) {
        toast('Could not save the change: ' + err.message, true);
      }
    }, 600);
  }

  function speakerOf(id) {
    return state.speakers.find((s) => s.id === id)
      || { id: null, label: 'Unassigned', color: '#94a3b8' };
  }

  function render() {
    renderSpeakers();
    renderTranscript();
    renderTimeline();
    $('speakers-card').hidden = !(state.speakers.length || state.chunks.length);
    // Refining needs the embeddings, which only the live diarizer has; a
    // session reloaded from storage keeps its labels but not the vectors.
    $('btn-refine').disabled = diarizer.chunks.length < 2;
  }

  function renderSpeakers() {
    const bar = $('speakers-bar');
    if (!state.speakers.length) { bar.replaceChildren(); $('speakers-hint').textContent = ''; return; }

    bar.replaceChildren(...state.speakers.map((sp) => {
      const nameInput = el('input.speaker-name', {
        value: sp.label, title: 'Rename this speaker', 'aria-label': 'Speaker name',
        onchange: (e) => {
          const value = e.target.value.trim();
          if (value) renameSpeaker(sp.id, value);
          else e.target.value = sp.label;
        },
      });
      const others = state.speakers.filter((o) => o.id !== sp.id);
      const merge = others.length ? el('select.speaker-merge', {
        title: 'Merge this speaker into another',
        onchange: (e) => {
          const target = Number(e.target.value);
          e.target.selectedIndex = 0;
          if (target) mergeSpeakers(sp.id, target);
        },
      }, el('option', { value: '' }, 'Merge into…'),
        ...others.map((o) => el('option', { value: o.id }, o.label))) : null;

      return el('div.speaker-chip', {},
        el('div.speaker-dot', { style: { background: sp.color } }, initials(sp.label)),
        nameInput,
        sp.locked ? el('span.speaker-lock', { title: 'Enrolled voice' }, '★') : null,
        el('span.speaker-time', { text: fmtDuration(sp.totalSec || 0) }),
        merge
      );
    }));

    const mixed = state.segments.filter((s) => s.mixed).length;
    $('speakers-hint').textContent = mixed
      ? `${mixed} line${mixed === 1 ? '' : 's'} span more than one voice — check the ones marked "overlap".`
      : 'Rename a speaker by typing over its name. Use "Merge into…" if one person was split in two.';
  }

  /** Group consecutive segments by speaker so a monologue reads as one block. */
  function groupTurns() {
    const turns = [];
    for (const seg of state.segments) {
      const last = turns[turns.length - 1];
      if (last && last.speakerId === seg.speakerId && seg.start - last.end < 8) {
        last.segments.push(seg);
        last.end = Math.max(last.end, seg.end);
      } else {
        turns.push({ speakerId: seg.speakerId, start: seg.start, end: seg.end, segments: [seg] });
      }
    }
    return turns;
  }

  function renderTranscript() {
    const box = $('transcript');
    if (!state.segments.length) {
      box.replaceChildren($('transcript-empty') || el('p.empty', { id: 'transcript-empty' },
        'Press record and start talking.'));
      return;
    }
    const seekable = !!$('audio').getAttribute('src');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;

    box.replaceChildren(...groupTurns().map((turn) => {
      const sp = speakerOf(turn.speakerId);
      const anyMixed = turn.segments.some((s) => s.mixed);
      const others = state.speakers.filter((o) => o.id !== turn.speakerId);

      const head = el('div.turn-head', {},
        el('span.turn-speaker', { text: sp.label, style: { color: sp.color } }),
        el('span.turn-time', {
          text: fmtClock(turn.start),
          onclick: seekable ? () => seekTo(turn.start) : null,
        }),
        anyMixed ? el('span.turn-flag.is-mixed', { title: 'Two voices overlap here' }, 'overlap') : null,
        turn.segments.some((s) => s.manual) ? el('span.turn-flag', {}, 'edited') : null
      );

      const reassign = others.length ? el('select.turn-reassign', {
        title: 'Assign this turn to a different speaker',
        onchange: (e) => {
          const target = Number(e.target.value);
          e.target.selectedIndex = 0;
          if (!target) return;
          for (const seg of turn.segments) { seg.speakerId = target; seg.manual = true; seg.mixed = false; }
          scheduleRender();
          persistReview();
        },
      }, el('option', { value: '' }, 'Reassign…'),
        ...others.map((o) => el('option', { value: o.id }, o.label))) : null;

      return el('div.turn', { 'data-seekable': seekable ? '1' : '0', 'data-start': turn.start },
        el('div.turn-side', {},
          el('div.turn-avatar', { style: { background: sp.color } }, initials(sp.label))),
        el('div.turn-body', {}, head,
          el('div.turn-text', { text: turn.segments.map((s) => s.text).join(' ') }),
          reassign)
      );
    }));

    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  /**
   * Length of the recording, in seconds, for anything that maps time to x.
   *
   * Every candidate is filtered through isFinite on purpose: a MediaRecorder
   * WebM blob has no duration in its header, so `audio.duration` reads back as
   * Infinity until the browser has seeked to the end. Letting that reach the
   * tick loop below turns it into an infinite loop that pins the main thread.
   */
  function totalSeconds() {
    const audio = $('audio');
    const candidates = [
      recorder ? recorder.elapsed : 0,
      state.durationSec || 0,
      state.chunks.length ? state.chunks[state.chunks.length - 1].end : 0,
      state.segments.length ? state.segments[state.segments.length - 1].end : 0,
      audio.duration,
    ].filter((v) => typeof v === 'number' && isFinite(v) && v > 0);
    return Math.max(1, ...candidates);
  }

  function renderTimeline() {
    const canvas = $('timeline');
    const ratio = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 600;
    const height = 56;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const total = totalSeconds();

    // One coloured band per speaker turn.
    for (const c of state.chunks) {
      const x = (c.start / total) * width;
      const w = Math.max(1.5, ((c.end - c.start) / total) * width);
      ctx.fillStyle = speakerOf(c.speakerId).color;
      ctx.globalAlpha = c.provisional ? 0.42 : 1;
      ctx.fillRect(x, 12, w, height - 24);
    }
    ctx.globalAlpha = 1;

    // Minute ticks.
    ctx.fillStyle = 'rgba(128,140,160,.55)';
    ctx.font = '10px system-ui, sans-serif';
    // Aim for a readable number of ticks whatever the length, and never draw
    // more than fit — the guard keeps a surprising `total` from stalling here.
    const step = Math.max(5, Math.pow(10, Math.floor(Math.log10(total / 6))) *
      (total / 6 > 60 ? 60 : 1));
    for (let t = 0, drawn = 0; t <= total && drawn < 200; t += step, drawn++) {
      const x = (t / total) * width;
      ctx.fillRect(x, height - 9, 1, 5);
      if (t) ctx.fillText(fmtClock(t), Math.min(x + 3, width - 28), height - 1);
    }

    const audio = $('audio');
    if (audio.getAttribute('src') && audio.currentTime > 0) {
      const x = (audio.currentTime / total) * width;
      ctx.fillStyle = '#dc2626';
      ctx.fillRect(x - 1, 6, 2, height - 14);
    }
  }

  /* -------------------------------------------------------- status/chrome */

  function updateControls() {
    const recording = state.mode === 'recording' || state.mode === 'paused';
    $('btn-record').classList.toggle('is-recording', state.mode === 'recording');
    $('btn-record').classList.toggle('is-paused', state.mode === 'paused');
    $('btn-record').setAttribute('aria-label', recording ? 'Stop recording' : 'Start recording');
    $('btn-pause').disabled = !recording;
    $('btn-pause').textContent = state.mode === 'paused' ? 'Resume' : 'Pause';
    $('btn-stop').disabled = !recording;
  }

  function updateStatus() {
    const node = $('rec-status');
    if (state.mode === 'recording') {
      node.textContent = transcriber
        ? 'Recording and transcribing…'
        : 'Recording — transcription off, speakers still separated.';
    } else if (state.mode === 'paused') node.textContent = 'Paused.';
    else if (state.mode === 'review') node.textContent = 'Stopped. Review, rename speakers, or export below.';
    else node.textContent = 'Ready to record';
  }

  /* ---------------------------------------------------------- enrollment */

  const ENROLL_SECONDS = 8;

  function openEnrollDialog() {
    if (state.mode === 'recording' || state.mode === 'paused') {
      toast('Stop the recording before enrolling a voice.', true); return;
    }
    const nameInput = el('input', { type: 'text', placeholder: 'e.g. Thandi Nkosi', maxlength: '40' });
    const status = el('p.hint', { text: `Have them speak naturally for ${ENROLL_SECONDS} seconds — reading anything aloud works.` });
    const counter = el('div.enroll-count', { text: '' });
    const level = el('div.enroll-level', {}, el('div.enroll-level-fill'));

    const startBtn = el('button.btn.btn-primary', {
      onclick: async () => {
        const name = nameInput.value.trim();
        if (!name) { toast('Give the voice a name first.', true); return; }
        startBtn.disabled = true;
        nameInput.disabled = true;
        await runEnrollment(name, status, counter, level.firstChild);
      },
    }, 'Start');

    modal('Add a voice', [
      el('label.field', {}, el('span.field-label', {}, 'Name'), nameInput),
      status, counter, level,
    ], [el('button.btn', { onclick: () => { cancelEnroll(); closeModal(); } }, 'Cancel'), startBtn]);
  }

  let enrollRecorder = null;

  function cancelEnroll() {
    state.enrolling = false;
    if (enrollRecorder) { enrollRecorder.stop().catch(() => {}); enrollRecorder = null; }
  }

  async function runEnrollment(name, status, counter, levelFill) {
    state.enrolling = true;
    const frames = [];
    const fe = new FeatureExtractor({ sampleRate: TARGET_RATE });
    enrollRecorder = new Recorder({
      saveAudio: false,
      echoCancellation: state.settings.echoCancellation,
      noiseSuppression: state.settings.noiseSuppression,
      autoGainControl: state.settings.autoGainControl,
    });
    enrollRecorder.on('audio', (samples) => fe.push(samples, (f) => frames.push(f)));
    enrollRecorder.on('level', (l) => { levelFill.style.width = Math.min(100, l * 140) + '%'; });

    try {
      await enrollRecorder.start();
    } catch (err) {
      state.enrolling = false; enrollRecorder = null;
      status.textContent = 'Could not open the microphone: ' + err.message;
      return;
    }

    status.textContent = 'Listening…';
    await new Promise((resolve) => {
      const started = Date.now();
      const iv = setInterval(() => {
        const left = ENROLL_SECONDS - (Date.now() - started) / 1000;
        counter.textContent = Math.max(0, left).toFixed(1) + 's';
        if (left <= 0) { clearInterval(iv); resolve(); }
      }, 100);
    });

    await enrollRecorder.stop();
    enrollRecorder = null;
    state.enrolling = false;
    counter.textContent = '';

    diarizer.frameHopSec = fe.hopSize / TARGET_RATE;
    const profile = diarizer.enrollFromFrames(name, frames);
    if (!profile) {
      status.textContent = 'That sample had too little speech. Try again, closer to the microphone.';
      return;
    }
    try {
      await Store.saveProfile({ name: profile.name, color: profile.color, stats: profile.stats });
      toast(`${name} enrolled.`);
      closeModal();
      refreshProfiles();
    } catch (err) {
      status.textContent = 'Could not save the profile: ' + err.message;
    }
  }

  async function refreshProfiles() {
    const profiles = await Store.listProfiles();
    diarizer.loadProfiles(profiles.map((p) => ({ name: p.name, color: p.color, stats: p.stats })));
    const list = $('profile-list');
    if (!profiles.length) {
      list.replaceChildren(el('p.empty', {}, 'No voices enrolled yet.'));
      return;
    }
    list.replaceChildren(...profiles.map((p) => el('div.profile-row', {},
      el('div.speaker-dot', { style: { background: p.color } }, initials(p.name)),
      el('div.session-main', {},
        el('div.session-title', { text: p.name }),
        el('div.session-sub', {
          text: 'Enrolled ' + new Date(p.createdAt).toLocaleDateString(),
        })),
      el('button.btn.btn-sm.btn-danger', {
        onclick: () => confirmModal('Remove voice', `Remove the saved profile for ${p.name}?`, 'Remove', async () => {
          await Store.deleteProfile(p.name);
          diarizer.removeProfile(p.name);
          refreshProfiles();
        }),
      }, 'Remove')
    )));
  }

  /* -------------------------------------------------------------- library */

  async function refreshLibrary() {
    const sessions = await Store.listSessions();
    const list = $('session-list');
    const usage = await Store.usage();
    $('storage-usage').textContent = usage && usage.usage
      ? `${fmtBytes(usage.usage)} used on this device` : '';

    if (!sessions.length) {
      list.replaceChildren(el('p.empty', {}, 'Nothing saved yet. Recordings you stop are kept on this device.'));
      return;
    }
    list.replaceChildren(...sessions.map((s) => {
      const speakerCount = (s.speakers || []).length;
      return el('div.session-row', {},
        el('div.session-main', {},
          el('div.session-title', { text: s.title }),
          el('div.session-sub', {
            text: [
              fmtDuration(s.durationSec || 0),
              `${(s.segments || []).length} lines`,
              `${speakerCount} speaker${speakerCount === 1 ? '' : 's'}`,
              new Date(s.createdAt).toLocaleString(),
            ].join(' · '),
          })),
        el('button.btn.btn-sm', { onclick: () => openSession(s.id) }, 'Open'),
        s.audio ? el('button.btn.btn-sm', {
          onclick: () => downloadBlob(s.audio, safeName(s.title) + guessExt(s.mimeType)),
        }, 'Audio') : null,
        el('button.btn.btn-sm.btn-danger', {
          onclick: () => confirmModal('Delete recording', `Delete "${s.title}"? This cannot be undone.`, 'Delete', async () => {
            await Store.deleteSession(s.id);
            if (state.reviewSessionId === s.id) resetSession();
            refreshLibrary();
          }),
        }, 'Delete')
      );
    }));
  }

  async function openSession(id) {
    const session = await Store.getSession(id);
    if (!session) return;
    if (state.mode === 'recording' || state.mode === 'paused') {
      toast('Stop the current recording first.', true); return;
    }
    resetSession();
    state.mode = 'review';
    state.reviewSessionId = id;
    state.segments = (session.segments || []).map((s) => Object.assign({}, s));
    state.speakers = (session.speakers || []).map((s) => Object.assign({}, s));
    state.chunks = (session.chunks || []).map((c) => Object.assign({}, c));
    state.nextSegmentId = state.segments.reduce((m, s) => Math.max(m, s.id), 0) + 1;
    state.durationSec = session.durationSec || 0;
    if (session.audio) showAudio(session.audio, session.title);
    $('speakers-card').hidden = false;
    $('timer').textContent = fmtClock(session.durationSec || 0);
    switchView('record');
    updateStatus();
    scheduleRender();
  }

  /* --------------------------------------------------------------- export */

  const safeName = (s) => (s || 'recording').replace(/[^\w\-. ]+/g, '').trim().replace(/\s+/g, '-') || 'recording';

  function guessExt(mime) {
    if (!mime) return '.webm';
    if (mime.includes('mp4')) return '.m4a';
    if (mime.includes('ogg')) return '.ogg';
    if (mime.includes('mpeg')) return '.mp3';
    return '.webm';
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function transcriptText() {
    return groupTurns().map((turn) => {
      const sp = speakerOf(turn.speakerId);
      return `[${fmtClock(turn.start)}] ${sp.label}: ${turn.segments.map((s) => s.text).join(' ')}`;
    }).join('\n\n');
  }

  function transcriptSrt() {
    const srtTime = (sec) => {
      const ms = Math.floor((sec % 1) * 1000);
      const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
    };
    return state.segments.map((seg, i) =>
      `${i + 1}\n${srtTime(seg.start)} --> ${srtTime(Math.max(seg.end, seg.start + 0.5))}\n${speakerOf(seg.speakerId).label}: ${seg.text}\n`
    ).join('\n');
  }

  function transcriptJson() {
    return JSON.stringify({
      exportedAt: new Date().toISOString(),
      language: state.settings.lang,
      speakers: state.speakers.map((s) => ({ id: s.id, label: s.label, talkTimeSec: Number((s.totalSec || 0).toFixed(2)) })),
      segments: state.segments.map((s) => ({
        start: Number(s.start.toFixed(2)),
        end: Number(s.end.toFixed(2)),
        speaker: speakerOf(s.speakerId).label,
        overlap: !!s.mixed,
        manuallyAssigned: !!s.manual,
        text: s.text,
      })),
    }, null, 2);
  }

  function requireTranscript() {
    if (state.segments.length) return true;
    toast('There is no transcript to export yet.', true);
    return false;
  }

  /* ------------------------------------------------------------ view/tabs */

  function switchView(name) {
    for (const tab of document.querySelectorAll('.tab')) {
      const active = tab.dataset.view === name;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    }
    for (const view of document.querySelectorAll('.view')) {
      view.classList.toggle('is-active', view.id === 'view-' + name);
    }
    if (name === 'library') refreshLibrary();
    if (name === 'voices') refreshProfiles();
    if (name === 'record') scheduleRender();
  }

  /* ----------------------------------------------------------------- init */

  function checkSupport() {
    const banner = $('support-banner');
    const problems = [];
    const secure = window.isSecureContext
      || ['localhost', '127.0.0.1'].includes(location.hostname);

    if (!secure) {
      problems.push('This page is not on a secure origin, so the browser will not grant microphone access. Serve it over HTTPS or from localhost.');
    }
    if (!Recorder.supported) {
      problems.push('This browser does not support microphone capture, so recording is unavailable.');
    }
    if (!Transcriber.supported) {
      problems.push('Live transcription needs a Chromium-based browser (Chrome, Edge, Brave or Opera). Recording and speaker separation still work here — the transcript will simply stay empty.');
    }
    if (problems.length) {
      banner.replaceChildren(...problems.map((p) => el('p', { text: p })));
      banner.hidden = false;
      banner.classList.toggle('banner-error', !secure || !Recorder.supported);
    }
    $('btn-record').disabled = !Recorder.supported || !secure;
  }

  function bind() {
    $('tabs').addEventListener('click', (e) => {
      const tab = e.target.closest('.tab');
      if (tab) switchView(tab.dataset.view);
    });

    $('btn-record').addEventListener('click', () => {
      if (state.mode === 'recording' || state.mode === 'paused') stopRecording();
      else startRecording();
    });
    $('btn-pause').addEventListener('click', togglePause);
    $('btn-stop').addEventListener('click', stopRecording);

    $('btn-refine').addEventListener('click', () => {
      if (state.chunks.length < 2) return;
      diarizer.refine();
      state.chunks = diarizer.chunks;
      state.speakers = diarizer.speakers;
      resolveAll();
      toast(`Re-clustered into ${state.speakers.length} speaker${state.speakers.length === 1 ? '' : 's'}.`);
    });

    $('btn-copy').addEventListener('click', async () => {
      if (!requireTranscript()) return;
      try {
        await navigator.clipboard.writeText(transcriptText());
        toast('Transcript copied.');
      } catch (err) {
        toast('The browser blocked clipboard access.', true);
      }
    });
    $('btn-export-txt').addEventListener('click', () => {
      if (requireTranscript()) downloadBlob(new Blob([transcriptText()], { type: 'text/plain' }), 'transcript.txt');
    });
    $('btn-export-srt').addEventListener('click', () => {
      if (requireTranscript()) downloadBlob(new Blob([transcriptSrt()], { type: 'text/plain' }), 'transcript.srt');
    });
    $('btn-export-json').addEventListener('click', () => {
      if (requireTranscript()) downloadBlob(new Blob([transcriptJson()], { type: 'application/json' }), 'transcript.json');
    });

    $('btn-enroll').addEventListener('click', openEnrollDialog);

    $('btn-wipe').addEventListener('click', () => {
      confirmModal('Delete everything',
        'This removes every recording, transcript and voice profile stored on this device.',
        'Delete all', async () => {
          const sessions = await Store.listSessions();
          for (const s of sessions) await Store.deleteSession(s.id);
          const profiles = await Store.listProfiles();
          for (const p of profiles) await Store.deleteProfile(p.name);
          diarizer.profiles = [];
          resetSession();
          refreshLibrary();
          refreshProfiles();
          toast('All local data deleted.');
        });
    });

    // Settings
    const langSelect = $('set-lang');
    langSelect.replaceChildren(...LANGUAGES.map((l) => el('option', { value: l.code }, l.label)));
    langSelect.addEventListener('change', (e) => updateSetting('lang', e.target.value));
    $('set-transcribe').addEventListener('change', (e) => updateSetting('transcribe', e.target.checked));
    $('set-threshold').addEventListener('input', (e) => {
      $('set-threshold-out').value = Number(e.target.value).toFixed(2);
      updateSetting('threshold', Number(e.target.value));
    });
    $('set-max').addEventListener('input', (e) => {
      $('set-max-out').value = e.target.value;
      updateSetting('maxSpeakers', Number(e.target.value));
    });
    $('set-autorefine').addEventListener('change', (e) => updateSetting('autoRefine', e.target.checked));
    $('set-ec').addEventListener('change', (e) => updateSetting('echoCancellation', e.target.checked));
    $('set-ns').addEventListener('change', (e) => updateSetting('noiseSuppression', e.target.checked));
    $('set-agc').addEventListener('change', (e) => updateSetting('autoGainControl', e.target.checked));

    $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) { cancelEnroll(); closeModal(); } });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('modal').hidden) { cancelEnroll(); closeModal(); }
    });

    // Keep the timeline playhead and the highlighted turn in step with playback.
    const audio = $('audio');
    audio.addEventListener('timeupdate', () => {
      renderTimeline();
      const t = audio.currentTime;
      for (const node of document.querySelectorAll('.turn')) {
        const start = Number(node.dataset.start);
        node.classList.toggle('is-playing', t >= start && t < start + 30);
      }
    });
    audio.addEventListener('loadedmetadata', renderTimeline);

    $('timeline').addEventListener('click', (e) => {
      const audioEl = $('audio');
      if (!audioEl.getAttribute('src')) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const total = totalSeconds();
      seekTo(((e.clientX - rect.left) / rect.width) * total);
    });

    window.addEventListener('resize', () => scheduleRender());
    window.addEventListener('beforeunload', (e) => {
      if (state.mode === 'recording' || state.mode === 'paused') {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  async function init() {
    bind();
    checkSupport();
    await loadSettings();
    await refreshProfiles();
    await refreshLibrary();
    updateControls();
    updateStatus();
    scheduleRender();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
