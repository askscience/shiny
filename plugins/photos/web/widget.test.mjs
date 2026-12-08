// Run: node plugins/photos/web/widget.test.mjs
//
// Photos' Photo frame widget (widget.js) against a small DOM shim with stubbed core imports and a fake API: empty and error states, the full-bleed slideshow (crossfade only while visible, broken pictures skipped), the caption per size, the settings (all, this day in past years, an album, the interval), the tap hand-off, and unmount stopping timers.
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

/* ── A fake Photos API ────────────────────────────────────────── */

let ITEMS = [];
let ALBUMS = [];
let failing = false;
const calls = [];
const apiFetch = async (url) => {
  calls.push(url);
  if (failing) throw new Error('down');
  const u = new URL(url, 'http://x');
  if (u.pathname === '/api/photos/albums') return { success: true, data: { albums: ALBUMS } };
  return { success: true, data: { items: typeof ITEMS === 'function' ? ITEMS(u) : ITEMS } };
};

const here = dirname(fileURLToPath(import.meta.url));
const widgets = loadWidget(readFileSync(join(here, 'widget.js'), 'utf8'), 'http://x/plugins/photos/widget.js?v=1', { apiFetch });
assert.ok(widgets.frame?.mount, 'the module exports frame');
assert.deepEqual(JSON.parse(readFileSync(join(here, 'widgets.json'), 'utf8')).widgets.map((w) => w.id), ['frame']);

function mount(size, config) {
  const root = makeElement('div');
  root.className = 'ui-widget';
  const c = makeCtx('photos', 'frame', size, config);
  const ctrl = widgets.frame.mount(root, c.ctx);
  return { root, ctrl, ...c };
}
const imgs = (root) => root.all('photos-w-img');
/** Let the stage's pending pictures "load". */
function loadImages(root) {
  const walk = (n) => n.children.forEach((k) => { if (k.tagName === 'IMG' && !k._done) { k._done = true; k.onload?.(); } walk(k); });
  // Pictures not attached yet: the widget appends on load, so look at the last created.
  for (const img of created.splice(0)) if (!img._done) { img._done = true; img.onload?.(); }
  walk(root);
}
const created = [];
const realCreate = document.createElement;
document.createElement = (tag) => { const e = realCreate(tag); if (tag === 'img') created.push(e); return e; };

const ts = (y, m, d) => Date.UTC(y, m - 1, d, 10) / 1000;
const today = new Date();
const year = today.getFullYear();

/* ── No photos; the server down ──────────────────────────────── */
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/photos/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.root.find('ui-widget-empty').textContent, /No photos yet/);
assert.ok(!w.root.classList.contains('ui-widget--bleed'), 'the empty state keeps the padding');
w.root.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}]);
w.ctrl.unmount();
failing = true;
w = mount({ w: 2, h: 2 });
await settle();
assert.match(w.root.find('ui-widget-empty').textContent, /Photos not available/);
w.ctrl.unmount();
failing = false;

/* ── All photos ──────────────────────────────────────────────── */
ITEMS = [
  [1, ts(2024, 7, 15), 0, 0, 0, '100-0'],
  [2, ts(2023, 1, 2), 0, 0, 0, '200-0'],
  [3, ts(2022, 3, 4), 0, 1, 0, '300-90'],
];
ALBUMS = [{ id: 7, name: 'Rome', count: 2 }];
calls.length = 0;
w = mount({ w: 2, h: 2 });
await settle();
assert.ok(calls.some((u) => /^\/api\/photos\/items\?kind=photo&limit=500$/.test(u)), 'all photos: the newest 500, no videos');
assert.ok(w.root.classList.contains('ui-widget--bleed'), 'full-bleed');
loadImages(w.root);
assert.equal(imgs(w.root).length, 1, 'one picture on the stage');
const first = imgs(w.root)[0];
assert.match(first.src, /^\/api\/photos\/thumb\/[123]\?size=512&v=/, '2x2: a 512 px thumbnail with its version');
assert.ok(!w.root.find('photos-w-caption'), '2x2: no caption');
const firstId = Number(first.src.match(/thumb\/(\d)/)[1]);
w.root.find('photos-w-stage').click();
assert.deepEqual(plain(w.opened.pop()), { photo: firstId }, 'a tap opens the photo in Photos');

/* The slideshow: a crossfade every 10 s while visible. */
const slide = [...timers.values()].find((x) => x.ms === 10000);
assert.ok(slide, 'the next photo is scheduled in 10 s');
runTimers(10000);
loadImages(w.root);
const after = imgs(w.root);
assert.equal(after.length, 2, 'the new picture fades in over the old one');
assert.ok(after[1].classList.contains('is-fading'));
assert.notEqual(after[1].src, first.src, 'a different photo');
runTimers(1000);
assert.equal(imgs(w.root).length, 1, 'the old one goes once the fade is over');
w.setVisible(false);
assert.equal([...timers.values()].filter((x) => x.ms === 10000).length, 0, 'hidden: the slideshow stops');
const before = calls.length;
w.setVisible(true);
await settle();
assert.equal(calls.length, before, 'shown again soon: the same deck, no reload');
assert.equal([...timers.values()].filter((x) => x.ms === 10000).length, 1, 'and the slideshow goes on');

