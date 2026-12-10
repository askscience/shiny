# Scan & Print: the window

Laid out as Music: the sections are a segmented control in the window bar
(icons only on phones), with a refresh button at the end. No page title.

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

## Opening on something

`openPluginWith('scanprint', args)` accepts `{section: 'devices'|'queue'}`,
`{job}` (Queue, scrolled to and marking that job) and `{printer}` (Devices,
that printer's detail). Print notifications send `{section: 'queue', job}`.
