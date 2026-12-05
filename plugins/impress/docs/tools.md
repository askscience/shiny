# Impress: agent tools

| Tool | Params | Returns / behaviour |
|---|---|---|
| `slide_create` | `{ title?, theme?, slides?: [slide] }` | Creates **and fills** a deck. Returns `{ deck_id, title, theme, count }`. |
| `slide_read` | `{ deck_id? }` | `{ deck_id, title, theme, slides, count, hint }`: `slides` is the array you write back (with `elements` and their ids). |
| `slide_write` | `{ deck_id?, slides, title?, theme? }` | Replaces the **entire** slide list; a missing or empty `slides` is refused. A slide without an `elements` / `image_side` key keeps the objects of the slide that had its position. Returns `{ deck_id, title, count }`. |
| `slide_edit` | `{ deck_id?, index?, slide }` | Changes one slide (0-based `index`; omitted or out of range appends). Its objects stay unless `slide.elements` is given. Returns `{ deck_id, title, count }`. |
| `slide_list` | `{}` | `{ presentations: [{ deck_id, title, slide_count, updated_at }], count }` (from the `slide_count` column). |
| `slide_delete` | `{ deck_id, confirm: true }` | Deletes a deck. |
| `slide_image` | `{ deck_id?, index?, path? \| media?, placement?, x?, y?, w?, h?, fit?, alt?, element_id? }` | Places a picture from the home (`path`, confined like Word's home files) or a stored one (`media:<id>`). `placement`: `full` (whole slide, behind the text), `left` / `right` (that half, sets `image_side`), `center` (default). Omitting `index` appends a blank slide with the picture. Returns `{ deck_id, index, element_id, count }`. |
| `slide_table` | `{ deck_id?, index?, rows, header?, x?, y?, w?, h?, size?, title?, element_id? }` | Adds or replaces a table; `rows` is an array of rows or a markdown table. Default box: the content area. |
| `slide_shape` | `{ deck_id?, index?, shape, x?, y?, w?, h?, text?, size?, color?, bold?, italic?, align?, valign?, fill?, stroke?, stroke_width?, behind?, element_id? }` | Adds or changes a text box (`shape: "text"`) or a `rect`, `ellipse`, `line`, `arrow`. |
| `slide_element` | `{ deck_id?, index, element_id, action?, …fields }` | `update` (default) applies the fields, `delete`, `front`, `back`, `forward`, `backward`. |
| `slide_export` | `{ deck_id?, format: pdf \| pptx \| odp }` | Returns `{ deck_id, title, format, filename, url }` (`url` null for PDF). The window saves the file to Documents: PDF drawn by `web/pdf.js`, the others fetched from `url`. |
| `slide_import` | `{ path, title? }` | Imports a `.pptx` / `.odp` from the home as a new deck. Returns `{ deck_id, title, count }`. |

Without `deck_id`, every tool but `slide_delete` targets the most recently
updated deck. A **slide** object: `{ layout, title, subtitle, bullets, columns, body,
attribution, notes, transition, reveal, image_side, elements }`; see
[README](README.md#slide-model) for the object fields. `index` also accepts a
1-based `slide`.

When the AI changes the deck open in the window, the window reloads it as one
undo step (Ctrl+Z takes the AI's change back).

## Rules (from [`skills/impress.md`](../skills/impress.md))

- When asked for a presentation, **put real slides in it before replying**;
  never leave an empty deck.
- **Always animate the deck**: set `"transition":"fade"` (or `slide`/`push`/
  `zoom`) on every slide and `"reveal":"bullets"` on `content`/`two-column`
  slides, in the same call that writes the text. A deck with no motion is
  unfinished.
- Always pass the `deck_id`; prefer `slide_edit` for one slide and
  `slide_element` for one object over rewriting the whole deck.
- Pictures via `generate_image` + `slide_image` (always with `alt`); never
  invent `media:` ids.
- Keep slides scannable (short titles, 3 to 6 bullets, about 6 to 10 words
  each), tables small, and vary layouts (`section`, `quote`, `two-column`).
- Never `slide_delete` unless explicitly asked (and `confirm: true`).

## Registration

Wrapped with `bridged(..)` in [`src/plugin.rs`](../src/plugin.rs).
