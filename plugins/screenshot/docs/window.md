# Screenshot window

`web/plugin.js` builds the window; `web/editor.js` the editor; the capture
flows live in `web/capture.js` (shared with `web/hud.js`).

## Layout

- **Window bar**: capture the whole screen (`ui/monitor`), a region
  (`ui/marquee-rect`), a window (`ui/window`, then click it), and the delay
  menu (`ui/history`: no delay, 3 s, 5 s, 10 s). Icon buttons only.
- **List pane** (the floor of a `paneStack`): a large title with the count,
  then the shots, newest first: thumbnail, what was captured (whole screen,
  region, or the window's title), time, output size, a check when saved.
  Right click: Edit, Copy, Save, Open in Image, Delete. Pull to refresh.
- **Editor pane**: a bar (`[data-pane-bar]`) with the shot's description and
  Copy, Save, Open in Image, Delete; the tools row (crop, arrow, rectangle,
  highlighter, pen, text, pixelate, colour and line width, undo, redo); the
  canvas.

Wide, the panes sit side by side; at 700 px or narrower, and on a phone, the
editor slides in over the list with the shared Back. On a phone the capture
buttons stay in the window bar (there is no bottom action bar) and every
action is a round icon.

## Editing

- Drag on the canvas with the arrow, rectangle, pixelate or crop tool; draw
  freehand with the pen and the highlighter; click with the text tool, type,
  Enter (Esc cancels).
- A crop shows as a dimmed frame and is applied on export; a click with the
  crop tool (no drag) removes it.
- Line widths scale with the shot (thin, medium, thick); the highlighter
  defaults to yellow.
- Every change is saved after half a second (PUT of items and crop); Copy,
  Save, Open in Image and switching shots save first.
- Undo / redo: buttons, Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y.

## Capturing from the window

The window hides itself while the screen is read, then opens the new shot in
the editor. A shot taken with Print Screen elsewhere joins the list and
shows a notification with Edit and Copy.

## The assistant

`screenshot_*` outcomes reload the list; a shot the assistant annotated or
saved is reloaded in the editor (unsaved local edits give way, with a
toast).
