/**
 * page-tools.js — find in page, page zoom and print for the Browser window.
 *
 * The page is a native web view drawn by the shell, so the window cannot read
 * or style its DOM directly. Two paths reach it:
 *
 * - **Native ops**, when the shell advertises them in `window.__liteauraCaps`
 *   (`viewFind`, `viewZoom`, `viewPrint`): `liteaura:view:` commands
 *   `find` / `zoom` / `print`, answered by `find` and `printed` view events.
 *   This is the engine's own find (highlights every match), its own zoom (kept
 *   per view across navigations) and Chromium's print-to-PDF.
 * - **Page scripts** through the existing `runJs` op, for shells without them:
 *   `window.find()` selects and scrolls to each match and a text walk counts
 *   them; CSS `zoom` on the root element scales the page. Printing has no
 *   script fallback (a page cannot print itself without the shell).
 *
 * Everything here is pure or builds DOM from the shared library; the window
 * (plugin.js) owns the tab, the shell bridge and persistence.
 */
import { t } from '../../js/i18n.js';
import { searchBar, toolButton } from '../../ui/index.js';

/** The zoom ladder (percent), the same steps Chromium uses; mirrors `src/zoom.rs`. */
export const ZOOM_LEVELS = [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300];
export const ZOOM_DEFAULT = 100;
export const ZOOM_MIN = 25;
export const ZOOM_MAX = 500;

/** The capabilities the running shell advertises (empty outside the shell). */
export function shellCaps() {
  try {
    const caps = typeof window !== 'undefined' ? window.__liteauraCaps : null;
    return caps && typeof caps === 'object' ? caps : {};
  } catch (_) {
    return {};
  }
}

/** The host zoom is remembered under: lowercase, without `www.`; '' for none. */
export function zoomHost(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (!/^https?:$/.test(parsed.protocol)) return '';
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch (_) {
    return '';
  }
}

export function clampZoom(level) {
  const n = Math.round(Number(level));
  if (!Number.isFinite(n)) return ZOOM_DEFAULT;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n));
}

/** The next ladder step up (`dir > 0`), down (`dir < 0`), or 100% (`dir === 0`). */
export function stepZoom(current, dir) {
  const level = clampZoom(current);
  if (dir > 0) return ZOOM_LEVELS.find((l) => l > level) ?? Math.max(level, ZOOM_LEVELS[ZOOM_LEVELS.length - 1]);
  if (dir < 0) return [...ZOOM_LEVELS].reverse().find((l) => l < level) ?? Math.min(level, ZOOM_LEVELS[0]);
  return ZOOM_DEFAULT;
}

/**
 * Resolve what the AI's `browser_zoom` asked for (`"in"`, `"out"`, `"reset"`
 * or a percent) against the current level.
 */
export function resolveZoomRequest(current, level) {
  if (level === 'in') return stepZoom(current, 1);
  if (level === 'out') return stepZoom(current, -1);
  if (level === 'reset' || level == null) return ZOOM_DEFAULT;
  return clampZoom(level);
}

/** The script that scales a page by CSS zoom (the fallback path). */
export function zoomScript(level) {
  const value = clampZoom(level) === ZOOM_DEFAULT ? '' : String(clampZoom(level) / 100);
  return `(function(){try{document.documentElement.style.zoom=${JSON.stringify(value)};return 'ok'}catch(e){return ''}})()`;
}

/**
 * The script for one find step (the fallback path). It moves the selection to
 * the next/previous match with `window.find`, then counts every match in the
 * page's visible text and which one is selected. Answers JSON
 * `{found, count, index}` (`index` is 0 when the selected match could not be
 * placed, e.g. a match spanning two elements).
 *
 * `fresh` restarts from the current match's start, so typing more letters
 * narrows in place instead of jumping to the next occurrence.
 */
export function findScript(query, { backwards = false, fresh = false, caseSensitive = false } = {}) {
  const q = JSON.stringify(String(query || ''));
  return `(function(q,back,fresh,cs){
try{
var sel=window.getSelection();
if(!q){if(sel)sel.removeAllRanges();return JSON.stringify({found:false,count:0,index:0});}
if(fresh&&sel&&sel.rangeCount)sel.collapseToStart();
var ok=!!window.find(q,cs,back,true,false,false,false);
var count=0,index=0,body=document.body;
if(body){
var r=ok&&sel&&sel.rangeCount?sel.getRangeAt(0):null;
var needle=cs?q:q.toLowerCase();
var w=document.createTreeWalker(body,NodeFilter.SHOW_TEXT,{acceptNode:function(n){var p=n.parentElement;if(!p||/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(p.tagName))return NodeFilter.FILTER_REJECT;return NodeFilter.FILTER_ACCEPT;}});
var n;
while((n=w.nextNode())&&count<10000){var s=cs?n.data:n.data.toLowerCase();var i=s.indexOf(needle);while(i>=0){count++;if(r&&r.startContainer===n&&r.startOffset===i)index=count;i=s.indexOf(needle,i+needle.length);}}
}
return JSON.stringify({found:ok,count:count,index:index});
}catch(e){return JSON.stringify({found:false,count:0,index:0});}
})(${q},${backwards ? 'true' : 'false'},${fresh ? 'true' : 'false'},${caseSensitive ? 'true' : 'false'})`;
}

