# keyboard — window / surface

> [Plugin README](./README.md) · [Plugins overview](../../../docs/plugins/README.md)

The keyboard's UI is **core chrome**, implemented in `web/js/keyboard.js` (683
lines) and styled by `web/css/keyboard.css`. It is not a `web/plugin.js` window
surface — there is no tile, no title bar and no context menu. This document is
the surface contract.

## Exports

`web/js/keyboard.js` — a plain ES module (no default export).

| Export | Signature | Purpose |
|---|---|---|
| `KEYBOARD_PLUGIN` | `'keyboard'` | Plugin name constant |
| `initKeyboard()` | `() => void` | One-time init: restores saved layout, wires global events, subscribes to `plugins:changed` |
| `refreshKeyboard()` | `async () => void` | Reads the active set and mounts/unmounts the bar if the plugin's active state changed |
| `toggleKeyboard()` | `() => boolean` | Shows/hides the bar exactly like the HUD toggle; returns `false` when the plugin is not active |

Public consumers: `web/js/touchbar.js` imports `toggleKeyboard` for its `Keys`
button (`case 'keyboard'` at `web/js/touchbar.js:130`), and app startup calls
`initKeyboard()`.

## Mount lifecycle

```
initKeyboard()                         # once, at app start
  ├─ restore layout from localStorage('keyboard.lang.<traveler|default>')
  ├─ wireEvents()
  └─ on 'plugins:changed' → refreshKeyboard()

refreshKeyboard()
  ├─ activeSet = await refreshActivePlugins()
  ├─ nowActive = activeSet.has('keyboard')
  └─ if changed:  mount()  or  unmount()
```

`mount()` (`web/js/keyboard.js:603`) is idempotent (`if (bar) return`):

1. Creates `#keyboard-bar` (`role="group"`, `aria-label="Virtual keyboard"`)
   containing `.keyboard-rows`.
2. Appends it to `document.body`.
3. Calls `createHudButton()`.
4. Marks every existing `input, textarea` with `inputmode="none"`, and starts a
   `MutationObserver` that marks newly added inputs.
5. `render()`s the layout.

`unmount()` (`web/js/keyboard.js:630`) closes the bar, disconnects the observer,
removes `inputmode`/`readonly` from marked inputs, removes `#keyboard-bar` and
the HUD button, and clears state.

## DOM tree

```
body
├─ #keyboard-bar                 (+ .visible when open)
│   ├─ .keyboard-suggest          (+ .hidden without a word list or in a password field)
│   │   └─ .keyboard-suggestion ×3 (best in the middle; .is-fix = what space puts in)
│   └─ .keyboard-rows
│       ├─ .keyboard-row.keyboard-row--desktop   (function row)
│       │   └─ .keyboard-key.keyboard-key--fn.keyboard-key--desktop
│       ├─ .keyboard-row                          (letters, one per layout row)
│       ├─ .keyboard-row                          (bottom row)
│       │   ├─ .keyboard-key.keyboard-key--fn     (lang / sym)
│       │   ├─ .keyboard-key.keyboard-key--space
│       │   └─ .keyboard-key.keyboard-key--enter.keyboard-key--fn  (enter)
└─ #hud-top
    └─ #hud-keyboard-btn.icon-btn                (inserted before #settings-btn)
```

`body` also gains the `.keyboard-open` class while the bar is visible, and
`.keyboard-suggesting` while the suggestion strip shows (the clearance above
the keyboard grows by `--keyboard-suggest-h`).

### Key classes (prefix `keyboard-`)

| Class | Element |
|---|---|
| `keyboard-row` | One row of keys |
| `keyboard-row--desktop` | The Hyprland-style desktop control row |
| `keyboard-key` | Every key button |
| `keyboard-key--fn` | Function keys (shift, backspace, lang, sym, enter) |
| `keyboard-key--mono` | Language and `123`/`ABC` keys (mono uppercase labels) |
| `keyboard-key--space` | Space bar |
| `keyboard-key--enter` | Enter — the ink key |
| `keyboard-key--desktop` | Desktop control keys |
| `is-active` | Shift currently engaged (ink fill) |

