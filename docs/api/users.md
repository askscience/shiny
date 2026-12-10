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

## Errors

`{success: false, error, code}`; `ApiError.code` in the web client.

| Status | `code` |
|---|---|
| 400 | `invalid_user`, `invalid_name`, `invalid_password`, `bad_request` |
| 403 | `forbidden`, `denied` (wrong or missing password), `self` |
| 404 | `not_found` |
| 409 | `exists`, `last_admin` |
| 429 | `rate_limited` |
| 503 | `unavailable` (helper not installed or not answering) |
| 500 | `failed` (a command failed; a half-made account is undone) |

## Testing

Never against this computer's accounts. Run the helper in dry run against
a fake system and point a demo server at it:

```sh
SHINY_USERS_SOCK=/tmp/u/users.sock SHINY_USERS_DRY_RUN=1 SHINY_USERS_ROOT=/tmp/u/fake \
  target/debug/shiny-users-helper      # /tmp/u/fake/etc/{passwd,group}
SHINY_LINUX_USERS=true SHINY_USERS_SOCK=/tmp/u/users.sock ... target/debug/shiny
```

The real commands are tried by `scripts/test-users-helper.sh` in a
throwaway Debian.