/** Clear the find selection the fallback left behind. */
export function clearFindScript() {
  return "(function(){try{var s=window.getSelection();if(s)s.removeAllRanges();return 'ok'}catch(e){return ''}})()";
}

/** Parse a find answer (script JSON or a native `find` event) to `{count, index}`. */
export function parseFindResult(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw || 'null');
    } catch (_) {
      value = null;
    }
  }
  if (!value || typeof value !== 'object') return { count: 0, index: 0 };
  const count = Math.max(0, Number(value.count ?? value.matches ?? 0) | 0);
  const index = Math.max(0, Math.min(count, Number(value.index ?? value.active ?? 0) | 0));
  return { count, index };
}

/** The counter text for a find result. */
export function findCountLabel(query, { count, index }) {
  if (!query) return '';
  if (!count) return t('plugin.browser.find.none', null, 'No matches');
  if (index > 0) return t('plugin.browser.find.count', { index, count }, `${index} of ${count}`);
  return t('plugin.browser.find.total', { count }, `${count} matches`);
}

/**
 * The find bar: a search field, the match counter, previous / next and close.
 *
 * `onFind(query, { backwards, fresh })` runs a step; `onClose()` clears it.
 * Enter is next, Shift+Enter previous, Escape closes.
 */
export function createFindBar({ onFind, onClose } = {}) {
  const el = document.createElement('div');
  el.className = 'browser-findbar hud-menu hidden';
  el.setAttribute('role', 'search');
  el.setAttribute('aria-label', t('plugin.browser.find.title', null, 'Find in page'));

  const search = searchBar({ placeholder: t('plugin.browser.find.placeholder', null, 'Find in page') });
  search.classList?.add?.('browser-find-field');
  const input = search.input;
  input.setAttribute('aria-label', t('plugin.browser.find.title', null, 'Find in page'));
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('spellcheck', 'false');
  input.setAttribute('enterkeyhint', 'search');

  const countEl = document.createElement('span');
  countEl.className = 'browser-find-count';
  countEl.setAttribute('aria-live', 'polite');

  const prev = toolButton('ui/chevron-up', t('plugin.browser.find.previous', null, 'Previous match'), () => step(true));
  const next = toolButton('ui/chevron-down', t('plugin.browser.find.next', null, 'Next match'), () => step(false));
  const close = toolButton('ui/close', t('plugin.browser.find.close', null, 'Close find'), () => hide());
  el.append(search, countEl, prev, next, close);

  let open = false;
  let debounce = null;

  function step(backwards, fresh = false) {
    const query = input.value || '';
    onFind?.(query, { backwards, fresh });
  }

  input.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => step(false, true), 120);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(debounce);
      step(!!event.shiftKey);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      hide();
    }
  });

  function show(query) {
    open = true;
    el.classList.remove('hidden');
    if (typeof query === 'string' && query) input.value = query;
    input.focus?.();
    input.select?.();
    if (input.value) step(false, true);
  }

  function hide() {
    if (!open) return;
    open = false;
    clearTimeout(debounce);
    el.classList.add('hidden');
    countEl.textContent = '';
    onClose?.();
  }

  function setResult(result) {
    countEl.textContent = findCountLabel(input.value, result);
    el.classList.toggle('is-empty', !!input.value && !result.count);
  }

  return {
    element: el,
    input,
    show,
    hide,
    setResult,
    step,
    isOpen: () => open,
    query: () => input.value || '',
    setQuery: (q) => { input.value = String(q || ''); },
  };
}

/**
 * The window's shortcut for a key event, or ''. Ctrl (or Cmd) + F finds,
 * + G / Shift+G steps to the next / previous match, + `=`/`+` zooms in,
 * + `-` zooms out, + `0` resets, + P prints. Alt and other Shift+letter
 * combos are left alone (Alt is the app's own shortcut layer).
 */
export function shortcutFor(event) {
  if (!event || !(event.ctrlKey || event.metaKey) || event.altKey) return '';
  const key = String(event.key || '').toLowerCase();
  const code = String(event.code || '');
  if (!event.shiftKey && (key === 'f' || code === 'KeyF')) return 'find';
  if (key === 'g' || code === 'KeyG') return event.shiftKey ? 'find-previous' : 'find-next';
  if (!event.shiftKey && (key === 'p' || code === 'KeyP')) return 'print';
  if (key === '=' || key === '+' || code === 'Equal' || code === 'NumpadAdd') return 'zoom-in';
  if (key === '-' || key === '_' || code === 'Minus' || code === 'NumpadSubtract') return 'zoom-out';
  if (!event.shiftKey && (key === '0' || code === 'Digit0' || code === 'Numpad0')) return 'zoom-reset';
  return '';
}

/** A PDF file name for a printed page: its title, made safe, or its host. */
export function printFileName(title, url) {
  const base = String(title || '').trim() || zoomHost(url) || 'page';
  const safe = base.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'page';
  return `${safe}.pdf`;
}