Look (editorial skin, `web/css/keyboard.css`): keys are flat `--ed-pill` fills
with no border (`--ed-pill-hover` on hover); a pressed key and a latched shift
turn ink (`--ed-pill-dark`), never accent; Enter is the ink key. The bar has a
hairline top edge instead of a drop shadow. Control keys use catalog icons
(`icon()`), with their name as the accessible label: fullscreen `ui/expand`,
previous/next workspace `ui/chevron-left` / `ui/chevron-right`, new/remove
workspace `ui/plus` / `ui/minus`, focus next window `ui/loop`, shift
`ui/arrow-up`, backspace `ui/arrow-left`, Enter `ui/reply` flipped vertically
into a return arrow (the catalog has no dedicated return or backspace icon).

## Layouts

`LAYOUTS` in [`web/js/keyboardLayouts.js`](../../../web/js/keyboardLayouts.js)
has one layout for each interface language (26) plus Arabic: QWERTY, QWERTZ
(de, cs, sk, hu, hr, sl), AZERTY (fr), Nordic rows with `å æ ø ä ö` (da, sv,
fi, et), Cyrillic (ru, uk, Bulgarian phonetic), Greek and Arabic (rtl,
`noShift`). Every layout keeps three letter rows of at most twelve keys; the
letters with no room sit behind a **long press** on their base letter
(`variants`: `e` → `è é` in Italian, `z` → `ż ź` in Polish, `s` → `ș` in
Romanian). Keys carry the lower-case letter and Shift types its
`toUpperCase()`, which covers Greek and Cyrillic too.

`SYMBOL_ROWS` is the language-independent `123` page, with its own long
presses (`$` → `€ £ ¥`, `?` → `¿`, quotes → `« » „ “ ”`).

The language key (`pressKey('lang')`) cycles through the **enabled** layouts
only: Settings → Keyboard, `keyboard.settings.layouts`; by default the
interface language's, then English. The layout in use is persisted per
traveler under `localStorage['keyboard.lang.<travelerId|default>']`.

### Long press

A key with variants types on **release**: holding it 380 ms opens
`.keyboard-variants` above the key (the first one highlighted), sliding picks
one by column, letting go types it, sliding far below cancels. The key takes
pointer capture so the slide keeps reaching it. A quick tap types the plain
letter; keys without variants still type on press.

The desktop control row exposes fullscreen (`Alt+Enter`), previous/next
workspace (`Alt+,` / `Alt+.`), new/remove workspace (`Alt+N` / `Alt+Shift+N`) and
focus-next-window (`Alt+L`), all routed through `web/js/desktop.js` and
`web/js/fullscreen.js`.

## Input-target binding

An input becomes the keyboard's target when it receives DOM focus and is
editable:

- Match: `HTMLTextAreaElement`, or `HTMLInputElement` whose `type` is one of
  `text, password, email, search, number, tel, url`, or any
  `isContentEditable` element.
- `bindTarget(el)` stores the element and opens the bar.
- Text fields are edited via `selectionStart`/`selectionEnd`; contenteditable is
  edited with `document.execCommand` on desktop and a saved `Range` on touch
  (`insertCharTouch` / `backspaceTouch` / `insertParagraphTouch`), because touch
  contenteditable is blurred to suppress the OS keyboard.
- On touch, every input gets `inputmode="none"` and `readOnly = true` while the
  plugin is active.
- Edits dispatch a bubbling `input` event (`InputEvent` with
  `inputType: 'insertText'`, falling back to a plain `Event`) so app code reacts
  as if the user typed.

## Events handled

All wired once by `wireEvents()` (`web/js/keyboard.js:495`):

| Event | Target | Behaviour |
|---|---|---|
| `focusin` | document | Bind editable targets; close on entering an `IFRAME` unless pinned |
| `focusout` | document | Close when focus leaves the target (skips when `pinned` or focus moves to another editable) |
| `blur` | window | Close when the parent blurs into a same-tab iframe |
| `pointerdown` (capture) | document | Close when tapping outside the bar/HUD unless `pinned` |
| `keydown` | document | `Escape` closes the bar |
| `selectionchange` | document | Keep the saved contenteditable `Range` fresh |
| `plugins:changed` | window | `refreshKeyboard()` |
| `keyboard:settings` | window | Layouts, suggestions or autocorrect changed in Settings: re-render |
| `keyboard:dictionaries` | window | A dictionary was downloaded or deleted: re-read which languages have one |
| `locale:change` | window | Re-render (the default layouts follow the interface language) and fetch its dictionary |

