import { controlButton } from '../ui/components/button.js';
/**
 * keyboard.js — the Keyboard plugin's frontend.
 *
 * A virtual multi-language keyboard bar at the bottom of the screen. It acts
 * like a normal keyboard: whatever editable element (chat input, Word editor,
 * settings fields…) gains focus becomes its input target. On touch devices
 * the native OS keyboard is suppressed while the plugin is active.
 *
 * The plugin itself contributes nothing to the agent (no skills/tools) —
 * this module only exists when `isPluginActive('keyboard')`.
 */
import { refreshActivePlugins } from './activePlugins.js';
import { apiFetch, getTraveler } from './api.js';
import { SUGGEST_LANGS, wordBefore, suggestsFor, stripOrder } from './keyboardSuggest.js';
import {
  cycleFocusActive, createWorkspace,
  removeWorkspace, switchWorkspace,
} from './desktop.js';
import { toggleWindowFullscreenActive } from './fullscreen.js';
import { icon, setIcon } from '../ui/index.js';
import { t } from './i18n.js';

export const KEYBOARD_PLUGIN = 'keyboard';

const TOUCH = window.matchMedia('(pointer: coarse)').matches;

/* ── Layouts ────────────────────────────────────────────────── */

const LAYOUTS = [
  {
    code: 'en', label: 'EN', dir: 'ltr',
    rows: [
      ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
      ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
    ],
  },
  {
    code: 'it', label: 'IT', dir: 'ltr',
    rows: [
      ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'è'],
      ['z', 'x', 'c', 'v', 'b', 'n', 'm', 'ù'],
    ],
  },
  {
    code: 'es', label: 'ES', dir: 'ltr',
    rows: [
      ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ñ'],
      ['z', 'x', 'c', 'v', 'b', 'n', 'm'],
    ],
  },
  {
    code: 'fr', label: 'FR', dir: 'ltr',
    rows: [
      ['a', 'z', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
      ['q', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'm'],
      ['w', 'x', 'c', 'v', 'b', 'n', 'è'],
    ],
  },
  {
    code: 'de', label: 'DE', dir: 'ltr',
    rows: [
      ['q', 'w', 'e', 'r', 't', 'z', 'u', 'i', 'o', 'p', 'ü'],
      ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', 'ö', 'ä'],
      ['y', 'x', 'c', 'v', 'b', 'n', 'm'],
    ],
  },
  {
    code: 'ru', label: 'RU', dir: 'ltr',
    rows: [
      ['й', 'ц', 'у', 'к', 'е', 'н', 'г', 'ш', 'щ', 'з', 'х'],
      ['ф', 'ы', 'в', 'а', 'п', 'р', 'о', 'л', 'д', 'ж', 'э'],
      ['я', 'ч', 'с', 'м', 'и', 'т', 'ь', 'б', 'ю'],
    ],
    shiftRows: [
      ['Й', 'Ц', 'У', 'К', 'Е', 'Н', 'Г', 'Ш', 'Щ', 'З', 'Х'],
      ['Ф', 'Ы', 'В', 'А', 'П', 'Р', 'О', 'Л', 'Д', 'Ж', 'Э'],
      ['Я', 'Ч', 'С', 'М', 'И', 'Т', 'Ь', 'Б', 'Ю'],
    ],
  },
  {
    code: 'el', label: 'ΕΛ', dir: 'ltr',
    rows: [
      ['ς', 'ε', 'ρ', 'τ', 'υ', 'θ', 'ι', 'ο', 'π'],
      ['α', 'σ', 'δ', 'φ', 'γ', 'η', 'ξ', 'κ', 'λ'],
      ['ζ', 'χ', 'ψ', 'ω', 'β', 'ν', 'μ'],
    ],
    shiftRows: [
      ['Σ', 'Ε', 'Ρ', 'Τ', 'Υ', 'Θ', 'Ι', 'Ο', 'Π'],
      ['Α', 'Σ', 'Δ', 'Φ', 'Γ', 'Η', 'Ξ', 'Κ', 'Λ'],
      ['Ζ', 'Χ', 'Ψ', 'Ω', 'Β', 'Ν', 'Μ'],
    ],
  },
  {
    code: 'ar', label: 'ع', dir: 'rtl', noShift: true,
    rows: [
      ['ض', 'ص', 'ث', 'ق', 'ف', 'غ', 'ع', 'ه', 'خ', 'ح', 'ج', 'د'],
      ['ش', 'س', 'ي', 'ب', 'ل', 'ا', 'ت', 'ن', 'م', 'ك', 'ط'],
      ['ئ', 'ء', 'ؤ', 'ر', 'لا', 'ى', 'ة', 'و', 'ز', 'ظ'],
    ],
  },
];

