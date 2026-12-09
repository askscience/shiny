# Keyboard — architecture

The virtual keyboard contributes no agent tools; its only REST routes serve
the word suggestions over the keys ([suggestions.md](suggestions.md)). Its clickable bar is **chrome-integrated** — the UI lives in
core, not in the plugin folder.

```
plugins/keyboard/
├── plugin.toml         name, api_level, description
├── src/plugin.rs       registers the suggestion routes, nothing for the AI
├── src/suggest.rs      the suggestion engine (fst word list, typo ranking)
├── src/languages.rs    the 26 languages: script, word-list source, elision
├── src/prepare.rs      raw word counts → clean dictionary (per language)
├── src/store.rs        downloaded dictionaries on disk, download jobs
├── src/routes.rs       /api/keyboard/suggest, /learn, /words, /dictionaries
├── migrations/         keyboard_words (learned words)
├── words/              it.txt test fixture + credits
└── web/icon.svg         identity icon
```

There is no `web/plugin.js` and no `skills/`: the keyboard is not a tile window.
The bar is rendered by core's
[`web/js/keyboard.js`](../../../web/js/keyboard.js) with styles in
`web/css/keyboard.css`, and the HUD toggle is core chrome. The plugin exists so
the keyboard is an installable/activatable unit with an identity icon and a
category.

## Why it is chrome, not a tile

The keyboard bar sits at the **bottom of the screen** and types into whatever
input is focused, across every window. That is chrome behaviour, not a
window/tile, so it does not follow the `mount()/unmount()` window contract.
This is the "chrome surface contract" still on the roadmap in
[PLUGINS.md §20](../../../PLUGINS.md): the goal is for chrome plugins like
`keyboard` (and `traveler`'s map/dock) to ship their surface entirely inside
their own folder.

## Layouts

One layout per interface language plus Arabic, in core's
`web/js/keyboardLayouts.js`, with long-press accent variants. Settings →
Keyboard (`web/js/settings/keyboard.js`) chooses which layouts the language
key cycles through, turns suggestions and autocorrect on or off and downloads
or deletes each language's dictionary; the same section sets the physical
keyboard (`/api/physical-keyboard`, core, not this plugin).

## Related

[README](README.md) · [window](window.md) ·
[plugin system](../../../docs/plugins/README.md).
