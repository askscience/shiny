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