/* Symbols page (123) — independent of the active language. */
const SYMBOL_ROWS = [
  ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
  ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"'],
  ['#', '=', '+', '.', ',', '?', '!', "'"],
];

/* ── State ──────────────────────────────────────────────────── */

let bar = null;          // #keyboard-bar
let rowsEl = null;
let hudBtn = null;       // toggle in the top HUD bar
let active = false;      // plugin activated
let visible = false;     // keyboard open on screen
let pinned = false;      // manual toggle keeps it open
let target = null;       // focused editable element
let activeRange = null;  // caret range (contenteditable)
let layoutIdx = 0;
let shift = false;
let symbols = false;
let suppressFocusOut = false;
const markedInputs = new Set(); // inputs we made readonly/inputmode-none
let stripEl = null;      // the suggestion strip above the keys
/** The last answer for the word being typed: { word, items, autocorrect }. */
let suggestion = null;
let suggestSeq = 0;
/** False once the server answered that it has no suggestion routes (an
 *  older keyboard plugin): the strip stays hidden instead of empty. */
let serverSuggests = true;
/** An autocorrect Backspace can still take back: { original, replaced }. */
let undoFix = null;
/** A word the user took back from autocorrect: left alone from then on. */
const keptWords = new Set();

function langKey() {
  const id = getTraveler()?.id || 'default';
  return `keyboard.lang.${id}`;
}

function layout() {
  return LAYOUTS[layoutIdx];
}

function isEditable(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLInputElement) {
    const t = el.type;
    return ['text', 'password', 'email', 'search', 'number', 'tel', 'url'].includes(t);
  }
  return el.isContentEditable === true;
}

function dispatchInput() {
  if (!target) return;
  try {
    target.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
    }));
  } catch (_) {
    target.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

/* ── Edits ──────────────────────────────────────────────────── */

function insertChar(ch) {
  if (!target) return;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    target.value = target.value.slice(0, start) + ch + target.value.slice(end);
    const caret = start + ch.length;
    try { target.setSelectionRange(caret, caret); } catch (_) {}
    dispatchInput();
    return;
  }
  if (target.isContentEditable) {
    if (TOUCH) insertCharTouch(ch);
    else document.execCommand('insertText', false, ch);
  }
}

function backspace() {
  if (!target) return;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    const from = start === end ? Math.max(0, start - 1) : start;
    if (start === 0 && end === 0) return;
    target.value = target.value.slice(0, from) + target.value.slice(end);
    try { target.setSelectionRange(from, from); } catch (_) {}
    dispatchInput();
    return;
  }
  if (target.isContentEditable) {
    if (TOUCH) backspaceTouch();
    else document.execCommand('delete', false);
  }
}

function enter() {
  if (!target) return;
  const ev = new KeyboardEvent('keydown', {
    key: 'Enter',
    keyCode: 13,
    bubbles: true,
    cancelable: true,
    shiftKey: shift,
  });
  target.dispatchEvent(ev);
  if (target instanceof HTMLTextAreaElement && shift) {
    insertChar('\n');
  } else if (target.isContentEditable) {
    if (TOUCH) insertParagraphTouch();
    else document.execCommand(shift ? 'insertLineBreak' : 'insertParagraph', false);
  }
  if (shift) setShift(false);
}

/* Touch contenteditable: keep the editor blurred (no OS keyboard) and edit
 * the saved Range directly. */