The HUD button (`#hud-keyboard-btn`) toggles a **pinned** state: `pinned = true;
open()`. While pinned, blur/outside-tap/iframe handlers will not auto-close it.

## Open / close

| Function | Effects |
|---|---|
| `open()` | `visible = true`, add `.visible` + `body.keyboard-open`, `aria-pressed="true"` |
| `close()` | `visible = false`, `pinned = false`, stop backspace repeat, remove classes, `aria-pressed="false"` |

## API calls

| Call | When |
|---|---|
| `GET /api/keyboard/suggest?lang=it&word=cas` | After every key, for the word before the caret (`{ items, autocorrect, known, available }`; an answer for an older keystroke is dropped) |
| `GET /api/keyboard/dictionaries` | On activation and after a download: which languages have a dictionary |
| `POST /api/keyboard/dictionaries/:lang` | Once per language, for the interface language only (see below) |
| `POST /api/keyboard/learn { lang, word }` | A word is committed: space, Enter, punctuation, a picked suggestion, or an autocorrect taken back |
| `DELETE /api/keyboard/words?lang=it` | Forget the learned words (no UI yet) |

Fields that are not prose get no strip and teach nothing: passwords, e-mail,
URL, number and phone inputs, and anything with `spellcheck="false"` or
`autocorrect="off"` (code editors, the terminal). See
[suggestions.md](suggestions.md) for the engine.

## Suggestion strip

- The word being typed is the run of letters before the caret
  (`keyboardSuggest.js wordBefore`; an apostrophe ends a word).
- Tapping a suggestion replaces that word and adds a space.
- Space puts in the `autocorrect` when the server offered one for exactly this
  word (underlined in the middle slot). Backspace right after takes it back,
  restores the typed word, learns it, and that word is never corrected again in
  this session (`keptWords`).
- Only languages whose dictionary is on the server show the strip
  (`dictMissing`, from `GET /api/keyboard/dictionaries` and from
  `available: false` answers). Settings can turn the strip off
  (`suggestions`) or keep it without correcting on space (`autocorrect`).

## Dictionaries

Each language's dictionary is a download (see
[suggestions.md](suggestions.md#dictionaries)). The keyboard fetches only the
**interface language's**, when the plugin becomes active or the language
changes, and only once: the language goes into
`keyboard.settings.autoDownloaded`, so a dictionary the user deletes in
Settings is not fetched again behind their back. Every other language is the
user's choice in Settings → Keyboard. While a download runs the keyboard polls
the list every 2 s and announces `keyboard:dictionaries` when it is over.

## State & persistence

| State | Meaning |
|---|---|
| `bar`, `rowsEl` | DOM roots |
| `hudBtn` | Top-bar toggle |
| `active` / `visible` / `pinned` | Plugin active / bar open / manually toggled open |
| `target`, `activeRange` | Focused editable + saved contenteditable caret |
| `layoutCode`, `shift`, `symbols` | Render state |
| `markedInputs` | Inputs given `inputmode="none"`/`readOnly` |
| `repeatTimer` | Backspace auto-repeat (400 ms delay, 60 ms interval) |
| `stripEl`, `suggestion`, `suggestSeq` | Suggestion strip, the last answer and its request counter |
| `undoFix`, `keptWords` | The autocorrect Backspace can take back; words taken back |
| `dictMissing` | Languages without a dictionary on the server |
| `variantPop` | The open long-press row |

Persisted: the active layout code (`keyboard.lang.<travelerId|default>` in
`localStorage`) and the user preference `keyboard.settings`
(`{ layouts, suggestions, autocorrect, autoDownloaded }`, `preferences.js`
`getKeyboardSettings` / `setKeyboardSettings`, stored on the server like every
preference). The words the user commits are counted on the server, per
user and language (`keyboard_words`), to rank the suggestions.
