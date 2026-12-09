# Mail — window surface

[`web/plugin.js`](../web/plugin.js), class prefix `mail-*`.

```js
export default {
  name: 'mail',
  mount: mountMailTile,
  unmount: unmountMailTile,
  getElement: getMailTileElement,
  wireEvents: wireMailEvents,
  contextMenu: mailContextMenu,
};
```

## Layout

The window wears the editorial skin shared by Dusk and Ink (after the
`web/theme-lab/v4/` Mail mockup): hairlines instead of panels, small mono
capitals for labels and metadata, grey pill buttons with a trailing arrow.

- **Window bar** (`data-window-bar`, merged with the window controls by
  `ensureWindowChrome` in `web/js/tiles.js`), in the shared order
  (`docs/core/ui-components.md`, Window layout): the account menu (the
  window's section choice), the search over the downloaded mail
  (`searchBar`, sized by `.mail-chrome-search`; a clear button empties it),
  then the actions: **New message** (the one labelled, primary button,
  pinned with `data-keep`), three icon toggles for the list (unread only,
  starred only, and the conversation view: one row per thread with a count
  badge, remembered in `localStorage` `mail.threads`), Sync and Mail
  accounts. The search and the toggles hide while no mailbox is set up.
  Picking another folder or account, or a filter, empties the search.
- **Folder rail**: the account's address (no title: the account menu in the
  bar names the mailbox), folders as
  plain rows (glyph, name, unread count in mono accent; the active folder is a
  grey pill), and a Mail accounts pill.
- **Message list** (`.mail-scroll`): no page title, it starts with the rows
  (the selected folder in the rail says where you are). 58px hairline rows:
  unread dot (accent), sender, subject + preview on one ellipsised line, mono
  time. When the list is narrower than 520px (reader open, small window) each
  row folds onto two lines (container query `mail-list`). Starred rows show a
  star; more rows load as the list scrolls near its end.
  The rail lists a **Starred** pseudo-folder (starred mail of every folder)
  under the Inbox; folders get their glyph from the server's SPECIAL-USE
  roles. A message in the Drafts folder opens in the composer.
- **Reader**: takes a column only while a message is selected
  (`.mail-shell.has-reader`); subject head (the open message's title, marked
  `data-content-title`), Reply / Forward pills, icon tools
  for Archive, Delete (to Trash; a confirmation only when it is for good) and
  Star, a More menu (Reply all, Mark unread, Move to a folder) and a close
  button, mono From / To / Date keys, the rest of the conversation as folded
  entries (`.mail-thread`), HTML or plain body, attachment pills.
  Its actions row is built once per shell and is the reader's pane bar
  (`data-pane-bar`), so it outlives the message re-renders.
- **Footer**: mono folder + message count, cache note and connection status.
- **Composer**: a modal with To / Cc / Bcc, Subject and a small rich-text
  editor (`.mail-compose-editor`, contenteditable) under a formatting bar
  (bold, italic, underline, bulleted and numbered list, quote, link, clear).
  Pasted HTML is cleaned to the same vocabulary (`compose-html.js`
  `sanitizeHtml`). Sending posts the cleaned HTML and its plain-text twin
  (`toPlainText`: quotes as `> `, lists as `-`/`1.`), so the mail is
  `multipart/alternative`. A new message starts with the account's signature;
  a reply or forward is prepared by `GET /api/mail/reply` (recipients,
  subject, threading) and gets the signature and the quoted original (a
  `blockquote type="cite"`). The compose autosaves a draft 2 s after typing
  stops, saves it at once (and to the server) when closed, and deletes it on
  send or Discard. Ctrl+Enter sends.
- **Recipient suggestions**: To, Cc and Bcc use the shared `autocomplete`
  (`web/ui/components/autocomplete.js`). As the user types, the address under
  the caret (`recipients.js` `currentToken`) is looked up, debounced, in
  `GET /api/contacts/search?q=&limit=8` when the Contacts plugin is installed
  (`refreshPluginCatalog()`), then in the addresses this window has seen:
  senders of the loaded lists, the From/To/Cc of opened messages and the
  recipients of sent mail (the most used first; kept in memory for the page
  session, no request). Contacts come first, one row per address, without the
  addresses already in the field; each row shows the avatar, the name and the
  address. Arrows move, Enter or Tab or a click picks, Escape closes the list
  (not the composer). A pick replaces the typed text with `Name <email>, `
  (`formatAddress`: separators and quotes are dropped from the name, as the
  field is split at commas). A missing or failing Contacts plugin only leaves
  its rows out, without a toast (it is left alone for a minute after an
  error).
- **Signatures**: a pencil button per account in the account manager opens a
  small rich editor; the plain version is derived from it.
- **Add-account form**: the provider list and each provider's servers come
  from `GET /api/mail/status` (`presets`, the plugin's `mail.rs` PRESETS —
  the list account setup checks against); the window keeps no copy.
