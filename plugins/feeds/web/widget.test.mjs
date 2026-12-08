// Run: node plugins/feeds/web/widget.test.mjs
//
// The Headlines widget (widget.js) against a small DOM shim, with the real
// widget pieces of web/ui, the plugin's model.js and stubbed core imports:
// each size, empty and unavailable, opening an article, the feed setting,
// reloads and unmount.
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
  .replace(/import\.meta\.url/g, "'http://x/plugins/feeds/widget.js?v=1'")
  .replace(/^export default /m, '__exports.default = ')
  .replace(/^export (function|const|let|class) /gm, '$1 ');
const pieces = strip(readFileSync(join(here, '../../../web/ui/components/widget.js'), 'utf8'));
const model = strip(readFileSync(join(here, 'model.js'), 'utf8'));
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

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, URLSearchParams, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise, Object, Set, Intl,
  console, setTimeout, clearTimeout, encodeURIComponent,
  icon, iconButton, apiFetch, t, getLocale, __exports,
});
vm.runInContext(`${sharedUi}\n${pieces}\n${model}\n${source}`, context);
const widget = __exports.default.headlines;
assert.ok(widget?.mount, 'the module exports headlines');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size, config = {}) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  const cfg = { ...config };
  let visible = null;
  const ctx = {
    plugin: 'feeds', widget: 'headlines', size,
    get config() { return { ...cfg }; },
    setConfig(patch) { Object.assign(cfg, patch); },
    open: (args = {}) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, ctx, cfg, show: (on) => visible?.(on) };
}

/* ── Unavailable, then empty ────────────────────────────────── */
api = {};
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/feeds/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.el.text, /Feeds not available/);
w.ctrl.unmount();

api = { '/api/feeds/items': () => ({ items: [] }), '/api/feeds': () => ({ feeds: [], settings: {} }) };
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.el.text, /No headlines yet/);
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'the empty state opens Feeds');
w.ctrl.unmount();

/* ── Headlines ──────────────────────────────────────────────── */
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
const ITEMS = [
  { item_id: 'i1', feed_id: 'f1', feed_title: 'Il Post', title: 'Big news today', image: 'https://img.example/1.jpg', published_at: ago(5), read: false },
  { item_id: 'i2', feed_id: 'f2', feed_title: 'Ars', title: 'A chip story', image: null, feed_icon: null, published_at: ago(120), read: true },
  { item_id: 'i3', feed_id: 'f1', feed_title: 'Il Post', title: '', image: null, published_at: ago(60 * 30), read: false },
];
const seen = [];
api = {
  '/api/feeds/items': (u) => { seen.push(u.search); return { items: u.searchParams.get('feed_id') === 'f2' ? [ITEMS[1]] : ITEMS }; },
  '/api/feeds': () => ({
    feeds: [{ feed_id: 'f1', title: 'Il Post', icon_url: 'https://ilpost.it/icon.png' }, { feed_id: 'f2', title: 'Ars Technica', icon_url: null }],
    settings: { proxy_images: true },
  }),
};
w = mount({ w: 2, h: 2 });
await settle();
assert.ok(seen[0].includes('view=all') && !seen[0].includes('feed_id'), 'all feeds by default');
assert.match(w.el.find('ui-widget-head').text, /Headlines/);
assert.deepEqual(plain(w.el.all('feeds-w-title').map((x) => x.textContent)), ['Big news today', 'A chip story', 'Untitled']);
assert.ok(w.el.all('feeds-w-item')[0].classList.contains('is-unread') && !w.el.all('feeds-w-item')[1].classList.contains('is-unread'), 'unread marked');
assert.match(w.el.all('feeds-w-source')[1].textContent, /^Ars Technica · 2/, 'the source name and age');

const opens = [];
const onOpen = (e) => opens.push(e.detail.item_id);
window.addEventListener('feeds:open-item', onOpen);
w.el.all('feeds-w-item')[1].click();
assert.deepEqual(opens, ['i2'], 'a tap sends the article to the window');
assert.equal(window.__feedsPendingOpen, 'i2', 'and leaves it for a window that mounts later');
assert.deepEqual(plain(w.opened), [{}], 'and opens Feeds');

w.ctrl.resize({ w: 4, h: 2 });
const rows = w.el.all('feeds-w-row');
assert.equal(rows.length, 3, '4x2: rows');
assert.equal(rows[0].find('ui-widget-row-art').children[0].src, '/api/feeds/img?u=https%3A%2F%2Fimg.example%2F1.jpg', 'pictures through the proxy');
assert.ok(rows[1].find('ui-widget-row-art').classList.contains('is-icon'), 'no picture: the icon');
assert.equal(rows[2].find('ui-widget-row-art').children[0].src, '/api/feeds/img?u=https%3A%2F%2Filpost.it%2Ficon.png', 'else the feed icon');
assert.ok(!w.el.find('feeds-w-hero'), '4x2 has no hero');

w.ctrl.resize({ w: 4, h: 4 });
assert.ok(w.el.find('feeds-w-hero'), '4x4: the newest article on top');
assert.equal(w.el.all('feeds-w-row').length, 2, 'the others under it');
w.el.find('feeds-w-hero').click();
assert.equal(opens.at(-1), 'i1');

/* ── Settings: one feed ─────────────────────────────────────── */
const items = widget.settings(w.ctx);
assert.deepEqual(plain(items.map((i) => [i.label, i.checked])), [['All feeds', true], ['Il Post', false], ['Ars Technica', false]]);
items[2].onClick();
await settle();
assert.equal(w.cfg.feed, 'f2');
assert.ok(seen.at(-1).includes('feed_id=f2'), 'only that feed loads');
assert.match(w.el.find('ui-widget-head').text, /Ars Technica/, 'the head names the feed');
assert.ok(!w.el.find('feeds-w-hero'), 'no picture: no hero at 4x4');

seen.length = 0;
window.dispatchEvent(new CustomEvent('agent:actions', { detail: [{ action: 'feeds_refresh', result: 'ok' }] }));
await settle();
assert.equal(seen.length, 1, 'an assistant action reloads');

/* ── Visibility and unmount ─────────────────────────────────── */
assert.equal(timers.size, 1, 'a reload is scheduled while visible');
w.show(false);
assert.equal(timers.size, 0, 'hidden: no reloads');
w.show(true);
w.ctrl.unmount();
window.removeEventListener('feeds:open-item', onOpen);
assert.equal(timers.size, 0, 'unmount stops the timer');
assert.equal((listeners['agent:actions'] || []).length, 0, 'unmount drops the listeners');
assert.equal((listeners['feeds-widget:config'] || []).length, 0);

console.log('feeds widget test passed');
