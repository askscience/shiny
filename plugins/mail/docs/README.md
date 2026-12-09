# Mail plugin

An IMAP + SMTP mail client with a local cache. The Mail window configures
accounts, reads, files and writes mail; the AI uses the `mail_*` tools. Mail
is cached locally so list/read/search are instant, and every account's INBOX
is kept current by a long-lived IMAP session.

| | |
|---|---|
| Plugin name | `mail` |
| Category | `Office` |
| Version / API level | see `plugin.toml` / `1` |
| Crate | `shiny-mail-plugin` (`libshiny_mail_plugin.so`) |
| Database tables | `mail_accounts`, `mail_messages`, `mail_sync_state`, `mail_folders`, `mail_drafts`, `mail_signatures`, `mail_fts` (FTS5) |
| Web surface | `plugins/mail/web/plugin.js` (prefix `mail-*`) |
| Depends on | `io-email` (IMAP/SMTP) |

## What it adds

- The `mail_*` tools ([tools.md](tools.md)).
- 25 `/api/mail/*` routes ([routes.md](routes.md)).
- The Mail window: accounts, folders, message list, reader/composer
  ([window.md](window.md)).
- Links inside HTML messages open in the browser plugin (the sandboxed reader
  frame carries a click bridge — see [window.md](window.md)).
- A **"New mail"** notification (sender and subject) when mail arrives; a
  click opens that message (with several new ones, the inbox they landed in).
- Threads, reply all, drafts, star/unread, move/archive, rich-text compose
  with signatures, full-text search.
- Recipient suggestions in To/Cc/Bcc from the Contacts plugin (when it is
  installed) and from addresses already seen in mail
  ([window.md](window.md)).
- **Desktop widget** "Inbox": the unread count, the latest messages and a
  pencil for a new one ([window.md](window.md#widget)).

## Credentials

Account passwords are **encrypted at rest** (AES-256-GCM, stored as
`enc:v1:<nonce||ciphertext>`). The 32-byte key is generated on first use at
`data/mail.key` (mode 0600) or at `SHINY_MAIL_KEY_FILE` when set. Rows written
before encryption existed are migrated when the account is loaded and once at
plugin load, so no manual step is needed. Responses never contain the
password, and losing the key file means the stored passwords must be entered
again.

## Sessions and sync

The plugin is a process plugin that is **never idle-stopped** (`run` without
`idle_stop`): it has to hear new mail.

- `src/session.rs`: one worker thread and one IMAP connection per verified
  account, started at load (`sync::start_all`) and when an account is added or
  verified. Jobs (sync, flag, move, append, ...) run on that connection; when
  the server has `IDLE` the worker idles on INBOX between jobs (refreshed every
  9 minutes; a job interrupts it), otherwise it polls `STATUS INBOX` every 2
  minutes. A dropped link reconnects with backoff (5 s doubling to 10 min); a
  connection unused for a minute is checked with `NOOP` first.
- `src/sync.rs`: incremental folder sync. `UIDVALIDITY`, `UIDNEXT` and
  (with `CONDSTORE`) `HIGHESTMODSEQ` are stored per folder in
  `mail_sync_state`; an unchanged folder costs one `STATUS`. New UIDs are
  fetched from `UIDNEXT` in batches (8 MB / 25 messages, headers only for
  messages over the size limit), flag changes with `CHANGEDSINCE`, expunges
  by comparing UID sets. Writes go to the DB in one transaction per sync. A
  folder older than 60 s is refreshed in the background when listed.
- The folder list (with SPECIAL-USE roles and counts) lives in
  `mail_folders`, refreshed on a manual sync or when older than 15 minutes:
  actions never re-list folders.
- The window learns about changes through `GET /api/mail/changes`, a version
  counter in memory plus unread counts from the DB (no IMAP), polled every
  10 s. Core has no plugin push channel; one would replace this poll.

## Threads, drafts, search

- Message-ID, In-Reply-To and References are stored per message; `thread_id`
  is the root of the References chain (or of the parent's thread), so the
  conversation view (`threads=1`) groups by it. Replies and forwards carry
  `In-Reply-To`/`References` (`compose.rs`, `mail::build_raw`).
- Drafts (`drafts.rs`) are saved in `mail_drafts` on every autosave and
  mirrored to the server's Drafts folder with `APPEND` (at most every 20 s,
  or at once when the compose closes); the previous server copy is expunged.
  Sending with `draft_id` deletes both. Attachments are not stored in drafts.
- Search uses the `mail_fts` FTS5 table (external content over
  `mail_messages`, kept by triggers; migration 003 builds it from the
  existing cache). Words are prefix terms, accents are ignored, `from:`,
  `to:`, `cc:` and `subject:` narrow a word. A failing FTS query falls back
  to `LIKE`.
- Delete moves to Trash (SPECIAL-USE `\Trash`); only mail already in Trash
  (or on an account without one) is removed for good, and only from the
  window. Archive moves to `\Archive` (Gmail: `\All`, else a folder named
  Archive, created when missing). Moves use `MOVE`, or `COPY` + `UID EXPUNGE`.

## Sign-in

OAuth2 (XOAUTH2) is not supported: Gmail, Outlook.com, Yahoo, iCloud and
Fastmail work with app passwords, and the add-account form explains how to
make one for the chosen provider.

## Desktop search

Mail takes part in the launcher's search with `search = "off"` in
`plugin.toml`: mail is private, so nothing reaches the index until the user
turns Mail on in Settings (see
[desktop-search.md](../../../docs/core/desktop-search.md)). `src/search.rs`
turns a cached message into an item keyed by its cache row id
(`account:folder:uid`): the subject as the title, the sender and the date as
the subtitle, and the plain text as the body (quoted lines and the "wrote:"
line above them dropped, HTML stripped when there is no text part). The host
keeps the body only when the user also allows contents. Messages in the
Trash, Junk and Drafts folders stay out. The full list sends the 20000 newest
messages.

The index follows the cache: `cache::delete_uids` removes what is moved,
deleted or expunged; `cache::upsert_message` sends a message fetched on
demand; `sync::sync_folder` sends what each sync wrote in batches of 200 and
removes what a UIDVALIDITY purge dropped; `mail::delete_account` removes the
account's messages. An item opens with `{ "account", "folder", "message" }`
(the account id, the folder and the UID); the window switches to that account
and folder and opens the message (`showMessage`, from `plugin:focus` or
`window.__pendingPluginFocus`).

## Source layout

```
plugins/mail/
├── plugin.toml
├── skills/mail.md
├── migrations/{001_init.sql,002_cache.sql,003_threads_flags_drafts_fts.sql}
├── src/{lib,plugin,routes,tools/mod,mail,cache,crypto,attach}.rs
├── src/{imap,session,sync,compose,drafts,search}.rs
└── web/{plugin.js,plugin.css,compose-html.js,compose-html.test.mjs,icon.svg}
```

## Related

[tools](tools.md) · [routes](routes.md) · [window](window.md) ·
[plugin system](../../../docs/plugins/README.md).
