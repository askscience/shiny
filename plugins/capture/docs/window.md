# Capture — window surface

[`web/plugin.js`](../web/plugin.js) (class prefix `capture-*`), with
[`bubble.js`](../web/bubble.js), [`picker.js`](../web/picker.js),
[`editor.js`](../web/editor.js) and [`hud.js`](../web/hud.js). Styles live in
core `web/css/tiles.css` (window) and `web/css/app.css` (chip).

## Window

One bar merged with the window controls: the sections **Record | Library |
Edit** (`segmented`, an icon each), then, while recording, the timer, *Add
marker*, *Pause*, *Stop*; otherwise *Record* (the one labelled button) and
*Go live* (a `toolButton`).

- **Record**: the preview, twice a second: before recording the source as it
  looks now (the screen, the chosen window or the region, from
  `look.jpg`), while recording the engine's composed frame. On a phone the
  preview keeps a 16:10 shape. Then a column of groups: Source (screen, one window, a region),
  Webcam, Sound (microphone and desktop, each with a shared `levelMeter`),
  Live destinations, Quality. On a phone or a narrow window the groups stack
  (`paneStack`).
- **Library**: projects and recordings (thumbnail, length, size; edit, play,
  delete).
- **Edit**: the editor, loaded on first use.

## Webcam bubble

A floating element above every window, dragged anywhere and resized from
its corner; shape from square to circle (*Shape* and *Corner roundness*),
mirror, accent border. Its picture is the engine's MJPEG of the camera. While
recording, the engine draws the camera at the bubble's exact rectangle and
roundness, so the video stays sharp even when the element lags a frame; the
window sends the rectangle as it moves.

## Choosing what to record

- **Window**: click a window on the desktop (it is highlighted under the
  pointer). The recording follows it when it moves or is resized (resized
  windows are fitted into the first size with bars).
- **Region**: drag an area; *Free*, *16:9*, *9:16* (Shorts, Reels) or *1:1*.

## Editor

The shared `timeline` (tracks Video, Camera, Graphics, Voice, Sound,
Captions), a preview that plays the timeline, and a side panel:

- **Clip**: speed, volume, fades, placement (full, bubble corners, half),
  corner roundness, opacity, sound source (mix, microphone, desktop); for a
  graphic its HTML; for a caption its text.
- **Text**: the transcript placed on the timeline; click lines and cut them.
- **AI**: proposals (accept, reject, refine with a note), a free request,
  *Edit everything* with a goal and guidelines, and the graphics style
  (the AI's guide, the user's guidelines, *Keep this style*, *Something
  completely different*).

Every edit is an engine operation (`PUT` with `ops`, see [tools](tools.md)):
moving, resizing or retyping a caption is `update_caption`, the user's
guidelines and *Keep this style* are `set_style_user` (which only the window
may send). The timeline's length is the engine's `duration`, sent with the
project.

Keys: Space play/pause, S split at the playhead, Delete, arrows (Shift: 5 s),
Ctrl+Z undo. Ctrl+wheel and pinch zoom the timeline.

## Top-bar chip

`hud.js` is loaded whenever Capture is installed: a red dot and the time while
recording, LIVE and the time while streaming; a menu with Pause/Resume, Add
marker, Stop, Open Capture. It turns the assistant's start requests into a
confirmation dialog and keeps notifications quiet while anything records.

## Widget

`web/widgets.json` offers one desktop widget, `rec` ("Recording"), drawn
by `web/widget.js` with `web/widget.css` (prefix `capture-w-`). Sizes:

| Size | Idle | Recording or live |
|---|---|---|
| 2x2 (default) | The last video's thumbnail with its length, the red record button on its corner, the video's date in the head. | The state in the head (Recording, Paused, Live on …), the big time, pause and stop. |
| 4x2 | The thumbnail on the left; on the right the video's name, length, size and date, and record. | The engine's composed frame on the left (`preview.jpg`, every 2 s); on the right the state, the time, pause and stop. |

The state is `GET /api/capture/status`: every second while something
records and the desktop is visible (as the top-bar chip), every 15 s
otherwise, and at once on `capture:changed` (sent by the window, the chip
and the widget). While recording only the time and the state are redrawn.

Record starts the whole screen straight from the card
(`POST /api/capture/start` with the window's saved settings: frame rate,
cursor, microphone and desktop sound, quality) when the saved source is the
screen without the webcam. A window or a region source, or the webcam
bubble, need the window: the widget opens it with `{ record: true }` and it
starts there with its settings (picking the window or the region first, as
its Record does). A refused start (a remote client, no X11) shows the
server's message as a toast. Pause and stop are `/api/capture/pause` and
`/api/capture/stop`; there is no pause while live.

The last video is the newest of `GET /api/capture/recordings`, its picture
`/api/capture/media/thumbs?id=…&n=1`; a tap opens the window on the Library
and plays it (`{ play: id }`). Empty: "No videos yet"; the server away:
"Capture not available". No settings.
