// Run: node plugins/reader/web/widget.test.mjs
//
// Reader's Reading widget (widget.js) against a small DOM shim with stubbed core imports and a fake API: empty and error states, the book being read at 2x2 and 4x2, continue, the live progress from the window, and unmount stopping timers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet');

/* ── DOM shim ─────────────────────────────────────────────────── */

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
    className: '',
    title: '',
    value: '',
    disabled: false,
    _listeners: {},
    _parent: null,
    _html: '',
    append(...kids) { for (const k of kids) if (k) { if (typeof k === 'string') continue; k._parent = el; el.children.push(k); } },
    appendChild(k) { el.append(k); return k; },
    remove() { if (el._parent) el._parent.children = el._parent.children.filter((c) => c !== el); el._parent = null; },
    setAttribute(n, v) { el.attrs[n] = String(v); },
    getAttribute(n) { return el.attrs[n] ?? null; },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { el._listeners[type] = (el._listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type, extra = {}) {
      const ev = { type, target: el, stopped: false, stopPropagation() { this.stopped = true; }, preventDefault() {}, ...extra };
      for (let n = el; n && !ev.stopped; n = n._parent) for (const fn of [...(n._listeners[type] || [])]) fn(ev);
      return ev;
    },
    click() { return el.dispatch('click'); },
    focus() { globalThis.__focused = el; },
    blur() { if (globalThis.__focused === el) globalThis.__focused = null; el.dispatch('blur'); },
    closest(sel) {
      for (let n = el; n; n = n._parent) if (n.matches(sel)) return n;
      return null;
    },
    matches(sel) {
      if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
      const m = sel.match(/^([a-z]+)(.*)$/);
      if (!m || el.tagName !== m[1].toUpperCase()) return false;
      for (const [, k, v] of m[2].matchAll(/\[([a-z-]+)(?:="([^"]*)")?\]/g)) {
        const val = k === 'href' ? el.href : k === 'type' ? el.type : (k.startsWith('data-') ? el.dataset[k.slice(5)] : el.attrs[k]);
        if (val == null || (v != null && String(val) !== v)) return false;
      }
      return true;
    },
    all(cls) { const out = []; const walk = (n) => n.children.forEach((k) => { if (k.classList.contains(cls)) out.push(k); walk(k); }); walk(el); return out; },
    find(cls) { return el.all(cls)[0] || null; },
    get text() { return [el.textContent, el._html, ...el.children.map((k) => k.text)].filter(Boolean).join(' | '); },
    get scrollHeight() { return el.children.length * 30; },
    get clientHeight() { return globalThis.__boxHeight ?? 1000; },
  };
  let text = '';
  Object.defineProperty(el, 'textContent', {
    get() { return text; },
    set(v) { text = String(v ?? ''); el.children = []; el._html = ''; },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._html; },
    set(v) { el._html = String(v ?? ''); el.children = []; },
  });
  el.classList = {
    _r: () => String(el.className || '').split(/\s+/).filter(Boolean),
    add(...c) { el.className = [...new Set([...this._r(), ...c])].join(' '); },
    remove(...c) { el.className = this._r().filter((x) => !c.includes(x)).join(' '); },
    toggle(c, on) { const want = on === undefined ? !this.contains(c) : !!on; if (want) this.add(c); else this.remove(c); return want; },
    contains(c) { return this._r().includes(c); },
  };
  el.dataset = {};
  return el;
}

const head = makeElement('head');
const document = {
  head,
  createElement: makeElement,
  getElementById: (id) => head.children.find((c) => c.id === id) || null,
  get activeElement() { return globalThis.__focused || null; },
};

const listeners = {};
const sent = [];
const window = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  dispatchEvent: (ev) => { sent.push(ev); for (const fn of [...(listeners[ev.type] || [])]) fn(ev); },
};
class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

/* Timers the test runs by hand. */
const timers = new Map();
let timerSeq = 0;
const setTimeout = (fn, ms = 0) => { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; };
const clearTimeout = (id) => { timers.delete(id); };
const setInterval = (fn, ms = 0) => { const id = ++timerSeq; timers.set(id, { fn, ms, every: true }); return id; };
const clearInterval = clearTimeout;
/** Run the pending timers due within `ms` (once each). */
function runTimers(maxMs = Infinity) {
  for (const [id, tm] of [...timers]) {
    if (tm.ms > maxMs) continue;
    if (!tm.every) timers.delete(id);
    tm.fn();
  }
}
function pendingTimers(minMs = 0) { return [...timers.values()].filter((x) => x.ms >= minMs).length; }

