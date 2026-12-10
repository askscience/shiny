# Scan & Print: printers, print queue and scanning

The `scanprint` plugin is where printers are added, looked after and
emptied of stuck jobs. Printing itself is a core service (`/api/print`,
see [`docs/api/print.md`](../../../docs/api/print.md)) so every app prints
through the same dialog even without this plugin; the plugin adds the
admin side, the queue window and the notifications' destination.
Scanning comes in phase 4 of [`plans/print-and-scan.md`](../../../plans/print-and-scan.md).

| | |
|---|---|
| Plugin name | `scanprint` (shown as "Scan & Print", `web/js/pluginName.js`) |
| Category | `System` |
| Version / min host | `0.1.0` / `0.5.1` (needs the core print service) |
| Runtime | `process` (`bin/shiny-plugin-scanprint`), idle-stopped after ten minutes |
| Crate | `shiny-scanprint-plugin` |
| Database | none: CUPS holds printers and jobs |
| Web surface | `web/plugin.js` (prefix `sp-*`), `web/plugin.css` |

## What it adds

- The window: Devices and Queue ([window.md](window.md)).
- The `/api/scanprint/*` routes ([routes.md](routes.md)).
- The destination of the core's print notifications (Printed, Could not
  print, paper jam, out of paper, door open, out of ink, offline): a click
  opens the Queue on that job ([architecture.md](architecture.md#notifications)).

## Needs on the system

CUPS with `cups-filters` (driverless "everywhere" model), `ippfind`
(`cups-ipp-utils`) for discovery, `avahi-daemon` and `libnss-mdns` so
`lpadmin` can reach `name.local` printers, and the user in `lpadmin` to
change printers. The live image and the `liteaura` package's Recommends
bring them ([`docs/deployment/packages.md`](../../../docs/deployment/packages.md)).

## Tests

```sh
cargo test -p shiny-scanprint-plugin          # discovery parsing, queue names, admin errors, test page
cargo run -p shiny-scanprint-plugin --example testpage /tmp/test.pdf   # look at the test page
cargo test --bin shiny print_watch            # the notification watcher's decisions
```

Never print on a real device to test: use CUPS' simulator as in
[`docs/api/print.md`](../../../docs/api/print.md#testing-without-a-printer).
