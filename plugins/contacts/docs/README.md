# Contacts plugin

An address book for LiteAura: people with photos, several labelled emails,
phones and addresses, groups and favourites; accent-insensitive search with
an A to Z index; vCard import and export; duplicate suggestions and merging;
birthdays with an optional reminder on the day; optional two-way CardDAV sync.

| | |
|---|---|
| Plugin name | `contacts` |
| Category | `Office` |
| Version | `0.1.0` |
| Runtime | `process` (binary `shiny-plugin-contacts`, `idle_stop` 10 minutes) |
| Crate | `shiny-contacts-plugin` |
| Database tables | `contacts_contacts`, `contacts_accounts`, `contacts_tombstones`, `contacts_settings` |
| Web surface | `web/plugin.js` (window), `web/hud.js` (birthday reminders), prefix `contacts-*` |

## What it adds

- The `contacts_*` agent tools and the `contacts` skill ([tools.md](tools.md)).
- The `/api/contacts/*` routes ([routes.md](routes.md)), including two meant
  for other plugins:
  - `GET /api/contacts/search?q=` gives name + email suggestions for Mail's
    compose autocomplete.
  - `GET /api/contacts/birthdays?from=&to=` lists birthdays in a date range
    for Calendar.
- The Contacts window: list and detail, with a phone layout ([window.md](window.md)).
- A "Birthday today" notification ([Birthday reminders](#birthday-reminders)).
  It is on by default and can be turned off in the settings.
- The window opens a contact when another app asks (`plugin:focus` with
  `{ name: 'contacts', contact_id }`, sent by Calendar and by a clicked
  birthday notification), also when the window was closed.
- **Desktop widget** "Favourites": the favourite contacts as round tiles
  (photo or initials); a tap opens the contact ([window.md](window.md#widget)).

## Birthday reminders

Each birthday is announced once a year, by whoever claims it first
(`store::claim_birthday`):

- **Servers with push** (`plugin-notify`, see
  [process-plugins.md](../../../docs/plugins/process-plugins.md#host-calls-push-notifications)):
  `src/announcer.rs` runs in the process from `on_load`. From 08:00 local
  time (and again every 30 minutes while the process is up) it claims
  today's birthdays and pushes a `reminder` notice for each with
  `host::notify` (dedupe key `birthday:<id>:<year>`; clicking it opens the
  contact). Core shows it. When no desktop of that user is open
  (`delivered: 0`) it releases the claim, so the next sign-in announces it.
  The process keeps its ten-minute idle stop: before stopping, the host asks
  it when to start again and it answers the next 08:00 (`host::wake_at`).
  `web/hud.js` only catches up: once 20 s after sign-in and when the push
  stream reconnects, through `POST /api/contacts/birthdays/due`.
- **Older servers**: the process has no one to push to and starts no loop;
  `web/hud.js` asks `POST /api/contacts/birthdays/due` 20 s after start and
  then every hour.

## Contact model

A contact has these fields:
- Name parts: `prefix`, `given_name`, `middle_name`, `family_name`, `suffix`.
- `nickname`, plus an optional `display_name` override. Without it, the
  display name falls back to the name parts, then the nickname, company,
  email and phone.
- Work: `company`, `department`, `title`.
- Labelled lists stored as JSON: `emails`, `phones`, `urls` (each
  `{label, value}`) and `addresses` (each
  `{label, street, city, region, postal_code, country}`).
- `birthday`: `YYYY-MM-DD`, or `--MM-DD` without a year.
- `notes`, `groups` (free labels) and `favorite`.
- A square JPEG photo of at most 512 px. Uploads are centre-cropped and
  resized by `src/photo.rs`, after the window's own crop step.

Other stored data:
- `search_text`: an accent-folded copy of the searchable fields, used by
  `LIKE` per word.
- Sort keys by family name and by given name.
- CardDAV state: `account_id`, `remote_href`, `remote_etag` and `dirty`.

Accent folding (`src/text.rs`, mirrored in `web/model.js`) works like this:
1. Decompose with NFD.
2. Drop combining marks.
3. Lowercase.
4. Spell out letters that do not decompose: ß→ss, æ→ae, œ→oe, ø→o, ł→l and others.

So "Elodie" finds "Élodie", and "strasse" finds "Straße".

## vCard

`src/vcard.rs` reads vCard 2.1, 3.0 and 4.0. It handles:
- folded lines and quoted-printable;
- Apple `itemN.` groups with `X-ABLabel` custom labels;
- base64 or `data:` photos;
- `CATEGORIES`, `UID`, and `X-LITEAURA-FAVORITE`.

It writes 3.0 or 4.0, folded at 75 octets with CRLF line ends. Import
matches cards by `UID`: an existing contact is updated, or skipped when
nothing changed.

## CardDAV sync

Each account stores its URL, user name and password. The password is
encrypted with AES-256-GCM, with the same scheme as Mail. The key is in
`data/contacts.key`, or in the file named by `SHINY_CONTACTS_KEY_FILE`.

Adding an account:
1. The address book is discovered from the URL itself, then its home set,
   the principal, or `/.well-known/carddav`.
2. Optionally, the local contacts are uploaded to it.
3. A first sync runs.

A sync (`carddav::sync`) runs these steps in order:
1. Push local deletions (tombstones) with `If-Match`.
2. PUT dirty cards. New cards are sent with `If-None-Match: *`. A `412`
   counts as a conflict, and the server copy wins.
3. Compare etags from `PROPFIND`, then download changed cards with
   `addressbook-multiget`.
4. Delete local cards that are gone from the server.

Syncs run when the window opens (accounts last synced more than 15 minutes
ago), from the window's sync button, and from `contacts_sync`. There is no
background timer, because the process stops when idle.

## Desktop search

Contacts takes part in the launcher's search (`search = "titles"` in
`plugin.toml`, see [desktop-search.md](../../../docs/core/desktop-search.md)).
`src/search.rs` turns each contact into an item of kind `contact`: the display
name as the title, the job title and organisation (or the first email, or the
first phone) as the subtitle, and the nickname, department, emails, phones,
addresses, websites, groups, birthday and notes as the body (kept only when
the user allows contents for Contacts). Picking it opens the window with
`{ "contact_id": id }`.

`store::insert`, `store::update` and `store::delete` send each change as it is
written, so the routes, the tools and a merge follow without extra code. Bulk
writers use `insert_quiet`, `update_quiet` and `delete_quiet` and send one
batch at the end: the vCard import (`ops::import`), the group rename and
assignment, the CardDAV sync (`carddav::sync` collects what it wrote and
deleted and sends it even when the sync fails halfway) and the removal of an
account with its contacts. The full list (up to 20000 contacts, the most
recently changed first) answers a rebuild.

The window opens a contact handed to it by `plugin:focus` or
`window.__pendingPluginFocus` (`onFocus`, `takePendingFocus`), the same
hand-off Calendar's birthdays and pushed notices use.

## Source layout

| File | Role |
|---|---|
| `src/plugin.rs` | Plugin manifest: persona, skill, context line, routes, tools |
| `src/model.rs` | `Contact`, input parsing (`ContactInput::from_json`), JSON shapes |
| `src/store.rs` | Database access, search, groups, settings |
| `src/ops.rs` | Operations shared by routes and tools (create, update, import, export, merge, birthdays) |
| `src/text.rs` | Accent folding, phone keys, index letters |
| `src/vcard.rs` | vCard parser and writer |
| `src/announcer.rs` | Pushes today's birthdays from the process (servers with push) |
| `src/birthdays.rs` | Birthday occurrences in a range (29 February falls on the 28th in common years) |
| `src/dupes.rs` | Duplicate suggestions and merging |
| `src/photo.rs` | Photo decode, square crop, resize, JPEG |
| `src/carddav.rs` | Accounts, CardDAV client, discovery, sync |
| `src/search.rs` | Items for the desktop search |
| `src/crypto.rs` | Password encryption |
| `src/home.rs` | Confined reads and writes in the user's home (tools) |
| `src/routes.rs`, `src/tools/mod.rs` | HTTP routes and agent tools |
| `web/plugin.js`, `web/model.js`, `web/plugin.css`, `web/hud.js` | Window, pure helpers, layout, reminders |

## Tests

- `cargo test -p shiny-contacts-plugin`: folding, the model, store, vCard
  roundtrips (Apple, 2.1, 4.0), birthdays, duplicates, photos, crypto,
  import and merge, and an end-to-end CardDAV sync against an in-memory
  fake server.
- `node plugins/contacts/web/model.test.mjs`: the window helpers.
- `node plugins/contacts/web/widget.test.mjs`: the Favourites widget (sizes,
  favourites or the first contacts, initials and photos, a tap, reloads).
- `node web/js/tests/i18n.test.mjs`: the catalogues.
