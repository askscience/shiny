# Scan & Print: agent tools, widget and HUD

## Agent tools

Registered in [`src/plugin.rs`](../src/plugin.rs), implemented in
[`src/tools.rs`](../src/tools.rs). The skill the model reads is
[`skills/scanprint.md`](../skills/scanprint.md) ("print this", "why
didn't it print?", "scan a page").

| Tool | Params | Returns |
|---|---|---|
| `printers_list` | none | `{ available, printers }`: name, label, `state` (ready, printing, paused), `default`, `problems` (IPP reasons), ink levels, location, model |
| `print_jobs` | `finished?: bool` (true) | `{ active, finished }`: id, title, printer, state, pages, `reasons`, times |
| `print_file` | `path`, `printer?` (name or label), `copies?` (1 to 99), `pages?` ("1-3, 5"), `two_sided?`, `grey?` | `{ pending: true, request, path, title, printer, printer_label, copies, pages, two_sided, grey, problems }` |
| `scan_document` | `scanner?`, `source?: glass\|feeder\|duplex`, `mode?: color\|gray\|bw`, `resolution?` (300), `format?: pdf\|jpeg\|png`, `name?` | `{ files, scanner }` (paths under `Documents/Scans`) |

Aliases: `list_printers`, `printer_status`; `print_queue`, `print_status`;
`print_document`, `print`; `scan`, `scan_page`.

`print_file` only accepts a file in the caller's home (relative paths are
taken from there; `..` and links out of it are refused). `two_sided` is
dropped when the printer cannot print on both sides.

`scan_document` uses the same scan code as the window but its own work
folder, so it never touches pages the user has open in the Scan section,
and answers `busy` while the window is scanning. It scans at once: the
skill tells the model to use it only when the user asks to scan now.

## Confirming `print_file`

The tool never prints. It checks the file and the printer and returns
`pending`. [`web/hud.js`](../web/hud.js), loaded whenever the plugin is
installed, sees the outcome in `agent:actions`, asks with the shared
confirmation dialog ("Print Invoice.pdf on Desk printer?", with copies
and problems when there are any) and, only on OK, posts the request to the
core `POST /api/print`, which checks everything again. A toast says
"Sent to the printer" or why it failed. Each `request` is handled once.

After `scan_document` the HUD only shows a toast with the folder: a scan
saves a file and spends nothing, so there is nothing to confirm.

## Widget

`web/widgets.json` declares one widget, `printer` ("Printer"), at 2x1,
2x2 and 4x2 ([`web/widget.js`](../web/widget.js), styles in
[`web/widget.css`](../web/widget.css)):

- 2x1: the default printer's name and status (Ready, Printing, Paused,
  or the problem in words).
- 2x2: adds the ink or toner meters, or a note when the printer reports
  none.
- 4x2: adds the active jobs and a Scan button that opens the Scan section.

It polls `GET /api/print/printers` and `/api/print/jobs` every 5 s while
there are active jobs and every 30 s otherwise, and says so when the print
service is not available. A click opens the plugin on Devices or, with
active jobs, on the Queue.
