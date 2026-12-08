// Run: node plugins/oorbit/web/widget.test.mjs
//
// The Play widget (widget.js) against a small DOM shim with stubbed core
// imports and a fake `/api/oorbit/state`: before founding, a planet in the
// Bronze Age (era, population, the bar towards the next era, a pending
// event), both sizes, the server failing, the play action, and unmount
// stopping its timer.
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
    .replace(/import\.meta\.url/g, "'http://x/plugins/oorbit/widget.js?v=1'")
    .replace(/^export default /m, '__exports.default = ');
  const __exports = {};
  const context = vm.createContext({ ...env.globals, URL, console, queueMicrotask, __exports, ...extra });
  vm.runInContext(`${sharedUi}\n${source}`, context);
  return __exports.default;
}

const env = makeEnv();
let state = { now_ms: 1, planet: null };
let fail = false;
const calls = [];
const apiFetch = async (url) => {
  calls.push(url);
  if (fail) throw new Error('offline');
  return { success: true, data: state };
};
const widget = load(env, { apiFetch }).play;
assert.ok(widget?.mount, 'the module exports play');

/* ── Before founding ─────────────────────────────────────────── */
let w = mountWith(widget, { w: 4, h: 2 });
await settle();
assert.ok(env.head.children.some((c) => String(c.href).includes('/plugins/oorbit/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.deepEqual(calls, ['/api/oorbit/state']);
assert.ok(w.el.classList.contains('ui-widget--bleed') && w.el.find('oorbit-w-planet'), 'the drawn planet fills the card');
assert.match(w.el.text, /Found your planet/);
w.el.find('ui-widget-action').click();
assert.deepEqual(plain(w.opened), [{}], 'play opens the game');

/* ── A planet in the Bronze Age ──────────────────────────────── */
state = {
  planet: { era: 3, eras_done: false, population: 41.6, climate: 'arid', known: ['fire', 'mining', 'writing'] },
  era: { id: 'bronze', number: 3, requires: ['mining', 'metallurgy', 'writing', 'temples'], monument: 'ziggurat' },
  buildings: [{ id: 'ziggurat', status: 'monument_done' }, { id: 'hut', status: 'available' }],
  cities: [{ name: 'Ur', tile: 3 }],
  event: { id: 'flood', choices: [] },
};
env.runTimers();
await settle();
assert.equal(w.el.dataset.era, 'bronze', 'the era tints the card');
assert.equal(w.el.find('oorbit-w-planet').dataset.climate, 'arid', 'the planet wears its climate');
assert.match(w.el.text, /Ur/, '4x2: the capital as the title');
assert.match(w.el.text, /Bronze Age/);
assert.match(w.el.text, /Population 42/);
assert.match(w.el.text, /Era 3 of 10/);
assert.equal(w.el.find('oorbit-w-meter').value, 3 / 5, 'two of four discoveries and the monument');
assert.ok(w.el.find('oorbit-w-event'), 'a pending event shows a dot');
assert.equal(env.timers.size, 1, 'one refresh timer while visible');

w.ctrl.resize({ w: 2, h: 2 });
assert.match(w.el.text, /Oorbit/, '2x2: the game name');
assert.match(w.el.text, /Bronze Age/);
assert.ok(!w.el.find('oorbit-w-meter') && !w.el.find('oorbit-w-facts'), '2x2 has no bar or facts');

/* ── The last era: no bar ────────────────────────────────────── */
state = { ...state, planet: { ...state.planet, eras_done: true, era: 10, climate: 'lava' }, era: { id: 'orbital', number: 10, requires: [], monument: '' }, event: null };
w.ctrl.resize({ w: 4, h: 2 });
env.runTimers();
await settle();
assert.match(w.el.text, /Orbital Age/);
assert.ok(!w.el.find('oorbit-w-meter'), 'nothing left to unlock: no bar');
assert.equal(w.el.find('oorbit-w-planet').dataset.climate, 'temperate', 'an unknown climate draws as temperate');
w.ctrl.unmount();
assert.equal(env.timers.size, 0, 'unmount stops the timer');
assert.ok(!w.listening, 'unmount drops the visibility listener');

/* ── The server failing ──────────────────────────────────────── */
fail = true;
w = mountWith(widget, { w: 2, h: 2 });
await settle();
assert.match(w.el.text, /Planet not available/);
assert.ok(w.el.find('ui-widget-action'), 'play still opens the game');
w.ctrl.unmount();

console.log('oorbit widget test passed');
