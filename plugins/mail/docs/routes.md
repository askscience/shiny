# Mail — REST routes

All routes are `auth`, registered in [`src/plugin.rs`](../src/plugin.rs).

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/mail/status` | Account/connection summary. |
| `GET` | `/api/mail/accounts` | List accounts. |
| `POST` | `/api/mail/accounts` | Create an account. |
| `POST` | `/api/mail/accounts/test` | Test credentials/connection. |
| `PUT` | `/api/mail/accounts/:id` | Update an account; also `signature_text` / `signature_html`. |
| `DELETE` | `/api/mail/accounts/:id` | Delete an account. |
| `GET` | `/api/mail/folders?account[&refresh=1]` | The stored folder list (`name`, `special_use`, `total`, `unread`), `starred` (count) and `roles` (`archive`, `trash`, `drafts`, `sent`, `junk`). `refresh=1` lists the server now. |
| `GET` | `/api/mail/list?account&folder&page&filter&threads` | Cached messages, 60 per page. `folder=starred`: starred mail of every folder. `filter`: `unread` or `flagged`. `threads=1`: one row per conversation (`thread_count`, `thread_unread`, `thread_flagged`). Rows carry `folder`, `flagged`, `answered`, `thread_id`. |
| `GET` | `/api/mail/search` | Full-text search (FTS5) of the cache. |
| `POST` | `/api/mail/sync` | Sync a folder. |
| `GET` | `/api/mail/message` | One full message, with `message_id`, `in_reply_to`, `references`, `thread_id`, `flagged`, `answered`. |
| `POST` | `/api/mail/send` | Send. JSON `{ account_id?, to[], cc?, bcc?, subject, body, html?, attachments?: [{ path, filename? }], reply_to?: { folder, id }, forward_of?: { folder, id }, in_reply_to?, references?, draft_id? }`. With `html` the mail is `multipart/alternative`. `reply_to` sets the threading headers and marks the original answered; `draft_id` deletes that draft once sent (home-relative paths), or `multipart/form-data` with a `message` field holding that JSON plus one `file` field per uploaded attachment. 18 MB of attachments in total. |
| `GET` | `/api/mail/attachment?account&folder&id&index[&download=1]` | One attachment of a received message (fetched live; sandboxed CSP, `nosniff`). |
| `POST` | `/api/mail/attachment/save` | `{ account_id?, folder?, id, index?, dir? = "Downloads" }` → saves the attachment into the home; returns `{ path, name, dir, size }`. |
| `POST` | `/api/mail/flag` | `{ account_id?, folder, ids[] \| id, seen?, flagged? }`: read state and star, cache first, then the server. |
| `POST` | `/api/mail/delete` | `{ account_id?, folder, ids[] \| id }`: to Trash; from Trash (or with no Trash) for good (`permanent: true`). |
| `POST` | `/api/mail/move` | `{ account_id?, folder, ids[] \| id, to }`: MOVE, or COPY + expunge. |
| `POST` | `/api/mail/archive` | `{ account_id?, folder, ids[] \| id }`: to the Archive folder (created when missing). |
| `GET` | `/api/mail/thread?account&folder&id` (or `&thread`) | Every cached message of the conversation, any folder, oldest first. |
| `GET` | `/api/mail/changes?since` | The window's poll: `{ version, new: [{ account_id, folder, id, from, subject }], accounts: { id: { unread, watching } } }`. Memory and DB only. |
| `GET` | `/api/mail/reply?account&folder&id&mode` | A prepared reply (`reply`, `reply_all`, `forward`): `to`, `cc` (deduplicated, without own addresses), `subject`, `in_reply_to`, `references`, `original`, `quote`, `signature_text`, `signature_html`. |
| `GET` | `/api/mail/drafts?account` | Local drafts. |
| `POST` | `/api/mail/drafts` | Save a draft `{ id?, account_id?, to[], cc[], bcc[], subject, body, html?, in_reply_to?, references[], reply_folder?, reply_uid?, flush? }`; returns it with its `id`. |
| `POST` | `/api/mail/drafts/open` | `{ account_id?, folder, id }`: a message of the Drafts folder as a draft (linked, so saving replaces it). |
| `GET` | `/api/mail/drafts/:id` | One draft. |
| `DELETE` | `/api/mail/drafts/:id` | Delete a draft, locally and on the server. |

Responses use `{ "success": true, "data": … }`. `:id` arrives via the
`x-shiny-path-params` header.