function insertCharTouch(ch) {
  const range = activeRange;
  if (!range) return;
  // Typing inside a text node extends it, so a word stays one node (the
  // suggestion strip reads the word from it).
  const c = range.startContainer;
  if (range.collapsed && c.nodeType === 3) {
    const at = range.startOffset;
    c.insertData(at, ch);
    range.setStart(c, at + ch.length);
    range.collapse(true);
    activeRange = range.cloneRange();
    dispatchInput();
    return;
  }
  const node = document.createTextNode(ch);
  range.deleteContents();
  range.insertNode(node);
  range.setStart(node, node.length); // inside it: the next letters extend it
  range.collapse(true);
  activeRange = range.cloneRange();
  dispatchInput();
}

function backspaceTouch() {
  const range = activeRange;
  if (!range) return;
  if (!range.collapsed) {
    range.deleteContents();
  } else {
    const c = range.startContainer;
    const o = range.startOffset;
    if (c.nodeType === 3 && o > 0) {
      c.deleteData(o - 1, 1);
      range.setStart(c, o - 1);
      range.collapse(true);
    } else if (c.nodeType === 1 && o > 0) {
      const prev = c.childNodes[o - 1];
      if (prev) {
        if (prev.nodeType === 3) {
          prev.deleteData(prev.data.length - 1, 1);
          if (!prev.data.length) prev.remove();
        } else {
          prev.remove();
        }
        range.setStart(c, o - 1);
        range.collapse(true);
      }
    }
  }
  activeRange = range.cloneRange();
  dispatchInput();
}

function isBlockNode(n) {
  return /^(P|DIV|H1|H2|H3|LI|UL|OL|BLOCKQUOTE)$/.test(n.tagName || '');
}

function insertParagraphTouch() {
  const range = activeRange;
  if (!range) return;
  range.deleteContents();
  const p = document.createElement('p');
  p.appendChild(document.createElement('br'));
  let node = range.startContainer;
  if (node.nodeType === 3) node = node.parentElement;
  let block = null;
  while (node && node !== target && node.nodeType === 1) {
    if (isBlockNode(node)) { block = node; break; }
    node = node.parentElement;
  }
  if (block) {
    block.after(p);
  } else {
    range.insertNode(p);
  }
  range.setStart(p, 0);
  range.collapse(true);
  activeRange = range.cloneRange();
  dispatchInput();
}

/* ── Suggestions ────────────────────────────────────────────── */

/** The text the caret sits in and where: an input's value, or the text
 *  node of a contenteditable caret. */
function caretText() {
  if (!target) return null;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    return { text: target.value, caret: target.selectionStart ?? target.value.length };
  }
  if (target.isContentEditable) {
    let range = activeRange;
    if (!TOUCH) {
      const sel = window.getSelection();
      if (sel?.rangeCount && target.contains(sel.anchorNode)) range = sel.getRangeAt(0);
    }
    if (range?.collapsed && range.startContainer.nodeType === 3) {
      return { text: range.startContainer.data, caret: range.startOffset };
    }
  }
  return null;
}

function typedWord() {
  const ctx = caretText();
  return ctx ? wordBefore(ctx.text, ctx.caret).word : '';
}

function suggesting() {
  return active && serverSuggests && !!target && SUGGEST_LANGS.has(layout().code) && suggestsFor(target);
}

/** Swap the `count` characters before the caret for `text`. */
function replaceBefore(count, text) {
  for (let i = 0; i < count; i++) backspace();
  if (text) insertChar(text);
}

function learn(word) {
  if (!word || word.length < 2 || !suggesting()) return;
  apiFetch('/api/keyboard/learn', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lang: layout().code, word }),
  }).catch(() => {});
}

function renderStrip() {
  if (!stripEl) return;
  const on = suggesting();
  stripEl.classList.toggle('hidden', !on);
  document.body.classList.toggle('keyboard-suggesting', on && visible);
  const word = typedWord();
  const fresh = on && suggestion && suggestion.word === word && word;
  const slots = stripOrder(fresh ? suggestion.items : []);
  [...stripEl.children].forEach((b, i) => {
    const w = slots[i];
    b.textContent = w;
    b.disabled = !w;
    b.dataset.word = w;
    // The middle one is what space will put in, when it is a correction.
    b.classList.toggle('is-fix', i === 1 && !!fresh && !!suggestion.autocorrect
      && suggestion.autocorrect === w && !keptWords.has(word.toLowerCase()));
  });
}

