# Files plugin

A GNOME-style file browser over the user's home. Everything is real files on
disk, sandboxed to the signed-in user's home directory; the database only
holds link-sharing records and sidebar bookmarks. It also provides the shared desktop save/open
helpers every other plugin uses.

| | |
|---|---|
| Plugin name | `files` |
| Category | `System` |
| Version / API level | `0.1.3` / `1` |
| Runtime | `process` |
| Crate | `shiny-files-plugin` |
| Database | `file_shares` (001), `file_bookmarks` (002) |
| Web surface | `plugins/files/web/plugin.js` (prefix `files-*`); widget `web/widget.js` + `web/widget.css` (prefix `files-w-`) |
| Depends on | `photon-rs` (image thumbs), `zip` / `tar` / `flate2` (archives), vendored PDF.js, `ffmpeg` (video frames) |

## What it adds

- A **Files window**: grid/list, lazy thumbnails, preview (Space), double-click
  opens a file in its owning app, upload, a `.Trash`, and a Sushi-style
  quick-look — a compact bare lightbox (rounded file, no frame) with hover arrows and a streaming video player with floating glass controls.
- **Removable drives**: USB sticks, SD cards and external disks are listed
  under the places with an eject button, mounted on insertion through udisks2
  (automount can be turned off in the window menu), and browsed as
  `@volumes/<id>/…`. `web/hud.js` polls the list for the whole session and
  raises a "Drive connected" notification. See [routes.md](routes.md#removable-drives).
- **Archives**: compress the selection to `.zip`, `.tar.gz` or `.tar`,
  extract a `.zip` / `.tar` / `.tar.gz` / `.tgz` into a new folder beside it,
  and browse an archive's contents read-only in the quick look
  (`src/archive.rs`). Entry paths that leave the folder (zip slip) are
  refused, links are never created, and archives over 100 000 entries or
  8 GB unpacked, or with a bomb-like ratio, are refused; a failed extraction
  leaves nothing behind. `.tar.xz` and `.7z` are not supported (no decoder in
  the dependency tree).
- A **desktop widget** "Recent": the latest files and their folders, a tap
  opens one in its app, with the free space on the disk
  ([window.md](window.md#widget)).
- **Bookmarks**: folders pinned to the sidebar (folder menu, path menu or
  Ctrl+D), stored per user and kept in step with renames.
- A **home per user**: `$HOME/.shiny/home/<user-id>/` with the classic folders
  (`Desktop`, `Documents`, `Downloads`, `Music`, `Pictures`, `Public`,
  `Templates`, `Videos`), provisioned by the `on_user_registered` hook and
  lazily on first use.
- With `SHINY_LINUX_USERS=true` and `SHINY_HOME_MODE=real`, the same browser
  operates on the account's **real Linux home** instead.
- The **agent tools** `file_*` (14, including `file_compress`,
  `file_extract`, `file_archive_contents` and `file_bookmarks`) and the
  `/api/files/*` routes.
- The shared helpers [`web/js/files.js`](../../../web/js/files.js):
  `saveOrDownload`, `openWithPlugin`, `onOpenFromFiles`, `pickFiles`,
  `fileFromHome`. Other plugins' exports go to the user's home through these
  instead of a browser download.
- The shell's **file dialog** ([`web/js/filePicker.js`](../../../web/js/filePicker.js))
  browses this plugin's home through `/api/files/home|list` and reads bytes with
  `/api/files/raw`. `pickFiles` opens it, and the web-app surface shim uses it for
  every `<input type=file>` inside an app window — so a Craft app's Open… works in
  the kiosk, where the web engine has no file dialog of its own.

## Home resolution

Every tool and route resolves the home from the request's `traveler_id` plus,
in Linux-user mode, the OS home core passes as `x-shiny-os-home`
(`ToolRequest::os_home` for tools). `fs_util::resolve` sandboxes every path to
that home and rejects `..`/absolute escapes.

## Source layout

```
plugins/files/
├── plugin.toml
├── skills/files.md
├── src/
│   ├── lib.rs        module wiring
│   ├── plugin.rs     manifest, routes, tools, entry
│   ├── routes.rs     /api/files/* handlers
│   ├── tools/mod.rs  14 file_* agent tools
│   ├── fs_util.rs    home provisioning, sandbox, trash, search
│   ├── archive.rs    zip / tar / tar.gz: list, extract, create, guards
│   ├── bookmarks.rs  sidebar bookmarks (file_bookmarks)
│   ├── volumes.rs    removable drives: mounts, udisks2, automount
│   └── preview.rs    MIME/type detection, render dispatch
└── web/
    ├── plugin.js     the Files window
    ├── plugin.css    the archive browser
    ├── hud.js        drive watch + "Drive connected" notification
    └── icon.svg
```

## Related

- [tools.md](tools.md) · [routes.md](routes.md) · [window.md](window.md)
- [Plugin system](../../../docs/plugins/README.md) ·
  [Data & auth](../../../docs/core/data-and-auth.md)
