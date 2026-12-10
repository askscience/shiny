# Scan & Print: one plugin for printers and scanners

Status: phases 1 to 5 done (2026-12-10); Scan & Print 0.2.0 waits for LiteAura 0.5.1. OCR later.

## Decision

One plugin, **Scan & Print** (`plugins/scanprint`; English name, translated
by the plugin catalogue like every other plugin's), for managing printers and scanners and for scanning; plus a
small **print service in the core server**, because every app needs to print
(Browser, PDF, Word, Photos, Mail, Files) even when the plugin is not open or
not installed.

Why one plugin: most home devices are multifunction (one device, two
functions), discovery is the same (mDNS/DNS-SD on the network, `ipp-usb` on
USB) and both speak driverless protocols (IPP Everywhere, eSCL). macOS has
one "Printers & Scanners" place too.

## System stack (Linux)

| Need | Package | Role |
|---|---|---|
| Print system | `cups`, `cups-client`, `cups-filters` | queues, jobs, PDF to printer |
| USB driverless | `ipp-usb` | exposes USB multifunction devices as network IPP/eSCL |
| Discovery | `avahi-daemon` | mDNS: finds network printers and scanners |
| Scanning | `libsane1`, `sane-utils` (`scanimage`) | scanner access |
| Driverless scanners | `sane-airscan` | eSCL and WSD scanners (most devices since ~2015) |

Installed on this PC on 2026-12-10 (`--no-install-recommends`); not in the
ISO yet. **No `cups-browsed`**: printers are added when the user taps them,
not silently.

Permissions: adding or removing a printer needs the `lpadmin` group (Debian's
CUPS policy). The installer and `install-linux-session.sh` add the session
user to `lpadmin` and `scanner`. This PC's user `eev` is in neither yet; the
group takes effect for the server after a restart of `shiny.service`.

## Architecture

### Core (server, Rust): `services::printing`

- Talks IPP to the local CUPS (`http://localhost:631`, the `ipp` crate):
  printers with state, reasons (paper out, jam, offline), supply levels
  (`marker-levels`), supported options (media, duplex, colour, quality);
  jobs with state and progress. Fallback to `lpstat`/`lp` if IPP fails.
- Routes:
  - `GET /api/print/printers`: queues, default, state, options.
  - `POST /api/print`: print a file of the user's (path in their home, or an
    upload) with `{ printer, copies, pages, duplex, color, media, fit }`.
    PDF and images go as they are; other documents ask the app for a PDF
    first.
  - `GET /api/print/jobs`, `POST /api/print/jobs/:id/cancel|hold|release`.
- Watches job and printer state (IPP subscriptions or polling while jobs
  are active) and sends events: `print:job` to the windows, a notification
  when a job ends or stops ("Paper out on Office printer"), opening that job.
- A **"Save as PDF"** destination is always there, also without CUPS.

### Shared UI (`web/ui`): `printDialog`

A component every app opens with the file or a "make me a PDF" callback:
printer picker (with state), copies, page range, duplex, colour,
paper size, a preview of the first pages (pdf.js already in vendor for the
PDF plugin), Print. On a phone: a full sheet, icon buttons. The apps get a
Print entry (menu and Ctrl+P): Browser (the shell already makes a PDF of
the page), PDF, Word/Impress/Calc (their PDF export), Photos, Files, Mail.

### The plugin (`plugins/scanprint`, process plugin, Rust)

Window laid out like Music (docs/core/ui-components.md): sections in the
window bar, no page title, paneStack on a phone.

- **Devices**: printers and scanners together; a multifunction device once,
  with both functions. Found devices not yet added ("Add" with one tap:
  `lpadmin -p NAME -E -v URI -m everywhere`). For each: state, supplies,
  default, test page, remove, rename, open the device's web page.
- **Queue**: active and recent jobs (the core's), pause, cancel, print again.
- **Scan**: pick a scanner and a source (glass or feeder), quick preview at
  low resolution, crop on the preview, resolution, colour/grey/B&W, file
  type (PDF, JPEG, PNG). Several pages make one PDF (added one by one or from
  the feeder), reorder and delete pages, save into a folder (default
  `Scans` inside the user's Documents folder, a setting), open in Files.
  As with `Pictures/Screenshots`, the folder on disk has an English name
  under the XDG Documents directory (`XDG_DOCUMENTS_DIR` from
  `~/.config/user-dirs.dirs`, else `~/Documents`); the main places are shown
  translated by Files.
  Rust side: `scanimage -L` to list, `scanimage -A` parsed for options,
  `scanimage --format=png` per page, the multi-page PDF built in Rust
  (`lopdf`/`printpdf`). Preview and pages stream to the window as images.
- Later: OCR (Tesseract) for searchable PDFs; scan to Mail.

Agent tools (as built): `printers_list`, `print_jobs`, `print_file` (user confirms), `scan_document`
(source, resolution, where to save). Skills in `skills/`.

Widget: the default printer's state and supplies, active jobs; a tap opens
the queue. Notifications: open the job or the device they are about.

## Tests without a device

**No real job or scan, ever, without asking.** The PC has no printer or
scanner (2026-12-10) and none answered on the network. If discovery finds a
real device later, report it and wait for the user's OK before any print,
test page or scan.

- `ippeveprinter` (CUPS' IPP Everywhere printer simulator, package
  `cups-ipp-utils`) as a fake network printer: discovery, add, print, job
  states, paper-out.
- SANE's `test` backend (in `libsane1`, enabled through `dll.conf`) as a fake
  scanner: preview, options, multi-page.
- Rust unit tests for IPP parsing and `scanimage -A` option parsing; web
  tests; the responsive harness for the window; a demo server for the store
  screenshots (English UI, light theme, 1440x900).

## Phases

1. **System**: packages in the ISO (`EXTRA_PACKAGES` in
   `scripts/build-live-iso.sh`) and in the deb's Recommends; `lpadmin` and
   `scanner` groups for the user; docs (`docs/deployment/`).
2. **Core print service** + `printDialog` + Print in Browser and PDF first,
   then the other apps.
3. **Plugin**: Devices and Queue.
4. **Plugin**: Scan (preview, options, multi-page PDF).
5. Widget, notifications, agent tools, 26 languages, store page, docs,
   CHANGELOG; publish with `min_host` = the release that carries phase 2.

## Open questions

Decided 2026-12-10: name **Scan & Print**; scans default to `Documents/Scans`
(English on disk, as Screenshots).
