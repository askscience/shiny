// Run: node plugins/browser/web/widget.test.mjs
//
// The Bookmarks widget (widget.js) against a small DOM shim, with the real
// widget pieces of web/ui and stubbed core imports: each size, empty and
// unavailable, favicons and names, opening a bookmark, the search hand-off,
// a reload that keeps the field, and unmount.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet');

const here = dirname(fileURLToPath(import.meta.url));
const strip = (src) => src
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/browser/widget.js?v=1'")
  .replace(/^export default /m, '__exports.default = ')
  .replace(/^export (function|const|let|class) /gm, '$1 ');
const pieces = strip(readFileSync(join(here, '../../../web/ui/components/widget.js'), 'utf8'));
const source = strip(readFileSync(join(here, 'widget.js'), 'utf8'));

/* ── DOM shim ─────────────────────────────────────────────────── */

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: {},
    className: '',
    title: '',
    _listeners: {},
    _parent: null,
    append(...kids) { for (const k of kids) if (k != null) { const n = typeof k === 'string' ? Object.assign(makeElement('#text'), { textContent: k }) : k; n._parent = el; el.children.push(n); } },
    appendChild(k) { el.append(k); return k; },
    remove() { if (el._parent) el._parent.children = el._parent.children.filter((c) => c !== el); el._parent = null; },
    setAttribute(n, v) { el.attrs[n] = String(v); },
    getAttribute(n) { return el.attrs[n] ?? null; },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    click() {
      const ev = { type: 'click', stopped: false, stopPropagation() { this.stopped = true; } };
      for (let n = el; n && !ev.stopped; n = n._parent) for (const fn of n._listeners.click || []) fn(ev);
    },
    all(cls) { const out = []; const walk = (n) => n.children.forEach((k) => { if (k.classList.contains(cls)) out.push(k); walk(k); }); walk(el); return out; },
    find(cls) { return el.all(cls)[0] || null; },
    get parentNode() { return el._parent; },
    get firstChild() { return el.children[0] || null; },
    get lastChild() { return el.children.at(-1) || null; },
    get text() { return [el.textContent, ...el.children.map((k) => k.text)].filter(Boolean).join(' | '); },
  };
  let text = '';
  Object.defineProperty(el, 'textContent', {
    get() { return text; },
    set(v) { text = String(v ?? ''); el.children = []; },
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
const document = { head, createElement: makeElement, getElementById: (id) => head.children.find((c) => c.id === id) || null };

const listeners = {};
const window = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  dispatchEvent: (ev) => { for (const fn of [...(listeners[ev.type] || [])]) fn(ev); },
};
class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

const timers = new Map();
let nextTimer = 1;
const setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
const clearTimeout = (id) => { timers.delete(id); };
const runTimers = () => { const due = [...timers]; timers.clear(); for (const [, x] of due) x.fn(); };

/* ── Core stubs and a fake plugin API ─────────────────────────── */

const icon = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; return el; };
const iconButton = ({ icon: name, label, className, onClick } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--icon ${className || ''}`;
  el.append(icon(name));
  el.title = label;
  el.attrs['aria-label'] = label;
  if (onClick) el.addEventListener('click', onClick);
  return el;
};

let api = {};
const calls = [];
const apiFetch = async (url) => {
  const u = new URL(url, 'http://x');
  calls.push(u.pathname + u.search);
  const fn = api[u.pathname];
  if (!fn) throw new Error(`no route ${u.pathname}`);
  return { success: true, data: fn(u) };
};
const t = (key, params, fallback) => fallback ?? key;
const getLocale = () => 'en';

const searchBar = ({ placeholder }) => {
  const box = makeElement('div');
  box.className = 'ui-search';
  const field = makeElement('input');
  field.value = '';
  field.attrs.placeholder = placeholder;
  box.append(field);
  box.input = field;
  return box;
};
function key(target, k) {
  const ev = { type: 'keydown', key: k, isComposing: false, stopped: false, prevented: false,
    stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } };
  for (const fn of target._listeners.keydown || []) fn(ev);
  return ev;
}

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, URLSearchParams, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise, Object, Set,
  console, setTimeout, clearTimeout,
  icon, iconButton, searchBar, apiFetch, t, getLocale, __exports,
});
vm.runInContext(`${sharedUi}\n${pieces}\n${source}`, context);
const widget = __exports.default.bookmarks;
assert.ok(widget?.mount, 'the module exports bookmarks');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let visible = null;
  const ctx = {
    plugin: 'browser', widget: 'bookmarks', size, config: {}, setConfig() {},
    open: (args = {}) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, show: (on) => visible?.(on) };
}

/* ── Unavailable, then empty ────────────────────────────────── */
api = {};
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/browser/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.el.text, /Bookmarks not available/);
w.ctrl.unmount();

let marks = [];
api = { '/api/browser/bookmarks': () => ({ bookmarks: marks }) };
w = mount({ w: 2, h: 2 });
await settle();
assert.match(w.el.text, /No bookmarks yet/);
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'the empty state opens the browser');
w.ctrl.unmount();

/* ── Bookmarks ──────────────────────────────────────────────── */
marks = [
  { id: 'b1', url: 'https://www.wikipedia.org/', title: 'Wikipedia' },
  { id: 'b2', url: 'https://www.youtube.com/watch?v=1', title: '' },
  { id: 'b3', url: 'file:///etc/passwd', title: 'Not a page' },
  ...Array.from({ length: 14 }, (_, i) => ({ id: `x${i}`, url: `https://site${i}.example/`, title: `Site ${i}` })),
];
w = mount({ w: 2, h: 2 });
await settle();
assert.match(w.el.find('ui-widget-head').text, /Bookmarks/, '2x2: the head, no search');
assert.ok(!w.el.find('ui-search'));
const tiles = () => w.el.all('ui-widget-tile');
assert.equal(tiles().length, 6, '2x2: six tiles');
assert.deepEqual(plain(w.el.all('ui-widget-tile-text').slice(0, 3).map((x) => x.textContent)), ['Wikipedia', 'youtube.com', 'Site 0'], 'names; non-web bookmarks left out');
assert.equal(w.el.all('ui-widget-tile-face')[0].children[0].src, 'https://www.wikipedia.org/favicon.ico', 'the site favicon');
tiles()[1].click();
assert.deepEqual(plain(w.opened.pop()), { url: 'https://www.youtube.com/watch?v=1' }, 'a tile opens the page');

