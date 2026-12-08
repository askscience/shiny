# hello — demo plugin

> Part of the Shiny plugin set · [Plugins overview](../../../docs/plugins/README.md)

`hello` is the **canonical reference plugin**. It is deliberately tiny: one
trivial agent tool, one migration file, one desktop widget, no REST routes
and no window surface.
Its job is to prove the whole plugin pipeline end-to-end — manifest parsing,
`dlopen`, `register()`, tool registration, migration application, and agent
invocation — and to serve as the smallest template a new plugin can be copied
from.

| | |
|---|---|
| **Category** | `System` |
| **Version** | `0.1.2` |
| **API level** | `1` |
| **Author** | `shiny demo` (runtime manifest) |
| **Rust crate** | `shiny-hello-plugin` → `libshiny_hello_plugin.so` |
| **Agent tools** | 1 — [`hello`](./tools.md) |
| **REST routes** | none |
| **Window surface** | none (no `web/plugin.js`) |
| **Desktop widget** | `hello`: a greeting and a counter, the reference widget ([below](#desktop-widget-step-by-step)) |
| **Database tables** | `hello_pings` (+ SDK meta `plugin_schema_versions`) |
| **Runtime dependencies** | `shiny-plugin-sdk`, `async-trait`, `serde`, `serde_json`, `semver` |

## Manifest

`plugins/hello/plugin.toml` is what the installer reads; `src/plugin.rs` builds
the `Manifest` the host holds at runtime. They differ slightly — worth knowing
when copying this plugin as a template.

| Field | `plugin.toml` | Runtime `Manifest` (`src/plugin.rs:14`) |
|---|---|---|
| `name` | `hello` | `hello` |
| `version` | `0.1.0` | `semver::Version::new(0,1,0)` |
| `api_level` | `1` | `1` |
| `entry_symbol` | `shiny_plugin_entry` | `PLUGIN_ENTRY_SYMBOL` |
| `description` | `Demo plugin registering a single 'hello' tool` | `A demo plugin that adds a single \`hello\` tool.` |
| `summary` | `Demo plugin: hello tool` | `Demo plugin: adds one \`hello\` agent tool.` |
| `author` | *absent* | `shiny demo` |
| `migrations_dir` | `migrations` | `migrations` |
| `skills_dir` | `skills` | `skills` |
| `web_dir` | `web` | `web` |
| `category` | `System` | *(not part of the runtime `Manifest`; read from TOML by the host)* |

Because `web/plugin.js` is absent, `GET /api/plugins` reports this plugin with
`surface: false` even though `web_dir` is configured. Its `widgets` array is
there all the same (from `web/widgets.json`, since `web/widget.js` exists):
a widget does not need a window.

## What's in `web/`

| File | Purpose |
|---|---|
| `icon.svg` | The plugin's icon |
| `widgets.json` | The desktop widgets the plugin offers |
| `widget.js` | Draws them (loaded once one is placed) |
| `widget.css` | Their styles, prefix `hello-w-` |
| `i18n/<lang>.json` | The widget's strings, 26 languages |
| `widget.test.mjs` | A node test of the widget with a small DOM shim |

## What it adds

At `Plugin::register` (`plugins/hello/src/plugin.rs:39`):

```rust
builder
    .persona("") // hello plugin adds no persona fragment.
    .skills("- `hello` — Say hello to someone. params: `{ name?: string }`")
    .tool_arc(shiny_plugin_sdk::tools::bridged(
        std::sync::Arc::new(crate::tool::HelloTool),
    ));
```

| Contribution | Value |
|---|---|
| **Persona** | none (`""`) |
| **Skills markdown** | one inline line (the shipped `skills/hello.md` is *not* used — the builder string is inline) |
| **Context line** | none |
| **Tool** | `hello` (wrapped in `bridged(...)`) |
| **Route** | none |
| **Cron** | none |

The shipped `plugins/hello/skills/hello.md` documents the same tool for humans;
the LLM sees the inline `.skills(...)` string above. See
[PLUGINS.md §8](../../../PLUGINS.md) for how skills markdown is folded into the
system prompt.

## Database

`migrations_dir = "migrations"` ships `plugins/hello/migrations/001_init.sql`.
The core installer runs plugin SQL with `shiny_plugin_sdk::migrations`; applied
files are recorded per-plugin in `plugin_schema_versions(plugin, file,
applied_at)`.

```sql
CREATE TABLE IF NOT EXISTS hello_pings (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    who  TEXT NOT NULL,
    at   TEXT NOT NULL DEFAULT (datetime('now'))
);
```

The demo tool does **not** currently write to `hello_pings` — the table exists to
demonstrate the migration layout. A plugin that does persist should use
`ctx.db()` (the synchronous, plugin-owned connection) rather than `ctx.pool()`.

| Table | Columns | Written by |
|---|---|---|
| `hello_pings` | `id`, `who`, `at` | *nothing yet* (layout demo) |
| `plugin_schema_versions` | `plugin`, `file`, `applied_at` | SDK migration runner |

## Source map

| File | Purpose |
|---|---|
| `plugins/hello/plugin.toml` | Installer manifest: name, version, dirs, category |
| `plugins/hello/Cargo.toml` | `cdylib` + `rlib` crate `shiny-hello-plugin` |
| `plugins/hello/src/lib.rs` | Module root; re-exports `HelloPlugin` |
| `plugins/hello/src/plugin.rs` | `Plugin` impl, runtime `Manifest`, `register()`, C entry symbol |
| `plugins/hello/src/tool.rs` | `HelloTool` — the single `Tool` impl |
| `plugins/hello/skills/hello.md` | Human-facing skill note (same contract as the tool) |
| `plugins/hello/migrations/001_init.sql` | `hello_pings` migration |
| `plugins/hello/web/icon.svg` | Plugin icon (no `plugin.js` → no window) |

## Build, package, install

The crate is a workspace member (root `Cargo.toml`), so a normal workspace build
produces the cdylib:

```bash
# From the repo root.
cargo build --release -p shiny-hello-plugin
# → target/release/libshiny_hello_plugin.so
```

Package it exactly as the installer expects (manifest + skills + migrations +
cdylib at the archive root or one level deep):

```bash
mkdir -p /tmp/pkg/hello/{skills,migrations,web}
cp plugins/hello/plugin.toml        /tmp/pkg/hello/
cp plugins/hello/skills/hello.md    /tmp/pkg/hello/skills/
cp plugins/hello/migrations/*.sql   /tmp/pkg/hello/migrations/
cp -r plugins/hello/web/icon.svg plugins/hello/web/widgets.json plugins/hello/web/widget.js \
      plugins/hello/web/widget.css plugins/hello/web/i18n /tmp/pkg/hello/web/
cp target/release/libshiny_hello_plugin.so /tmp/pkg/hello/
( cd /tmp/pkg && zip -r hello.zip hello )

curl -X POST http://localhost:8080/api/plugins/install \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -F "file=@/tmp/pkg/hello.zip"
```

## Desktop widget, step by step

- **Desktop widget** "Hello" (`hello`, sizes 2x1 and 2x2): a greeting that
  follows the hour and a counter with a + button, whose step (1, 5 or 10) is
  a setting. It is the reference implementation: copy its files to give your
  plugin a widget. The contract is in
  [docs/core/widgets.md](../../../docs/core/widgets.md).

**1. Declare it in `web/widgets.json`.**

```json
{ "widgets": [ { "id": "hello", "icon": "ui/message-circle", "sizes": ["2x1", "2x2"],
  "default": "2x1", "name": "Hello", "description": "A greeting and a counter: ..." } ] }
```

`id` is the key in `widget.js`; `icon` is a name from the icon set
(`web/ui/iconsets/*/ui/`); `sizes` are `<columns>x<rows>` (the largest is
the maximum the user can resize to); `name` and `description` are English
fallbacks. The server lists the widgets in `GET /api/plugins` only when
`web/widget.js` exists too, and the widget panel shows them whether or not
the plugin's window is open (Hello has none).

**2. Write `web/widget.js`.** Its default export maps each id to
`{ mount(root, ctx), settings(ctx)? }`:

- `mount` draws into `root`, the card's body (`.ui-widget`: a padded flex
  column; the desktop draws the glass card around it, so no background), and
  returns `{ resize(size), unmount() }`. Hello draws one layout per size,
  keyed on `root.dataset.size`, and redraws on `resize`.
- Build it from the shared pieces in `web/ui` (`widgetHead`, `iconButton`,
  and `widgetStat`, `widgetRow`, `widgetEmpty`, `widgetMeter`... for other
  widgets). Buttons are icon only, with a label for the tooltip and screen
  readers, and stop the click from reaching the card.
- `ctx.config` / `ctx.setConfig(patch)` keep the widget's own settings and
  state (Hello's `count` and `step`), saved with the layout, one per placed
  copy.
- Timers and API polls run only while `ctx.visible()`: Hello starts its
  minute timer in `ctx.onVisible(on => ...)` and stops it when the desktop is
  covered. `unmount` stops every timer and removes every listener.
- `ctx.open(args)` opens the plugin's window with a hand-off (through
  `openPluginWith` / `plugin:focus`); Hello has no window, so it does not.
- `settings(ctx)` returns the entries of the cog and the right-click menu:
  `{ label, checked?, onClick }`. The desktop does not remount a widget when
  its config changes, so Hello's entries send `hello-widget:config` and the
  mounted copies redraw.

**3. Style it in `web/widget.css`.** Load it once from `widget.js`
(`ensureCss()`, next to the module so it follows plugin updates), prefix
every class (`hello-w-`), and take colours from the theme (`var(--text)`,
`var(--text-secondary)`, `var(--accent)`) so the text reads on the glass in
light and dark themes. The card is a size container: `cqw` / `cqh` scale
with it. On a phone the home screen has four columns as wide as the screen,
so a 2x1 is about half the screen wide.

**4. Translate it in `web/i18n/<lang>.json`.** Every string goes through
`t('plugin.hello.widget.<key>', vars, 'English fallback')`; the panel reads
`plugin.hello.widget.hello.name` and `.description`. The desktop loads the
plugin's catalogue for its widgets even when the window is closed.

**5. Test it** with `node plugins/hello/web/widget.test.mjs`: it loads
`widget.js` without its imports, gives it fakes for them and a fake `ctx`,
and checks each size, the button, the settings, and that hiding and
unmounting stop the timer.

**6. Package it**: copy the whole `web/` directory into the plugin archive
(see the packaging commands above).

## Dev notes

- **Add a tool:** copy `src/tool.rs`, implement `Tool`, then add it in
  `register()` with `builder.tool_arc(bridged(Arc::new(MyTool)))`. Always wrap
  with `bridged(...)` — it moves the call onto the plugin-owned runtime (see
  [PLUGINS.md §15](../../../PLUGINS.md)).
- **C entry symbol:** `shiny_plugin_entry()` must return
  `Box::into_raw(Box::new(HelloPlugin))`; the loader transmutes and calls it.
- **Migrations are append-only** by filename order; never edit an already
  applied `.sql` file — add `002_*.sql` instead.
- **Persistence:** prefer `ctx.db()` (synchronous, single plugin thread) over
  `ctx.pool()` to avoid cross-thread SQLite frees in a cdylib.

## Tools summary

| Tool | Aliases | Step label | Params | Returns |
|---|---|---|---|---|
| [`hello`](./tools.md) | — | `Saying hello…` | `{ name?: string }` | `{ who, reply }` |

Full detail (params, returns, errors, code refs) in **[tools.md](./tools.md)**.

## Routes summary

None. `hello` registers no `RouteSpec`s and overrides no `route_handler`.
