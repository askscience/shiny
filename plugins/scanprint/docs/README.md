# Scan & Print: printers, print queue and scanning

The `scanprint` plugin is where printers are added, looked after and
emptied of stuck jobs. Printing itself is a core service (`/api/print`,
see [`docs/api/print.md`](../../../docs/api/print.md)) so every app prints
through the same dialog even without this plugin; the plugin adds the
admin side, the queue window and the notifications' destination.
Scanning goes through SANE's `scanimage` ([scan.md](scan.md)).

| | |
|---|---|
| Plugin name | `scanprint` (shown as "Scan & Print", `web/js/pluginName.js`) |
| Category | `System` |
| Version / min host | `0.2.0` / `0.5.1` (needs the core print service) |
| Runtime | `process` (`bin/shiny-plugin-scanprint`), idle-stopped after ten minutes |
| Crate | `shiny-scanprint-plugin` |
| Database | none: CUPS holds printers and jobs; unsaved scans live in `~/.cache/liteaura-scan/<user>/` |
| Web surface | `web/plugin.js` (prefix `sp-*`), `web/scan.js` (the Scan section), `web/plugin.css`, `web/hud.js` (confirms the assistant's prints), `web/widget.js` |

## What it adds

- The window: Devices, Queue and Scan ([window.md](window.md)).
- Scanning into `Documents/Scans` as PDF, JPEG or PNG ([scan.md](scan.md)).
- The `/api/scanprint/*` routes ([routes.md](routes.md)).
- Agent tools to list printers and jobs, print a file (the user confirms)
  and scan a document, plus the Printer widget ([tools.md](tools.md)).
- The destination of the core's print notifications (Printed, Could not
  print, paper jam, out of paper, door open, out of ink, offline): a click
  opens the Queue on that job ([architecture.md](architecture.md#notifications)).

## Needs on the system

CUPS with `cups-filters` (driverless "everywhere" model), `ippfind`
(`cups-ipp-utils`) for discovery, `avahi-daemon` and `libnss-mdns` so
`lpadmin` can reach `name.local` printers, and the user in `lpadmin` to
change printers. The live image and the `liteaura` package's Recommends
bring them ([`docs/deployment/packages.md`](../../../docs/deployment/packages.md)).
Scanning needs `sane-utils` (`scanimage`) and, for network scanners,
`sane-airscan`; USB scanners need the user in `scanner`.

## Tests

```sh
cargo test -p shiny-scanprint-plugin          # discovery, queue names, admin errors, test page, SANE options, pages and PDF
cargo run -p shiny-scanprint-plugin --example testpage /tmp/test.pdf   # look at the test page
cargo test --bin shiny print_watch            # the notification watcher's decisions
```

Never print or scan on a real device to test: use CUPS' simulator as in
[`docs/api/print.md`](../../../docs/api/print.md#testing-without-a-printer)
and SANE's test scanner as in [scan.md](scan.md#testing-without-a-scanner).