/* ── Core stubs ───────────────────────────────────────────────── */

const icon = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; return el; };
const iconButton = ({ icon: name, label, className, onClick, disabled } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--icon ${className || ''}`;
  el.append(icon(name));
  el.title = label;
  el.disabled = !!disabled;
  if (onClick) el.addEventListener('click', onClick);
  return el;
};
const widgetHead = ({ label, trailing }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-head';
  const l = makeElement('span');
  l.className = 'ui-widget-head-label';
  l.textContent = label;
  el.append(l);
  if (trailing) {
    if (typeof trailing === 'string') { const s = makeElement('span'); s.className = 'ui-widget-head-tail'; s.textContent = trailing; el.append(s); }
    else el.append(trailing);
  }
  return el;
};
const widgetMeter = (v) => { const el = makeElement('div'); el.className = 'ui-widget-meter'; el.value = v; el.set = (x) => { el.value = x; }; return el; };
const widgetEmpty = ({ text, action }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-empty';
  el.textContent = text;
  if (action?.label) {
    const b = makeElement('button');
    b.className = 'ui-widget-empty-action';
    b.textContent = action.label;
    b.addEventListener('click', (e) => { e.stopPropagation(); action.onClick(); });
    el.append(b);
  }
  return el;
};
const widgetRow = ({ title, subtitle, art, icon: name, onClick, trailing }) => {
  const el = makeElement(onClick ? 'button' : 'div');
  el.className = 'ui-widget-row';
  el.textContent = title;
  el.subtitle = subtitle;
  el.art = art;
  el.icon = name;
  if (onClick) el.addEventListener('click', (e) => { e.stopPropagation(); onClick(e); });
  if (trailing) el.append(trailing);
  return el;
};
const widgetAction = ({ icon: name, label, onClick }) => {
  const el = makeElement('button');
  el.className = 'ui-widget-action';
  el.title = label;
  el.append(icon(name));
  el.addEventListener('click', (e) => { e.stopPropagation(); onClick?.(e); });
  return el;
};
const t = (key, params, fallback) => String(fallback ?? key).replace(/\{(\w+)\}/g, (_, k) => (params?.[k] ?? `{${k}}`));
const tp = (key, n, params, fallback) => t(key, { count: n, ...params }, fallback);
const getLocale = () => 'en';

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };

function loadWidget(source, url, extra = {}) {
  const code = source
    .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
    .replace(/import\.meta\.url/g, JSON.stringify(url))
    .replace(/^export default /m, '__exports.default = ');
  const __exports = {};
  const context = vm.createContext({
    document, window, CustomEvent, URL, URLSearchParams, JSON, Date, Math, Map, Set, Number, String, Array, Boolean, Object, Promise, Intl, RegExp,
    encodeURIComponent, decodeURIComponent, queueMicrotask, console, setTimeout, clearTimeout, setInterval, clearInterval,
    icon, iconButton, widgetHead, widgetMeter, widgetEmpty, widgetRow, widgetAction, t, tp, getLocale, __exports, ...extra,
  });
  vm.runInContext(`${sharedUi}\n${code}`, context);
  return __exports.default;
}

function makeCtx(name, widget, size, config = {}) {
  const opened = [];
  let visibleCb = null;
  let vis = true;
  const ctx = {
    plugin: name, widget, size, config: { ...config },
    setConfig(patch) { ctx.config = { ...ctx.config, ...patch }; },
    open: (args = {}) => opened.push(args),
    visible: () => vis,
    onVisible: (cb) => { visibleCb = cb; return () => { visibleCb = null; }; },
  };
  return { ctx, opened, setVisible(v) { vis = v; visibleCb?.(v); }, hasVisibleListener: () => !!visibleCb };
}

/* ── A fake Reader API ────────────────────────────────────────── */

import * as model from './model.js';

let BOOKS = [];
let failing = false;
const calls = [];
const apiFetch = async (url) => {
  calls.push(url);
  if (failing) throw new Error('down');
  return { success: true, data: { books: BOOKS } };
};

const here = dirname(fileURLToPath(import.meta.url));
const widgets = loadWidget(readFileSync(join(here, 'widget.js'), 'utf8'), 'http://x/plugins/reader/widget.js?v=1', {
  apiFetch, hueFor: model.hueFor, initials: model.initials,
});
assert.ok(widgets.reading?.mount, 'the module exports reading');
assert.deepEqual(JSON.parse(readFileSync(join(here, 'widgets.json'), 'utf8')).widgets.map((w) => [w.id, w.sizes]), [['reading', ['2x2', '4x2']]]);

function mount(size) {
  const root = makeElement('div');
  root.className = 'ui-widget';
  const c = makeCtx('reader', 'reading', size);
  const ctrl = widgets.reading.mount(root, c.ctx);
  return { root, ctrl, ...c };
}

/* ── Nothing started; the server down ────────────────────────── */
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/reader/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.equal(calls[0], '/api/reader/library?filter=reading', 'it asks for the books being read');
assert.match(w.root.find('ui-widget-empty').textContent, /No book in progress/);
w.root.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'the empty state opens the library');
w.ctrl.unmount();
failing = true;
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.root.find('ui-widget-empty').textContent, /Reader not available/);
w.ctrl.unmount();
failing = false;

/* ── The book being read ─────────────────────────────────────── */
BOOKS = [
  { book_id: 'gone', title: 'Missing file', missing: true, progress: 0.5 },
  { book_id: 'dune', title: 'Dune', authors: ['Frank Herbert'], cover_url: '/api/reader/books/dune/cover?v=1', progress: 0.423 },
  { book_id: 'rosa', title: 'Il nome della rosa', authors: ['Umberto Eco'], cover_url: null, progress: 0.1 },
];
w = mount({ w: 2, h: 2 });
await settle();
assert.equal(w.root.find('reader-w-title').textContent, 'Dune', 'the latest book whose file is there');
assert.equal(w.root.find('ui-widget-meter').value, 0.423);
assert.equal(w.root.find('reader-w-pct').textContent, '42%');
assert.equal(w.root.find('reader-w-cover').children[0].src, '/api/reader/books/dune/cover?v=1', 'its cover');
assert.ok(w.root.find('reader-w-top').find('ui-widget-action'), '2x2: continue beside the cover');
assert.ok(!w.root.find('reader-w-authors'), '2x2: no authors line');
w.root.find('ui-widget-action').click();
assert.deepEqual(plain(w.opened.pop()), { book: 'dune' }, 'continue opens the book where it was left');
w.root.find('reader-w-cover').click();
assert.deepEqual(plain(w.opened.pop()), { book: 'dune' }, 'so does the cover');
w.root.find('reader-w-title').click();
assert.deepEqual(plain(w.opened.pop()), { book: 'dune' }, 'and the title');

/* 4x2: the cover beside the text, with the authors. */
w.ctrl.resize({ w: 4, h: 2 });
assert.equal(w.root.find('reader-w-authors').textContent, 'Frank Herbert');
assert.ok(w.root.find('reader-w-foot').find('ui-widget-action'), '4x2: continue at the foot');

/* The window reads on: the meter follows without a reload. */
const n = calls.length;
window.dispatchEvent(new CustomEvent('reader:position', { detail: { book_id: 'dune', progress: 0.5 } }));
assert.equal(w.root.find('ui-widget-meter').value, 0.5);
assert.equal(w.root.find('reader-w-pct').textContent, '50%');
assert.equal(calls.length, n, 'no request for the same book');
/* Another book opened in the window: reload. */
BOOKS = [BOOKS[2], BOOKS[1]];
window.dispatchEvent(new CustomEvent('reader:position', { detail: { book_id: 'rosa', progress: 0.12 } }));
await settle();
assert.equal(w.root.find('reader-w-title').textContent, 'Il nome della rosa');
assert.ok(w.root.find('reader-w-cover').classList.contains('is-placeholder'), 'no cover: the coloured one');
assert.equal(w.root.find('reader-w-initials').textContent, model.initials('Il nome della rosa'));

/* A finished book leaves the list. */
BOOKS = [];
window.dispatchEvent(new CustomEvent('agent:actions', { detail: [{ action: 'reader_finished' }] }));
await settle();
assert.ok(w.root.find('ui-widget-empty'), 'nothing left in progress');

/* Hidden: no polling; unmount stops everything. */
w.setVisible(false);
assert.equal(pendingTimers(300000), 0);
w.setVisible(true);
assert.equal(pendingTimers(300000), 1);
w.ctrl.unmount();
assert.equal(pendingTimers(300000), 0, 'unmount clears the refresh');
assert.equal((listeners['reader:position'] || []).length + (listeners['agent:actions'] || []).length, 0, 'and the listeners');
assert.ok(!w.hasVisibleListener());

console.log('reader widget test passed');
