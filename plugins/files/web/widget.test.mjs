// Run: node plugins/files/web/widget.test.mjs
//
// Files' Recent widget (widget.js) against a small DOM shim with stubbed core imports and a fake API: empty and error states, rows, the thumbnail strip and the folders per size, opening a file in its app (Files when missing) or a folder, the free space meter, and unmount stopping timers.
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

/* ── A fake Files API ─────────────────────────────────────────── */

let ENTRIES = [];
let SPACE = null;
let failing = false;
const calls = [];
const apiFetch = async (url) => {
  calls.push(url);
  const u = new URL(url, 'http://x');
  if (u.pathname === '/api/files/space') {
    if (!SPACE) throw new Error('404');
    return { success: true, data: SPACE };
  }
  if (failing) throw new Error('down');
  return { success: true, data: { entries: ENTRIES } };
};
const openedFiles = [];
let installed = new Set(['files', 'photos', 'pdf']);
const openWithPlugin = async (args) => { openedFiles.push(args); return installed.has(args.plugin); };
const pluginForFile = (name) => ({ jpg: 'photos', pdf: 'pdf', docx: 'writer' })[String(name).split('.').pop()] || null;

const here = dirname(fileURLToPath(import.meta.url));
const widgets = loadWidget(readFileSync(join(here, 'widget.js'), 'utf8'), 'http://x/plugins/files/widget.js?v=1', { apiFetch, openWithPlugin, pluginForFile });
assert.ok(widgets.recent?.mount, 'the module exports recent');
assert.deepEqual(JSON.parse(readFileSync(join(here, 'widgets.json'), 'utf8')).widgets.map((w) => w.id), ['recent']);

function mount(size) {
  const root = makeElement('div');
  root.className = 'ui-widget';
  const c = makeCtx('files', 'recent', size);
  const ctrl = widgets.recent.mount(root, c.ctx);
  return { root, ctrl, ...c };
}

/* ── Nothing yet; the server down ────────────────────────────── */
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/files/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.root.find('ui-widget-empty').textContent, /No recent files/);
assert.ok(!w.root.find('files-w-disk'), 'an older server without /space: no meter');
w.root.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'the empty state opens Files');
w.ctrl.unmount();
failing = true;
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.root.find('ui-widget-empty').textContent, /Files not available/);
w.ctrl.unmount();
failing = false;

/* ── Recent files with the disk ──────────────────────────────── */
const now = Math.floor(Date.now() / 1000);
ENTRIES = [
  { name: 'beach.jpg', path: 'Pictures/Summer/beach.jpg', kind: 'file', is_image: true, modified: now - 60 },
  { name: 'report.pdf', path: 'Documents/report.pdf', kind: 'file', is_pdf: true, modified: now - 3600 },
  { name: 'letter.docx', path: 'Documents/letter.docx', kind: 'file', is_office: true, modified: now - 7200 },
  { name: 'clip.mp4', path: 'Videos/clip.mp4', kind: 'file', is_video: true, modified: now - 9000 },
  { name: 'notes.txt', path: 'Downloads/notes.txt', kind: 'file', is_text: true, modified: now - 99999 },
];
SPACE = { total: 500 * 1024 ** 3, free: 120 * 1024 ** 3, used: 380 * 1024 ** 3 };
w = mount({ w: 2, h: 2 });
await settle();
const rows = w.root.all('ui-widget-row');
assert.equal(rows.length, 5, '2x2: one row per file');
assert.equal(rows[0].textContent, 'beach.jpg');
assert.equal(rows[0].subtitle, 'Summer', 'the folder it is in');
assert.equal(rows[1].subtitle, 'Documents', 'a classic folder by its place name');
assert.match(rows[0].art, /^\/api\/files\/thumb\?path=Pictures%2FSummer%2Fbeach\.jpg&size=96$/, 'a picture has its thumbnail');
assert.equal(rows[1].art, null, 'a PDF has an icon');
assert.equal(rows[1].icon, 'ui/doc');
const diskBox = w.root.find('files-w-disk');
assert.match(diskBox.find('files-w-disk-free').textContent, /^120 GB free$/);
assert.ok(!diskBox.find('files-w-disk-total'), '2x2: no total');
assert.ok(Math.abs(diskBox.find('ui-widget-meter').value - 0.76) < 1e-9, 'the meter shows the used share');
assert.ok(!diskBox.classList.contains('is-low'));