function updateSuggestions() {
  const seq = ++suggestSeq;
  if (!suggesting()) { suggestion = null; renderStrip(); return; }
  const word = typedWord();
  if (!word) { suggestion = null; renderStrip(); return; }
  const lang = layout().code;
  apiFetch(`/api/keyboard/suggest?lang=${encodeURIComponent(lang)}&word=${encodeURIComponent(word)}`)
    .then((res) => {
      if (seq !== suggestSeq) return; // a newer keystroke asked since
      const d = res?.data || {};
      suggestion = { word, items: Array.isArray(d.items) ? d.items : [], autocorrect: d.autocorrect || null };
      renderStrip();
    })
    .catch((e) => {
      if (e?.status === 404) serverSuggests = false;
      if (seq === suggestSeq) { suggestion = null; renderStrip(); }
    });
}

/** A tap on the strip: the word being typed becomes the suggestion. */
function pickSuggestion(word) {
  if (!word || !target) return;
  const typed = typedWord();
  undoFix = null;
  replaceBefore(typed.length, `${word} `);
  learn(word);
  if (shift) setShift(false);
  updateSuggestions();
}

/** Space after a word: the autocorrect goes in, or the word is learned. */
function commitWordOnSpace() {
  const typed = typedWord();
  undoFix = null;
  if (!typed) return;
  const fix = suggestion?.word === typed ? suggestion.autocorrect : null;
  if (fix && fix !== typed && !keptWords.has(typed.toLowerCase())) {
    replaceBefore(typed.length, fix);
    undoFix = { original: typed, replaced: fix };
  } else {
    learn(typed);
  }
}

/** Backspace right after an autocorrect puts the typed word back. */
function undoAutocorrect() {
  if (!undoFix) return false;
  const fix = undoFix;
  undoFix = null;
  const ctx = caretText();
  const tail = `${fix.replaced} `;
  if (!ctx || !ctx.text.slice(0, ctx.caret).endsWith(tail)) return false;
  replaceBefore(tail.length, fix.original);
  keptWords.add(fix.original.toLowerCase());
  learn(fix.original);
  return true;
}

/* ── Keys ───────────────────────────────────────────────────── */

function setShift(on) {
  shift = on;
  render();
}

function pressKey(k) {
  switch (k) {
    case 'shift':
      setShift(!shift);
      return;
    case 'lang':
      layoutIdx = (layoutIdx + 1) % LAYOUTS.length;
      localStorage.setItem(langKey(), LAYOUTS[layoutIdx].code);
      render();
      updateSuggestions();
      return;
    case 'sym':
      symbols = !symbols;
      render();
      return;
    case 'backspace':
      if (!undoAutocorrect()) backspace();
      updateSuggestions();
      return;
    case 'enter':
      learn(typedWord());
      undoFix = null;
      enter();
      updateSuggestions();
      return;
    case 'space':
      commitWordOnSpace();
      insertChar(' ');
      if (shift) setShift(false);
      updateSuggestions();
      return;
    case 'close':
      pinned = false;
      close();
      return;
    default: {
      if (!k) return;
      // Punctuation ends a word just like a space (without correcting it).
      if (!/\p{L}/u.test(k)) learn(typedWord());
      undoFix = null;
      // The keys carry the lower-case letter; Shift types its capital.
      insertChar(shift && !symbols ? k.toUpperCase() : k);
      if (shift) setShift(false);
      updateSuggestions();
    }
  }
}

/* ── Render ─────────────────────────────────────────────────── */

/**
 * One key. Control keys (shift, backspace, enter) pass a catalog `iconName`:
 * the key shows the monochrome icon and `label` becomes its accessible name.
 */
