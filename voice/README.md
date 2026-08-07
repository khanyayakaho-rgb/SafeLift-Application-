# SafeLift Voice

Records a conversation, transcribes it live, and tells the speakers apart —
labelling each line with the voice it came from.

Everything runs in the browser. There is no build step, no server, no
dependencies: open `index.html` from any static host and it works.

```
voice/
  index.html      app shell
  style.css       styling (shares SafeLift's design tokens)
  dsp.js          FFT, mel filterbank, MFCC, pitch, resampling
  diarizer.js     voice-activity detection, speaker embeddings, clustering
  recorder.js     microphone capture, resampling, MediaRecorder
  transcriber.js  Web Speech API wrapper with restart handling
  store.js        IndexedDB: recordings, transcripts, voice profiles
  app.js          UI and orchestration
  test/           test suite (see "Tests")
```

## Running it

Microphones need a secure origin, so serve the folder over HTTPS or from
localhost — opening the file directly with `file://` will not get mic access.

```bash
npx http-server voice -p 8080     # then open http://localhost:8080
```

Install it as an app from the browser's install prompt if you want it offline;
a service worker caches the shell.

## What it does

**Records** to a compressed file you can play back, download or delete. Audio,
transcripts and voice profiles are stored on the device in IndexedDB.

**Transcribes live** through the browser's speech recogniser. Text appears as
you speak, and the recogniser is restarted automatically when it stops on its
own — which it does constantly, after pauses and roughly every minute.

**Separates speakers** entirely in the page, with no model download and no
network call. Each turn is tagged, colour-coded, counted for talk time, and
drawn on a timeline you can click to seek.

**Learns voices you name.** Enroll someone from an 8-second sample and their
turns are labelled with their name in later recordings instead of "Speaker 1".

**Corrects itself.** Rename a speaker, merge two labels that are the same
person, or reassign an individual turn. Edits to a saved recording are written
back to storage.

**Exports** as `.txt`, `.srt` or `.json`, with speaker labels and timestamps.

## How speaker separation works

Every 16 ms the audio is turned into a short description of the voice, and
runs of speech are clustered by how similar those descriptions are.

1. **Resample.** The hardware runs at 44.1 or 48 kHz; everything is resampled
   to 16 kHz through an anti-aliasing filter so behaviour does not change from
   device to device.
2. **Features.** Per 32 ms frame: 12 MFCCs (which describe the shape of the
   vocal tract) plus a fundamental frequency from normalised autocorrelation
   (which describes the vocal folds). Pitch is measured over a longer window,
   because 32 ms is too short to hold two periods of a low voice.
3. **Voice activity.** An adaptive noise floor separates speech from room
   tone. It falls quickly toward quiet and creeps up slowly, so it tracks the
   room without being dragged upward by whoever is talking.
4. **Chunking.** Voiced frames accumulate into chunks of up to 1.6 s, closed
   early by a pause. The cap matters: it means a speaker change part-way
   through a sentence is still caught.
5. **Embedding.** Each chunk becomes a 26-number vector — the mean and spread
   of its MFCCs, and the median and spread of its log pitch. The three cue
   groups are normalised separately and then weighted, so a loud speaker
   cannot dominate through sheer magnitude and pitch always gets a say.
6. **Clustering.** Live, each chunk joins the nearest speaker by cosine
   similarity, or starts a new one if nothing is close enough. When recording
   stops, every chunk is re-clustered against every other with average-linkage
   agglomerative clustering — with hindsight, which the live pass never has.
7. **Attribution.** The recogniser reports text against the wall clock and
   arrives late; the diarizer works in audio time. Each line's window is
   snapped back to the nearest speech onset and forward to the last frame
   anyone was speaking, and whoever held the floor across it gets the line.
   Lines that genuinely straddle two voices are marked `overlap`.

### The two decisions that mattered most

Both were settled by measurement, and both are load-bearing — the numbers are
in the comments in `diarizer.js` so they can be re-derived.

**The channel estimate has to be frozen.** A microphone and room colour every
voice the same way, and that shared colour swamps the differences between
people, so it is subtracted before comparing. But estimating it with a running
average is worse than not doing it at all: the average drifts toward whoever is
speaking now, so the same person embeds differently at 0:05 and at 2:00. On the
test conversations a running estimate put the worst same-speaker pair *below*
the best different-speaker pair (a margin of −0.47). Freezing it after a short
warm-up gives +0.75. That warm-up is the "calibrating" bar in the UI.

**Near-zero blocks must fade, not normalise.** Length-normalising a vector that
is nearly zero yields a full-strength unit vector pointing in whatever
direction the noise fell. That is exactly what happens to the MFCC block when
one person is talking, because then the channel estimate *is* that person and
their residual collapses — which used to split a lone speaker into three. Each
block is divided by `‖v‖ + floor` instead, so a collapsed block fades out and
the pitch and dynamics cues carry the decision.

## Accuracy, honestly

On synthetic conversations with a known ground truth the pipeline scores above
95% for two clearly different voices and above 90% for three, two of which are
close in pitch. Those numbers describe clean, stationary audio and are an upper
bound, not a promise.

Expect real recordings to be harder, and worse when:

- two speakers genuinely sound alike (relatives especially);
- people talk over each other — overlapped speech is assigned to one of them
  and flagged, not split;
- someone moves far from the microphone mid-recording;
- the room is loud, or noise suppression is switched on (it reshapes voices);
- a turn is very short — under about 0.6 s there is not enough to judge.

The app is built to be corrected rather than to be perfect: adjust
**Sensitivity** if one person keeps splitting in two, then merge, rename and
reassign. "Refine speakers" re-clusters the whole recording and is usually
better than the live labels.

## Privacy

Recordings, transcripts and voice profiles never leave the device. Speaker
separation is computed in the page.

Live transcription is the exception: it uses the browser's built-in
recogniser, and in Chrome that sends audio to Google's speech service. Turn
**Transcribe while recording** off in Settings to record and separate speakers
with nothing leaving the machine. Record people only where you have the right
to; some places require everyone's consent.

## Browser support

| | Recording | Speaker separation | Live transcription |
|---|---|---|---|
| Chrome / Edge / Brave / Opera | yes | yes | yes |
| Firefox | yes | yes | no |
| Safari | yes | yes | no |

Live transcription needs the Web Speech API, which only Chromium-based
browsers implement. Elsewhere the app says so and keeps recording and
separating speakers; the transcript stays empty.

## Tests

```bash
node voice/test/run-tests.js        # 35 tests, no browser needed
node voice/test/browser-check.js    # 18 end-to-end checks (needs Playwright)
```

`run-tests.js` covers the maths: the FFT against a naive DFT, the mel
filterbank and DCT against their definitions, the pitch tracker against tones
and the octave-error trap, the resampler for both signal preservation and
alias rejection, and end-to-end diarization against synthetic conversations
with a known ground truth (`test/synth.js` builds them from a source-filter
model — a glottal pulse train through formant resonators).

`browser-check.js` drives the real UI in Chromium: it records, separates the
voices, draws the timeline, saves to the library, edits speakers and checks the
edits survive a page reload. Two things are stubbed because a container has
neither: `getUserMedia` (replaced by a real MediaStream carrying the synthetic
conversation) and the speech recogniser (replaced by one that emits results on
a fixed cadence). Everything between them is the real code.
