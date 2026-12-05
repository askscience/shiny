# Impress: REST routes

All routes are `auth`, registered in [`src/plugin.rs`](../src/plugin.rs).

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/presentations` | | List decks: `{ id, title, theme, slide_count, cover, updated_at }`. `cover` is the first slide (for the thumbnail); the slides JSON is not read. |
| `POST` | `/api/presentations` | `{ title, theme?, slides? }` | Create. |
| `POST` | `/api/presentations/import` | multipart `.odp` or `.pptx` | Import a deck (the format is told by the archive's content). Returns `{ id, title, count }`. |
| `GET` | `/api/presentations/:id` | | Read one deck. |
| `PUT` | `/api/presentations/:id` | `{ title?, theme?, slides }` | Save the whole deck. Each slide is stored canonical (`canonical_slide`: known layout, transition and reveal, `fit` within 0.4 to 1, objects cleaned and capped), as are the AI tools' slides. |
| `PATCH` | `/api/presentations/:id` | `{ title?, theme?, count?, changes: [{ index, slide }] }` | Autosave delta: replaces only the listed slides. With `count` different from the stored slide count nothing is written and the answer is `{ stale: true }` (the window then saves with `PUT`). |
| `DELETE` | `/api/presentations/:id` | | Delete (its pictures go too unless another deck uses them). |
| `GET` | `/api/presentations/:id/export` | `?format=odp` (default) or `pptx` | Export the file. PDF is drawn by the window (`web/pdf.js`). |
| `POST` | `/api/presentations/:id/media` | multipart picture (PNG, JPEG, GIF, WebP, BMP; 25 MB) | Store a picture for the deck: `{ id, src: "media:<id>", mime, width, height }`. |
| `GET` | `/api/presentation-media/:id` | | The picture bytes (owner only, immutable cache). |

Responses use `{ "success": true, "data": … }`. Path params arrive via the
`x-shiny-path-params` header (see
[runtime & ABI](../../../docs/plugins/runtime-abi.md)). A malformed or hostile
archive (bad zip, corrupt XML, oversized part, too many pictures) is rejected
with `400` before anything is stored; pictures stored during a failed import
are removed.