function keyButton(k, label, cls = '', iconName = '') {
  const b = controlButton();
  b.type = 'button';
  b.className = 'keyboard-key';
  if (cls) b.className += ` ${cls}`;
  b.dataset.k = k;
  if (iconName) {
    b.appendChild(icon(iconName, { size: 18 }));
    b.title = label;
    b.setAttribute('aria-label', label);
  } else {
    b.textContent = label;
  }
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    pressKey(k);
    if (k === 'backspace') startRepeat();
  });
  if (k === 'backspace') {
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => {
      b.addEventListener(ev, stopRepeat);
    });
  }
  return b;
}

/* Hold backspace to keep deleting. */
let repeatTimer = null;
const REPEAT_DELAY_MS = 400;
const REPEAT_INTERVAL_MS = 60;

function startRepeat() {
  stopRepeat();
  repeatTimer = window.setTimeout(() => {
    repeatTimer = window.setInterval(() => pressKey('backspace'), REPEAT_INTERVAL_MS);
  }, REPEAT_DELAY_MS);
}

function stopRepeat() {
  if (repeatTimer) {
    window.clearTimeout(repeatTimer);
    window.clearInterval(repeatTimer);
    repeatTimer = null;
  }
}

/** Desktop control row — Hyprland-style window/workspace buttons. */
function renderDesktopRow() {
  const row = document.createElement('div');
  row.className = 'keyboard-row keyboard-row--desktop';
  const btn = (iconName, title, fn) => {
    const b = controlButton();
    b.type = 'button';
    b.className = 'keyboard-key keyboard-key--fn keyboard-key--desktop';
    b.appendChild(icon(iconName, { size: 16 }));
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      fn();
    });
    row.appendChild(b);
  };
  btn('ui/expand', t('kb.fullscreen', null, 'Full screen (Alt+Enter)'),
    () => toggleWindowFullscreenActive());
  btn('ui/chevron-left', t('kb.prevWorkspace', null, 'Previous workspace (Alt+,)'),
    () => switchWorkspace('prev'));
  btn('ui/chevron-right', t('kb.nextWorkspace', null, 'Next workspace (Alt+.)'),
    () => switchWorkspace('next'));
  btn('ui/plus', t('kb.newWorkspace', null, 'New workspace (Alt+N)'), () => createWorkspace());
  btn('ui/minus', t('kb.removeWorkspace', null, 'Remove workspace (Alt+Shift+N)'),
    () => removeWorkspace());
  btn('ui/loop', t('kb.focusWindow', null, 'Focus next window (Alt+L)'),
    () => cycleFocusActive(1));
  return row;
}

function render() {
  if (!rowsEl) return;
  rowsEl.textContent = '';
  rowsEl.appendChild(renderDesktopRow());
  const l = layout();

  const rows = symbols
    ? SYMBOL_ROWS
    : (shift && l.shiftRows ? l.shiftRows : l.rows);

  rows.forEach((row, i) => {
    const r = document.createElement('div');
    r.className = 'keyboard-row';
    if (!symbols && l.dir === 'rtl') r.setAttribute('dir', 'rtl');

    // Shift leads the third letter row (standard position).
    if (!symbols && i === 2 && !l.noShift) {
      const sh = keyButton('shift', t('kb.shift', null, 'Shift'), 'keyboard-key--fn', 'ui/arrow-up');
      sh.setAttribute('aria-pressed', String(shift));
      if (shift) sh.classList.add('is-active');
      r.appendChild(sh);
    }

    for (const ch of row) {
      const label = !symbols && shift ? ch.toUpperCase() : ch;
      r.appendChild(keyButton(ch, label));
    }

    // Backspace ends the FIRST row (standard top-right position).
    if (i === 0) r.appendChild(keyButton('backspace', t('kb.backspace', null, 'Backspace'), 'keyboard-key--fn', 'ui/arrow-left'));
    rowsEl.appendChild(r);
  });

  /* Bottom row: language, symbols toggle, space, enter. */
  const bot = document.createElement('div');
  bot.className = 'keyboard-row';
  bot.appendChild(keyButton('lang', l.label, 'keyboard-key--fn keyboard-key--mono'));
  bot.appendChild(keyButton('sym', symbols ? 'ABC' : '123', 'keyboard-key--fn keyboard-key--mono'));
  const space = keyButton('space', ' ', 'keyboard-key--space');
  space.setAttribute('aria-label', t('kb.space', null, 'Space'));
  bot.appendChild(space);
  // Enter is the ink key; its icon is the reply arrow turned into a return (CSS).
  bot.appendChild(keyButton('enter', t('kb.enter', null, 'Enter'), 'keyboard-key--enter keyboard-key--fn', 'ui/reply'));
  rowsEl.appendChild(bot);
}