- **Column widths**: the rail's and the list's end edges drag
  (`resizeHandle` from web/ui; `--mail-rail` and `--mail-list` on the shell,
  kept in localStorage as `mail.width.rail` / `mail.width.list`). The list
  always leaves the reader 320 px; double-click an edge for the default
  width. The handles hide while the panes are stacked.

### Narrow windows and phones

The list and the reader are a `paneStack` over `.mail-shell` (the rail is a
non-pane sibling). In a window up to 700px wide, or on a phone, the shell is a
column (`.mail-shell.is-stacked`): the folder rail is a strip across the top,
the list is the floor and picking a message slides the reader in over it with
the shared Back at the start of its actions row (its own Close hides there);
Back, Escape, Android's Back and the edge swipe close the message. The window
bar stays one line: the search shrinks to a short pill first
(`responsive.css`), then the trailing actions fold into its More menu, and the
account menu shows its chevron alone. Every
button in the window, the composer and the account manager has an icon, so a
phone shows icons alone.

### Motion

Fresh rows (a folder loaded, a search answered) cascade in through the shared
`listReveal(rows)` from `web/ui/index.js`, which plays the user's motion language;
re-renders for selection or read state do not replay it.

Onboarding (while no account is verified), the account manager and the composer
reuse the same grammar. Styles live in core's `web/css/tiles.css` (the Mail
section, keyed by the `mail-*` prefix, the stacked layout included); the
parts added later (the bar's search and view toggles, row badges, thread, overflow menu, composer
editor) live in the plugin's own `web/plugin.css`, loaded by
`ensureStylesheet()`; the remaining narrow-window rules live in
`web/ui/responsive.css`; strings in `web/i18n/*.json` (26 locales).

## Notifications

`mount()` polls `GET /api/mail/changes` every 10 s (memory and the local DB,
never IMAP). When the version moves it reloads the folder list and, quietly,
the open folder; mail the plugin reports as new raises a **"New mail"**
notification (sender and subject for one message), and the home badge is the
unread INBOX total of every account. A click on the notification opens the
message (`open: { account, folder, message }`, taken on `plugin:focus` or at
mount); with several, the inbox they landed in (`{ account, folder }`).
`unmount()` stops the poll. Use the core `notify()` helper —
see [notifications](../../../PLUGINS.md).

## Links in messages

An HTML message renders in a sandboxed `srcdoc` frame that cannot reach the app,
so in the kiosk its links are carried out by a click bridge: `mailFrameDocument()`
strips the message's own scripts, inline handlers and unsafe hrefs (so the frame
still runs nothing but the bridge), adds a script that reports clicks with
`postMessage`, and the window routes the URL through core's `openUrl()`
(`web/js/linkRouter.js`) — the page opens in the browser plugin, not in the
reader pane. Outside the kiosk the raw message renders exactly as before. See
[opening links](../../../PLUGINS.md) for the link-handler contract.

## Widget

`web/widgets.json` offers one desktop widget, `inbox` ("Inbox"), drawn by
`web/widget.js` with `web/widget.css` (prefix `mail-w-`). Sizes:

| Size | Shows |
|---|---|
| 2x1 | The unread count and the pencil (New message). |
| 2x2 (default) | The count, then one line per latest message: sender, subject. |
| 4x2 | The count on the left, the latest messages (sender over subject) on the right. |
| 4x4 | The count in the head, the latest messages with their time. |

The count is the INBOX unread of `GET /api/mail/changes` (memory and the
local DB, no IMAP round trip), summed over the verified accounts; the
messages are the first page of `GET /api/mail/list?account=…&folder=INBOX`
of each of them (at most four), merged newest first. Unread lines carry an
accent dot and a bolder sender; the rows that do not fit are left out.

A tap on a message opens it in the window (`plugin:focus` with
`{ account, folder, message }`, the launcher's hand-off). The pencil opens
the compose box (`{ compose: true }`; a window that is still loading its
accounts takes it on mount, like the message hand-off). With more than one
verified account the widget's settings pick "All accounts" or one
(`config.account`). No verified account: "No mail account" with a button
that opens Mail.

While the desktop is visible the widget asks `/api/mail/changes` every 30 s:
the count follows it, and the list reloads when its `version` moves. A
`mail_*` assistant action reloads it too.

## Integration

- `wireMailEvents` reacts to agent actions (e.g. an AI-sent message, a sync).
- `mailContextMenu()` contributes compose, sync, mark all read, reply, reply
  all, star, mark unread, archive and delete.

## Tests

`node plugins/mail/web/widget.test.mjs`: the Inbox widget at each size,
no account, the server down, opening a message, the compose hand-off, the
changes poll, the account setting and unmount.
`node plugins/mail/web/compose-html.test.mjs`: sanitizer, plain-text twin,
quoting, signature and address helpers. `node plugins/mail/web/recipients.test.mjs`:
the token under the caret, the pick, the seen-address book and the merged
suggestion list.

## Development

The app serves the installed copy — `data/plugins/mail/web/`, or
`PLUGINS_DIR/mail/web/` when a same-named copy exists there (it overrides the
baseline) — never `plugins/mail/web/`; copy or reinstall after editing.
