# PDF plugin

Open, read and mark up PDFs. **Documents are written in Word** (its New
from template, footnotes, comments and PDF export); this app no longer writes
new documents.

- **Text** — documents written in the PDF app's old editor (before writing
  moved to Word) stay listed. They open read only on their A4 page
  (`web/editor.js` with `readOnly`); **Update PDF** still prints them, and
  **Open in Word** moves them on (see *Migration* below).
- **PDF** — any PDF (imported, exported, or made by the assistant) opens in
  pdf.js. Markup adds **real PDF comments** through PdfCraft on the server:
  highlight / underline / strikethrough on a text selection, comments, text
  boxes, freehand drawing, boxes and ovals, links. The Comments panel edits,
  answers or deletes them; header & footer and watermark are removable marks;
  the rail organises pages. Every change is undoable (Ctrl+Z).

Category: **Office**. See the [plugin docs index](../../../docs/plugins/README.md).

## Engines

| Job | Code |
|---|---|
| Document → PDF (exact) | Shell print: `crates/liteaura` `liteaura_qt_print_html` (Chromium `printToPdf`) |
| Document → PDF (no shell) | `src/compose.rs` (HTML → laid-out Base-14 PDF; approximate) |
| Comments, marks, pages, text | PdfCraft (`src/craft.rs`, MIT OR Apache-2.0, pinned git dependency — see [NOTICE](../NOTICE.md)) |
| Find & replace in foreign PDFs | `src/stream_edit.rs` (font-aware content-stream editing on lopdf) |
| Older written documents | `src/compose.rs` (Markdown → read-only HTML; `pdf_to_word`'s HTML) |
| History | `src/store.rs` (`pdf_revisions`: 25 undo / redo steps per document) |

## Manifest

`plugin.toml` — `name = "pdf"`, `version = "0.3.0"`, `api_level = 1`,
`skills_dir = "skills"`, `web_dir = "web"`, `category = "Office"`. Migrations in
`migrations/` (001 documents · 002 revisions · 003 source · 004 `pdf_stale`).

## Surface

- **13 agent tools** (`pdf_create` removed, `pdf_to_word` added) — [tools.md](tools.md).
- **REST routes** under `/api/pdfs` — [routes.md](routes.md).
- **Window** — [window.md](window.md); styles in core `web/css/tiles.css`
  ("PDF plugin").
- **Desktop widget** "Recent PDFs": the latest PDFs, a tap opens one; at 4x4
  the first page big ([window.md](window.md#widget)).

## Migration: writing moved to Word

- The Write mode, the template picker, `POST /api/pdfs` (create) and the
  assistant's `pdf_create` are gone. The assistant writes with Word's
  `doc_create` and saves a PDF with `doc_export` (`format: "pdf"`); the
  templates (blank, letter, invoice, report, notes) are Word's *New from
  template*.
- Existing written documents keep their rows (`source`, `source_format`,
  `pdf_stale`; no migration needed). They open read only; Update PDF and every
  annotation tool still work.
- **Open in Word** (window bar, documents menu, right-click) saves the text as
  `Documents/<title>.html` (the old editor's theme comment dropped, page
  breaks kept) with `saveToFiles` and opens it with
  `openWithPlugin({ plugin: 'word' })`; Word imports it as a new document. The
  PDF stays here. The assistant does the same with `pdf_to_word`, then Word's
  `doc_import { path }`.

## Desktop search

PDF takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
`src/search.rs` turns each stored document into an item: its title, its first
line as the subtitle, its text as the body (kept only when the user allows
contents for PDF) and `{ "pdf_id": id }` to open it. The text is the stored
HTML for documents written in the old editor (their PDF may be out of date),
else the text of the first 12 pages of the PDF. Every write sends the document
again: `store` after each commit, undo and redo, the routes after import,
rename, extract and a new source, and `search::gone` after a delete from the
route or the tool. The row is read back and the PDF read on a blocking
thread, so an edit never waits for it. The full list answers a rebuild. The
window opens a document handed to it from the launcher (`openById`, from
`plugin:focus` or `window.__pendingPluginFocus`).

## Build, test, install

```bash
cargo test -p shiny-pdf-plugin
cargo build --release -p shiny-pdf-plugin -p liteaura   # liteaura for exact export
node plugins/pdf/scripts/verify_pdfjs.mjs <dir>      # independent pdf.js check
```

Install = `plugin.toml`, `migrations/`, `skills/`, `web/`,
`libshiny_pdf_plugin.so` in a plugins directory. Replace an installed copy by
**renaming** the directory, never by overwriting the `.so` of a running server.

Fonts: the document themes use installed system fonts (Inter, Inter Display,
Instrument Serif, P052); where one is missing the theme falls back to a
similar face.