/* Opening: the owner app, Files when the app is missing. */
rows[1].click();
await settle();
assert.deepEqual(plain(openedFiles.splice(0)), [{ plugin: 'pdf', path: 'Documents/report.pdf', name: 'report.pdf' }], 'a PDF opens in its app');
rows[2].click();
await settle();
assert.deepEqual(plain(openedFiles.splice(0)).map((x) => x.plugin), ['writer', 'files'], 'Writer missing: Files shows it');
rows[4].click();
await settle();
assert.deepEqual(plain(openedFiles.splice(0)), [{ plugin: 'files', path: 'Downloads/notes.txt', name: 'notes.txt' }], 'no owner: Files');
w.root.find('files-w-head').click();
assert.deepEqual(plain(w.opened.pop()), {}, 'the head opens Files');

/* 4x2: the strip of thumbnails. */
w.ctrl.resize({ w: 4, h: 2 });
const tiles = w.root.all('files-w-tile');
assert.equal(tiles.length, 5, '4x2: a tile per file');
assert.ok(tiles[3].find('files-w-tile-badge'), 'a video wears a play badge');
assert.ok(w.root.find('files-w-disk-total'), '4x2 shows the total too');
tiles[0].click();
await settle();
assert.equal(openedFiles.splice(0)[0].plugin, 'photos', 'a picture opens in Photos');
globalThis.__boxHeight = 70;
w.ctrl.resize({ w: 2, h: 2 });
assert.equal(w.root.all('ui-widget-row').length, 2, 'rows that do not fit are left out');
globalThis.__boxHeight = undefined;

/* 4x4: the folders, then rows with the time. */
w.ctrl.resize({ w: 4, h: 4 });
const chips = w.root.all('files-w-chip');
assert.deepEqual(chips.map((c) => c.find('files-w-chip-text').textContent), ['Summer', 'Documents', 'Videos', 'Downloads'], 'the folders, newest first, each once');
chips[1].click();
await settle();
assert.deepEqual(plain(openedFiles.splice(0)), [{ plugin: 'files', path: 'Documents', name: 'Documents', dir: true }], 'a folder opens in Files');
assert.match(w.root.all('ui-widget-row')[1].subtitle, /^Documents · /, '4x4: the folder and the time');

/* Low space. */
SPACE = { total: 100, free: 5, used: 95 };
window.dispatchEvent(new CustomEvent('files:changed', { detail: { dir: '' } }));
await settle();
assert.ok(w.root.find('files-w-disk').classList.contains('is-low'), 'under 10% free reads as low');

/* An assistant file action reloads. */
const n = calls.length;
window.dispatchEvent(new CustomEvent('agent:actions', { detail: [{ action: 'file_write' }] }));
await settle();
assert.ok(calls.length > n, 'a file_* action reloads');

/* Hidden: no polling; unmount stops everything. */
w.setVisible(false);
assert.equal(pendingTimers(120000), 0, 'hidden: nothing scheduled');
w.setVisible(true);
assert.equal(pendingTimers(120000), 1, 'visible: the refresh is scheduled');
w.ctrl.unmount();
assert.equal(pendingTimers(120000), 0, 'unmount clears the refresh');
assert.equal((listeners['files:changed'] || []).length + (listeners['agent:actions'] || []).length, 0, 'and the listeners');
assert.ok(!w.hasVisibleListener());

console.log('files widget test passed');
