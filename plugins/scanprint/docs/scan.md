# Scan & Print: scanning

Scanning runs SANE's `scanimage` from the plugin process
([`src/sane.rs`](../src/sane.rs)); the pages wait on disk until saved
([`src/pages.rs`](../src/pages.rs)); the routes are in
[`src/scan_routes.rs`](../src/scan_routes.rs) and listed in
[routes.md](routes.md#scanning).

## Scanners

`scanimage -f '%d\t%v\t%m\t%t%n'` lists them (up to 25 s, so network
scanners answer). Left out:

- cameras: SANE's `v4l` backend and any device whose type says camera,
  webcam or video. Scanning one would switch a webcam on, so such a device
  is refused everywhere, not only hidden;
- the second copy of a network scanner that both `airscan` and `escl` see
  (`airscan` is kept: it also speaks WSD).

Two scanners with the same name get " 2", " 3" after it.

## Options

`scanimage -d DEV -A` is read for the four things the window offers:

| Option | Read as |
|---|---|
| `--mode` | Colour, Grey, Black and white, from the scanner's own words ("Color", "24bit Color", "Lineart", "Binary", ...) |
| `--source` | Glass, Feeder, Feeder both sides ("Flatbed", "ADF", "ADF Duplex", "Automatic Document Feeder") |
| `--resolution` | a list as given, or the usual values (75 to 1200) inside a range; 300 dpi unless the scanner lacks it |
| `-l -t -x -y` | the size of the glass in millimetres |

Inactive options are skipped. The options of a device are kept until the
window asks for them again.

## Scanning

One scan at a time per user, in the background: the route answers at
once, the window polls the state. `scanimage` writes PNG into
`~/.cache/liteaura-scan/<user>/incoming/`:

- a preview: the whole glass at the lowest resolution of 75 dpi or more,
  in colour;
- from the glass: one page, the crop frame turned into millimetres
  (`-l -t -x -y`); with no frame the whole glass (a scanner's own default
  area is often smaller);
- from a feeder: `--batch`, every page the feeder holds. "Out of
  documents" after at least one page is the normal end; with none it is
  "There is no paper in the feeder".

Errors are read from `scanimage`'s output: no paper, jammed, cover open,
busy, did not answer, invalid settings. A scan is stopped after ten
minutes, or when the window cancels it.

## Pages and saving

Each page keeps its PNG and a 360 px JPEG thumbnail; the order is in
`pages.json`, so pages survive a closed window or the plugin stopping for
idleness. Saving writes into `Scans` in the user's Documents folder
(`XDG_DOCUMENTS_DIR` from `~/.config/user-dirs.dirs`, else `~/Documents`),
English on disk like `Pictures/Screenshots`:

- PDF: one file, a page per scan, sized from its pixels and resolution.
  Colour and grey pages are JPEG (quality 85); black-and-white pages are
  1-bit images, deflated, so text stays sharp and small;
- JPEG or PNG: one file per page, `Scan <date> <time> 1.jpg`, `... 2.jpg`.

The name is `Scan <date> <time>` in the window's local time; a file that
exists already gets ` (2)`. Saved pages are deleted from the cache.

## Testing without a scanner

Never scan on a real device to test. SANE's `test` backend is a fake
scanner; point `scanimage` (and the server under test) at a config folder
that has only it, so no real scanner and no webcam is opened:

```sh
mkdir -p /tmp/sanetest && echo test > /tmp/sanetest/dll.conf
cp /etc/sane.d/test.conf /tmp/sanetest/       # test-picture "Color pattern" looks better
SANE_CONFIG_DIR=/tmp/sanetest scanimage -L
SANE_CONFIG_DIR=/tmp/sanetest <start a demo server>
```

Its feeder runs out after ten pages, which tests the end of a batch.
