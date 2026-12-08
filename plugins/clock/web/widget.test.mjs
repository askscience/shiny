// Run: node plugins/clock/web/widget.test.mjs
//
// The Alarms & timers widget (widget.js) against a small DOM shim with
// stubbed core imports and the real model.js: nothing set, the API down, the
// next alarm with its switch, running and paused timers with pause/resume,
// the stopwatch read from localStorage, the three sizes, the taps that open
// Clock on a view, and unmount leaving no timer or listener behind.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import * as model from './model.js';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet') + sharedFn('widget.js', 'fitRows');

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'widget.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/clock/widget.js?v=1'")
  .replace(/^export default /m, '__exports.default = ');

/* ── DOM shim ─────────────────────────────────────────────────── */

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: {},
    className: '',
    title: '',
    disabled: false,
    scrollHeight: 0,
    clientHeight: 0,
    _listeners: {},
    _parent: null,
    append(...kids) { for (const k of kids) if (k != null) { const n = typeof k === 'string' ? Object.assign(makeElement('#text'), { textContent: k }) : k; n._parent = el; el.children.push(n); } },
    appendChild(k) { el.append(k); return k; },
    remove() { if (el._parent) el._parent.children = el._parent.children.filter((c) => c !== el); el._parent = null; },
    setAttribute(n, v) { el.attrs[n] = String(v); },
    getAttribute(n) { return el.attrs[n] ?? null; },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { el._listeners[type] = (el._listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type, init = {}) {
      const ev = { type, target: el, stopped: false, defaultPrevented: false, stopPropagation() { this.stopped = true; }, preventDefault() { this.defaultPrevented = true; }, ...init };
      for (let n = el; n && !ev.stopped; n = n._parent) for (const fn of [...(n._listeners[type] || [])]) fn(ev);
      return ev;
    },
    click() { return el.dispatch('click'); },
    focus() {},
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

const head = makeElement('head');
const document = { head, createElement: makeElement, getElementById: (id) => head.children.find((c) => c.id === id) || null };

const listeners = {};
const sent = [];
const window = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  dispatchEvent: (ev) => { sent.push(ev); for (const fn of [...(listeners[ev.type] || [])]) fn(ev); },
};
class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

/* Timers: recorded, run by hand (`runIntervals()`), so a test can check that
   unmount leaves none behind. setTimeout callbacks run on `flushTimeouts()`. */
let nextTimer = 1;
const intervals = new Map();
const timeouts = new Map();
const setInterval = (fn, ms) => { const id = nextTimer++; intervals.set(id, { fn, ms }); return id; };
const clearInterval = (id) => { intervals.delete(id); };
const setTimeout = (fn, ms) => { const id = nextTimer++; timeouts.set(id, { fn, ms }); return id; };
const clearTimeout = (id) => { timeouts.delete(id); };
const runIntervals = () => { for (const { fn } of [...intervals.values()]) fn(); };
const flushTimeouts = (maxMs = Infinity) => { for (const [id, { fn, ms }] of [...timeouts]) if (ms <= maxMs) { timeouts.delete(id); fn(); } };

const storage = new Map();
const localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) };

/* ── Core stubs ───────────────────────────────────────────────── */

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
const toggle = ({ checked, onChange } = {}) => {
  const el = makeElement('button');
  el.className = 'ui-toggle';
  let on = !!checked;
  const sync = () => { el.attrs['aria-checked'] = String(on); };
  el.setChecked = (v, { silent } = {}) => { on = !!v; sync(); if (!silent) onChange?.(on); };
  el.isChecked = () => on;
  el.addEventListener('click', () => el.setChecked(!on));
  sync();
  return el;
};
const widgetHead = ({ label, trailing }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-head';
  const l = makeElement('span'); l.className = 'ui-widget-head-label'; l.textContent = label; el.append(l);
  if (trailing) {
    const tail = typeof trailing === 'string' ? Object.assign(makeElement('span'), { textContent: trailing }) : trailing;
    tail.classList.add('ui-widget-head-tail');
    el.append(tail);
  }
  return el;
};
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
const widgetStat = ({ value, label }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-stat';
  const v = makeElement('span'); v.className = 'ui-widget-stat-value'; v.textContent = String(value);
  const l = makeElement('span'); l.className = 'ui-widget-stat-label'; l.textContent = label;
  el.append(v, l);
  el.set = (nv, nl) => { v.textContent = String(nv); if (nl != null) l.textContent = nl; };
  return el;
};
const widgetMeter = (v) => { const el = makeElement('div'); el.className = 'ui-widget-meter'; el.value = v; el.set = (x) => { el.value = x; }; return el; };
const t = (key, params, fallback) => String(fallback ?? key).replace(/\{(\w+)\}/g, (m, n) => (params && params[n] != null ? String(params[n]) : m));
const tp = (key, count, params, fallback) => t(key, { count, ...(params || {}) }, fallback);
const getLocale = () => 'en-GB';

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

