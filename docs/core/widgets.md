# Desktop widgets

Widgets are small live cards on the desktop, under the windows, and on the
phone's home screen above the apps: the clock and weather, what Music is
playing, the video to continue, today's events, open tasks, CPU and memory.
Any plugin can offer some; the user picks which ones to place, where, and how
big, within the sizes each widget allows.

| Module | Role |
|---|---|
| `web/js/widgets/widgetHost.js` | The layer, mounting, edit mode, the widget panel, saving |
| `web/js/widgets/widgetGrid.js` | Pure rules: sizes, the cell grid, collisions, free spots, the stored shape (tested by `web/js/tests/widgetGrid.test.mjs`) |
| `web/js/widgets/coreWidgets.js` | Widgets with no plugin: the clock with the weather |
| `web/ui/components/widget.js` | Content pieces for widgets: `widgetHead`, `widgetMeter`, `widgetEmpty`, `widgetRow` |
| `web/css/widgets.css` | The cards, edit mode, the bar, the panel, the phone block |

## Where they show

- **Desktop.** `#desk-widgets` sits in `#app` just before `#tile-grid`, at the
  same level, so windows cover it. Cells are 92 px with 14 px gaps; the
  number of columns and rows follows the screen. A workspace that holds a
  window hides the layer (`is-covered`) and the widgets stop polling. On a
  smaller screen than the one a layout was made on, widgets that no longer
  fit flow into the first free spot (`arrange()`): a view, the stored layout
  is not rewritten.
- **Phone.** `launcher.js` puts the block from `phoneWidgetsElement()` under
  the search field of the home screen: four columns as wide as the screen,
  as many rows as needed. The phone has its own layout.
- Not in the wearable face or the window overview.

## Managing them (as in KDE)

- **Edit mode**: right-click the empty desktop (or a widget) → *Edit
  widgets*; on a phone, press and hold the home screen or a widget. The
  windows step aside, the grid shows as dots, and a bar offers *Add
  widgets*, the layout mode and *Done* (Escape also leaves).
- **The widget panel** (*Add widgets*): every widget of the core and of the
  installed plugins (open or not), with a search, category chips (the plugins'
  categories) and the sizes each allows. Drag one onto the desktop (the drop
  spot shows dashed, red where it does not fit) or click it to place it in
  the first free spot. On a phone it is a bottom sheet and a tap adds.
- **On a widget** in edit mode: drag to move; the round handle bottom right
  resizes, snapping to the widget's allowed sizes and never past its
  largest (the badge reads e.g. `2×2 · max 4×2`); the bin removes it, the
  cog opens its settings when it has any. Widgets never overlap: a drop
  that does not fit is refused.
- **Right-click a widget** (outside edit mode): its settings, *Remove*, and
  *Edit widgets*.

## Same on every workspace, or one per workspace

The bar's layout button (desktop only) switches between **Same on every
workspace** (one shared layout, the default) and **Different on each
workspace**. Per workspace, layouts are saved by the workspace's **number**
(1, 2, 3…): the second workspace shows layout 2 whatever windows it holds,
and removing a workspace lets the next one take its number. Switching to
per-workspace copies the shared layout into each existing workspace that has
none yet; switching back keeps the per-workspace layouts stored for later.

## Saving

One per-user preference, `desktop.widgets` (`getWidgetStore()` /
`setWidgetStore()` in `preferences.js`, synced to `/api/preferences`):

```json
{
  "mode": "shared",
  "shared": [{ "id": "w…", "plugin": "music", "widget": "now-playing", "x": 0, "y": 0, "w": 4, "h": 2, "config": {} }],
  "ws": { "2": [] },
  "phone": []
}
```

`x`, `y`, `w`, `h` are cells; `config` is the widget's own settings
(`ctx.setConfig`). `normalizeStore()` drops anything malformed.

## Writing a widget (plugins)

A plugin declares its widgets in `web/widgets.json`:

```json
{
  "widgets": [
    { "id": "now-playing", "icon": "ui/music", "sizes": ["1x1", "2x2", "4x2", "4x4"], "default": "4x2",
      "name": "Now playing", "description": "The song or station playing, with its controls" }
  ]
}
```

`sizes` are `<columns>x<rows>`; the largest is the maximum. `name` and
`description` are fallbacks for `plugin.<name>.widget.<id>.name` /
`.description` in the plugin's catalogue. `GET /api/plugins` returns the
array as `widgets` when `web/widget.js` exists too, and the panel lists it
whether or not the plugin's window is open.

`web/widget.js` is loaded once a widget of the plugin is placed (with the
plugin's digest as a cache key, so an update remounts it):

```js
import { widgetHead, widgetEmpty } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

export default {
  'now-playing': {
    mount(el, ctx) {
      // el: the card's body (.ui-widget); add ui-widget--bleed for a picture.
      // ctx.size {w,h}; ctx.config / ctx.setConfig(patch); ctx.open(args)
      // opens the window (args go through openPluginWith / plugin:focus);
      // ctx.visible() and ctx.onVisible(cb) → off: poll only while visible.
      return { resize(size) {}, unmount() {} };
    },
    // Optional: entries for the cog and the right-click menu.
    settings(ctx) { return [{ label: '…', checked: true, onClick() {} }]; },
  },
};
```

Draw a layout per size (the card is a size container: `cqw` / `cqh` work),
keep buttons icon only, and put every string in the plugin's catalogue. A
widget that throws shows "Widget not available" without touching the rest.