/* A picture that does not load is skipped. */
runTimers(10000);
const broken = created.at(-1);
broken.onerror();
loadImages(w.root);
assert.ok(imgs(w.root).length >= 1, 'the next one shows instead');

/* 4x2: the date over the picture; 4x4 adds the source. */
w.ctrl.resize({ w: 4, h: 2 });
loadImages(w.root);
assert.match(imgs(w.root)[0].src, /size=1024/, 'larger cards ask for a larger thumbnail');
assert.match(w.root.find('photos-w-date').textContent, /\d{4}/, '4x2: the date');
assert.ok(!w.root.find('photos-w-caption').find('ui-widget-head'), '4x2: no head');
w.ctrl.resize({ w: 4, h: 4 });
loadImages(w.root);
assert.equal(w.root.find('photos-w-caption').find('ui-widget-head-label').textContent, 'Photo frame');

/* Settings: sources, albums and the interval. */
let menu = widgets.frame.settings(w.ctx);
assert.deepEqual(plain(menu.slice(0, 2).map((m) => [m.label, !!m.checked])), [['All photos', true], ['This day in past years', false]]);
const albumMenu = menu.find((m) => m.label === 'Album');
assert.deepEqual(plain(albumMenu.items.map((m) => m.label)), ['Rome'], 'the albums in a submenu');
const every = menu.find((m) => m.label === 'Change every');
assert.deepEqual(plain(every.items.map((m) => m.label)), ['5 seconds', '10 seconds', '30 seconds', '1 minute', '5 minutes']);
assert.ok(every.items[1].checked, '10 seconds by default');
every.items[2].onClick();
assert.equal(w.ctx.config.interval, 30);
await settle();
assert.ok([...timers.values()].some((x) => x.ms === 30000), 'the new interval applies');

/* An album: its photos, and the tap opens the photo in the album. */
ITEMS = (u) => (u.searchParams.get('album_id') === '7' ? [[9, ts(2020, 5, 5), 0, 0, 0, '9-0']] : []);
albumMenu.items[0].onClick();
await settle();
assert.ok(calls.some((u) => u.includes('album_id=7')), 'the album is asked for');
loadImages(w.root);
assert.equal(w.root.find('photos-w-caption').find('ui-widget-head-label').textContent, 'Rome', '4x4 names the album');
w.root.find('photos-w-stage').click();
assert.deepEqual(plain(w.opened.pop()), { photo: 9, album: 7 });
assert.equal([...timers.values()].filter((x) => x.ms === 30000).length, 0, 'one photo: no slideshow');

/* This day in past years. */
const md = `${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
const sameDay = ts(year - 3, today.getMonth() + 1, today.getDate());
ITEMS = (u) => (u.searchParams.get('day') === md && u.searchParams.get('to') === String(year - 1)
  ? [[5, sameDay, 0, 0, 0, '5-0'], [6, ts(year - 2, (today.getMonth() + 6) % 12 + 1, 1), 0, 0, 0, '6-0']]
  : [[1, ts(2024, 7, 15), 0, 0, 0, '100-0']]);
widgets.frame.settings(w.ctx)[1].onClick();
await settle();
loadImages(w.root);
assert.match(imgs(w.root)[0].src, /thumb\/5\?/, 'only the photos of this day (an older server ignoring `day` is filtered here)');
assert.equal(w.root.find('photos-w-caption').find('ui-widget-head-label').textContent, 'On this day');
assert.equal(w.root.find('photos-w-date').textContent, '3 years ago');
/* A day without photos falls back to all of them. */
ITEMS = (u) => (u.searchParams.get('day') ? [] : [[1, ts(2024, 7, 15), 0, 0, 0, '100-0']]);
window.dispatchEvent(new CustomEvent('photos-widget:config'));
await settle();
loadImages(w.root);
assert.match(imgs(w.root)[0].src, /thumb\/1\?/);
assert.equal(w.root.find('photos-w-caption').find('ui-widget-head-label').textContent, 'Photo frame', 'labelled as all photos');

/* An assistant photo action reloads; unmount stops everything. */
const n = calls.length;
window.dispatchEvent(new CustomEvent('agent:actions', { detail: [{ action: 'photos_albums' }] }));
await settle();
assert.ok(calls.length > n);
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount clears the slideshow, the fades and the refresh');
assert.equal((listeners['agent:actions'] || []).length + (listeners['photos-widget:config'] || []).length, 0, 'and the listeners');
assert.ok(!w.hasVisibleListener());

console.log('photos widget test passed');
