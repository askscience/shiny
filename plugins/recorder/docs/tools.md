# Recorder: agent tools

Defined in [`src/tools/mod.rs`](../src/tools/mod.rs); the skill is
[`skills/recorder.md`](../skills/recorder.md). Text returned to the model is
English. `id` accepts a recording id, `"latest"`, or the title (exact, or a
unique part of it).

| Tool | Params | Does |
|---|---|---|
| `recorder_list` | `{ day?, tag?, limit? }` | Recordings, newest first: `id`, `title`, `recorded_at`, `duration`, `tags`, `transcript` (`none`/`available`/`in progress`/`failed`). `day`: `today`, `yesterday`, `N days ago`, `YYYY-MM-DD` (local day). |
| `recorder_search` | `{ query, day?, limit? }` | Every word in the title, tags or transcript (accents ignored); hits carry `match` and `match_at`. |
| `recorder_get` | `{ id }` | Details plus `transcript_text` (`[m:ss]` per segment, up to 30,000 characters). |
| `recorder_transcribe` | `{ id, lang?, force? }` | Runs Whisper and waits up to 150 s; returns the transcript, or says it is still running. An existing transcript is returned unless `force`. `lang` defaults to the user's language. |
| `recorder_rename` | `{ id, title?, tags? }` | Renames (the file too) and/or replaces the tags. |
| `recorder_delete` | `{ id }` | File to the Files trash, row removed. |
| `recorder_trim` | `{ id, start?, end? }` | Keeps that range (ffmpeg); the original goes to the trash. |
| `recorder_export` | `{ id, format?, folder? }` | Copy or conversion into a home folder; returns `path`. |
| `recorder_record` | `{ title? }` | **Does not record.** Answers `pending: true`; the window opens the recorder ready (with the title) and the user presses record. |
| `recorder_settings` | `{ folder?, export_folder?, auto_transcribe? }` | Reads or changes the settings. |

The window reacts to the outcomes through `agent:actions`: it opens the
recording the assistant read, transcribed, renamed, trimmed or exported, and
for `recorder_record` shows the recorder with "Ready to record ...: press
record". Every tool has a translated status line (`step_ui`, keys
`plugin.recorder.steps.*`).
