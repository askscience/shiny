# Printing

The system print service every window shares. The server speaks IPP to the
local CUPS over its Unix socket (`/run/cups/cups.sock`, or `CUPS_SERVER` when
it is a path); the client is [`crates/shiny-print`](../../crates/shiny-print).
Routes: [`src/api/print.rs`](../../src/api/print.rs). Windows never talk to
CUPS: they open the shared print dialog
([`web/js/printDialog.js`](../core/web-ui.md)), which calls these routes.

CUPS knows the caller by the socket's credentials, so a user lists, cancels
and holds only their own jobs. Jobs are sent as the account's Linux name
when Linux accounts are on, else as the server's `$USER`.

Nothing here adds or removes printers: that is the Scan & Print plugin's
job (it needs the `lpadmin` group, see
[packages.md](../deployment/packages.md#printing-and-scanning)).

## Routes

| Method | Path | What it does |
|---|---|---|
| `GET` | `/api/print/printers` | `{available, printers}`. `available` is false when CUPS is not running; with no queues `printers` is `[]`. |
| `POST` | `/api/print` | Print a file in the user's home. |
| `POST` | `/api/print/document` | Print the request body. |
| `POST` | `/api/print/spool` | A fresh spool path to render a PDF into. |
| `GET` | `/api/print/spool/:name` | A spooled PDF, for the dialog's preview. |
| `GET` | `/api/print/jobs` | The user's active jobs; `?done=1` adds finished ones. |
| `POST` | `/api/print/jobs/:id/:action` | `cancel`, `hold`, `release` or `restart` (print a finished job again while CUPS keeps it); answers the job as it is now. |

### Printer

```json
{
  "name": "Office", "info": "Office printer", "location": "Hall",
  "make_model": "HP OfficeJet 8010", "state": "idle",
  "reasons": ["toner-low"], "accepting": true, "is_default": true,
  "device_uri": "ipp://office.local/ipp/print",
  "color": true, "duplex": true,
  "media": ["iso_a4_210x297mm", "na_letter_8.5x11in"],
  "media_default": "iso_a4_210x297mm",
  "media_options": [{ "id": "iso_a4_210x297mm", "label": "A4" }],
  "markers": [{ "name": "Black", "color": "#000000", "level": 18, "kind": "ink-cartridge" }]
}
```

- `state`: `idle`, `printing` or `stopped`.
- `reasons`: CUPS `printer-state-reasons` without their `-report`,
  `-warning` or `-error` severity (`media-empty`, `offline`, `paused`...).
- `media_options`: the paper sizes with the short name people know, made by
  the server (`media_label` in the crate), so windows never name sizes.
- `markers`: ink, toner and waste boxes; `level` is 0-100 or `null` when
  the printer cannot tell.

### Print options

`POST /api/print` takes JSON; `POST /api/print/document` takes the same
fields as query parameters and the document as the body, its
`Content-Type` naming the format (`application/pdf`, `image/jpeg`,
`image/png`, `text/plain`, `application/postscript`; anything else is sent
as `application/octet-stream` for CUPS to detect).

| Field | Meaning |
|---|---|
| `path` | `/api/print` only: a home-relative path, or an absolute one that resolves inside the home (symlinks followed). |
| `printer` | The queue `name`. Required. |
| `copies` | 1-99, default 1. |
| `pages` | Ranges like `1-3, 5, 8-` (an open end runs to the last page); empty prints all. |
| `sides` | `one-sided`, `two-sided-long-edge` or `two-sided-short-edge`. |
| `color` | `false` prints in grey. |
| `media` | A PWG media keyword from the printer's `media`. |
| `title` | The job name shown in queues. |

Both answer `{job, printer}`. Documents are limited to 512 MB by the client
(and 160 MB by the server's body limit for `/api/print/document`).

### Spool

A window that has to make the PDF first (the Browser printing a page) asks
`POST /api/print/spool` for `{path, name}`, writes the PDF at `path`
(`<home>/.cache/liteaura-print/<uuid>.pdf`), shows it with
`GET /api/print/spool/:name`, then prints it with `POST /api/print`. A
spooled file is deleted once CUPS has it; spool files older than an hour
are swept when a new path is handed out.

### Job

```json
{
  "id": 12, "printer": "Office", "title": "Report.pdf",
  "state": "printing", "reasons": ["job-printing"], "user": "anna",
  "created": 1796901858, "completed": null, "pages": 2
}
```

`state`: `pending`, `held`, `printing`, `stopped`, `canceled`, `aborted` or
`completed`. Times are Unix seconds.

### Notifications

A job sent through `POST /api/print` is followed until it ends
(`src/services/print_watch.rs`): Printed, Could not print, and once each
paper jam, out of paper, door open, out of ink and offline. They are sent
only while the Scan & Print plugin is installed, and open its Queue on the
job. See `plugins/scanprint/docs/architecture.md`.

### Errors

| Status | When |
|---|---|
| `400` | CUPS is not running, a bad option, a path outside the home, a file that is not a regular file. |
| `401` | CUPS refused the request. |
| `404` | No such printer, job, file or spool name. |

## Testing without a printer

Never print on a real device to test. CUPS ships a simulated printer:

```sh
/usr/sbin/ippeveprinter -p 8631 "LiteAura Test" &
sudo lpadmin -p LiteAura_Test -E -v ipp://localhost:8631/ipp/print -m everywhere
cargo run -p shiny-print --example probe            # list printers and jobs
cargo run -p shiny-print --example probe LiteAura_Test some.pdf
sudo lpadmin -x LiteAura_Test                        # when done
```
