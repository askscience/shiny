# Contacts routes

All routes need a signed-in user and only see that user's contacts. Replies
use the usual `{ success, data }` envelope, except the photo and the vCard
export, which return the raw file.

## Contacts

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/api/contacts` | `?q=` optional filter | `{ contacts, count, settings }`. Each summary row has `contact_id`, `display_name`, `given_name`, `family_name`, `company`, `title`, `email` and `phone` (the first of each), `favorite`, `groups`, `photo_url`, `birthday`, `account_id`, `letter` (index letter), `sort` and `search` (folded text for the window's local filter) |
| POST | `/api/contacts` | contact fields (see [README](README.md)), optional `photo` (data URL) | the full contact |
| GET | `/api/contacts/:id` | | the full contact |
| PUT | `/api/contacts/:id` | the fields to change; lists replace the stored ones; `add_emails`, `add_phones`, `add_groups` append; `account_id` moves it to an account (`""` = this device) | the full contact |
| DELETE | `/api/contacts/:id` | | `{ contact_id, deleted }` |
| POST | `/api/contacts/delete` | `{ ids: [] }` | `{ deleted }` |
| GET | `/api/contacts/:id/photo` | `?v=` cache buster | `image/jpeg` |
| PUT | `/api/contacts/:id/photo` | `{ data: "data:image/...;base64,..." }` | the full contact |
| DELETE | `/api/contacts/:id/photo` | | the full contact |

## Search for other windows (Mail compose)

`GET /api/contacts/search?q=<text>&limit=<n>` (default 10, at most 50).
Every word must match the name, nickname, email, phone, company, city or
group, ignoring accents and case. There is one row per email address, best
matches first; contacts without an email are left out.

```json
{ "results": [ { "contact_id": "...", "name": "Marco Rossi", "email": "marco@example.com",
                 "label": "work", "photo_url": "/api/contacts/.../photo?v=2", "favorite": true } ],
  "count": 1 }
```

Mail's compose box calls this to autocomplete To/Cc/Bcc.

## Birthdays (Calendar)

`GET /api/contacts/birthdays?from=YYYY-MM-DD&to=YYYY-MM-DD` (or `&days=n`,
default 30). `from` defaults to today and accepts `today`, `tomorrow` and
`yesterday`. The range is capped at two years.

```json
{ "from": "2026-12-01", "to": "2026-12-31", "count": 1,
  "birthdays": [ { "contact_id": "...", "name": "Anna Bianchi", "date": "2026-12-07",
                   "birthday": "1990-12-07", "age": 36, "photo_url": null } ] }
```

`age` is the age reached on `date`, or `null` when the year is unknown. A
29 February birthday falls on 28 February in common years. Calendar draws
these next to its events; clicking one opens the contact (`plugin:focus`
with `{ name: 'contacts', contact_id }`).

`POST /api/contacts/birthdays/due` takes `{ today: "YYYY-MM-DD" }` (the
client's local day). It returns today's birthdays that were not announced
yet and marks them as announced for the year. When reminders are off it
returns an empty list. `web/hud.js` uses it: every hour on servers without
push, and only to catch up after sign-in on servers with push, where the
process announces birthdays itself (see [README.md](README.md#birthday-reminders)).

## Groups, duplicates, vCard

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/contacts/groups` | | `{ groups: [{ name, count }] }` |
| POST | `/api/contacts/groups/rename` | `{ from, to }` (`to: ""` removes the group from everyone) | `{ changed }` |
| POST | `/api/contacts/groups/assign` | `{ ids, group, add: true\|false }` | `{ changed }` |
| GET | `/api/contacts/duplicates` | | `{ groups: [{ reason, contacts }], count }` |
| POST | `/api/contacts/merge` | `{ ids }` (the first is kept) | the merged contact |
| POST | `/api/contacts/import` | `{ vcf, account_id? }` | `{ created, updated, skipped, count, contact_ids }` |
| POST | `/api/contacts/export` | `{ ids?, group?, version?: "3.0"\|"4.0" }` (no ids and no group = everyone) | `text/vcard` with a `Content-Disposition` file name and an `X-Contacts-Count` header |

## Settings and CardDAV accounts

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET / PUT | `/api/contacts/settings` | `{ birthday_reminders?, sort_order?: "family"\|"given" }` | the settings |
| GET | `/api/contacts/accounts` | | `{ accounts }` (no passwords) |
| POST | `/api/contacts/accounts` | `{ url, username, password, label?, upload_local? }` | `{ account, sync }`. The address book is discovered first, so a wrong URL or password fails here |
| POST | `/api/contacts/accounts/:id/sync` | | `{ account, sync: { uploaded, downloaded, deleted_remote, deleted_local, conflicts } }` or `{ sync: { error } }` |
| DELETE | `/api/contacts/accounts/:id` | `?keep=1` (default) keeps its contacts on this device; `keep=0` deletes them | `{ account_id, deleted }` |
