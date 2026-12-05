# PDF — agent tools

Page indices are 0-based; `rect` is `[x, y, width, height]` in PDF points
(bottom-left origin). Without `pdf_id`, tools target the most recently updated
document. Every modifying tool is undoable (`pdf_undo`).

There is no `pdf_create` any more: the assistant writes documents with Word's
`doc_create` and exports a PDF with `doc_export` (`format: "pdf"`).

| Tool | Params | Behaviour |
|---|---|---|
| `pdf_to_word` | `{ pdf_id? }` | A document written in the old editor: its text saved as `Documents/<title>.html` (`{ path, filename }`) for Word's `doc_import`. Error for PDFs from elsewhere (no text source). |
| `pdf_list` · `pdf_read` | `{}` · `{ pdf_id?, page? }` | List · text in reading order. |
| `pdf_annotate` | `{ pdf_id?, page?, kind, rect, text?, color? }` | Real comment: `highlight`, `underline`, `strikeout`, `squiggly`, `note`, `free_text`, `box`, `oval`, `link`. |
| `pdf_add_note` | `{ pdf_id?, page?, text, x?, y? }` | Comment at a point. |
| `pdf_watermark` | `{ pdf_id?, text, pages?, all? }` | Removable watermark on the listed 0-based `pages`; every page when `pages` is omitted/empty or `all:true`. Replaces an earlier watermark. |
| `pdf_rotate` · `pdf_delete_pages` · `pdf_reorder` · `pdf_merge` | `{ pdf_id?, degrees?, pages?, all? }` · `{ pdf_id?, pages }` · `{ pdf_id?, order }` · `{ pdf_id?, other_id }` | Pages. |
| `pdf_replace_text` | `{ pdf_id?, page?, old, new }` | Find & replace in a PDF's own text (keeps the font). |
| `pdf_undo` | `{ pdf_id?, redo? }` | History. |
| `pdf_delete` | `{ pdf_id }` | Delete (not undoable). |
