/* ============================================================================
 * SafeLift Voice — DSP core
 *
 * Everything needed to turn a raw microphone stream into per-frame acoustic
 * features that describe *who* is talking rather than *what* they are saying:
 *
 *   resample -> pre-emphasis -> window -> FFT -> mel filterbank -> log -> DCT
 *
 * plus a fundamental-frequency (pitch) estimator, which is the single most
 * discriminative cheap cue between two speakers.
 *
 * No dependencies. Runs in a browser (window.VoiceDSP) or in Node (require).
 * ========================================================================== */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.VoiceDSP = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  function nextPow2(n) { var p = 1; while (p < n) p <<= 1; return p; }

  /* ------------------------------------------------------------------ FFT */

  /** Iterative radix-2 Cooley-Tukey FFT with precomputed twiddles. */
  class FFT {
    constructor(size) {
      if (size < 4 || (size & (size - 1)) !== 0) {
        throw new Error('FFT size must be a power of two >= 4');
      }
      this.size = size;
      this.levels = Math.round(Math.log2(size));
      this.cosTable = new Float64Array(size / 2);
      this.sinTable = new Float64Array(size / 2);
      for (let i = 0; i < size / 2; i++) {
        this.cosTable[i] = Math.cos((2 * Math.PI * i) / size);
        this.sinTable[i] = Math.sin((2 * Math.PI * i) / size);
      }
      this.rev = new Uint32Array(size);
      for (let i = 0; i < size; i++) {
        let x = i, r = 0;
        for (let b = 0; b < this.levels; b++) { r = (r << 1) | (x & 1); x >>= 1; }
        this.rev[i] = r;
      }
      this.re = new Float64Array(size);
      this.im = new Float64Array(size);
      this.power = new Float64Array(size / 2 + 1);
    }

    /** In-place complex forward transform of this.re / this.im. */
    _transform() {
      const n = this.size, re = this.re, im = this.im, rev = this.rev;
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
      }
      for (let size = 2; size <= n; size *= 2) {
        const half = size / 2, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = i, k = 0; j < i + half; j++, k += step) {
            const l = j + half;
            const tre = re[l] * this.cosTable[k] + im[l] * this.sinTable[k];
            const tim = -re[l] * this.sinTable[k] + im[l] * this.cosTable[k];
            re[l] = re[j] - tre; im[l] = im[j] - tim;
            re[j] += tre; im[j] += tim;
          }
        }
      }
    }

    /**
     * Power spectrum |X(k)|^2 of a real, already-windowed frame.
     * Returns a Float64Array of size/2 + 1 bins (owned by this instance).
     */
    powerSpectrum(frame) {
      const n = this.size, re = this.re, im = this.im;
      const len = Math.min(frame.length, n);
      for (let i = 0; i < len; i++) { re[i] = frame[i]; im[i] = 0; }
      for (let i = len; i < n; i++) { re[i] = 0; im[i] = 0; }
      this._transform();
      const out = this.power;
      for (let k = 0; k <= n / 2; k++) out[k] = re[k] * re[k] + im[k] * im[k];
      return out;
    }
  }

  /* ------------------------------------------------------- mel filterbank */

  const hzToMel = (f) => 2595 * Math.log10(1 + f / 700);
  const melToHz = (m) => 700 * (Math.pow(10, m / 2595) - 1);

  /** Bank of triangular filters spaced evenly on the mel scale. */
  class MelFilterbank {
    constructor(sampleRate, fftSize, numFilters, lowHz, highHz) {
      this.numFilters = numFilters;
      const nyquist = sampleRate / 2;
      highHz = Math.min(highHz, nyquist - 1);
      const numBins = fftSize / 2 + 1;
      const lowMel = hzToMel(lowHz), highMel = hzToMel(highHz);
      // numFilters + 2 mel-spaced edges -> numFilters overlapping triangles.
      const binOf = new Float64Array(numFilters + 2);
      for (let i = 0; i < numFilters + 2; i++) {
        const mel = lowMel + ((highMel - lowMel) * i) / (numFilters + 1);
        binOf[i] = (melToHz(mel) * fftSize) / sampleRate;
      }
      this.filters = [];
      for (let f = 0; f < numFilters; f++) {
        const left = binOf[f], center = binOf[f + 1], right = binOf[f + 2];
        const start = Math.max(0, Math.floor(left));
        const end = Math.min(numBins - 1, Math.ceil(right));
        const weights = new Float64Array(Math.max(0, end - start + 1));
        for (let b = start; b <= end; b++) {
          let w = 0;
          if (b >= left && b <= center && center > left) w = (b - left) / (center - left);
          else if (b > center && b <= right && right > center) w = (right - b) / (right - center);
          weights[b - start] = w;
        }
        this.filters.push({ start, weights });
      }
      this.energies = new Float64Array(numFilters);
    }

    /** Integrate a power spectrum through the bank -> filter energies. */
    apply(power) {
      const out = this.energies;
      for (let f = 0; f < this.filters.length; f++) {
        const { start, weights } = this.filters[f];
        let sum = 0;
        for (let i = 0; i < weights.length; i++) sum += weights[i] * power[start + i];
        out[f] = sum;
      }
      return out;
    }
  }

  /** Type-II DCT of `input`, keeping the first `numCoeffs` coefficients. */
  function dct2(input, numCoeffs, out) {
    const M = input.length;
    out = out || new Float64Array(numCoeffs);
    for (let k = 0; k < numCoeffs; k++) {
      let sum = 0;
      for (let m = 0; m < M; m++) sum += input[m] * Math.cos((Math.PI * k * (m + 0.5)) / M);
      out[k] = sum * Math.sqrt(2 / M);
    }
    return out;
  }

  function hammingWindow(n) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
    return w;
  }

  /* ------------------------------------------------------------- resampling */

  /** Direct-form-II biquad, used as the anti-alias filter before decimation. */
  class Biquad {
    constructor(b0, b1, b2, a1, a2) {
      Object.assign(this, { b0, b1, b2, a1, a2, z1: 0, z2: 0 });
    }
    static lowpass(sampleRate, cutoff, q) {
      const w0 = (2 * Math.PI * cutoff) / sampleRate;
      const cos0 = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
      const a0 = 1 + alpha;
      return new Biquad(
        ((1 - cos0) / 2) / a0, (1 - cos0) / a0, ((1 - cos0) / 2) / a0,
        (-2 * cos0) / a0, (1 - alpha) / a0
      );
    }
    process(x) {
      const y = this.b0 * x + this.z1;
      this.z1 = this.b1 * x - this.a1 * y + this.z2;
      this.z2 = this.b2 * x - this.a2 * y;
      return y;
    }
  }

  /**
   * Anti-aliased linear resampler. The hardware usually hands us 44.1/48 kHz;
   * the whole feature pipeline is defined at 16 kHz so behaviour does not
   * change from device to device.
   */
  class Resampler {
    constructor(inRate, outRate) {
      this.inRate = inRate;
      this.outRate = outRate;
      this.ratio = inRate / outRate;
      this.passthrough = Math.abs(inRate - outRate) < 1;
      // Two cascaded biquads ~ 4th order: enough stop-band rejection for 3:1.
      const cutoff = Math.min(outRate / 2 - 400, inRate / 2 - 1);
      this.lp1 = Biquad.lowpass(inRate, cutoff, 0.54);
      this.lp2 = Biquad.lowpass(inRate, cutoff, 1.31);
      this.pos = 0;        // fractional read position inside the input stream
      this.prev = 0;       // last sample of the previous block (for interpolation)
      this.primed = false;
    }
    process(input) {
      if (this.passthrough) return input;
      const filtered = new Float64Array(input.length);
      for (let i = 0; i < input.length; i++) {
        filtered[i] = this.lp2.process(this.lp1.process(input[i]));
      }
      if (!this.primed) { this.prev = filtered[0]; this.primed = true; }
      const out = [];
      // pos is measured from `prev` (index -1) into the current block.
      let pos = this.pos;
      while (pos < filtered.length) {
        const i = Math.floor(pos);
        const frac = pos - i;
        const a = i < 0 ? this.prev : filtered[i];
        const b = filtered[i + 1] !== undefined ? filtered[i + 1] : a;
        out.push(a + (b - a) * frac);
        pos += this.ratio;
      }
      this.pos = pos - filtered.length;
      this.prev = filtered[filtered.length - 1];
      return Float32Array.from(out);
    }
  }

  /* ------------------------------------------------------------ pitch (F0) */

  /**
   * Normalized-autocorrelation pitch tracker.
   * Returns { f0, clarity } where clarity in [0,1] doubles as a voicing score.
   */
  function detectPitch(buf, sampleRate, minHz, maxHz) {
    const n = buf.length;
    const minLag = Math.max(2, Math.floor(sampleRate / maxHz));
    const maxLag = Math.min(Math.floor(sampleRate / minHz), Math.floor(n / 2));
    if (maxLag <= minLag) return { f0: 0, clarity: 0 };

    let mean = 0;
    for (let i = 0; i < n; i++) mean += buf[i];
    mean /= n;

    const w = n - maxLag;           // comparison window, constant across lags
    let e0 = 0;
    for (let i = 0; i < w; i++) { const v = buf[i] - mean; e0 += v * v; }
    if (e0 < 1e-9) return { f0: 0, clarity: 0 };

    const nac = new Float64Array(maxLag + 1);
    let peak = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0, e1 = 0;
      for (let i = 0; i < w; i++) {
        const a = buf[i] - mean, b = buf[i + lag] - mean;
        sum += a * b; e1 += b * b;
      }
      const denom = Math.sqrt(e0 * e1);
      const v = denom > 1e-12 ? sum / denom : 0;
      nac[lag] = v;
      if (v > peak) peak = v;
    }
    if (peak <= 0) return { f0: 0, clarity: 0 };

    // Prefer the *earliest* strong peak: picking the global max alone makes
    // the tracker jump an octave down whenever a sub-harmonic is stronger.
    const target = peak * 0.88;
    let bestLag = -1;
    for (let lag = minLag + 1; lag < maxLag; lag++) {
      if (nac[lag] >= target && nac[lag] >= nac[lag - 1] && nac[lag] >= nac[lag + 1]) {
        bestLag = lag; break;
      }
    }
    if (bestLag < 0) return { f0: 0, clarity: 0 };

    // Parabolic interpolation around the peak for sub-sample accuracy.
    const y0 = nac[bestLag - 1], y1 = nac[bestLag], y2 = nac[bestLag + 1];
    const denom = 2 * (2 * y1 - y0 - y2);
    const shift = denom !== 0 ? (y2 - y0) / denom : 0;
    const lag = bestLag + Math.max(-1, Math.min(1, shift));
    return { f0: sampleRate / lag, clarity: y1 };
  }

  /* --------------------------------------------------------- feature stream */

  /**
   * Streams overlapping analysis frames out of an arbitrarily-chunked audio
   * feed. Each frame carries the MFCCs, frame energy and pitch that the
   * diarizer clusters on.
   */
  class FeatureExtractor {
    constructor(opts) {
      opts = opts || {};
      this.sampleRate = opts.sampleRate || 16000;
      this.frameSize = opts.frameSize || nextPow2(Math.round(this.sampleRate * 0.032));
      this.hopSize = opts.hopSize || Math.round(this.frameSize / 2);
      this.pitchWindow = opts.pitchWindow || this.frameSize * 2;
      this.numMel = opts.numMel || 26;
      this.numCeps = opts.numCeps || 12;   // c1..c12; c0 (loudness) is dropped
      this.preEmphasis = opts.preEmphasis !== undefined ? opts.preEmphasis : 0.97;
      this.minPitchHz = opts.minPitchHz || 70;
      this.maxPitchHz = opts.maxPitchHz || 350;

      this.fft = new FFT(this.frameSize);
      this.mel = new MelFilterbank(
        this.sampleRate, this.frameSize, this.numMel,
        opts.lowHz || 80, opts.highHz || 7600
      );
      this.window = hammingWindow(this.frameSize);
      this.logEnergies = new Float64Array(this.numMel);
      this.cepstrum = new Float64Array(this.numCeps + 1);
      this.windowed = new Float64Array(this.frameSize);

      this.reset();
    }

    reset() {
      this.buf = new Float32Array(0);
      this.bufStart = 0;                    // absolute index of buf[0]
      this.nextFrameEnd = this.frameSize;    // absolute index of next frame end
    }

    /** Total seconds of audio consumed so far. */
    get time() { return (this.bufStart + this.buf.length) / this.sampleRate; }

    /**
     * Feed a block of mono samples at this.sampleRate. Calls `onFrame` once
     * per analysis hop with a frame descriptor.
     */
    push(samples, onFrame) {
      if (samples.length) {
        const merged = new Float32Array(this.buf.length + samples.length);
        merged.set(this.buf, 0);
        merged.set(samples, this.buf.length);
        this.buf = merged;
      }
      const absEnd = this.bufStart + this.buf.length;
      while (this.nextFrameEnd <= absEnd) {
        const end = this.nextFrameEnd;
        const start = end - this.frameSize;
        const rel = start - this.bufStart;
        if (rel < 0) { this.nextFrameEnd += this.hopSize; continue; }
        onFrame(this._analyze(rel, end));
        this.nextFrameEnd += this.hopSize;
      }
      // Retain just enough history for the next frame + pitch window.
      const keepFrom = Math.max(
        0, this.nextFrameEnd - this.frameSize - this.pitchWindow - this.hopSize
      );
      const drop = keepFrom - this.bufStart;
      if (drop > 0) {
        this.buf = this.buf.slice(drop);
        this.bufStart += drop;
      }
    }

    _analyze(rel, absEnd) {
      const N = this.frameSize, buf = this.buf, win = this.window, x = this.windowed;

      // RMS on the raw (un-pre-emphasised) frame, so the level meter and the
      // voice-activity detector see true loudness.
      let sumSq = 0;
      for (let i = 0; i < N; i++) { const v = buf[rel + i]; sumSq += v * v; }
      const rms = Math.sqrt(sumSq / N);
      const energyDb = 20 * Math.log10(rms + 1e-10);

      // Pre-emphasis + window. Sample rel-1 is available whenever we kept
      // history; at the very start of the stream fall back to a flat edge.
      const prev0 = rel > 0 ? buf[rel - 1] : buf[rel];
      x[0] = (buf[rel] - this.preEmphasis * prev0) * win[0];
      for (let i = 1; i < N; i++) {
        x[i] = (buf[rel + i] - this.preEmphasis * buf[rel + i - 1]) * win[i];
      }

      const power = this.fft.powerSpectrum(x);
      const melEnergies = this.mel.apply(power);
      for (let i = 0; i < this.numMel; i++) {
        this.logEnergies[i] = Math.log(melEnergies[i] + 1e-10);
      }
      const ceps = dct2(this.logEnergies, this.numCeps + 1, this.cepstrum);
      const mfcc = new Float32Array(this.numCeps);
      for (let i = 0; i < this.numCeps; i++) mfcc[i] = ceps[i + 1];

      // Pitch over a longer window than the spectral frame: a 32 ms frame is
      // too short to hold two periods of a low male voice.
      const pStart = Math.max(this.bufStart, absEnd - this.pitchWindow);
      const pRel = pStart - this.bufStart;
      const pBuf = buf.subarray(pRel, absEnd - this.bufStart);
      let f0 = 0, clarity = 0;
      if (pBuf.length >= 256 && rms > 1e-4) {
        const p = detectPitch(pBuf, this.sampleRate, this.minPitchHz, this.maxPitchHz);
        f0 = p.f0; clarity = p.clarity;
      }

      return {
        time: absEnd / this.sampleRate,   // seconds, end of frame
        mfcc,
        rms,
        energyDb,
        f0,
        clarity,
        pitched: clarity > 0.4 && f0 > 0,
      };
    }
  }

  return {
    nextPow2, FFT, MelFilterbank, Biquad, Resampler, FeatureExtractor,
    dct2, hammingWindow, detectPitch, hzToMel, melToHz,
  };
});
