# Users: account management in Settings

Status: phases 1 to 4 done (2026-12-10: helper, server routes `docs/api/users.md`, Settings › Users page, package and installer); phase 5 (Family) needs its own plan first. Decisions: admins only see the page; padlock unlock kept 5 minutes; account kinds `standard`, `admin`, later `child`.

## Decision

A **Users** page in the core Settings window, not a plugin: accounts are
part of the system, like Network or Bluetooth. **Only administrators see
it**: for everyone else the section is not in the list at all, and the
routes answer 403. Anyone can still change their own password, from the
Account section. The page exists only when LiteAura runs on Linux
accounts (`SHINY_LINUX_USERS`); without them the page is hidden.

**Administrator = member of the `sudo` group** (Debian's own meaning), so
the page and the terminal always agree on who is an admin.

## Why a new privileged helper

Each person's LiteAura server runs as that person, never as root, so it
cannot create or delete accounts. `shiny-auth` (root, socket-activated)
stays **verify-only** on purpose. A second, separate helper does account
changes:

`crates/shiny-users-helper` (root, socket-activated, `/run/shiny/users.sock`,
mode 0660 root:shiny), one JSON line in, one out, like `shiny-auth`.

| Op | Does |
|---|---|
| `list` | human accounts (uid 1000..59999 with a login shell): name, full name, admin, locked, has home |
| `create` | `adduser --disabled-password --comment` (so `EXTRA_GROUPS` gives lpadmin, scanner, video, audio, bluetooth, shiny), then the password through `chpasswd` on stdin; `admin` adds `sudo` |
| `set-password` | `chpasswd` on stdin |
| `set-admin` | `gpasswd -a/-d <user> sudo` |
| `set-name` | `usermod -c` (full name) |
| `delete` | `deluser`, then `rm -rf --one-file-system /home/<name>` when asked (`--remove-home` needs the full `perl`); the user's session is stopped first |

Rules the helper enforces itself (it trusts nothing from the server):

- The caller comes from `SO_PEERCRED`. Every change needs the caller to be
  in `sudo` **and** the caller's own password in the request, checked by
  PAM inside the helper (same rate limits as `shiny-auth`). Exception: any
  user may change **their own** password with their current one.
- Only human accounts: uid 1000..59999, never root, system users,
  `shiny-greeter` or names in `/etc/passwd` below 1000.
- New names: `^[a-z][a-z0-9_-]{0,31}$`, not taken, not reserved (Debian's
  `NAME_REGEX` too). Full name without control characters or `:`/`,`.
- Never remove the last administrator (demote or delete), never delete the
  caller's own account, never delete a signed-in user without stopping the
  session first.
- Passwords: at least 8 characters; never logged, never returned; passed
  on stdin only.
- `SHINY_USERS_DRY_RUN=1` reports the commands instead of running them.

Installed like `shiny-auth` (`scripts/install-linux-auth.sh` grows a users
part), in the live image and in the `liteaura` package.

## Server (Rust)

`src/services/users_helper.rs` (client) and `src/api/users.rs`:

- `GET /api/users` (admins only): the list, plus `me`.
- `GET /api/users/me/admin`: whether the caller is an admin (decides if
  Settings shows the section).
- `PUT /api/users/me/password` `{current, password}`: own password, for
  everyone (the Account section).
- `POST /api/users` `{username, full_name, password, admin, auth}`.
- `PUT /api/users/:name/password` `{password, auth}`.
- `PUT /api/users/:name/admin` `{admin, auth}`, `PUT /api/users/:name/name`.
- `DELETE /api/users/:name?keep_home=1` `{auth}`.

`auth` is the admin's password for that one call (the helper checks it).
The login screen lists the system's accounts itself (`/api/auth/unix-users`),
so a new person appears there at once; their LiteAura profile is made on
their first sign-in, as for any Linux account.

## Window (JS, draw only)

Settings, section **Users** (after Account), shared `web/ui` controls:

- List: avatar, full name, username, "Administrator" and "You" badges.
- A padlock in the section header (icon button): unlocking asks the admin
  password once; it is kept in memory for 5 minutes and sent with each
  change, then forgotten (the helper still checks every call). Locked: the
  list is read-only.
- The section is registered only when `/api/users/me/admin` says yes; a
  standard user never sees it. Account gets "Change password" for everyone.
- `+` (icon button): name, username (suggested from the name), password
  twice with a strength hint, Standard / Administrator.
- A row opens its pane: change password, Administrator toggle, Remove
  (dialog: keep the home folder, or delete it with everything in it).
- Phone: paneStack like the other sections, icon-only buttons.
- 26 languages; no em dashes in copy.

## Testing

Never create, change or delete a real account on this PC to test.

- Helper: unit tests for the rules (names, last admin, self-delete, uid
  range) and the command lines it builds; integration tests in dry-run.
- Real `adduser`/`deluser` only inside a throwaway container or chroot.
- Server and window in a separate demo server with a fake helper socket.

## Phases

1. `shiny-users-helper` with rules, tests and install script.
2. Server routes and client; login screen picks up new accounts.
3. Settings › Users window, desktop and phone, 26 languages.
4. Live image and package, docs (`docs/core/data-and-auth.md`), CHANGELOG,
   release.
5. Family (own plan before code): see below.

## Phase 5: Family (child accounts)

- **Account kind `child`**, made by an admin, never admin, with an age band
  (under 9, 9-12, 13-17). The rules live in a root-owned file
  (`/etc/liteaura/family/<user>.toml`, written by the helper), never in the
  child's own preferences, so the child cannot change them.
- **Deny by default**: plugins declare their content in `plugin.toml`
  (OARS, below); a plugin that does not is not there for a child. The core
  always blocks Terminal, plugin installs, system settings and purchases
  for children.
- **Filters**: Videos, Music, podcasts and radio hide explicit items; Mail
  optionally limited to approved contacts; daily screen time and bedtime.
- **Browser (reuse open lists, no engine of our own)**:
  - Category domain lists loaded into the existing adblock-rust engine
    (`shiny-filter`, blocked in-process by the shell's interceptor), fetched
    and refreshed like EasyList: **UT1 Blacklists** (Toulouse 1 Capitole;
    adult, gambling, dating, violence...; CC BY-SA, check the version in the
    archive and credit it) and the **Block List Project** (Unlicense). The
    parent picks the categories.
  - Family DNS over HTTPS in the child's shell only, `SecureOnly` (no
    fallback): `QWebEngineGlobalSettings::setDnsMode` (Qt 6.6+; the system
    has 6.8.2), default **CleanBrowsing Family** (free service, blocks adult
    sites, proxies and VPNs, forces SafeSearch and YouTube Restricted Mode).
  - Our own SafeSearch too, so we do not depend on one service: the
    interceptor rewrites search URLs (Google `safe=active`, Bing
    `adlt=strict`, DuckDuckGo `kp=1`) and sends `YouTube-Restrict: Strict`.
  - Not used: image classifiers (NSFWJS: heavy, wrong often), proxy-era
    filters (DansGuardian, squidGuard: dead, blind to HTTPS).
  - Limit to state: domain lists cannot tell a harmless video from a bad
    one inside the same site; YouTube relies on Google's Restricted Mode.
- **Plugin age declaration**: OARS (Open Age Ratings Service, the open
  standard GNOME's malcontent uses) in `plugin.toml`, not a format of our
  own.
- **Assistant**: the core adds a fixed instruction (talking with a child of
  that age: suitable language, no adult topics, no personal data, suggest
  asking a parent) that the child cannot remove from settings or chat, and
  removes risky tools (file deletion, terminal, unfiltered web search).
- **Parents**: a summary of screen time and apps used; not the child's
  chats by default. Everything stays on the computer.
- The interface says plainly that this helps parents and is not foolproof.

## Later

Automatic login, guest account, per-user disk quotas.
