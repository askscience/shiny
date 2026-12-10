# Users

People's accounts on this computer, for Settings › Users. Routes:
[`src/api/users.rs`](../../src/api/users.rs); client of the root helper:
[`src/services/users_helper.rs`](../../src/services/users_helper.rs); the
helper itself and its rules: [`crates/shiny-users-helper`](../../crates/shiny-users-helper)
and [data-and-auth.md](../core/data-and-auth.md#the-shiny-users-helper-settings--users).

Only with Linux accounts (`SHINY_LINUX_USERS`). The helper knows the caller
by this server's uid, so every route first checks that the signed-in person
is the account the server runs as; anyone else gets `403 forbidden`.
Administrators are the `sudo` group.

Every change carries the caller's own password in `auth`; the helper checks
it with PAM (ten tries a minute). A wrong password is `403 denied`, never
`401`, so it does not sign the person out.

## Routes

| Method | Path | Body | What it does |
|---|---|---|---|
| `GET` | `/api/users/me` | | `{available, name, admin}`. Never fails: `available` is false without Linux accounts, without the helper or from someone else's session. Settings shows the Users section only when `admin`. |
| `GET` | `/api/users` | | Administrators: `{me, users: [{name, uid, full_name, admin}]}`, people's accounts only. |
| `POST` | `/api/users/unlock` | `{auth}` | Administrators: checks the password when the padlock opens (`denied` when wrong). Nothing is kept on the server. |
| `POST` | `/api/users` | `{username, full_name, password, admin, auth}` | New account with the person groups (and `sudo` when `admin`). It shows on the login screen at once. |
| `PUT` | `/api/users/:name/password` | `{password, auth}` | `me` for your own (`auth` = current password); administrators for anyone. |
| `PUT` | `/api/users/:name/admin` | `{admin, auth}` | Administrators. Never the last one. |
| `PUT` | `/api/users/:name/name` | `{full_name, auth}` | Your own (`me`) or, for administrators, anyone's. |
| `DELETE` | `/api/users/:name` | `{remove_home, auth}` | Administrators; never yourself or the last administrator. Answers `{user, home_kept, home}`. |

`POST /api/users` also takes `kind` (`standard`, `admin`, `child`) and, for
a child, `born` (`YYYY-MM`, under 18) and `country` (ISO 3166-1 alpha-2).
`GET /api/users` reports each account's `kind`.

## Family (child accounts)

Administrators, from their own session (rules and helper ops:
`docs/core/data-and-auth.md`, "Family: child accounts"):

| Method | Path | Body | Notes |
|---|---|---|---|
| `GET` | `/api/users/:name/family` | | Rules, `age`, `band`, today's `status`, running `exceptions`; from the server also `apps` (`name`, `title`, `min_age`, `social`, `allowed`, `reason`), the country's `laws`, `social_block` (with `consent_possible`), the band's `categories` and the `effective_categories`. |
| `PUT` | `/api/users/:name/family` | `{rules, auth}` | The whole rules object; exceptions kept, consent dated. |
| `POST` | `/api/users/:name/family/allow` | `{what, value, duration, auth}` | `what`: `site`, `app`, `social`, `minutes`, `bedtime`; `duration`: `hour`, `today`, `always`. |
| `POST` | `/api/users/:name/family/revoke` | `{what, value, auth}` | Takes an exception back. |
| `GET` | `/api/users/:name/family/usage` | | The last 7 local days, newest first (unused days as 0): minutes and top apps. |

The child's own session:

| Method | Path | Body | Notes |
|---|---|---|---|
| `GET` | `/api/family/me` | | `{child: false}` for adults; for a child its `status`, `age`, `band`, `assistant`, effective `web` (categories with the country's `social` rule), the `social` law in force and the `hidden` plugins with a reason (`system`, `parent`, `unrated`, `age`, `law`). |
| `POST` | `/api/family/tick` | `{app}` | One active minute (sent while the screen is used and not locked): `{status, counted, ended}`. |

### Trophies

The child's own session:

| Method | Path | Body | Notes |
|---|---|---|---|
| `GET` | `/api/family/trophies` | | `{trophies, given, earned_count, total, garden, share, fresh}`; hidden trophies not yet earned have `id: null`. |
| `POST` | `/api/family/trophies/share` | `{share}` | Lets the parent see the earned trophies. |
| `POST` | `/api/family/trophies/seen` | | Clears `fresh`. |
| `POST` | `/api/family/event` | `{event, value}` | Something done, for the trophies: `{trophies}` newly earned. Pages may send `signout`, `blocked` (a host), `eye_break`, `theme`, `wallpaper`, `avatar`, `about_secret`, `scan`, `route`, `place`, `earth_view`, `continent`, `words` (a count), `song`, `radio_country`, `book`, `tasks_done`, `tidy`; anything else answers 400. `continent` takes `"lat,lon"` and the server names the continent. A no-op on an adult's account. |

The parent (an administrator; changes need `auth`):

| Method | Path | Body | Notes |
|---|---|---|---|
| `GET` | `/api/users/:name/family/trophies` | | The parent's own trophies (`given`) always; the earned ones only when the child shares them. |
| `POST` | `/api/users/:name/family/give` | `{icon, name, message, auth}` | One of the 24 pictures, a name (40 characters at most), a message (200). |
| `POST` | `/api/users/:name/family/give-again` | `{id, auth}` | |
| `POST` | `/api/users/:name/family/take-back` | `{id, auth}` | Undo: removes one giving, the trophy when it was the last. |

What the server enforces for a child (`src/services/family.rs`, rules
re-read within 2 seconds of a change):

- Plugins: hidden from the active set (their tools and skills too),
  refused by `/api/plugins/activate`, and their routes and `/plugins/<name>/`
  files answer 403 `family`. Terminal, Installer and Updates never; a plugin
  without a `[content_rating]` (OARS 1.1) in `plugin.toml` is hidden; the
  rating's minimum age must fit the child's age; social apps (OARS
  `social-*`) are hidden below the country's legal age
  (`packaging/family-rules.json`, `in_force` entries only) unless the
  parent consented where the law allows it or gave a `social` exception.
- System changes answer 403 `family`: network, Bluetooth, display, remote
  access, installing or refreshing plugins, model downloads (reading stays
  allowed).
- Assistant: a fixed block after every other text (age-suited style, no
  adult content, no personal data, no getting around the rules), no shell,
  no system tools, strict safe search; `assistant.enabled = false` turns it off.

## Errors

`{success: false, error, code}`; `ApiError.code` in the web client.

| Status | `code` |
|---|---|
| 400 | `invalid_user`, `invalid_name`, `invalid_password`, `bad_request` |
| 403 | `forbidden`, `denied` (wrong or missing password), `self` |
| 403 | `family` (not allowed on a child's account) |
| 404 | `not_found`, `not_child` |
| 409 | `exists`, `last_admin` |
| 429 | `rate_limited` |
| 503 | `unavailable` (helper not installed or not answering) |
| 500 | `failed` (a command failed; a half-made account is undone) |

## Testing

Never against this computer's accounts. Run the helper in dry run against
a fake system and point a demo server at it:

```sh
SHINY_USERS_SOCK=/tmp/u/users.sock SHINY_USERS_DRY_RUN=1 SHINY_USERS_ROOT=/tmp/u/fake \
  SHINY_USERS_DEMO_PASSWORD=demo \
  target/debug/shiny-users-helper      # /tmp/u/fake/etc/{passwd,group}
SHINY_LINUX_USERS=true SHINY_USERS_SOCK=/tmp/u/users.sock ... target/debug/shiny
```

`SHINY_USERS_DEMO_PASSWORD` replaces PAM, so the padlock opens with `demo`
instead of a real password; the helper refuses to start with it unless it
is a dry run on a fake system. The fake `passwd` needs the account the
demo server runs as (its uid is the caller), in `sudo` to be an
administrator.

The real commands are tried by `scripts/test-users-helper.sh` in a
throwaway Debian.

A demo child: give the fake system a `/etc/liteaura/family/<user>.json`
and start the demo server with `SHINY_FAMILY_USER=<user>
SHINY_FAMILY_ROOT=/tmp/u/fake` (honoured only when the real account has no
rules, so it can never lift a real child's).
