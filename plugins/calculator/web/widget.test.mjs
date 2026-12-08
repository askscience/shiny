// Run: node plugins/calculator/web/widget.test.mjs
//
// The Calculator widget (widget.js) against a small DOM shim with stubbed
// core imports and the real expr.js / evaluate.js: the evaluator itself,
// the keypad at each size, the live preview, continuing from an answer,
// errors, the keyboard while focused, the tape at 4x3, the display handing
// the expression to the window, and unmount dropping the key listener.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import * as expr from './expr.js';
import { evaluate, formatResult } from './evaluate.js';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet');

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'widget.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/calculator/widget.js?v=1'")
  .replace(/^export default /m, '__exports.default = ');

/* ── The evaluator ────────────────────────────────────────────── */
const calc = (s) => formatResult(evaluate(s));
for (const [src, want] of [
  ['1+2*3', '7'], ['(1+2)*3', '9'], ['-2^2', '-4'], ['2^3^2', '512'], ['0.1+0.2', '0.3'], ['10%4', '2'],
  ['7/2', '3.5'], ['2pi', '6.28318530718'], ['3(1+1)', '6'], ['sqrt(16)+1', '5'], ['2e3', '2000'], ['1e20*1e5', '1e25'],
  ['--3', '3'], ['.5+.5', '1'],
]) assert.equal(calc(src), want, src);
for (const [src, kind] of [['1/0', 'divideByZero'], ['5%0', 'divideByZero'], ['2+', 'incomplete'], ['(2', 'incomplete'], ['sqrt(-1)', 'domain'], ['abc', 'invalid'], ['alert(1)', 'invalid']]) {
  assert.throws(() => evaluate(src), (err) => expr.errorKind(err.message) === kind, `${src} is ${kind}`);
}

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
  document, window, CustomEvent, URL, JSON, Date, Math, Number, String, Array, Boolean, Promise, Object, console,
  icon, t, __exports, evaluate, formatResult, ...expr,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.calculator;
assert.ok(widget?.mount, 'the module exports calculator');

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  const ctx = {
    plugin: 'calculator', widget: 'calculator', size, config: {}, setConfig() {},
    open: (args) => opened.push(args),
    visible: () => true,
    onVisible: () => () => {},
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened };
}

const keyOf = (w, label) => w.el.all('calculator-w-key').find((k) => k.textContent === label || k.title === label);
const press = (w, ...labels) => { for (const l of labels) { const k = keyOf(w, l); assert.ok(k, `key ${l}`); k.click(); } };
const result = (w) => w.el.find('calculator-w-result');
const line = (w) => w.el.find('calculator-w-expr').textContent;
const type = (w, key) => w.el.dispatch('keydown', { key });

/* ── 2x2: the keypad ─────────────────────────────────────────── */
let w = mount({ w: 2, h: 2 });
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/calculator/widget.css')), 'its stylesheet loads');
assert.equal(w.el.all('calculator-w-key').length, 20, '2x2: a 4x5 keypad');
assert.equal(w.el.find('calculator-w-keys').style.gridTemplateColumns, 'repeat(4, minmax(0, 1fr))');
assert.ok(!w.el.find('calculator-w-tape'), 'no tape at 2x2');
assert.equal(result(w).textContent, '0');
assert.ok(result(w).classList.contains('is-empty'), 'at rest: a muted 0');
assert.equal(w.el.tabIndex, 0, 'the card takes the focus for the keyboard');

press(w, '1', '2', '+', '3', '×', '2');
assert.equal(line(w), '12+3×2', 'the expression with the keys\' symbols');
assert.equal(result(w).textContent, '18', 'a live preview');
assert.ok(result(w).classList.contains('is-preview'));
press(w, '=');
assert.equal(result(w).textContent, '18');
assert.ok(!result(w).classList.contains('is-preview'), 'the answer, not a preview');
assert.equal(line(w), '12+3×2', 'the expression stays above the answer');
press(w, '−', '8', '=');
assert.equal(result(w).textContent, '10', 'an operator continues from the answer');
press(w, '4');
assert.equal(line(w), '4', 'a digit starts afresh');
press(w, '±');
assert.equal(line(w), '−4');
press(w, 'Backspace', 'Backspace', '9', '÷', '0', '=');
assert.equal(result(w).textContent, 'Error');
assert.ok(result(w).classList.contains('is-error'));
assert.equal(result(w).title, "You can't divide by zero", 'the error, in words');
press(w, 'Clear all');
assert.equal(result(w).textContent, '0');
assert.equal(w.opened.length, 0, 'keys do not open the window');

/* ── The keyboard while focused ──────────────────────────────── */
for (const k of ['(', '2', '+', '3', ')', '*', '4']) type(w, k);
assert.equal(result(w).textContent, '20');
const enter = type(w, 'Enter');
assert.ok(enter.defaultPrevented && enter.stopped, 'Enter is ours: no click on a focused key, no desktop shortcut');
assert.equal(result(w).textContent, '20');
assert.ok(!type(w, 'a').defaultPrevented, 'other keys pass');
type(w, 'Escape');
assert.equal(result(w).textContent, '0');
assert.ok(!type(w, 'Escape').defaultPrevented, 'Escape with nothing to clear is left to the desktop');

/* ── The display opens the window with the expression ────────── */
w.el.find('calculator-w-display').click();
assert.deepEqual(plain(w.opened.pop()), {}, 'empty: just the window');
press(w, '7', '×');
w.el.find('calculator-w-display').click();
assert.deepEqual(plain(w.opened.pop()), { expression: '7*' }, 'the plain evaluator text');
press(w, '6', '=');
w.el.find('calculator-w-display').click();
assert.deepEqual(plain(w.opened.pop()), { expression: '42' }, 'after =, the answer');

/* ── 2x3 and 4x3 ─────────────────────────────────────────────── */
w.ctrl.resize({ w: 2, h: 3 });
assert.equal(result(w).textContent, '42', 'a resize keeps the state');
assert.equal(w.el.all('calculator-w-key').length, 20);
w.ctrl.resize({ w: 4, h: 3 });
assert.equal(w.el.all('calculator-w-key').length, 25, '4x3: five columns');
press(w, '√', '8', '1', ')', '+', 'π');
assert.equal(line(w), '√(81)+π');
press(w, '=');
assert.equal(result(w).textContent, '12.1415926536');
const tape = w.el.all('calculator-w-tape-row');
assert.deepEqual(tape.map((r) => r.find('calculator-w-tape-result').textContent), ['12.1415926536', '42', '20', '10', '18'], 'the tape, newest first');
tape[1].click();
assert.equal(result(w).textContent, '42', 'a tape row brings its answer back');
press(w, '+', '1', '=');
assert.equal(result(w).textContent, '43', 'and continues from it');

/* ── Unmount ─────────────────────────────────────────────────── */
w.ctrl.unmount();
assert.equal((w.el._listeners.keydown || []).length, 0, 'unmount drops the key listener');
assert.equal(intervals.size + timeouts.size, 0, 'no timers at all');

console.log('calculator widget test passed');
