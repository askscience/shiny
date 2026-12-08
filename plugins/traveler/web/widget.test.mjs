// Run: node plugins/traveler/web/widget.test.mjs
//
// The Trip widget (widget.js) against a small DOM shim with stubbed core
// imports and a fake core travel API: no position at all, today's points
// (distance, the place name from the reverse geocoder, cached), moving with
// a speed, a live `gps:update`, an old position ("last seen"), the diary at
// 4x4, the three sizes, the server failing, and unmount stopping the timer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet');

/* ── DOM shim (shared shape across the widget tests) ──────────── */

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: {},
    className: '',
    title: '',
    disabled: false,
    _listeners: {},
    _parent: null,
    append(...kids) { for (const k of kids) if (k) { if (typeof k === 'string') { const s = makeElement('#text'); s.textContent = k; k = s; } k._parent = el; el.children.push(k); } },
    appendChild(k) { el.append(k); return k; },
    remove() { if (el._parent) el._parent.children = el._parent.children.filter((c) => c !== el); el._parent = null; },
    setAttribute(n, v) { el.attrs[n] = String(v); },
    getAttribute(n) { return el.attrs[n] ?? (n === 'href' ? el.href ?? null : null); },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { el._listeners[type] = (el._listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type) { for (const fn of [...(el._listeners[type] || [])]) fn({ type }); },
    click() {
      const ev = { type: 'click', stopped: false, stopPropagation() { this.stopped = true; } };
      for (let n = el; n && !ev.stopped; n = n._parent) for (const fn of n._listeners.click || []) fn(ev);
    },
    all(cls) { const out = []; const walk = (n) => n.children.forEach((k) => { if (k.classList.contains(cls)) out.push(k); walk(k); }); walk(el); return out; },
    find(cls) { return el.all(cls)[0] || null; },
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

function makeEnv() {
  const head = makeElement('head');
  const document = { head, createElement: makeElement, getElementById: (id) => head.children.find((c) => c.id === id) || null };
  const listeners = {};
  const sent = [];
  const window = {
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    dispatchEvent: (ev) => { sent.push(ev); for (const fn of [...(listeners[ev.type] || [])]) fn(ev); },
    localStorage: null,
  };
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

  // Timers that only run when the test says so.
  const timers = new Map();
  let nextTimer = 1;
  const setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  const clearTimeout = (id) => { timers.delete(id); };
  const runTimers = () => { const due = [...timers]; timers.clear(); for (const [, t] of due) t.fn(); };

  const storage = new Map();
  window.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };

  const icon = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; return el; };
  const iconButton = ({ icon: name, label, className, onClick, disabled } = {}) => {
    const el = makeElement('button');
    el.className = `ui-btn ui-btn--icon ${className || ''}`;
    el.append(icon(name));
    el.title = label;
    el.attrs['aria-label'] = label;
    el.disabled = !!disabled;
    if (onClick) el.addEventListener('click', onClick);
    return el;
  };
  const widgetHead = ({ label, trailing } = {}) => {
    const el = makeElement('div');
    el.className = 'ui-widget-head';
    const l = makeElement('span');
    l.className = 'ui-widget-head-label';
    l.textContent = label;
    el.append(l);
    if (trailing) el.append(trailing);
    return el;
  };
  const widgetMeter = (v) => { const el = makeElement('div'); el.className = 'ui-widget-meter'; el.value = v; el.set = (x) => { el.value = x; }; return el; };
  const widgetEmpty = ({ text, action } = {}) => {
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
  const widgetRow = ({ title, subtitle, onClick, className } = {}) => {
    const el = makeElement(onClick ? 'button' : 'div');
    el.className = `ui-widget-row ${className || ''}`;
    el.textContent = title;
    el.subtitle = subtitle;
    if (onClick) el.addEventListener('click', (e) => { e.stopPropagation(); onClick(e); });
    return el;
  };
  const widgetAction = ({ icon: name, label, onClick } = {}) => {
    const el = makeElement('button');
    el.className = 'ui-widget-action';
    el.title = label;
    el.attrs['aria-label'] = label;
    el.attrs['data-icon'] = name;
    el.addEventListener('click', (e) => { e.stopPropagation(); onClick?.(e); });
    return el;
  };
  const t = (key, params, fallback) => {
    const s = fallback ?? key;
    return params ? s.replace(/\{(\w+)\}/g, (m, k) => (params[k] ?? m)) : s;
  };
  const getLocale = () => 'en';

  return {
    head, document, window, listeners, sent, CustomEvent, timers, setTimeout, clearTimeout, runTimers, storage,
    globals: {
      document, window, localStorage: window.localStorage, CustomEvent, setTimeout, clearTimeout,
      icon, iconButton, widgetHead, widgetMeter, widgetEmpty, widgetRow, widgetAction, t, getLocale,
    },
  };
}

