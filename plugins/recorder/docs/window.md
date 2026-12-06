# Recorder: the window

`web/plugin.js` (window), `web/engine.js` (microphone and MediaRecorder),
`web/model.js` (pure logic, tested by `model.test.mjs`), `web/plugin.css`
(layout, prefix `recorder-*`). Controls come from the shared library
(`toolbar`, `toolButton`, `button`, `searchBar`, `chip`, `selectControl`,
`waveform`, `levelMeter`, `progress`, `emptyState`, `modal`, `field`,
`toggleRow`, `confirmDialog`, `promptDialog`, `paneStack`,
`pullRefresh`); the big record and play buttons and the
transcript times are domain controls (`controlButton`).

## Layout

- **Window bar**: the search (titles, tags and transcripts; a hit shows the
  matching line with its time and opens the recording there), then New
  recording (kept when the bar folds), Import audio, Settings. Typing in a
  stacked window brings the library back over the detail.
- **Library** (the pane stack's floor): no page title; tag chips, then rows (title,
  length, excerpt or match, date and tags; a red dot while recording, a
  spinner while transcribing). Right-click a row for open, rename,
  transcribe, delete. Pull down to refresh on touch.
- **Detail**, one of:
  - *Recorder*: the microphone choice (only when there is more than one), a
    large timer, the live waveform of the last 8 s, a level meter, and the
    controls: Discard, the big round Record/Stop button, Pause/Resume. A
    status line says what is happening (starting, saving, offline, denied)
    and, when the assistant prepared a recording, "Ready to record ...:
    press record".
  - *Recording*: its bar (rename, tags, transcribe, trim, export menu, copy
    to Notes, copy transcript, delete), the title, date, length and size, tag
    chips, the waveform (click or drag to seek; arrows, Home, End), the
    transport (time, back 10 s, play/pause, forward 10 s, speed 0.75 to 2x),
    and the transcript: one line per segment with its time; a time seeks
    and plays, the playing line is highlighted, search words are marked.
    Without a transcript: a Transcribe button, or progress while it runs.
- **Trim**: handles on the waveform's edges (drag them), the kept range and
  its length, play the kept part, cancel, keep.
- **Settings** (dialog): recordings folder, export folder, transcribe new
  recordings.

Wide, the library and the detail sit side by side and the detail starts on
the recorder, so the record button is one click away. Narrow or on a phone
(`paneStack`), the library fills the window and the detail slides in with
the shared Back; New recording opens the recorder. On a phone New
recording, Import and Settings stay in the window bar as icons (there is no
bottom action bar), and the record button grows to 96 px.

## Behaviour

- Closing the window while recording stops and saves the recording.
- A recording without peaks (recovered after a crash, imported) gets them
  computed in the browser when opened and stored.
- Without ffmpeg on the server, transcription, trimming and peaks are done
  in the browser (`decodeAudio`, `toPcm16`, `encodeWav`, `computePeaks`).
- Copy to Notes posts the transcript (with times, date and tags) to
  `/api/notes` and focuses Notes; without Notes it says to install it.
- Space plays/pauses in the player; Ctrl+F goes to the search.
