# Recorder: REST routes

All routes need a signed-in user and only ever see that user's recordings.
Registered in [`src/plugin.rs`](../src/plugin.rs), handled in
[`src/routes.rs`](../src/routes.rs). JSON answers use
`{ "success": true, "data": … }`. Files live under the caller's OS home when
core bound them to an OS account (`x-shiny-os-home`), else `$HOME`.

A recording's **summary**: `id`, `title`, `file`, `mime`, `size`, `duration`
(seconds), `state` (`recording`/`ready`), `tags`, `has_transcript`,
`transcript_state` (`""`/`running`/`done`/`failed`), `excerpt`, `created_at`,
`updated_at`, and `transcript_progress` (0..1) while a job runs. The **full**
form adds `path` (home-relative), `transcript`, `segments`
(`[{ start, end, text }]`), `words` (`[[word, start, end]]`),
`transcript_lang`, `transcript_error`, `peaks` (`{ rate, min, max }` or null).

| Method | Path | Body / query | Answer |
|---|---|---|---|
| `GET` | `/api/recorder/status` | | `{ ffmpeg, whisper, formats, settings }`: what the server can do (conversion formats only with ffmpeg) and the user's settings. |
| `GET` | `/api/recorder/settings` | | `{ folder, export_folder, auto_transcribe }`. |
| `PUT` | `/api/recorder/settings` | `{ folder?, export_folder?, auto_transcribe? }` | The settings. Folders are home-relative; absolute paths, `..` and the trash are refused. |
| `GET` | `/api/recorder/recordings` | `?q=&tag=&day=today\|yesterday\|YYYY-MM-DD&limit=` | `{ recordings, count }` (summaries, newest first). A search hit carries `match` (the transcript segment) and `match_at` (its start). Also closes recordings left open by a crash. |
| `POST` | `/api/recorder/recordings` | `{ title?, mime? }` | Starts a recording: an empty file and a row in state `recording` (full form). |
| `POST` | `/api/recorder/import` | raw audio body; `?title=&mime=&duration=&lang=` | A finished recording from a whole file (the window's fallback, or imported audio). Up to 150 MB. Auto-transcribed when the setting is on and ffmpeg exists. |
| `GET` | `/api/recorder/recordings/:id` | | Full form. |
| `PUT` | `/api/recorder/recordings/:id` | `{ title?, tags?, peaks? }` | Full form. A new title renames the file; `tags` (array or comma list) replaces the tags; `peaks` stores a waveform the window computed. |
| `DELETE` | `/api/recorder/recordings/:id` | | `{ id, title, deleted, trash_path }`: the file went to `~/.Trash`. |
| `POST` | `/api/recorder/recordings/:id/chunk` | raw bytes; `?seq=N&t=secs` | `{ chunks, size }`, or `{ chunks, duplicate: true }` for a chunk already written. A gap (`seq` ahead) or a closed recording is a 400. 8 MB max per chunk. |
| `POST` | `/api/recorder/recordings/:id/finish` | `{ duration, peaks?, lang? }` | Full form, state `ready`. Remuxes and probes with ffmpeg when present; starts the transcription when the setting is on. Idempotent. |
| `GET` | `/api/recorder/recordings/:id/audio` | `Range` | The file, with byte ranges (at most 4 MB per ranged answer) for seeking. |
| `PUT` | `/api/recorder/recordings/:id/audio` | raw audio; `?start=&end=&duration=&mime=` | Replaces the audio with a version the window trimmed itself (`[start, end]` of the old one); the old file goes to the trash, words and peaks are cut. |
| `POST` | `/api/recorder/recordings/:id/trim` | `{ start, end }` | Full form after an ffmpeg trim (exact, re-encoded); the original goes to the trash. 400 without ffmpeg. |
| `POST` | `/api/recorder/recordings/:id/export` | `{ format?, folder? }` | `{ id, title, format, path, folder }`: a copy (same format) or a conversion (ffmpeg: `webm`, `ogg`, `mp3`, `wav`, `m4a`) in a home folder (default: the export folder). |
| `POST` | `/api/recorder/recordings/:id/transcribe` | `{ lang? }`, or 16 kHz mono s16le PCM as `application/octet-stream` with `?lang=` | Full form with `transcript_state: running`. JSON makes the server decode with ffmpeg; PCM is audio the window decoded. Poll `GET /recordings/:id`. |
