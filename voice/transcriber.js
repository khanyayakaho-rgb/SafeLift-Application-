/* ============================================================================
 * SafeLift Voice — live transcription (Web Speech API)
 *
 * The browser's speech recogniser is a stream of revisions, not a stream of
 * sentences: results arrive as interim guesses that keep changing until one is
 * marked final. It also stops on its own — after a pause, after ~60 seconds,
 * or on a transient network blip — so a recogniser that is supposed to run for
 * an hour has to be restarted continually without losing or duplicating text.
 * That bookkeeping is what this wrapper exists for.
 *
 * Recognition is only available in Chromium-based browsers today. Everything
 * else in the app (recording, speaker separation) works without it.
 * ========================================================================== */
(function (root) {
  'use strict';

  const SpeechRecognition = root.SpeechRecognition || root.webkitSpeechRecognition;

  class Transcriber {
    constructor(opts) {
      this.opts = Object.assign({ lang: 'en-US', maxRestartDelay: 4000 }, opts || {});
      this.listeners = {};
      this.recognition = null;
      this.wantRunning = false;
      this.epoch = 0;             // bumped on every restart; result indices reset
      this.seen = new Map();      // "epoch:index" -> { startedAt }
      this.restartDelay = 200;
      this.restartTimer = null;
      this.running = false;
    }

    static get supported() { return !!SpeechRecognition; }

    on(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn); return this; }
    _emit(event, payload) { (this.listeners[event] || []).slice().forEach((fn) => fn(payload)); }

    setLanguage(lang) {
      this.opts.lang = lang;
      if (this.recognition) this.recognition.lang = lang;
    }

    start() {
      if (!SpeechRecognition) {
        this._emit('error', { fatal: true, code: 'unsupported', message: 'Live transcription needs a Chromium-based browser (Chrome, Edge, Brave, Opera).' });
        return false;
      }
      this.wantRunning = true;
      this.restartDelay = 200;
      this._spinUp();
      return true;
    }

    stop() {
      this.wantRunning = false;
      clearTimeout(this.restartTimer);
      if (this.recognition) {
        try { this.recognition.stop(); } catch (err) { /* already stopping */ }
      }
    }

    _spinUp() {
      if (!this.wantRunning || this.running) return;
      const rec = new SpeechRecognition();
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.lang = this.opts.lang;
      this.epoch++;
      const epoch = this.epoch;

      rec.onstart = () => {
        this.running = true;
        this.restartDelay = 200;   // a clean start clears any backoff
        this._emit('state', 'listening');
      };

      rec.onresult = (event) => {
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i];
          const key = epoch + ':' + i;
          if (!this.seen.has(key)) {
            const entry = { startedAt: Date.now() };
            this.seen.set(key, entry);
            this._emit('utterancestart', { key, startedAt: entry.startedAt });
          }
          const entry = this.seen.get(key);
          const alt = result[0];
          const text = (alt && alt.transcript ? alt.transcript : '').trim();
          if (result.isFinal) {
            if (text) {
              this._emit('final', {
                key, text,
                confidence: alt.confidence,
                startedAt: entry.startedAt,
                endedAt: Date.now(),
              });
            }
            this.seen.delete(key);
          } else {
            this._emit('partial', { key, text, startedAt: entry.startedAt });
          }
        }
      };

      rec.onerror = (event) => {
        const code = event.error;
        // 'no-speech' and 'aborted' are routine: the recogniser gives up during
        // a quiet stretch and we simply start it again.
        if (code === 'no-speech' || code === 'aborted') return;
        const fatal = code === 'not-allowed' || code === 'service-not-allowed';
        if (fatal) this.wantRunning = false;
        this._emit('error', {
          fatal, code,
          message: {
            'not-allowed': 'Microphone access was blocked, so live transcription cannot run.',
            'service-not-allowed': 'The browser refused the speech service.',
            'audio-capture': 'No microphone was available for transcription.',
            'network': 'The speech service is unreachable — transcription needs an internet connection.',
          }[code] || ('Transcription error: ' + code),
        });
      };

      rec.onend = () => {
        this.running = false;
        this._emit('state', this.wantRunning ? 'restarting' : 'stopped');
        if (!this.wantRunning) return;
        // Back off gradually: a recogniser that dies instantly on every retry
        // would otherwise spin as fast as the event loop allows.
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this._spinUp(), this.restartDelay);
        this.restartDelay = Math.min(this.restartDelay * 2, this.opts.maxRestartDelay);
      };

      this.recognition = rec;
      try {
        rec.start();
      } catch (err) {
        // start() throws if the previous instance has not fully released yet.
        this.running = false;
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => this._spinUp(), this.restartDelay);
      }
    }
  }

  /** Languages the recogniser handles well, kept short and practical. */
  const LANGUAGES = [
    { code: 'en-US', label: 'English (US)' },
    { code: 'en-GB', label: 'English (UK)' },
    { code: 'en-ZA', label: 'English (South Africa)' },
    { code: 'en-AU', label: 'English (Australia)' },
    { code: 'en-IN', label: 'English (India)' },
    { code: 'af-ZA', label: 'Afrikaans' },
    { code: 'zu-ZA', label: 'isiZulu' },
    { code: 'es-ES', label: 'Spanish' },
    { code: 'fr-FR', label: 'French' },
    { code: 'de-DE', label: 'German' },
    { code: 'pt-BR', label: 'Portuguese (Brazil)' },
    { code: 'nl-NL', label: 'Dutch' },
    { code: 'it-IT', label: 'Italian' },
    { code: 'hi-IN', label: 'Hindi' },
    { code: 'ar-SA', label: 'Arabic' },
    { code: 'zh-CN', label: 'Chinese (Mandarin)' },
    { code: 'ja-JP', label: 'Japanese' },
  ];

  root.VoiceTranscriber = { Transcriber, LANGUAGES, supported: !!SpeechRecognition };
})(typeof self !== 'undefined' ? self : globalThis);
