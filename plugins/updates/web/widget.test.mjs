// Run: node plugins/updates/web/widget.test.mjs
//
// The Updates widget (widget.js) against a small DOM shim with stubbed core
// imports: up to date (compact, green), updates waiting at each size, the
// install button going through the Plugins window's flow, a job's percent,
// the plugin not answering, and unmount leaving no timer or listener.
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
const source = readFileSync(join(here, 'widget.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/updates/widget.js?v=1'")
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
const getLocale = () => 'en';

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

/* ── A fake Updates API and the window's flow ─────────────────── */

let status = null;
let jobs = { job: null };
let down = false;
const asked = [];
const apiFetch = async (url) => {
  asked.push(url);
  if (down) throw new Error('offline');
  if (url.startsWith('/api/updates/status')) return { success: true, data: status };
  if (url.startsWith('/api/updates/jobs')) return { success: true, data: jobs };
  return { success: true, data: {} };
};
const calls = [];
const openCoreWindowSection = async (name, section) => { calls.push(['open', name, section]); };
const updateSystem = async () => { calls.push(['updateSystem']); return true; };

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, JSON, Date, Math, Number, String, Array, Boolean, Promise, Intl, Object,
  encodeURIComponent, console, setInterval, clearInterval, setTimeout, clearTimeout,
  icon, iconButton, widgetHead, widgetEmpty, widgetStat, widgetMeter, apiFetch, t, tp, getLocale,
  openCoreWindowSection, updateSystem, __exports,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.updates;
assert.ok(widget?.mount, 'the module exports updates');

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  let onVis = null;
  const ctx = {
    plugin: 'updates', widget: 'updates', size, config: {}, setConfig() {},
    open() { throw new Error('Updates has no window: the widget opens the Plugins section'); },
    visible: () => true,
    onVisible: (cb) => { onVis = cb; return () => { onVis = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, hide: () => onVis?.(false) };
}

const checkedAt = Math.floor(Date.now() / 1000) - 120;

/* ── Up to date ───────────────────────────────────────────────── */
status = { count: 0, checked_at: checkedAt, error: null, distro: { supported: true } };
let w = mount({ w: 2, h: 1 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/updates/widget.css')), 'its stylesheet loads');
assert.ok(asked.includes('/api/updates/status?summary=true'), 'the summary, like the top-bar chip');
assert.ok(w.el.classList.contains('is-current') && w.el.find('updates-w-check'), 'up to date: the green check');
assert.match(w.el.text, /Up to date/);
assert.match(w.el.text, /Checked \d\d:\d\d/, 'when the list was checked');
assert.ok(!w.el.find('updates-w-install'), 'nothing to install, no button');
w.ctrl.resize({ w: 1, h: 1 });
assert.ok(w.el.find('updates-w-check') && !/Checked/.test(w.el.text), '1x1: the check alone');
w.el.click();
assert.deepEqual(calls.pop(), ['open', 'plugins', 'updates'], 'a tap opens the Updates section');
w.ctrl.unmount();

/* ── Updates waiting ──────────────────────────────────────────── */
status = { count: 12, checked_at: checkedAt, error: null, distro: { supported: true } };
w = mount({ w: 2, h: 1 });
await settle();
assert.equal(w.el.find('ui-widget-stat-value').textContent, '12');
assert.equal(w.el.title, '12 updates available');
const btn = w.el.find('updates-w-install');
assert.equal(btn.title, 'Install updates');
btn.click();
await settle();
assert.deepEqual(calls.splice(0), [['open', 'plugins', 'updates'], ['updateSystem']], 'install: the section opens, then its own flow (password, job)');
for (const size of [{ w: 1, h: 1 }, { w: 2, h: 2 }]) {
  w.ctrl.resize(size);
  assert.equal(w.el.find('ui-widget-stat-value').textContent, '12', `${size.w}x${size.h} shows the count`);
  assert.ok(w.el.find('updates-w-install'), `${size.w}x${size.h} keeps the button`);
}
assert.ok(w.el.find('ui-widget-head'), '2x2 has a head line');

/* ── A job running ────────────────────────────────────────────── */
jobs = { job: 'j1', kind: 'apply', done: false, progress: { overall: 42.4 } };
window.dispatchEvent(new CustomEvent('plugin:badge', { detail: { name: 'updates', count: 12 } }));
await settle();
assert.ok(asked.some((u) => u.startsWith('/api/updates/jobs?from=')), 'the running job, without its log');
assert.equal(w.el.find('updates-w-pct').textContent, '42%');
assert.equal(w.el.find('ui-widget-meter').value, 0.42);
assert.match(w.el.text, /Installing updates/);
assert.ok([...timeouts.values()].some((x) => x.ms === 2000), 'polls the job while it runs');
jobs = { job: 'j1', kind: 'apply', done: true, success: true };
status = { count: 0, checked_at: checkedAt + 100, error: null, distro: { supported: true } };
flushTimeouts(2000);
await settle();
assert.ok(w.el.classList.contains('is-current'), 'the job ended: the count again, now up to date');
jobs = { job: null };

/* ── The plugin not answering ─────────────────────────────────── */
w.ctrl.unmount();
down = true;
w = mount({ w: 2, h: 1 });
await settle();
assert.match(w.el.find('ui-widget-empty').textContent, /Updates unavailable/);
down = false;
status = { count: 3, checked_at: 0, error: 'apt failed', distro: { supported: true } };
window.dispatchEvent(new CustomEvent('plugin:badge', { detail: { name: 'updates', count: 0 } }));
await settle();
assert.match(w.el.find('ui-widget-empty').textContent, /Updates unavailable/, 'an error from the package manager');

/* ── Hidden and unmounted ─────────────────────────────────────── */
w.hide();
assert.ok(![...timeouts.values()].some((x) => x.ms === 300000), 'a hidden desktop stops the polling');
w.ctrl.unmount();
assert.equal((listeners['plugin:badge'] || []).length, 0, 'unmount drops the listener');
assert.ok(![...timeouts.values()].some((x) => x.ms === 300000 || x.ms === 2000), 'unmount leaves no poll behind');

console.log('updates widget test passed');