/* ── A fake Clock API ─────────────────────────────────────────── */

let state = null;
let down = false;
const puts = [];
const apiFetch = async (url, opts = {}) => {
  if (down) throw new Error('offline');
  if (opts.method === 'PUT') { puts.push({ url, body: JSON.parse(opts.body) }); return { success: true, data: {} }; }
  return { success: true, data: { ...state, now: Date.now() } };
};

const __exports = {};
const context = vm.createContext({
  document, window, localStorage, CustomEvent, URL, JSON, Date, Math, Number, String, Array, Boolean, Promise, Intl, Object,
  encodeURIComponent, console, setInterval, clearInterval, setTimeout, clearTimeout,
  icon, iconButton, toggle, widgetHead, widgetEmpty, apiFetch, t, getLocale, __exports, ...model,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.alarms;
assert.ok(widget?.mount, 'the module exports alarms');

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let onVis = null;
  const ctx = {
    plugin: 'clock', widget: 'alarms', size, config: {}, setConfig() {},
    open: (args) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { onVis = cb; return () => { onVis = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, hide: () => onVis?.(false) };
}

/* ── Nothing set ──────────────────────────────────────────────── */
state = { alarms: [], timers: [] };
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/clock/widget.css')), 'its stylesheet loads');
assert.match(w.el.find('ui-widget-empty').textContent, /No alarms or timers/);
w.el.click();
assert.deepEqual(plain(w.opened), [{}], 'a tap opens Clock');
w.ctrl.unmount();

/* ── The API down ─────────────────────────────────────────────── */
down = true;
w = mount({ w: 2, h: 1 });
await settle();
assert.match(w.el.find('ui-widget-empty').textContent, /Clock not available/);
w.ctrl.unmount();
down = false;

/* ── An alarm and two timers ──────────────────────────────────── */
const soon = Date.now() + (2 * 3600 + 5 * 60) * 1000;
state = {
  alarms: [
    { id: 'a1', hour: 7, minute: 30, days: 31, label: 'Work', enabled: true, next_at: soon, snoozed_until: null },
    { id: 'a2', hour: 9, minute: 0, days: 0, label: 'Late', enabled: false, next_at: null, snoozed_until: null },
  ],
  timers: [
    { id: 't1', label: 'Pasta', state: 'paused', duration_ms: 600000, remaining_ms: 240000, ends_at: null },
    { id: 't2', label: 'Tea', state: 'running', duration_ms: 180000, remaining_ms: 90000, ends_at: Date.now() + 90000 },
    { id: 't3', label: 'Old', state: 'done', duration_ms: 60000, remaining_ms: 0, ends_at: null },
  ],
};
w = mount({ w: 2, h: 2 });
await settle();
assert.equal(w.el.find('clock-w-time').textContent, '07:30', 'the next alarm, in the interface language');
assert.match(w.el.find('clock-w-alarm').text, /Work/);
assert.match(w.el.find('clock-w-when').textContent, /in 2 h \d+ min/);
assert.match(w.el.find('clock-w-sub').textContent, /Weekdays/);
const rows = w.el.all('clock-w-row');
assert.deepEqual(rows.map((r) => r.find('clock-w-row-title').textContent), ['Tea', 'Pasta'], 'running first, paused next, done left out');
assert.match(rows[0].find('clock-w-count').textContent, /^1:(30|29)$/, 'a live countdown');
assert.equal(rows[1].find('clock-w-count').textContent, '4:00');
assert.match(rows[1].text, /Paused/);
assert.ok(intervals.size === 1 && [...intervals.values()][0].ms === 1000, 'ticks every second while a timer runs');

// Pause the running timer.
const changed = sent.length;
rows[0].all('ui-btn').find((b) => b.title === 'Pause').click();
await settle();
assert.deepEqual(plain(puts.pop()), { url: '/api/clock/timers/t2', body: { op: 'pause' } });
assert.ok(sent.slice(changed).some((e) => e.type === 'clock:changed' && e.detail.source === 'widget'), 'the window hears about it');
assert.equal(w.opened.length, 0, 'the button does not open the window');
// Resume the paused one.
state.timers[1].state = 'running';
w.el.all('clock-w-row').find((r) => r.text.includes('Pasta')).all('ui-btn').find((b) => b.title === 'Resume').click();
await settle();
assert.deepEqual(plain(puts.pop()), { url: '/api/clock/timers/t1', body: { op: 'resume' } });

// The alarm switch.
w.el.find('ui-toggle').click();
await settle();
assert.deepEqual(plain(puts.pop()), { url: '/api/clock/alarms/a1', body: { enabled: false } });
assert.equal(w.opened.length, 0, 'the switch does not open the window');
state.alarms[0].enabled = false;
state.alarms[0].next_at = null;
window.dispatchEvent(new CustomEvent('clock:changed', { detail: { source: 'window' } }));
await settle();
assert.equal(w.el.find('clock-w-time').textContent, '07:30', 'switched off, the alarm stays on show');
assert.ok(w.el.find('clock-w-alarm').classList.contains('is-off'));
assert.equal(w.el.find('clock-w-when').textContent, 'Off');
state.alarms[0].enabled = true;
state.alarms[0].next_at = soon;

// Taps open the view that was tapped.
w.el.find('clock-w-alarm').click();
w.el.find('clock-w-row').click();
assert.deepEqual(plain(w.opened), [{ view: 'alarms' }, { view: 'timers' }]);

/* ── The stopwatch, written by the window ─────────────────────── */
storage.set('clock.stopwatch', JSON.stringify({ startedAt: Date.now() - 65000, elapsed: 0, laps: [] }));
runIntervals();
const swRow = w.el.find('is-stopwatch');
assert.ok(swRow, 'a running stopwatch shows up on the next tick');
assert.match(swRow.find('clock-w-count').textContent, /^1:0[56]$/);
swRow.click();
assert.deepEqual(plain(w.opened.at(-1)), { view: 'stopwatch' });

/* ── The other sizes ──────────────────────────────────────────── */
w.ctrl.resize({ w: 4, h: 2 });
assert.ok(w.el.find('clock-w-alarm') && w.el.find('clock-w-side'), '4x2: the alarm beside the list');
assert.equal(w.el.dataset.size, '4x2');
w.ctrl.resize({ w: 2, h: 1 });
assert.ok(w.el.find('clock-w-lead'), '2x1: one line');
assert.match(w.el.find('clock-w-lead').text, /Tea|Pasta/, '2x1 leads with a running timer');
assert.ok(!w.el.find('clock-w-row'), '2x1 has no list');
state.timers = [];
storage.delete('clock.stopwatch');
runIntervals();
window.dispatchEvent(new CustomEvent('clock:changed', { detail: {} }));
await settle();
assert.ok(w.el.find('clock-w-alarm')?.classList.contains('is-lead'), '2x1 without timers: the alarm');
assert.ok(w.el.find('ui-toggle'), 'with its switch');
assert.ok(!w.el.find('clock-w-sub'), 'and no repeat line');
w.ctrl.resize({ w: 2, h: 2 });
assert.ok(w.el.find('clock-w-body').classList.contains('is-alarm-only'), 'only an alarm: it takes the card');

/* ── Hidden and unmounted ─────────────────────────────────────── */
w.hide();
assert.equal(intervals.size, 0, 'a hidden desktop stops the ticking');
assert.ok(![...timeouts.values()].some((x) => x.ms === 60000), 'and the reload');
w.ctrl.unmount();
assert.equal(intervals.size, 0);
assert.ok(![...timeouts.values()].some((x) => x.ms === 60000), 'unmount leaves no reload behind');
for (const type of ['clock:changed', 'clock:next', 'agent:actions', 'storage']) {
  assert.equal((listeners[type] || []).length, 0, `unmount drops the ${type} listener`);
}

console.log('clock widget test passed');
