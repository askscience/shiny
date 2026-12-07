# Contacts window

## Layout

- **Bar** (the shared Window layout, `docs/core/ui-components.md`):
  - search (`searchBar`), with live accent-insensitive filtering;
  - New contact (the one labelled button; the rest are `toolButton`s);
  - selection mode;
  - import .vcf;
  - export all;
  - birthdays;
  - duplicates;
  - settings.

  On a narrow window, the secondary buttons fold into the More menu.
- **List pane:**
  - Filter chips: All, Favourites, and one chip per group. Right-click a
    group chip to rename it; an empty name removes the group from everyone.
    The row is hidden while All is the only chip (no favourites, no groups).
  - Favourites first, then sections by letter with sticky headers, and an
    A to Z rail at the edge. Tap or drag the rail to jump.
  - The sort follows the family-name or given-name setting.
- **Detail pane:**
  - Bar actions: favourite, edit, export, delete.
  - Body: a large avatar, the name, work line and groups, then phones,
    emails, addresses, websites, birthday (with the age), notes, and the
    account it syncs with.
- **Selection mode:** a bar with the count, select all, favourite, add to
  group, export, merge (two or more contacts) and delete.

## Editor

The editor appears in the detail pane. It has:
- A photo: pick an image, then drag and zoom it in a round crop. The result
  is a 512 px square JPEG.
- Name parts, nickname, prefix and suffix; company, department, title.
- Emails, phones, websites and addresses as lists. Each item has a label
  (home, work, mobile and others, or a custom label).
- A birthday, with a "year unknown" switch.
- Groups as chips, plus a new group.
- The favourite switch and the account to save the contact in.
- Notes.

## Dialogs

- **Duplicates:** likely duplicates with the reason; merge each group into
  its first contact.
- **Birthdays:** the next 90 days, and the reminder switch.
- **Settings:**
  - sort order;
  - birthday reminders;
  - vCard 4.0 for exports (otherwise 3.0; stored in the browser);
  - CardDAV accounts: add (server URL, user, password, label, upload local
    contacts), sync now, remove.

## Phone

- The panes stack (`paneStack`): the list first; opening a contact slides in
  the detail with a back button.
- There is no title bar and no bottom action bar: New and Search stay in the
  window bar.
- Pull to refresh reloads the list.

## Assistant

When a tool reads or changes a contact, the window reloads and opens it
(`agent:actions`).

## Opening a contact from elsewhere

`plugin:focus` with `{ name: 'contacts', contact_id }` (Calendar's
birthdays, a clicked birthday notification) opens that contact's detail. A
request made before the window mounts (the event, or core's
`window.__pendingPluginFocus`) is applied once the list has loaded.
