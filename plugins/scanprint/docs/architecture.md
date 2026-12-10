# Scan & Print: how it fits

## Split between core and plugin

| Core (always there) | Plugin |
|---|---|
| `crates/shiny-print`: IPP over `/run/cups/cups.sock` | `lpadmin`, `cupsenable`, `cupsaccept`, `ippfind` |
| `/api/print`: printers, jobs, printing, spool | `/api/scanprint`: discover, add, remove, default, pause, details, test page |
| The print dialog in `web/ui` | The Devices and Queue window |
| `src/services/print_watch.rs`: job notifications | The notifications' destination |

Admin tools are separate programs because CUPS checks `lpadmin` membership
for them; the plugin runs as the user, so CUPS decides, never the plugin.

## Notifications

When the core sends a job to CUPS (`POST /api/print` or a spooled
document) it starts a watcher for that job: every three seconds for five
minutes, then every fifteen, for at most twelve hours. It tells:

- Printed, when the job completes;
- Could not print, when CUPS aborts it;
- once per problem while the job waits: paper jam, out of paper, door
  open, out of ink or toner, printer offline (from the job's and the
  printer's state reasons).

A held or cancelled job says nothing. Notifications go out only while
`scanprint` is installed, as that is where a click lands: the Queue, on
that job. Texts are `print.notify.*` keys in the core's 26 languages.