w.ctrl.resize({ w: 4, h: 2 });
assert.ok(w.el.find('ui-search') && !w.el.find('ui-widget-head'), '4x2: the search instead of the head');
assert.equal(tiles().length, 6, '4x2: one row of six');
w.ctrl.resize({ w: 4, h: 3 });
assert.equal(tiles().length, 12, '4x3: twelve');
assert.equal(w.el.find('ui-widget-tiles').style.gridTemplateColumns, 'repeat(6, minmax(0, 1fr))');

const field = w.el.find('ui-search').input;
field.value = '   ';
key(field, 'Enter');
assert.equal(w.opened.length, 0, 'an empty search does nothing');
field.value = 'rust widgets';
const ev = key(field, 'a');
assert.ok(ev.stopped, 'keys stay in the field');
const box = w.el.find('ui-search');
window.dispatchEvent(new CustomEvent('browser:bookmarks-changed'));
await settle();
assert.equal(w.el.find('ui-search'), box, 'a reload keeps the field');
assert.equal(field.value, 'rust widgets', 'and what is typed');
key(field, 'Enter');
assert.deepEqual(plain(w.opened.pop()), { query: 'rust widgets' }, 'Enter hands the query to the browser');
assert.equal(field.value, '', 'and clears the field');

marks = marks.slice(0, 1);
window.dispatchEvent(new CustomEvent('agent:actions', { detail: [{ action: 'browser_bookmark_add', result: 'ok' }] }));
await settle();
assert.equal(tiles().length, 1, 'an assistant bookmark action reloads');

/* ── Visibility and unmount ─────────────────────────────────── */
assert.equal(timers.size, 1, 'a reload is scheduled while visible');
w.show(false);
assert.equal(timers.size, 0, 'hidden: no reloads');
w.show(true);
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount stops the timer');
assert.equal((listeners['browser:bookmarks-changed'] || []).length, 0, 'unmount drops the listeners');
assert.equal((listeners['agent:actions'] || []).length, 0);

console.log('browser widget test passed');