/* ── Open / close ───────────────────────────────────────────── */

function open() {
  if (!bar) return;
  visible = true;
  bar.classList.add('visible');
  document.body.classList.add('keyboard-open');
  hudBtn?.setAttribute('aria-pressed', 'true');
  renderStrip();
}

function close() {
  if (!bar) return;
  visible = false;
  pinned = false;
  stopRepeat();
  bar.classList.remove('visible');
  document.body.classList.remove('keyboard-open', 'keyboard-suggesting');
  hudBtn?.setAttribute('aria-pressed', 'false');
}

/* ── Target binding ─────────────────────────────────────────── */

function captureCaret() {
  if (!target) return;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    return; // live selectionStart/End are authoritative
  }
  if (target.isContentEditable) {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) activeRange = sel.getRangeAt(0).cloneRange();
  }
}

function bindTarget(el) {
  if (target === el) return;
  target = el;
  captureCaret();
  undoFix = null;
  // Touch contenteditable: blur to keep the OS keyboard away; the saved
  // Range drives the edits.
  if (TOUCH && el.isContentEditable) {
    // The selection may not be placed yet when focus arrives: start at the
    // end of the editor rather than not typing at all.
    if (!activeRange || !el.contains(activeRange.startContainer)) {
      activeRange = document.createRange();
      activeRange.selectNodeContents(el);
      activeRange.collapse(false);
    }
    suppressFocusOut = true;
    el.blur();
    suppressFocusOut = false;
  }
  open();
  updateSuggestions();
}

function unbind() {
  target = null;
  activeRange = null;
  suggestion = null;
  undoFix = null;
  renderStrip();
}

/* ── Wiring ─────────────────────────────────────────────────── */

let wired = false;

function wireEvents() {
  if (wired) return;
  wired = true;

  document.addEventListener('focusin', (e) => {
    if (!active) return;
    const t = e.target;
    if (!t || t.nodeType !== 1 || t.closest('#keyboard-bar')) return;
    // Focus entered an embedded iframe (e.g. the YouTube player) — the app
    // inside it handles its own input; close our keyboard so it can't cover it.
    if (t.tagName === 'IFRAME') {
      if (visible && !pinned) {
        unbind();
        close();
      }
      return;
    }
    if (isEditable(t)) bindTarget(t);
  });

  // Fallback: tapping inside a same-tab iframe blurs the parent window.
  window.addEventListener('blur', () => {
    if (!visible || pinned) return;
    if (document.activeElement?.tagName === 'IFRAME') {
      unbind();
      close();
    }
  });

  document.addEventListener('focusout', (e) => {
    if (!target || e.target !== target || suppressFocusOut) return;
    if (pinned) return;
    const next = e.relatedTarget;
    if (next && isEditable(next) && !next.closest('#keyboard-bar')) return;
    unbind();
    close();
  });

  // Keep the saved contenteditable range fresh while the caret moves.
  document.addEventListener('selectionchange', () => {
    if (!target?.isContentEditable) return;
    if (document.activeElement !== target) return;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) activeRange = sel.getRangeAt(0).cloneRange();
  });

  // Capture phase: keys that re-render (lang/sym/shift) replace their own
  // DOM node mid-dispatch — by the time a bubble handler runs, e.target can
  // be detached and closest() would fail, closing the keyboard by mistake.
  document.addEventListener('pointerdown', (e) => {
    if (!visible || pinned) return;
    const t = e.target;
    if (!t || t.nodeType !== 1) return;
    if (t.closest('#keyboard-bar, #hud-keyboard-btn')) return;
    if (isEditable(t)) return;
    unbind();
    close();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && visible) {
      unbind();
      close();
    }
  });
}

