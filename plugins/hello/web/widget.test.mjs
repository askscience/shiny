// Run: node plugins/hello/web/widget.test.mjs
//
// The Hello widget (widget.js), the example to copy, against a small DOM
// shim with stubbed core imports. A plugin's widget test can start from
// this file: load widget.js without its imports, hand it fakes for what it
// imported, mount it with a fake ctx, and check the DOM it draws.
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
// The module without its `import` lines (the fakes below stand in for
// them), with `export default` turned into an assignment we can read.
const source = readFileSync(join(here, 'widget.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/hello/widget.js?v=1'")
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

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, JSON, Date, Math, Number, String, Array, Boolean, Promise, Object, Intl, console,
  setInterval, clearInterval, setTimeout, clearTimeout,
  iconButton, widgetHead, t, getLocale, __exports,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.hello;
assert.ok(widget?.mount && widget.settings, 'the module exports hello with its settings');

/** A fake ctx: the config lives here, as the desktop would keep it. */
function mount(size, config = {}) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  let onVis = null;
  const ctx = {
    plugin: 'hello', widget: 'hello', size,
    get config() { return { ...config }; },
    setConfig(patch) { Object.assign(config, patch); },
    open() {},
    visible: () => true,
    onVisible: (cb) => { onVis = cb; return () => { onVis = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, ctx, config, hide: () => onVis?.(false), show: () => onVis?.(true) };
}

/* ── 2x1 ──────────────────────────────────────────────────────── */
const w = mount({ w: 2, h: 1 });
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/hello/widget.css')), 'its stylesheet loads');
assert.equal(w.el.dataset.size, '2x1');
assert.match(w.el.find('hello-w-greeting').textContent, /^Good (morning|afternoon|evening)$/);
assert.ok(!w.el.find('hello-w-date'), '2x1 has no date');
assert.equal(w.el.find('hello-w-count').textContent, '0', 'the counter starts at 0');
assert.equal(intervals.size, 1, 'one timer while visible');

/* ── The + button saves the count in the config ───────────────── */
const plus = () => w.el.find('hello-w-plus');
assert.equal(plus().title, 'Add 1', 'an icon button with a name');
plus().click();
plus().click();
assert.equal(w.el.find('hello-w-count').textContent, '2');
assert.equal(w.config.count, 2, 'saved in the config');

/* ── Settings: the step and a reset ───────────────────────────── */
let items = widget.settings(w.ctx);
assert.deepEqual(plain(items.map((i) => i.label)), ['Count by 1', 'Count by 5', 'Count by 10', 'Reset counter']);
assert.equal(items[0].checked, true);
items[2].onClick();
assert.equal(w.config.step, 10);
assert.equal(plus().title, 'Add 10', 'the widget redraws when a setting changes');
plus().click();
assert.equal(w.el.find('hello-w-count').textContent, '12');
items = widget.settings(w.ctx);
assert.equal(items.find((i) => i.checked).label, 'Count by 10');
items[3].onClick();
assert.equal(w.el.find('hello-w-count').textContent, '0', 'reset');

/* ── 2x2 ──────────────────────────────────────────────────────── */
w.ctrl.resize({ w: 2, h: 2 });
assert.equal(w.el.dataset.size, '2x2');
assert.ok(w.el.find('hello-w-date').textContent, '2x2 adds the date');

/* ── Hidden, shown, unmounted ─────────────────────────────────── */
w.hide();
assert.equal(intervals.size, 0, 'hidden: no timer');
w.show();
assert.equal(intervals.size, 1, 'shown again: the timer is back');
w.ctrl.unmount();
assert.equal(intervals.size, 0, 'unmount stops the timer');
assert.equal((listeners['hello-widget:config'] || []).length, 0, 'and drops the listener');

console.log('hello widget test passed');
