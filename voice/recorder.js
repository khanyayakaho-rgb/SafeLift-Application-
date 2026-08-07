/* ============================================================================
 * SafeLift Voice — microphone capture
 *
 * One microphone stream feeds two consumers:
 *   - MediaRecorder, which produces the compressed file we save and replay;
 *   - an AudioWorklet tap, which hands raw PCM to the feature pipeline.
 *
 * Everything downstream expects 16 kHz mono, so the tap resamples once here
 * and the rest of the app never has to care what the hardware runs at.
 * ========================================================================== */
(function (root) {
  'use strict';

  const TARGET_RATE = 16000;

  // Buffered inside the worklet so we post ~47 messages/s instead of ~375.
  const WORKLET_SRC = `
    class MicTap extends AudioWorkletProcessor {
      constructor() {
        super();
        this.buffer = new Float32Array(1024);
        this.filled = 0;
      }
      process(inputs) {
        const channel = inputs[0] && inputs[0][0];
        if (channel) {
          for (let i = 0; i < channel.length; i++) {
            this.buffer[this.filled++] = channel[i];
            if (this.filled === this.buffer.length) {
              this.port.postMessage(this.buffer.slice(0));
              this.filled = 0;
            }
          }
        }
        return true;
      }
    }
    registerProcessor('mic-tap', MicTap);
  `;

  function pickMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
      'audio/webm;codecs=opus', 'audio/webm',
      'audio/ogg;codecs=opus', 'audio/mp4', 'audio/mpeg',
    ];
    for (const type of candidates) {
      if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(type)) return type;
    }
    return '';
  }

  class Recorder {
    constructor(opts) {
      this.opts = Object.assign({
        echoCancellation: true,
        noiseSuppression: false,   // it reshapes the spectrum the diarizer reads
        autoGainControl: false,    // keeps relative loudness honest for the VAD
        saveAudio: true,
      }, opts || {});
      this.listeners = {};
      this.state = 'idle';         // idle | recording | paused
      this.samplesSeen = 0;
      this.stream = null;
      this.context = null;
      this.chunks = [];
    }

    on(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn); return this; }
    _emit(event, payload) { (this.listeners[event] || []).slice().forEach((fn) => fn(payload)); }

    static get supported() {
      return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    /** Seconds of audio actually captured (paused time excluded). */
    get elapsed() { return this.samplesSeen / TARGET_RATE; }

    async start() {
      if (this.state !== 'idle') return;
      this.chunks = [];
      this.samplesSeen = 0;

      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: this.opts.echoCancellation,
          noiseSuppression: this.opts.noiseSuppression,
          autoGainControl: this.opts.autoGainControl,
        },
      });

      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.context = new Ctx();
      if (this.context.state === 'suspended') await this.context.resume();

      this.sampleRate = this.context.sampleRate;
      this.resampler = new window.VoiceDSP.Resampler(this.sampleRate, TARGET_RATE);
      this.source = this.context.createMediaStreamSource(this.stream);
      await this._attachTap();

      if (this.opts.saveAudio && typeof MediaRecorder !== 'undefined') {
        this.mimeType = pickMimeType();
        try {
          this.mediaRecorder = new MediaRecorder(
            this.stream, this.mimeType ? { mimeType: this.mimeType } : undefined
          );
          this.mediaRecorder.ondataavailable = (e) => {
            if (e.data && e.data.size) this.chunks.push(e.data);
          };
          this.mediaRecorder.start(1000);
        } catch (err) {
          this.mediaRecorder = null;
          this._emit('warning', 'This browser could not save the audio file: ' + err.message);
        }
      }

      this.state = 'recording';
      this._emit('state', this.state);
    }

    /** Wire the PCM tap, preferring an AudioWorklet and falling back if absent. */
    async _attachTap() {
      const handle = (samples) => {
        if (this.state === 'paused') return;
        let level = 0;
        for (let i = 0; i < samples.length; i++) level = Math.max(level, Math.abs(samples[i]));
        this._emit('level', level);
        const down = this.resampler.process(samples);
        if (down.length) {
          this.samplesSeen += down.length;
          this._emit('audio', down);
        }
      };

      let attached = false;
      if (this.context.audioWorklet) {
        try {
          const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
          await this.context.audioWorklet.addModule(url);
          URL.revokeObjectURL(url);
          this.tap = new AudioWorkletNode(this.context, 'mic-tap', {
            numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
          });
          this.tap.port.onmessage = (e) => handle(e.data);
          attached = true;
        } catch (err) {
          attached = false;
        }
      }
      if (!attached) {
        // ScriptProcessorNode is deprecated but remains the only tap available
        // in some browsers, so keep it as the fallback rather than failing.
        this.tap = this.context.createScriptProcessor(4096, 1, 1);
        this.tap.onaudioprocess = (e) => handle(new Float32Array(e.inputBuffer.getChannelData(0)));
      }

      // A muted sink keeps the graph pulling without anything reaching the
      // speakers — which would otherwise feed straight back into the mic.
      this.sink = this.context.createGain();
      this.sink.gain.value = 0;
      this.source.connect(this.tap);
      this.tap.connect(this.sink);
      this.sink.connect(this.context.destination);
    }

    pause() {
      if (this.state !== 'recording') return;
      this.state = 'paused';
      if (this.mediaRecorder && this.mediaRecorder.state === 'recording') this.mediaRecorder.pause();
      this._emit('state', this.state);
    }

    resume() {
      if (this.state !== 'paused') return;
      this.state = 'recording';
      if (this.mediaRecorder && this.mediaRecorder.state === 'paused') this.mediaRecorder.resume();
      this._emit('state', this.state);
    }

    /** Stop everything and hand back the recorded audio. */
    async stop() {
      if (this.state === 'idle') return null;
      const durationSec = this.elapsed;

      const blob = await new Promise((resolve) => {
        if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') return resolve(null);
        this.mediaRecorder.onstop = () => {
          resolve(this.chunks.length
            ? new Blob(this.chunks, { type: this.mimeType || 'audio/webm' })
            : null);
        };
        try { this.mediaRecorder.stop(); } catch (err) { resolve(null); }
      });

      this._teardown();
      this.state = 'idle';
      this._emit('state', this.state);
      return { blob, mimeType: this.mimeType || 'audio/webm', durationSec };
    }

    _teardown() {
      if (this.tap) {
        try { this.tap.disconnect(); } catch (err) { /* already detached */ }
        if (this.tap.port) this.tap.port.onmessage = null;
        this.tap.onaudioprocess = null;
      }
      if (this.source) { try { this.source.disconnect(); } catch (err) { /* noop */ } }
      if (this.sink) { try { this.sink.disconnect(); } catch (err) { /* noop */ } }
      if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
      if (this.context && this.context.state !== 'closed') this.context.close();
      this.stream = null; this.context = null; this.tap = null;
      this.source = null; this.sink = null; this.mediaRecorder = null;
    }
  }

  root.VoiceRecorder = { Recorder, TARGET_RATE, pickMimeType };
})(typeof self !== 'undefined' ? self : globalThis);