/* ── HUD toggle + plugin lifecycle ──────────────────────────── */

function createHudButton() {
  if (hudBtn) return;
  hudBtn = controlButton();
  hudBtn.type = 'button';
  hudBtn.id = 'hud-keyboard-btn';
  hudBtn.className = 'icon-btn';
  hudBtn.title = t('kb.toggle', null, 'Keyboard');
  hudBtn.setAttribute('aria-label', t('kb.toggle', null, 'Keyboard'));
  hudBtn.setAttribute('aria-pressed', 'false');
  void setIcon(hudBtn, 'ui/keyboard', { size: 18 });
  hudBtn.addEventListener('click', () => {
    if (visible) close();
    else { pinned = true; open(); }
  });
  const hudTop = document.getElementById('hud-top');
  const settingsBtn = document.getElementById('settings-btn');
  if (hudTop) hudTop.insertBefore(hudBtn, settingsBtn || hudTop.firstChild);
}

function markInput(el) {
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
  if (el.closest('#keyboard-bar')) return;
  el.setAttribute('inputmode', 'none');
  if (TOUCH) {
    el.readOnly = true;
    markedInputs.add(el);
  }
}

function unmarkAll() {
  for (const el of markedInputs) {
    el.removeAttribute('inputmode');
    el.readOnly = false;
  }
  markedInputs.clear();
}

let inputObserver = null;

function mount() {
  if (bar) return;
  bar = document.createElement('div');
  bar.id = 'keyboard-bar';
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', t('kb.virtualKeyboard', null, 'Virtual keyboard'));
  stripEl = document.createElement('div');
  stripEl.className = 'keyboard-suggest hidden';
  stripEl.setAttribute('aria-label', t('kb.suggestions', null, 'Suggestions'));
  for (let i = 0; i < 3; i++) {
    const b = controlButton();
    b.type = 'button';
    b.className = 'keyboard-suggestion';
    b.disabled = true;
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      pickSuggestion(b.dataset.word);
    });
    stripEl.appendChild(b);
  }
  bar.appendChild(stripEl);
  rowsEl = document.createElement('div');
  rowsEl.className = 'keyboard-rows';
  bar.appendChild(rowsEl);
  document.body.appendChild(bar);
  createHudButton();

  document.querySelectorAll('input, textarea').forEach(markInput);
  inputObserver = new MutationObserver((muts) => {
    for (const m of muts) {
      m.addedNodes.forEach((n) => {
        if (n.nodeType !== 1) return;
        if (n.matches?.('input, textarea')) markInput(n);
        n.querySelectorAll?.('input, textarea').forEach(markInput);
      });
    }
  });
  inputObserver.observe(document.body, { childList: true, subtree: true });

  render();
}

function unmount() {
  pinned = false;
  unbind();
  close();
  inputObserver?.disconnect();
  inputObserver = null;
  unmarkAll();
  bar?.remove();
  bar = null;
  rowsEl = null;
  stripEl = null;
  suggestion = null;
  undoFix = null;
  hudBtn?.remove();
  hudBtn = null;
}

/* ── Public API ─────────────────────────────────────────────── */

let initialized = false;

export function initKeyboard() {
  if (initialized) return;
  initialized = true;

  const saved = localStorage.getItem(langKey());
  const idx = LAYOUTS.findIndex((l) => l.code === saved);
  layoutIdx = idx >= 0 ? idx : 0;

  wireEvents();
  window.addEventListener('plugins:changed', () => { void refreshKeyboard(); });
}

export async function refreshKeyboard() {
  const activeSet = await refreshActivePlugins();
  const nowActive = activeSet.has(KEYBOARD_PLUGIN);
  if (nowActive === active) return;
  active = nowActive;
  if (active) mount();
  else unmount();
}

/**
 * Show or hide the keyboard, exactly as the HUD toggle does. Returns false
 * when the keyboard plugin is not active (there is no bar to toggle) — the
 * Touch Bar's `Keys` button is a no-op then, rather than an error.
 */
export function toggleKeyboard() {
  if (!bar) return false;
  if (visible) {
    close();
    return false;
  }
  pinned = true;
  open();
  return true;
}
