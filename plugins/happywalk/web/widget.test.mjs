// Run: node plugins/happywalk/web/widget.test.mjs
//
// The Play widget (widget.js) against a small DOM shim with stubbed core
// imports: no game played yet, the progress the game keeps per profile in
// localStorage (picked up on `storage`), both sizes, a broken save, the play
// action, and unmount stopping its timer and listener.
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
    .replace(/import\.meta\.url/g, "'http://x/plugins/happywalk/widget.js?v=1'")
    .replace(/^export default /m, '__exports.default = ');
  const __exports = {};
  const context = vm.createContext({ ...env.globals, URL, console, queueMicrotask, __exports, ...extra });
  vm.runInContext(`${sharedUi}\n${source}`, context);
  return __exports.default;
}

const env = makeEnv();
const widget = load(env).play;
assert.ok(widget?.mount, 'the module exports play');

/* ── No game yet ─────────────────────────────────────────────── */
let w = mountWith(widget, { w: 4, h: 2 });
assert.ok(env.head.children.some((c) => String(c.href).includes('/plugins/happywalk/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.ok(w.el.classList.contains('ui-widget--bleed'), 'the art is full bleed');
const img = w.el.find('happywalk-w-art').children[0];
assert.match(img.src, /\/plugins\/happywalk\/widget-art\.webp\?v=1$/, 'the key art comes from the plugin');
assert.match(w.el.text, /Happy Walk/);
assert.match(w.el.text, /A client is waiting at the office/, 'no save: the first case waits');
assert.ok(!w.el.find('happywalk-w-stats'), 'no numbers before the first case');
w.el.find('ui-widget-action').click();
assert.deepEqual(plain(w.opened), [{}], 'play opens the game');
w.el.click();
assert.equal(w.opened.length, 2, 'a tap on the card opens it too');
assert.equal(env.timers.size, 1, 'one refresh timer while visible');
img.onerror();
assert.ok(w.el.find('happywalk-w-art').classList.contains('is-empty'), 'a missing picture leaves a painted backdrop');

/* ── The game's save, per profile ────────────────────────────── */
env.storage.set('traveler', JSON.stringify({ id: 'u1' }));
env.storage.set('happywalk.progress.u1', JSON.stringify({ case: 3, solved: 5, failed: 1, money: 120 }));
env.storage.set('happywalk.city.u1', 'Pastelton');
env.storage.set('happywalk.progress', JSON.stringify({ case: 99, solved: 99 })); // another profile's
env.window.dispatchEvent({ type: 'storage', key: 'happywalk.progress.u1' });
assert.match(w.el.text, /In Pastelton/, '4x2 names the city');
const stats = w.el.all('happywalk-w-stat').map((s) => s.text);
assert.deepEqual(stats, ['5 | Solved', '3 | Level', '120 € | Earned'], 'solved, level (one up per two solved) and money');
w.ctrl.resize({ w: 2, h: 2 });
assert.equal(w.el.dataset.size, '2x2');
assert.match(w.el.text, /Case 4/, '2x2: the next case');
assert.ok(!w.el.find('happywalk-w-stats'), '2x2 has no numbers row');
assert.ok(w.el.find('ui-widget-action'), '2x2 keeps the play button');

/* ── A broken save reads as none ─────────────────────────────── */
env.storage.set('happywalk.progress.u1', '{oops');
env.runTimers();
assert.match(w.el.text, /A client is waiting/, 'a broken save is no save');

/* ── Unmount ─────────────────────────────────────────────────── */
w.ctrl.unmount();
assert.equal(env.timers.size, 0, 'unmount stops the timer');
assert.equal((env.listeners.storage || []).length, 0, 'unmount drops the storage listener');
assert.ok(!w.listening, 'unmount drops the visibility listener');

/* ── Hidden: no timer until shown ────────────────────────────── */
w = mountWith(widget, { w: 2, h: 2 }, { visible: false });
assert.equal(env.timers.size, 0, 'no polling while hidden');
w.setVisible(true);
assert.equal(env.timers.size, 1, 'polls once shown');
w.setVisible(false);
assert.equal(env.timers.size, 0, 'stops when hidden again');
w.ctrl.unmount();

console.log('happywalk widget test passed');
