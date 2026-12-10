# Scan & Print: REST routes

Registered in [`src/plugin.rs`](../src/plugin.rs), served by
[`src/routes.rs`](../src/routes.rs). All need a signed-in user; the ones
marked admin need a LiteAura admin. The CUPS user is the caller's OS
identity, else the server's `$USER`. Printers, jobs and printing itself
are the core's `/api/print` routes ([`docs/api/print.md`](../../../docs/api/print.md)).

| Method | Path | Body | Admin | Purpose |
|---|---|---|---|---|
| `GET` | `/api/scanprint/discover` | none | | Driverless printers on the network or USB not added yet: `{found: [{uri, name, make_model, location, host, usb}]}`. |
| `POST` | `/api/scanprint/printers` | `{uri, name?, location?}` | yes | Add a printer with the "everywhere" model; answers `{queue}`. |
| `DELETE` | `/api/scanprint/printers/:name` | none | yes | Remove the queue. |
| `POST` | `/api/scanprint/printers/:name/default` | none | yes | Make it the default printer. |
| `POST` | `/api/scanprint/printers/:name/pause` | none | yes | Stop printing (jobs wait). |
| `POST` | `/api/scanprint/printers/:name/resume` | none | yes | Print again and accept jobs. |
| `POST` | `/api/scanprint/printers/:name/details` | `{info, location?}` | yes | Rename (the shown name) and set the location. |
| `POST` | `/api/scanprint/printers/:name/test` | `{when?}` | | Print the plugin's A4 test page; answers `{job}`. |

## Discovery

`ippfind` browses `_ipp._tcp` and `_ipps._tcp` (print subtype) for three
seconds. The two entries of one printer (by UUID, else name and host) are
merged, keeping `ipps`. A printer whose URI already backs a queue is left
out, comparing host (local names as `localhost`) and port (631 when
missing). USB printers appear through `ipp-usb`, which serves them as IPP
on `localhost`.

## Adding

The queue name comes from the shown name: letters, digits and `_`, unique
among the queues (`Desk_printer`, `Desk_printer_2`). Only `ipp://` and
`ipps://` URIs are accepted; names and locations lose control characters.
`lpadmin` runs with a 90 second limit (it asks the printer for its
capabilities); if it fails the half-made queue is removed.

## Errors

A refused admin action answers `{success: false, error, data: {reason}}`:

| Status | `reason` | When |
|---|---|---|
| `403` | `not_allowed` | The user is not in `lpadmin`. |
| `400` | `unreachable` | The printer did not answer. |
| `400` | `invalid` | A bad URI, name or queue. |
| `400` | `failed` | Anything else CUPS reported. |

## Scanning

All for any signed-in user; pages belong to the caller (their LiteAura
user id) and are written into their home (the OS identity's, else the
server's `$HOME`). See [scan.md](scan.md).

| Method | Path | Body / query | Purpose |
|---|---|---|---|
| `GET` | `/api/scanprint/scanners` | none | `{available, scanners: [{device, label, kind}]}`. Cameras are left out. Network scanners take a few seconds. `available` is false without `scanimage`. |
| `GET` | `/api/scanprint/scan/options` | `device` | `{options: {modes, sources, resolutions, resolution, width_mm, height_mm}}`; a mode or source is `{value, kind}` (`color`/`gray`/`lineart`, `flatbed`/`feeder`/`duplex`). |
| `GET` | `/api/scanprint/scan` | none | The state: `{busy, error, added, preview, pages, folder}`. |
| `POST` | `/api/scanprint/scan/preview` | `{device}` | Start a preview: the whole glass at about 75 dpi, in colour. |
| `POST` | `/api/scanprint/scan/page` | `{device, mode?, source?, resolution?, area?}` | Start a scan: one page from the glass (`area` = `[x, y, w, h]`, fractions of the glass), or every page from a feeder. |
| `POST` | `/api/scanprint/scan/cancel` | none | Stop the running preview or scan. |
| `GET` | `/api/scanprint/scan/image/:name` | none | `preview` (PNG), a page's thumbnail `p-N` (JPEG) or the page `p-N-full` (PNG). |
| `POST` | `/api/scanprint/scan/pages/:name/move` | `{to}` | Move a page to position `to`. |
| `DELETE` | `/api/scanprint/scan/pages/:name` | none | Delete one page. |
| `DELETE` | `/api/scanprint/scan/pages` | none | Delete every page. |
| `POST` | `/api/scanprint/scan/save` | `{format: pdf\|jpeg\|png, name?, stamp?}` | Write the pages into `Documents/Scans` and forget them: `{files, folder}`, paths relative to home. |

Starting answers the state with `busy` set (`preview` or `scan`); the
window reads `GET /api/scanprint/scan` until `busy` is null, then `error`
says why it failed, if it did. A second start while one runs answers
`409`. Refused scans answer `{success: false, error, data: {reason}}` with
`reason` one of `missing`, `invalid`, `busy`, `no_paper`, `jammed`,
`cover_open`, `unreachable`, `cancelled`, `timed_out`, `failed`.
