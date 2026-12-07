# Monitor: the window

[`web/plugin.js`](../web/plugin.js), helpers in
[`web/model.js`](../web/model.js), layout in
[`web/plugin.css`](../web/plugin.css).

## Window bar

Laid out like every window (`docs/core/ui-components.md`, Window layout):
the sections, a segmented switch **Overview** and **Processes** (icons
alone on a phone, `data-keep`); in Processes, the process search
(`searchBar`: name, command, user or PID) and **Tree** (children under
their parents; a search keeps a match's ancestors); then **Pause**, which
stops polling until it is pressed again (and Refresh, on a phone). The
view, the sort and the tree choice are kept in `localStorage`.

## Overview

A grid of cards, each with a mono kicker, a big figure and, where there is
a history, a sparkline (one series, the accent colour, a readout of the
value under the pointer):

- **Processor**: use, a bar per core (tooltip: use and clock), clock and
  maximum, load average.
- **Memory**: used of total, cache, swap.
- **One card per GPU**: busy, video memory, temperature, clock, power.
- **Temperatures**: the primary sensor of each category (processor,
  graphics, SSD, battery), the fans, and **All sensors** to unfold every
  sensor, hottest first. 80 °C shows in the warning colour, 90 °C in the
  error colour.
- **Disks**: read and write sparklines, free space per mount, rates per
  disk.
- **Network**: download and upload sparklines, rates per interface.
- **Battery** (when there is one): level, state, power, time left or to
  full, health.
- **Local AI and heavy GPU use** (when there is any): model runtimes and
  processes holding a lot of video memory.
- **Busiest processes**: the top five by CPU.

A process row in a card opens it in Processes.

## Processes

A list pane and a detail pane (`paneStack`): side by side when the window
is wide, one at a time when it is narrow or on a phone (the detail slides
in with a Back button).

- The list starts with its column headers: the search and Tree are in the
  window bar, and there is no count.
- Column headers sort (Name, User, CPU, Memory, PID; a second press
  reverses). Narrow, User and PID move under the name.
- The detail shows the command line, PID, parent, user, state, CPU,
  memory, threads, video memory and GPU use, the local AI kind, and
  **End process** (SIGTERM) and **Force quit** (SIGKILL), each behind a
  confirmation. Protected processes have both disabled, with the reason.

## Phone

The window bar keeps the switch, Refresh (phone only, `.monitor-phone-only`)
and Pause as icons; there is no bottom action bar. The processes list and
its detail are one pane at a time.

## Polling

About once a second for the overview and every two seconds for the list,
only while the tile is mounted, on screen (`getClientRects()`), the page
visible and the window not paused. Closing the window stops it.
