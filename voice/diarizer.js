/* ============================================================================
 * SafeLift Voice — speaker diarization ("who spoke when")
 *
 * Pipeline, driven one analysis frame at a time:
 *
 *   1. adaptive-noise-floor VAD          -> speech / silence per frame
 *   2. chunking                          -> ~1.6 s runs of voiced frames
 *   3. summarise + embed                 -> 26-D vector describing the voice
 *   4. online agglomerative assignment   -> speaker id, live
 *   5. optional offline refinement       -> re-cluster the whole recording
 *
 * The embedding mixes two independent cues, so two people with a similar
 * timbre are still told apart by pitch and vice versa:
 *   - mean + standard deviation of the MFCCs (vocal-tract shape)
 *   - median + spread of log-F0            (vocal-fold pitch)
 *
 * Channel normalisation. The microphone and room colour every voice the same
 * way, and that shared colour swamps the differences between speakers. We
 * subtract a channel estimate (a cepstral mean) before comparing. Two details
 * matter a great deal, and both were settled by measurement rather than taste:
 *
 *   - The estimate must be FROZEN. A running mean drifts toward whoever is
 *     talking right now, so the same person embeds differently at 0:05 and
 *     2:00. Measured on the synthetic test conversations, a running mean puts
 *     the worst same-speaker pair BELOW the best different-speaker pair
 *     (margin -0.47); freezing it after a short warm-up gives +0.75.
 *   - Subtracting a constant only shifts the MFCC mean; it leaves the standard
 *     deviation and the pitch stats untouched. So we store per-chunk summary
 *     statistics and derive the embedding on demand, which makes re-deriving
 *     every embedding under a better channel estimate essentially free.
 *
 * No dependencies. Browser (window.VoiceDiarizer) or Node (require).
 * ========================================================================== */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.VoiceDiarizer = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const DEFAULTS = {
    // Cosine similarity needed to join an existing speaker. Sits between the
    // worst same-speaker pair (0.78) and the best different-speaker pair
    // (0.40) measured in the test conversations, leaning toward merging:
    // one person wrongly split across three labels is the more annoying
    // failure, and merging is the easier of the two to correct by hand.
    threshold: 0.68,
    maxSpeakers: 6,
    minChunkMs: 600,        // shorter runs of speech carry too little evidence
    maxChunkMs: 1600,       // force a cut so mid-sentence turn changes are caught
    hangoverMs: 260,        // keep VAD open this long after speech drops out
    endSilenceMs: 340,      // silence that closes a chunk
    vadMarginDb: 9,         // dB above the tracked noise floor to call it speech
    absFloorDb: -58,        // never treat anything below this as speech
    calibrationSec: 4,      // speech needed before the channel estimate freezes
  };

  const PALETTE = [
    '#4f46e5', '#059669', '#d97706', '#e11d48',
    '#0891b2', '#7c3aed', '#65a30d', '#ea580c',
  ];

  /* --------------------------------------------------------------- vectors */

  function l2norm(v, from, to) {
    let s = 0;
    for (let i = from; i < to; i++) s += v[i] * v[i];
    s = Math.sqrt(s);
    if (s < 1e-9) return;
    for (let i = from; i < to; i++) v[i] /= s;
  }

  /**
   * Length-normalise a block, but fade it out as it approaches zero:
   *
   *     v / (||v|| + floor)
   *
   * Plain normalisation turns a near-zero block into a full-strength unit
   * vector pointing in whatever direction the noise happened to fall. That
   * matters here because the MFCC block is a residual against the channel
   * estimate, and when only one person is talking the channel estimate IS
   * that person — their residual collapses and its direction becomes random,
   * which used to split a lone speaker into three.
   *
   * FLOOR_SHAPE was chosen by sweeping it against the synthetic conversations
   * and watching both failure modes at once — the worst same-speaker pair
   * (must stay above the threshold) and the best different-speaker pair among
   * the two similar-pitched voices (must stay below it):
   *
   *     floor   worst same-speaker   best different-speaker
   *       2.2         0.470                  0.119
   *       4           0.710                  0.314
   *       5           0.780                  0.396     <- widest usable gap
   *       8           0.887                  0.569
   *      14           0.953                  0.749     (voices start merging)
   *
   * Blocks well above the floor are still ~unit length, so this costs nothing
   * in the ordinary multi-speaker case.
   */
  function softNorm(v, from, to, floor) {
    let s = 0;
    for (let i = from; i < to; i++) s += v[i] * v[i];
    s = Math.sqrt(s);
    const scale = s > 1e-9 ? 1 / (s + floor) : 0;
    for (let i = from; i < to; i++) v[i] *= scale;
    return s;
  }

  // Floors are in the natural units of each block (see softNorm).
  const FLOOR_SHAPE = 5.0;    // cepstral units; residual against the channel
  const FLOOR_DYN = 0.5;      // cepstral units; per-frame MFCC spread
  const FLOOR_PITCH = 0.35;   // block is pre-scaled to roughly unit range

  function cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    const d = Math.sqrt(na) * Math.sqrt(nb);
    return d > 1e-9 ? dot / d : 0;
  }

  function median(values) {
    if (!values.length) return 0;
    const s = Float64Array.from(values).sort();
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /**
   * Condense a run of frames into the statistics an embedding is built from.
   * Deliberately independent of the channel estimate, so the same summary can
   * be re-embedded later when a better estimate is available.
   */
  function summarize(frames) {
    const D = frames[0].mfcc.length;
    const mean = new Float64Array(D);
    const sq = new Float64Array(D);
    for (const f of frames) {
      for (let i = 0; i < D; i++) { const v = f.mfcc[i]; mean[i] += v; sq[i] += v * v; }
    }
    const n = frames.length;
    const std = new Float64Array(D);
    for (let i = 0; i < D; i++) {
      mean[i] /= n;
      std[i] = Math.sqrt(Math.max(0, sq[i] / n - mean[i] * mean[i]));
    }
    const logF0 = [];
    for (const f of frames) if (f.pitched) logF0.push(Math.log(f.f0));
    const medF0 = logF0.length ? median(logF0) : 0;
    return {
      mfccMean: Array.from(mean),
      mfccStd: Array.from(std),
      medLogF0: medF0,
      spreadLogF0: logF0.length ? median(logF0.map((v) => Math.abs(v - medF0))) : 0,
      voiced: logF0.length,
      frames: n,
    };
  }

  /**
   * Turn summary statistics into the comparable speaker vector.
   * Each cue block is length-normalised on its own and then weighted, so a
   * loud speaker cannot dominate the distance through MFCC magnitude alone
   * and pitch keeps a guaranteed share of the vote.
   */
  function embedStats(stats, cmn) {
    const D = stats.mfccMean.length;
    const vec = new Float64Array(D * 2 + 2);
    for (let i = 0; i < D; i++) vec[i] = stats.mfccMean[i] - (cmn ? cmn[i] : 0);
    for (let i = 0; i < D; i++) vec[D + i] = stats.mfccStd[i];
    // log(70 Hz) = 4.25, log(350 Hz) = 5.86 -> centre 5.05, ~unit after /0.4.
    const hasPitch = stats.voiced > 0;
    vec[D * 2] = hasPitch ? (stats.medLogF0 - 5.05) / 0.4 : 0;
    vec[D * 2 + 1] = hasPitch ? stats.spreadLogF0 / 0.15 : 0;

    softNorm(vec, 0, D, FLOOR_SHAPE);                 // vocal-tract shape
    softNorm(vec, D, D * 2, FLOOR_DYN);               // spectral dynamics
    softNorm(vec, D * 2, D * 2 + 2, FLOOR_PITCH);     // pitch

    const W_SHAPE = 1.0, W_DYN = 0.45, W_PITCH = 0.9;
    for (let i = 0; i < D; i++) vec[i] *= W_SHAPE;
    for (let i = D; i < D * 2; i++) vec[i] *= W_DYN;
    for (let i = D * 2; i < D * 2 + 2; i++) vec[i] *= hasPitch ? W_PITCH : 0;

    l2norm(vec, 0, vec.length);
    return vec;
  }

  const embed = (frames, cmn) => embedStats(summarize(frames), cmn);

  /* -------------------------------------------------- hierarchical refine */

  /**
   * Average-linkage agglomerative clustering on cosine similarity. Used for
   * the offline pass, where every chunk can be compared against every other
   * one instead of only against the centroids known at the time.
   */
  function agglomerate(embeddings, threshold, maxClusters) {
    const n = embeddings.length;
    if (!n) return [];
    let clusters = embeddings.map((_, i) => [i]);
    const sim = [];
    for (let i = 0; i < n; i++) {
      sim.push(new Float64Array(n));
      for (let j = 0; j < i; j++) {
        const s = cosine(embeddings[i], embeddings[j]);
        sim[i][j] = s; sim[j][i] = s;
      }
      sim[i][i] = 1;
    }
    const linkage = (a, b) => {
      let s = 0;
      for (const i of a) for (const j of b) s += sim[i][j];
      return s / (a.length * b.length);
    };
    while (clusters.length > 1) {
      let best = -2, bi = -1, bj = -1;
      for (let i = 0; i < clusters.length; i++) {
        for (let j = i + 1; j < clusters.length; j++) {
          const s = linkage(clusters[i], clusters[j]);
          if (s > best) { best = s; bi = i; bj = j; }
        }
      }
      if (clusters.length <= maxClusters && best < threshold) break;
      clusters[bi] = clusters[bi].concat(clusters[bj]);
      clusters.splice(bj, 1);
    }
    // Label clusters by first appearance so speaker numbering is stable.
    clusters.sort((a, b) => Math.min(...a) - Math.min(...b));
    const labels = new Array(n);
    clusters.forEach((c, idx) => c.forEach((i) => { labels[i] = idx; }));
    return labels;
  }

  /* ------------------------------------------------------------- diarizer */

  class Diarizer {
    constructor(opts) {
      this.opts = Object.assign({}, DEFAULTS, opts || {});
      this.listeners = {};
      this.profiles = [];        // enrolled voices: { name, color, stats }
      this.frameHopSec = 0.016;
      this._resetChannel();
      this.reset();
    }

    on(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn); return this; }
    off(event, fn) {
      this.listeners[event] = (this.listeners[event] || []).filter((f) => f !== fn);
      return this;
    }
    _emit(event, payload) { (this.listeners[event] || []).slice().forEach((fn) => fn(payload)); }

    /** Forget the channel estimate — call when the microphone or room changes. */
    _resetChannel() {
      this.channelSum = null;
      this.channelCount = 0;
      this.cmn = null;
    }

    /** Clear the current recording. The channel estimate and enrolled voices survive. */
    reset() {
      this.speakers = [];
      this.chunks = [];
      this.nextSpeakerId = 1;
      this.autoLabelCount = 0;
      this.noiseFloorDb = null;
      this.inSpeech = false;
      this.lastSpeechTime = 0;
      this.silenceStart = null;
      this.current = [];
      this.currentStart = null;
      if (this.cmn) this._seedEnrolled();
    }

    setOptions(patch) { Object.assign(this.opts, patch); }

    get calibrated() { return this.cmn !== null; }

    /** Progress of the warm-up that precedes a frozen channel estimate, 0..1. */
    get calibrationProgress() {
      if (this.cmn) return 1;
      return Math.min(1, (this.channelCount * this.frameHopSec) / this.opts.calibrationSec);
    }

    /* ------------------------------------------------------- speaker table */

    _addSpeaker(label, embedding, locked, color) {
      const s = {
        id: this.nextSpeakerId++,
        label: label || `Speaker ${++this.autoLabelCount}`,
        color: color || PALETTE[(this.speakers.length) % PALETTE.length],
        centroid: Float64Array.from(embedding),
        count: locked ? 8 : 1,     // enrolled centroids start out "heavy"
        locked: !!locked,
        totalSec: 0,
      };
      this.speakers.push(s);
      return s;
    }

    getSpeaker(id) { return this.speakers.find((s) => s.id === id) || null; }

    renameSpeaker(id, label) {
      const s = this.getSpeaker(id);
      if (!s) return false;
      s.label = label;
      // Keep the stored profile in step so the name survives into later takes.
      if (s.locked) {
        const p = this.profiles.find((x) => x.color === s.color);
        if (p) p.name = label;
      }
      this._emit('speakerschanged', this.speakers);
      return true;
    }

    /** Fold `fromId` into `toId` — the fix when one voice was split in two. */
    mergeSpeakers(fromId, toId) {
      const from = this.getSpeaker(fromId), to = this.getSpeaker(toId);
      if (!from || !to || from === to) return false;
      const total = from.count + to.count;
      for (let i = 0; i < to.centroid.length; i++) {
        to.centroid[i] = (to.centroid[i] * to.count + from.centroid[i] * from.count) / total;
      }
      to.count = total;
      to.totalSec += from.totalSec;
      this.speakers = this.speakers.filter((s) => s.id !== fromId);
      for (const c of this.chunks) if (c.speakerId === fromId) c.speakerId = toId;
      this._emit('speakerschanged', this.speakers);
      this._emit('relabel', this.chunks);
      return true;
    }

    /** Move a single chunk to another speaker (manual correction from the UI). */
    reassignChunk(index, speakerId) {
      const c = this.chunks[index];
      const s = this.getSpeaker(speakerId);
      if (!c || !s) return false;
      c.speakerId = speakerId;
      c.confidence = cosine(c.embedding, s.centroid);
      c.manual = true;
      this._emit('relabel', this.chunks);
      return true;
    }

    /* -------------------------------------------------------------- frames */

    /** Feed one analysis frame from VoiceDSP.FeatureExtractor. */
    pushFrame(frame) {
      const o = this.opts;
      const db = frame.energyDb;

      // Adaptive noise floor: falls quickly toward quiet, creeps up slowly, so
      // it tracks room tone without being dragged upward by speech.
      if (this.noiseFloorDb === null) this.noiseFloorDb = db;
      else if (db < this.noiseFloorDb) this.noiseFloorDb += 0.3 * (db - this.noiseFloorDb);
      else this.noiseFloorDb += 0.0015 * (db - this.noiseFloorDb);
      this.noiseFloorDb = Math.max(-90, Math.min(-20, this.noiseFloorDb));

      const isSpeech = db > this.noiseFloorDb + o.vadMarginDb && db > o.absFloorDb;
      const t = frame.time;

      if (isSpeech) {
        this.lastSpeechTime = t;
        if (!this.inSpeech) {
          this.inSpeech = true;
          this._emit('speechstart', t);
        }
        this.silenceStart = null;
      } else if (this.inSpeech) {
        if (this.silenceStart === null) this.silenceStart = t;
        if ((t - this.silenceStart) * 1000 > o.hangoverMs) {
          this.inSpeech = false;
          this._emit('speechend', this.lastSpeechTime);
        }
      }

      if (isSpeech) {
        if (!this.channelSum) this.channelSum = new Float64Array(frame.mfcc.length);
        for (let i = 0; i < this.channelSum.length; i++) this.channelSum[i] += frame.mfcc[i];
        this.channelCount++;
        if (!this.current.length) this.currentStart = t;
        this.current.push(frame);
      }

      const curMs = this.current.length * this.frameHopSec * 1000;
      const silentMs = this.silenceStart !== null ? (t - this.silenceStart) * 1000 : 0;

      if (curMs >= o.maxChunkMs) this._closeChunk(t);
      else if (!isSpeech && this.current.length && silentMs >= o.endSilenceMs) {
        this._closeChunk(this.lastSpeechTime);
      }

      if (!this.cmn && this.channelCount * this.frameHopSec >= o.calibrationSec) {
        this._freezeChannel();
      }

      this._emit('frame', frame);
      return frame;
    }

    /** Flush any buffered speech (call when the recording stops). */
    flush(now) {
      if (this.current.length) this._closeChunk(now !== undefined ? now : this.lastSpeechTime);
      if (!this.cmn && this.channelCount > 0) this._freezeChannel();
    }

    /** The channel mean over every speech frame seen so far. */
    _channelMean() {
      if (!this.channelSum || !this.channelCount) return null;
      const m = new Float64Array(this.channelSum.length);
      for (let i = 0; i < m.length; i++) m[i] = this.channelSum[i] / this.channelCount;
      return m;
    }

    /**
     * Lock in the channel estimate, then re-derive everything that was
     * embedded without one. Speaker ids are rebuilt here, so listeners get a
     * 'relabel' and repaint.
     */
    _freezeChannel() {
      this.cmn = this._channelMean();
      if (!this.cmn) return;
      const previous = this.chunks;
      this.speakers = [];
      this.autoLabelCount = 0;
      this._seedEnrolled();
      this.chunks = [];
      for (const c of previous) {
        c.embedding = embedStats(c.stats, this.cmn);
        const { speaker, confidence } = this._assign(c.embedding);
        c.speakerId = speaker.id;
        c.confidence = confidence;
        c.index = this.chunks.length;
        speaker.totalSec += Math.max(0, c.end - c.start);
        this.chunks.push(c);
      }
      this._emit('calibrated', { chunks: this.chunks, speakers: this.speakers });
      this._emit('speakerschanged', this.speakers);
      if (previous.length) this._emit('relabel', this.chunks);
    }

    /** Enrolled voices become locked speakers, present before anyone talks. */
    _seedEnrolled() {
      for (const p of this.profiles) {
        this._addSpeaker(p.name, embedStats(p.stats, this.cmn), true, p.color);
      }
    }

    _closeChunk(endTime) {
      const frames = this.current;
      this.current = [];
      const durMs = frames.length * this.frameHopSec * 1000;
      if (durMs < this.opts.minChunkMs) return null;   // too little evidence

      const stats = summarize(frames);
      const embedding = embedStats(stats, this.cmn);
      const { speaker, confidence } = this._assign(embedding);
      const chunk = {
        index: this.chunks.length,
        start: this.currentStart,
        end: endTime,
        speakerId: speaker.id,
        confidence,
        provisional: !this.cmn,
        stats,
        embedding,
      };
      speaker.totalSec += Math.max(0, chunk.end - chunk.start);
      this.chunks.push(chunk);
      this._emit('chunk', chunk);
      return chunk;
    }

    _assign(embedding) {
      let best = -2, match = null;
      for (const s of this.speakers) {
        const sim = cosine(embedding, s.centroid);
        if (sim > best) { best = sim; match = s; }
      }
      const canGrow = this.speakers.length < this.opts.maxSpeakers;
      if (!match || (best < this.opts.threshold && canGrow)) {
        const created = this._addSpeaker(null, embedding, false);
        this._emit('speakerschanged', this.speakers);
        return { speaker: created, confidence: 1 };
      }
      // Running mean, floored so a centroid can still track drift (someone
      // moving closer to the microphone) after many chunks.
      const w = match.locked ? 0.04 : Math.max(0.12, 1 / (match.count + 1));
      for (let i = 0; i < match.centroid.length; i++) {
        match.centroid[i] += w * (embedding[i] - match.centroid[i]);
      }
      match.count++;
      return { speaker: match, confidence: best };
    }

    /* --------------------------------------------------------- enrollment */

    /**
     * Register a known voice from a sample recording. Statistics are stored
     * rather than a finished vector, so the profile is re-embedded against
     * whatever channel estimate is current when it is used.
     * Returns the profile, or null if the sample held too little speech.
     */
    enrollFromFrames(name, frames, color) {
      const floor = (this.noiseFloorDb === null ? -60 : this.noiseFloorDb) + this.opts.vadMarginDb;
      const voiced = frames.filter((f) => f.energyDb > floor);
      const usable = voiced.length * this.frameHopSec >= 1.0 ? voiced : frames;
      if (usable.length * this.frameHopSec < 1.0) return null;

      const stats = summarize(usable);
      const at = this.profiles.findIndex((p) => p.name === name);
      const profile = {
        name,
        color: color || (at >= 0 ? this.profiles[at].color : PALETTE[this.profiles.length % PALETTE.length]),
        stats,
      };
      if (at >= 0) this.profiles[at] = profile; else this.profiles.push(profile);

      // Enrollment speech is real speech: let it inform the channel estimate.
      if (!this.cmn) {
        if (!this.channelSum) this.channelSum = new Float64Array(usable[0].mfcc.length);
        for (const f of usable) {
          for (let i = 0; i < this.channelSum.length; i++) this.channelSum[i] += f.mfcc[i];
          this.channelCount++;
        }
      }

      const existing = this.speakers.find((s) => s.locked && s.label === name);
      if (existing) existing.centroid = embedStats(stats, this.cmn);
      else if (this.cmn) this._addSpeaker(name, embedStats(stats, this.cmn), true, profile.color);
      this._emit('speakerschanged', this.speakers);
      return profile;
    }

    /** Restore profiles saved from an earlier session. */
    loadProfiles(profiles) {
      this.profiles = (profiles || []).filter((p) => p && p.stats);
      if (this.cmn) {
        for (const p of this.profiles) {
          if (!this.speakers.some((s) => s.locked && s.label === p.name)) {
            this._addSpeaker(p.name, embedStats(p.stats, this.cmn), true, p.color);
          }
        }
      }
      this._emit('speakerschanged', this.speakers);
    }

    removeProfile(name) {
      this.profiles = this.profiles.filter((p) => p.name !== name);
    }

    /* ------------------------------------------------------------- refine */

    /**
     * Re-cluster every chunk of the finished recording. The live pass only
     * ever sees the past, so an early chunk can land on the wrong speaker;
     * this second look fixes those with hindsight, using a channel estimate
     * built from the whole recording.
     */
    refine() {
      if (this.chunks.length < 2) return this.chunks;
      const cmn = this._channelMean() || this.cmn;
      if (cmn) {
        this.cmn = cmn;
        for (const c of this.chunks) c.embedding = embedStats(c.stats, cmn);
      }

      const labels = agglomerate(
        this.chunks.map((c) => c.embedding), this.opts.threshold, this.opts.maxSpeakers
      );
      const clusterCount = Math.max(...labels) + 1;

      const centroids = [];
      for (let k = 0; k < clusterCount; k++) {
        const members = this.chunks.filter((_, i) => labels[i] === k);
        const c = new Float64Array(members[0].embedding.length);
        for (const m of members) {
          for (let i = 0; i < c.length; i++) c[i] += m.embedding[i] / members.length;
        }
        centroids.push(c);
      }

      const enrolled = this.speakers.filter((s) => s.locked);
      const oldById = new Map(this.speakers.map((s) => [s.id, s]));
      const rebuilt = [];
      const usedNames = new Set();

      for (let k = 0; k < clusterCount; k++) {
        let label = null, color = null, locked = false;

        // Keep an enrolled identity if this cluster really matches it.
        let bestSim = -2, bestEnrolled = null;
        for (const e of enrolled) {
          if (usedNames.has(e.label)) continue;
          const sim = cosine(centroids[k], e.centroid);
          if (sim > bestSim) { bestSim = sim; bestEnrolled = e; }
        }
        if (bestEnrolled && bestSim >= this.opts.threshold) {
          label = bestEnrolled.label; color = bestEnrolled.color; locked = true;
          usedNames.add(label);
        } else {
          // Otherwise inherit whatever the user named the speaker that
          // dominated this cluster before refining.
          const votes = new Map();
          this.chunks.forEach((c, i) => {
            if (labels[i] !== k) return;
            votes.set(c.speakerId, (votes.get(c.speakerId) || 0) + 1);
          });
          let topId = null, topN = 0;
          votes.forEach((n, id) => { if (n > topN) { topN = n; topId = id; } });
          const prev = oldById.get(topId);
          if (prev && !usedNames.has(prev.label)) {
            label = prev.label; color = prev.color; usedNames.add(prev.label);
          }
        }

        rebuilt.push({
          id: k + 1,
          label: label || `Speaker ${k + 1}`,
          color: color || PALETTE[k % PALETTE.length],
          centroid: centroids[k],
          count: labels.filter((l) => l === k).length,
          locked,
          totalSec: 0,
        });
      }

      this.chunks.forEach((c, i) => {
        c.speakerId = rebuilt[labels[i]].id;
        c.confidence = cosine(c.embedding, centroids[labels[i]]);
        c.provisional = false;
        rebuilt[labels[i]].totalSec += Math.max(0, c.end - c.start);
      });
      this.speakers = rebuilt;
      this.nextSpeakerId = clusterCount + 1;
      this.autoLabelCount = clusterCount;
      this._emit('speakerschanged', this.speakers);
      this._emit('relabel', this.chunks);
      return this.chunks;
    }

    /* -------------------------------------------------------------- query */

    /**
     * Which speaker held the floor between `start` and `end`?
     * Returns { speakerId, share, mixed } — `mixed` flags a window two people
     * talked across, which is where a label is most likely to be wrong.
     */
    dominantSpeaker(start, end) {
      const overlap = new Map();
      let total = 0;
      for (const c of this.chunks) {
        const o = Math.min(c.end, end) - Math.max(c.start, start);
        if (o <= 0) continue;
        overlap.set(c.speakerId, (overlap.get(c.speakerId) || 0) + o);
        total += o;
      }
      if (!total) return null;
      let topId = null, topO = 0;
      overlap.forEach((o, id) => { if (o > topO) { topO = o; topId = id; } });
      return { speakerId: topId, share: topO / total, mixed: overlap.size > 1 && topO / total < 0.75 };
    }

    /** Merge adjacent same-speaker chunks into display segments. */
    turns() {
      const out = [];
      for (const c of this.chunks) {
        const last = out[out.length - 1];
        if (last && last.speakerId === c.speakerId && c.start - last.end < 1.2) {
          last.end = c.end;
          last.chunks.push(c.index);
        } else {
          out.push({ speakerId: c.speakerId, start: c.start, end: c.end, chunks: [c.index] });
        }
      }
      return out;
    }
  }

  return { Diarizer, summarize, embed, embedStats, cosine, agglomerate, PALETTE, DEFAULTS };
});