function mountWith(widget, size, { visible = true, config = {} } = {}) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let onVis = null;
  const ctx = {
    size, config, setConfig() {},
    open: (args) => opened.push(args ?? {}),
    visible: () => visible,
    onVisible: (cb) => { onVis = cb; return () => { onVis = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, ctx, setVisible(v) { visible = v; onVis?.(v); }, get listening() { return !!onVis; } };
}

const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };
const plain = (x) => JSON.parse(JSON.stringify(x));

const here = dirname(fileURLToPath(import.meta.url));
function load(env, extra = {}) {
  const source = readFileSync(join(here, 'widget.js'), 'utf8')
    .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
    .replace(/import\.meta\.url/g, "'http://x/plugins/traveler/widget.js?v=1'")
    .replace(/^export default /m, '__exports.default = ');
  const __exports = {};
  const context = vm.createContext({ ...env.globals, URL, console, queueMicrotask, __exports, ...extra });
  vm.runInContext(`${sharedUi}\n${source}`, context);
  return __exports.default;
}

const env = makeEnv();
let active = null;
let todayPoints = [];
let lastPoint = null;
let diary = [];
let fail = false;
const calls = [];
const apiFetch = async (url) => {
  calls.push(url);
  if (fail) throw new Error('offline');
  const u = new URL(url, 'http://x');
  switch (u.pathname) {
    case '/api/trips/active': return { success: true, data: active };
    case '/api/locations':
      if (u.searchParams.get('since')) return { success: true, data: todayPoints, count: todayPoints.length };
      return { success: true, data: lastPoint ? [lastPoint] : [], count: lastPoint ? 1 : 0 };
    case '/api/map/reverse': return { success: true, data: { display_name: 'Pont Neuf, 1, Quartier Saint-Germain, Paris, Île-de-France, 75001, France', name: 'Pont Neuf', lat: 0, lon: 0 } };
    case '/api/diary': return { success: true, data: diary };
    default: throw new Error(`unexpected ${url}`);
  }
};
const widget = load(env, { apiFetch }).trip;
assert.ok(widget?.mount, 'the module exports trip');

const stamp = (msAgo) => new Date(Date.now() - msAgo).toISOString().slice(0, 19).replace('T', ' ');

