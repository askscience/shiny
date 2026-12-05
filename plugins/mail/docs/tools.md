# Mail — agent tools

Every tool takes an optional `account` (id or email) and falls back to the
first verified account. List/search/read use the **local cache**, which the
plugin keeps current on its own (INBOX through IDLE| Tool | Params | Returns / behaviour |
|---|---|---|
| `mail_status` | `{}` | `{ configured, accounts }`: which accounts are configured and verified. |
| `mail_sync` | `{ account?, folder? }` | Brings a folder of the cache up to date (default `INBOX`). |
| `mail_list` | `{ account?, folder?, page?, filter?, threads? }` | Up to 60 cached messages with `id`, `folder`, subject, sender, date, `seen`, `flagged`. `folder: "starred"` spans folders; `filter`: `unread` / `flagged`; `threads: true` one row per conversation. |
| `mail_search` | `{ account?, folder?, query }` | FTS5 search of subject, sender, recipients and body (prefix words, `from:`/`to:`/`cc:`/`subject:`). Never-cached folders are downloaded first (up to 8 without `folder`). |
| `mail_read` | `{ account?, folder?, id }` | One full message: subject, from/to/cc, date, plain body (+HTML), `flagged`, `thread_id`, attachments. |
| `mail_thread` | `{ account?, folder?, id }` | The whole conversation of a message, oldest first, bodies shortened. |
| `mail_mark` | `{ account?, folder?, id \| ids, seen?, flagged? }` | Read/unread and star/unstar, on the server too. |
| `mail_move` | `{ account?, folder?, id \| ids, to }` | Moves to an existing folder. |
| `mail_archive` | `{ account?, folder?, id \| ids }` | Moves to the Archive folder. |
| `mail_delete` | `{ account?, folder?, id \| ids }` | Moves to Trash. Never permanent from a tool: refused in Trash or without a Trash folder. |
| `mail_reply` | `{ account?, folder?, id, mode?, body?, to? }` | Prepares a reply / reply all / forward as a **draft** (recipients, subject, threading headers, signature, quote). Sends nothing; returns `draft_id`. |
| `mail_drafts` | `{ action?: list\|get\|save\|delete, account?, id?, to?, cc?, bcc?, subject?, body? }` | Manages drafts (mirrored to the server's Drafts). |
| `mail_send` | `{ account?, to[], cc?, bcc?, subject, body, attachments?, reply_to?, forward_of?, draft_id? }` | Sends via SMTP. `reply_to` threads it and marks the original answered; `draft_id` fills missing fields from the draft and deletes it once sent. Refused when `subject` and `body` are both empty. |
| `mail_save_attachment` | `{ account?, folder?, id, index?, dir? }` | Saves one attachment of a received message into the home (default `Downloads`) and returns its path. |

r? }` | Saves one attachment of a received message into the home (default `Downloads`) and returns its path. |

## Guidance

- Find a specific email with `mail_search` before `mail_read`.
- `id` is the message id returned by `mail_list`/`mail_search`.
- The sender address is the account's email.
- Sending stays behind core's approval gate: only `mail_send` (and
  `mail_save_attachment`) are gated in `src/services/agent_runner.rs`, so
  `mail_reply` only prepares a draft and the model sends it with `mail_send`.
  `mail_delete` is not gated by core, which is why it never deletes for good.

## Registration

Wrapped with `bridged(..)` in [`src/plugin.rs`](../src/plugin.rs); the skill is
[`skills/mail.md`](../skills/mail.md).
