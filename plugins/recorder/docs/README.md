# Recorder plugin

Voice memos for LiteAura: record from the microphone in the window with a
live waveform and level meter, pause and resume, choose the input; every
second of audio is uploaded while recording, so a crash loses at most the
last second. Recordings are plain files in the user's home with their
metadata in SQLite. The library has search over titles, tags and
transcripts, rename, tags, delete to the Files trash, a player with
waveform scrubbing, skip and speed, trimming, export and conversion, and
transcripts from the desktop's own speech recognition (Faster Whisper)
with clickable times. `recorder_*` tools give the assistant all of it,
except starting a recording: that stays with the user.

| | |
|---|---|
| Plugin name | `recorder` |
| Runtime | `process` (`bin/shiny-plugin-recorder`), idle-stopped after 30 minutes |
| Category | `Media` |
| Crate | `shiny-recorder-plugin` |
| Tables | `recorder_recordings`, `recorder_settings` |
| Files | `~/Recordings/<title>.webm` by default (the folder is a setting) |
| Web surface | `web/plugin.js` + `web/engine.js` + `web/model.js` + `web/plugin.css` (prefix `recorder-*`); desktop widget `web/widget.js` + `web/widget.css` (prefix `recorder-w-`) |
| Optional host tools | `ffmpeg`/`ffprobe` (tidy, trim, convert, decode for Whisper); the Whisper sidecar (`WHISPER_URL`, default `http://127.0.0.1:7789`) |
| Status | in the plugin catalogue |

## What it adds

- The `recorder_*` tools ([tools.md](tools.md)) and the skill
  `skills/recorder.md` ("trascrivi la registrazione di ieri", "riassumi
  l'ultima registrazione", "find the memo about the budget").
- The `/api/recorder` routes ([routes.md](routes.md)).
- The Recorder window ([window.md](window.md)).
- **Desktop widget** "Record": a big record button that starts recording
  at once, the time while recording, and the last memo to play
  ([window.md](window.md#widget)).

## Recording

The window uses `getUserMedia` and `MediaRecorder` (`audio/webm;codecs=opus`
where the engine has it, else Ogg/Opus, else the engine's default) with a
1 s timeslice. The kiosk shell grants capture devices to the app's own
origin (`allowPermission` in `crates/liteaura/shim/liteaura.cpp`), the same
grant the voice bar relies on. Echo cancellation, noise suppression and
automatic gain are on, as for dictation.

1. `POST /api/recorder/recordings` creates an empty file in the recordings
   folder (name from the title, made unique) and a row in state `recording`.
2. Each chunk goes to `POST /recordings/:id/chunk?seq=N&t=secs` in order. The
   server appends it, `fsync`s, and only then answers; a chunk it already
   has (a retry) is acknowledged without writing, a gap is refused. The
   window's `ChunkUploader` retries with backoff and keeps every chunk.
3. `POST /recordings/:id/finish` sends the duration and the waveform peaks
   the window measured while recording (20 buckets a second). With ffmpeg
   the server remuxes the file (`-c copy`) so it carries a duration and a
   seek index, which MediaRecorder leaves out, and reads the true length
   with ffprobe.
4. If uploading failed for good, the window sends the whole recording from
   memory to `POST /api/recorder/import` instead; if even that fails it
   offers the audio as a download.

A recording left in state `recording` for ten minutes (the window or the
server went away) is closed with what reached the disk, at load and
whenever the list is read. An empty one is removed.

## Transcripts

There is no host route for speech-to-text, so the plugin talks to the
desktop's Whisper sidecar directly on loopback, as Capture's editor does
(`src/whisper.rs`): ffmpeg decodes the file to 16 kHz mono PCM, which goes
to `POST /stt/transcribe` in 30 s blocks with one second of overlap; word
times come back, are moved to recording time and the overlap is removed.
Without ffmpeg the window decodes the audio itself (an `OfflineAudioContext`
at 16 kHz) and posts the PCM. Jobs run in the background with progress;
`transcript_state` is `running`, `done` or `failed`. A job cut off by a
restart is marked failed ("interrupted") at load.

Words are stored as `[[word, start, end], ...]`; segments for display are
derived (a new one after a 1.5 s pause, after a sentence of 4 s or more, or
at 25 s). The plain text is kept for search. With the setting on (the
default) a finished recording is transcribed on its own when Whisper runs.

## Files and trash

Rename renames the file. Delete moves the file to the Files app's trash
(`~/.Trash`) and removes the row. Trim keeps the chosen range (re-encoded by
ffmpeg, or a WAV made in the browser when the server has no ffmpeg); the
original goes to the trash, so a trim can be undone from Files, and the
transcript and peaks are cut to match. Export copies, or converts with
ffmpeg (WebM/Opus, Ogg/Opus, MP3, WAV, M4A), into the export folder (Music
by default) and shows it in Files.

## Settings

Per user (`recorder_settings`): `folder` (home-relative, default
`Recordings`), `export_folder` (default `Music`), `auto_transcribe`
(default on). Folders must stay inside the home and outside the trash.

## Desktop search

Recorder takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
The audio file is already in the files index; `src/search.rs` offers one item
per finished voice memo with what only Recorder knows: the memo's title as
the title, its local date, length and tags as the subtitle
("2026-12-05 14:03 · 3:12 · #idea") and the transcript as the body (kept only
when the user allows contents for Recorder). Opening it hands
`{ "memo": id }` to the window, which shows that memo in the player
(`showMemo`; not while a recording is in progress).

The store sends each change as it is written: a recording finished or
recovered, an import, a rename, new tags, a trim, a finished transcription,
a delete. A memo still being recorded is not offered. The full list answers
a rebuild.

## Tests

- `cargo test -p shiny-recorder-plugin`: transcript segments, trim of words
  and peaks, tags, folder checks, unique names, trash, ranges, the Whisper
  block merge, and `tests/library.rs`, a whole recording's life on a real
  SQLite file and temporary home (chunks, retries, gaps, finish, search,
  rename, in-browser trim, export, delete, crash recovery, and with ffmpeg
  installed a real tone through tidy, trim, MP3 export and 16 kHz decode).
- `node plugins/recorder/web/widget.test.mjs`: the desktop widget (sizes,
  record with the window closed and open, live time, play, unmount).
- `node plugins/recorder/web/model.test.mjs`: labels, MediaRecorder type
  choice, peaks, PCM and WAV, trim ranges, transcript helpers, the uploader.