/* ── No position yet ─────────────────────────────────────────── */
let w = mountWith(widget, { w: 4, h: 2 });
await settle();
assert.ok(env.head.children.some((c) => String(c.href).includes('/plugins/traveler/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.ok(calls.some((c) => c.startsWith('/api/locations?since=')), "today's points asked since local midnight");
assert.ok(calls.includes('/api/locations?limit=1'), 'with none today, the last one ever');
assert.match(w.el.text, /No position yet/);
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'its action opens Traveler');
w.ctrl.unmount();

/* ── Moving, on a trip ───────────────────────────────────────── */
active = { id: 't1', name: 'Paris weekend', status: 'active' };
// Newest first, as the server sends them: 0.01° of latitude is about 1.11 km.
todayPoints = [
  { latitude: 48.8766, longitude: 2.3522, speed: 9.5, timestamp: stamp(30000) },
  { latitude: 48.8666, longitude: 2.3522, speed: 8, timestamp: stamp(600000) },
  { latitude: 48.8666, longitude: 2.35221, speed: 0, timestamp: stamp(700000) }, // jitter, left out
  { latitude: 48.8566, longitude: 2.3522, speed: 0, timestamp: stamp(3600000) },
];
calls.length = 0;
w = mountWith(widget, { w: 4, h: 2 });
await settle();
assert.match(w.el.text, /Paris weekend/, 'the trip names the head');
assert.match(w.el.text, /Pont Neuf/, 'the place from the reverse geocoder');
assert.match(w.el.text, /Quartier Saint-Germain, Paris/, 'its area, without numbers');
assert.match(w.el.find('traveler-w-today-value').textContent, /^2\.2\s?km$/, "today's distance, jitter left out");
assert.match(w.el.find('traveler-w-speed').text, /34\s?km\/h/, 'moving: the speed');
assert.equal(calls.filter((c) => c.startsWith('/api/map/reverse')).length, 1);
assert.equal(env.timers.size, 1, 'one refresh timer while visible');
w.el.click();
assert.equal(w.opened.length, 1, 'a tap opens Traveler');

// Reloading at the same spot does not ask the geocoder again.
env.runTimers();
await settle();
assert.equal(calls.filter((c) => c.startsWith('/api/map/reverse')).length, 1, 'the place is cached');
assert.ok(env.storage.get('traveler.widget.places'), 'and kept for the next session');

/* 2x2: the speed in the head. */
w.ctrl.resize({ w: 2, h: 2 });
assert.ok(w.el.find('ui-widget-head').find('traveler-w-speed'), '2x2: the speed sits in the head');
assert.match(w.el.text, /Today/);

/* 4x4: the diary, loaded on the way up. */
diary = [{ date: '2026-12-07', title: 'A day by the **Seine**', summary: '', content_markdown: '# Walk\nWe crossed [Pont Neuf](http://x) and *ate* crêpes.' }];
w.ctrl.resize({ w: 4, h: 4 });
await settle();
assert.ok(calls.includes('/api/diary?limit=1'), 'growing to 4x4 fetches the diary');
assert.equal(w.el.find('traveler-w-diary-title').textContent, 'A day by the Seine', 'markdown marks dropped');
assert.equal(w.el.find('traveler-w-diary-text').textContent, 'Walk We crossed Pont Neuf and ate crêpes.');

/* A live fix from the map window. */
env.window.dispatchEvent({ type: 'gps:update', detail: { lat: 48.9, lon: 2.4, speed: 0 } });
assert.ok(!w.el.find('traveler-w-speed'), 'standing still: no speed');
assert.match(w.el.find('traveler-w-place-name').textContent, /48\.9000, 2\.4000|Pont Neuf/, 'the new spot');
await settle();
assert.equal(calls.filter((c) => c.startsWith('/api/map/reverse')).length, 2, 'a new spot is looked up');

w.ctrl.unmount();
assert.equal(env.timers.size, 0, 'unmount stops the timer');
assert.equal((env.listeners['gps:update'] || []).length, 0, 'unmount drops the GPS listener');
assert.ok(!w.listening, 'unmount drops the visibility listener');

/* ── An old position, no trip ────────────────────────────────── */
active = null;
todayPoints = [];
lastPoint = { latitude: 48.8566, longitude: 2.3522, speed: 12, timestamp: stamp(2 * 3600000) };
w = mountWith(widget, { w: 4, h: 2 });
await settle();
assert.match(w.el.text, /Traveler/, 'no trip: the plugin name');
assert.match(w.el.text, /Last seen 2 hours ago/, 'an old position says when');
assert.ok(!w.el.find('traveler-w-speed'), 'an old speed is not shown');
assert.match(w.el.find('traveler-w-today-value').textContent, /^0\s?m$/, 'nothing today');
w.ctrl.unmount();

/* ── The server failing ──────────────────────────────────────── */
fail = true;
w = mountWith(widget, { w: 2, h: 2 });
await settle();
assert.match(w.el.text, /Traveler not available/);
w.ctrl.unmount();

console.log('traveler widget test passed');
