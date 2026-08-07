/* ============================================================================
 * Test-only: a tiny source-filter speech synthesizer.
 *
 * A glottal pulse train (the "source", which sets pitch) run through a cascade
 * of two-pole resonators (the "filter", which sets the formants / timbre) is
 * the classic model of a vowel. It gives us repeatable multi-speaker audio to
 * check the diarizer against, with a known ground truth.
 * ========================================================================== */
'use strict';

/** A synthetic speaker: fundamental frequency plus a set of vowel formants. */
const VOICES = {
  // Low-pitched, back-vowel-heavy — stands in for a deep adult male voice.
  alex: {
    f0: 108,
    jitter: 0.02,
    vowels: [
      [660, 1100, 2400], [400, 1000, 2550], [730, 1090, 2440], [530, 1840, 2480],
    ],
  },
  // High-pitched, bright formants — clearly a different vocal tract.
  robin: {
    f0: 214,
    jitter: 0.03,
    vowels: [
      [420, 2100, 2900], [320, 2400, 3100], [600, 2000, 2850], [480, 2300, 3000],
    ],
  },
  // Deliberately close to `alex` in pitch but with a different tract shape:
  // the hard case where pitch alone is not enough.
  sam: {
    f0: 126,
    jitter: 0.02,
    vowels: [
      [300, 2200, 2900], [350, 1900, 2700], [280, 2300, 3050], [400, 2050, 2800],
    ],
  },
};

function resonator(freq, bandwidth, sampleRate) {
  const r = Math.exp((-Math.PI * bandwidth) / sampleRate);
  const c = 2 * r * Math.cos((2 * Math.PI * freq) / sampleRate);
  let y1 = 0, y2 = 0;
  return (x) => {
    const y = x + c * y1 - r * r * y2;
    y2 = y1; y1 = y;
    return y;
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Render `seconds` of one synthetic voice at `sampleRate`.
 * The vowel is switched a few times per second so the signal has realistic
 * within-speaker variation rather than one frozen spectrum.
 */
function speak(voiceName, seconds, sampleRate, seed) {
  const voice = VOICES[voiceName];
  if (!voice) throw new Error('unknown voice ' + voiceName);
  const rand = mulberry32(seed || 1);
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);

  const vowelHold = Math.round(sampleRate * 0.18);
  let vowelIdx = Math.floor(rand() * voice.vowels.length);
  let filters = voice.vowels[vowelIdx].map((f, i) => resonator(f, 70 + i * 30, sampleRate));

  let nextPulse = 0;
  for (let i = 0; i < n; i++) {
    if (i % vowelHold === 0 && i > 0) {
      vowelIdx = (vowelIdx + 1 + Math.floor(rand() * (voice.vowels.length - 1))) % voice.vowels.length;
      filters = voice.vowels[vowelIdx].map((f, j) => resonator(f, 70 + j * 30, sampleRate));
    }
    let x = 0;
    if (i >= nextPulse) {
      x = 1;
      const period = sampleRate / (voice.f0 * (1 + (rand() - 0.5) * voice.jitter));
      nextPulse = i + period;
    }
    x += (rand() - 0.5) * 0.01;              // light aspiration noise
    let y = x;
    for (const f of filters) y = f(y);
    out[i] = y;
  }

  // Normalise, then apply a slow amplitude envelope so the level moves the way
  // a real talker's does.
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(out[i]));
  if (peak > 0) {
    for (let i = 0; i < n; i++) {
      const env = 0.75 + 0.25 * Math.sin((2 * Math.PI * i) / (sampleRate * 0.9));
      out[i] = (out[i] / peak) * 0.5 * env;
    }
  }
  return out;
}

function silence(seconds, sampleRate, noiseLevel, seed) {
  const rand = mulberry32(seed || 7);
  const n = Math.round(seconds * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (rand() - 0.5) * (noiseLevel === undefined ? 0.0015 : noiseLevel);
  return out;
}

/**
 * Build a conversation from turns: [{ voice, seconds }, ...] separated by
 * `gap` seconds of room tone. Returns { audio, sampleRate, truth } where
 * truth is [{ voice, start, end }].
 */
function conversation(turns, opts) {
  opts = opts || {};
  const sampleRate = opts.sampleRate || 16000;
  const gap = opts.gap === undefined ? 0.5 : opts.gap;
  const noise = opts.noise === undefined ? 0.0015 : opts.noise;
  const parts = [];
  const truth = [];
  let t = 0;
  let seed = opts.seed || 42;

  parts.push(silence(gap, sampleRate, noise, seed++));
  t += gap;
  turns.forEach((turn, i) => {
    const audio = speak(turn.voice, turn.seconds, sampleRate, seed++);
    truth.push({ voice: turn.voice, start: t, end: t + turn.seconds });
    parts.push(audio);
    t += turn.seconds;
    if (i < turns.length - 1) {
      parts.push(silence(gap, sampleRate, noise, seed++));
      t += gap;
    }
  });
  parts.push(silence(gap, sampleRate, noise, seed++));

  const total = parts.reduce((s, p) => s + p.length, 0);
  const audio = new Float32Array(total);
  let off = 0;
  for (const p of parts) { audio.set(p, off); off += p.length; }
  return { audio, sampleRate, truth };
}

/** Minimal 16-bit mono WAV encoder, for feeding Chromium's fake microphone. */
function toWav(samples, sampleRate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);            // PCM
  buf.writeUInt16LE(1, 22);            // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

module.exports = { VOICES, speak, silence, conversation, toWav, mulberry32 };
