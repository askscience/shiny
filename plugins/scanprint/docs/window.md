# Scan & Print: the window

Laid out as Music: the sections (Devices, Queue, Scan) are a segmented
control in the window bar (icons only on phones), with a refresh button at
the end. No page title.

## Devices

A list of printers, then "Found nearby" for driverless printers not added
yet (with Add, for admins). A row shows a status dot (ready, printing,
stopped or a problem), the location and a Default badge. On phones the
list and the detail are a `paneStack`.

The detail shows the state in words, Print a test page, Make default,
Pause or Resume, ink and toner levels, model, location, paper and address,
then the printer's own web page, Rename, Set location and Remove (with a
confirmation). Admin actions are hidden for other users.

## Queue

In progress (pending, held, printing, stopped) and Finished (last ones
first). Running jobs can be held, released or cancelled; finished ones
printed again (CUPS Restart-Job, while CUPS keeps the file). The list
polls every three seconds while a job is running, else every fifteen.

## Scan

`web/scan.js`. Settings on the left (on a phone below the preview):
scanner, source (Glass, Feeder, Feeder both sides: only those the scanner
has), colour (Colour, Grey, Black and white), resolution and Save as (PDF,
one file; JPEG or PNG, one per page). The choices are remembered in
`localStorage` (`scanprint.scan`).

The preview shows the whole glass. Dragging on it draws the crop frame;
the frame moves when dragged and resizes from its corners; double-click
(or the expand button) takes the whole glass again. A scan from the feeder
takes whole pages, so the frame hides.

Preview, Scan and Save are icon buttons in the window bar, next to
refresh (look for scanners again). While a preview or scan runs, the
preview shows it with Cancel. Pages scanned so far are a strip under the
preview, numbered, with move back, move forward and delete; a trash button
deletes them all. After Save the strip says where the file went, with a
button that opens Files on it.

Devices lists the scanners too; tapping one opens Scan with it.

## Opening on something

`openPluginWith('scanprint', args)` accepts `{section: 'devices'|'queue'}`,
`{section: 'scan'}`, `{job}` (Queue, scrolled to and marking that job),
`{printer}` (Devices, that printer's detail) and `{scanner}` (Scan, with
that scanner). Print notifications send `{section: 'queue', job}`.
