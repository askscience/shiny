// Run: node plugins/notes/web/widget.test.mjs
//
// Notes' widgets (widget.js) against a small DOM shim with stubbed core imports and a fake API: empty and error states, the note rendered and edited in place (ticks, typing, debounced and blur saves), settings, the 4x4 list, recent notes, and unmount stopping timers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet') + sharedFn('widget.js', 'fitRows');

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

/* ── A fake Notes API ─────────────────────────────────────────── */

import * as md from './markdown.js';

let NOTES = [];
let FULL = {};
let failing = false;
const calls = [];
const apiFetch = async (url, opts = {}) => {
  calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
  if (failing) throw new Error('down');
  const u = new URL(url, 'http://x');
  if (opts.method === 'PUT') {
    const id = decodeURIComponent(u.pathname.split('/').pop());
    const body = JSON.parse(opts.body);
    FULL[id] = { ...FULL[id], ...body, updated_at: '2026-12-08T12:00:00Z' };
    return { success: true, data: FULL[id] };
  }
  if (u.pathname === '/api/notes') return { success: true, data: { notes: NOTES } };
  const id = decodeURIComponent(u.pathname.split('/').pop());
  if (!FULL[id]) throw new Error('not found');
  return { success: true, data: FULL[id] };
};
const openUrl = async (href) => { opened.push(href); };
const opened = [];

const here = dirname(fileURLToPath(import.meta.url));
const widgets = loadWidget(readFileSync(join(here, 'widget.js'), 'utf8'), 'http://x/plugins/notes/widget.js?v=1', {
  apiFetch, openUrl, renderMarkdown: md.renderMarkdown, toggleTaskLine: md.toggleTaskLine,
});
assert.ok(widgets.note?.mount && widgets.recent?.mount, 'the module exports note and recent');
const ids = JSON.parse(readFileSync(join(here, 'widgets.json'), 'utf8')).widgets.map((w) => w.id);
assert.deepEqual(ids, ['note', 'recent'], 'widgets.json lists both');

function mount(id, size, config) {
  const root = makeElement('div');
  root.className = 'ui-widget';
  const c = makeCtx('notes', id, size, config);
  const ctrl = widgets[id].mount(root, c.ctx);
  return { root, ctrl, ...c };
}

/* ── No notes yet, then the server down ──────────────────────── */
let w = mount('note', { w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/notes/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.root.find('ui-widget-empty').textContent, /No notes yet/);
w.root.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'the empty state opens Notes');
w.ctrl.unmount();
failing = true;
w = mount('recent', { w: 2, h: 2 });
await settle();
assert.match(w.root.find('ui-widget-empty').textContent, /Notes not available/);
assert.ok(!w.root.find('ui-widget-empty-action'), 'no button when the server is down');
w.ctrl.unmount();
failing = false;

/* ── The most recent note, rendered ──────────────────────────── */
NOTES = [
  { note_id: 'p', display_title: 'Pinned plan', excerpt: 'old but pinned', pinned: true, color: 'blue', updated_at: '2026-12-01T10:00:00Z' },
  { note_id: 'a', display_title: 'Shopping', excerpt: 'milk, bread', pinned: false, color: '', updated_at: '2026-12-08T09:00:00Z' },
  { note_id: 'b', display_title: 'Ideas', excerpt: 'a widget for everything', pinned: false, color: 'red', updated_at: '2026-12-05T09:00:00Z' },
];
FULL = {
  p: { ...NOTES[0], body: 'Plan body' },
  a: { ...NOTES[1], body: '# Shopping\n- [ ] milk\n- [x] bread\nSee [shop](https://shop.example)' },
  b: { ...NOTES[2], body: 'Ideas body' },
};
w = mount('note', { w: 2, h: 2 });
await settle();
assert.equal(w.root.find('ui-widget-head-label').textContent, 'Shopping', 'default: the note changed last, not the pinned one');
const doc = w.root.find('notes-w-doc');
assert.ok(!/<h1/.test(doc.innerHTML), 'the heading that repeats the title is left out');
assert.match(doc.innerHTML, /type="checkbox" data-line="1"/, 'the checklist is rendered with its source lines');
assert.ok(!w.root.find('notes-w-list'), '2x2: no list');

/* Ticking an item saves the note without opening the editor. */
const box = makeElement('input');
box.type = 'checkbox';
box.dataset.line = '1';
box.checked = true;
doc.append(box);
box.click();
await settle();
const put = calls.filter((c) => c.method === 'PUT').pop();
assert.deepEqual(plain(put), { url: '/api/notes/a', method: 'PUT', body: { body: '# Shopping\n- [x] milk\n- [x] bread\nSee [shop](https://shop.example)' } }, 'the tick is saved');
assert.deepEqual(plain(sent.filter((e) => e.type === 'notes:changed').pop().detail), { note_id: 'a', source: 'widget' }, 'the window hears of it');
assert.ok(!w.root.find('notes-w-field'), 'still the rendered note');

/* A link opens through the link router. */
const link = makeElement('a');
link.href = 'https://shop.example';
w.root.find('notes-w-doc').append(link);
link.click();
assert.deepEqual(opened, ['https://shop.example']);

/* A tap on the text edits it; typing saves after a pause; blur renders again. */
w.root.find('notes-w-doc').click();
const field = w.root.find('notes-w-field');
assert.ok(field && document.activeElement === field, 'a tap turns the note into a focused field');
field.value = 'Changed text';
field.dispatch('input');
const before = calls.length;
await w.ctrl.resize({ w: 4, h: 2 });
assert.equal(w.root.find('notes-w-field').value, 'Changed text', 'a resize keeps what is typed');
runTimers(800);
await settle();
assert.deepEqual(plain(calls.slice(before).find((c) => c.method === 'PUT').body), { body: 'Changed text' }, 'debounced save');
/* A reload meanwhile does not replace the text being typed. */
FULL.a.body = 'From elsewhere';
window.dispatchEvent(new CustomEvent('notes:changed', { detail: { note_id: 'a', source: 'window' } }));
await settle();
assert.equal(w.root.find('notes-w-field').value, 'Changed text', 'typing is never overwritten');
w.root.find('notes-w-field').value = 'Final';
w.root.find('notes-w-field').dispatch('input');
w.root.find('notes-w-field').blur();
await settle();
assert.equal(calls.filter((c) => c.method === 'PUT').pop().body.body, 'Final', 'blur flushes the save');
assert.ok(w.root.find('notes-w-doc') && !w.root.find('notes-w-field'), 'then the note is rendered again');

/* The head's button opens the note in the window. */
w.root.all('ui-btn').find((b) => b.title === 'Open in Notes').click();
assert.deepEqual(plain(w.opened.pop()), { note: 'a' });

/* 4x4: the other notes under it, tapping one opens it. */
w.ctrl.resize({ w: 4, h: 4 });
const items = w.root.all('notes-w-item');
assert.deepEqual(items.map((i) => i.title), ['Pinned plan', 'Ideas'], '4x4 lists the other notes');
items[1].click();
assert.deepEqual(plain(w.opened.pop()), { note: 'b' });

/* Settings: the most recent or one note. */
const menu = widgets.note.settings(w.ctx);
assert.equal(menu[0].label, 'Most recent note');
assert.ok(menu[0].checked);
menu.find((m) => m.label === 'Ideas').onClick();
assert.equal(w.ctx.config.note, 'b');
await settle();
assert.equal(w.root.find('ui-widget-head-label').textContent, 'Ideas', 'the chosen note shows');
assert.ok(w.root.classList.contains('has-color'), 'with its colour');

/* Unmount stops the timers and the listeners. */
assert.ok(pendingTimers(60000) > 0, 'a refresh is scheduled while visible');
w.ctrl.unmount();
assert.equal(pendingTimers(60000), 0, 'unmount clears the refresh');
assert.equal((listeners['notes:changed'] || []).length, 0, 'unmount drops the listener');
assert.ok(!w.hasVisibleListener(), 'and the visibility listener');

/* ── Hidden: no polling ──────────────────────────────────────── */
w = mount('recent', { w: 4, h: 2 });
await settle();
w.setVisible(false);
assert.equal(pendingTimers(60000), 0, 'hidden: no refresh scheduled');
w.setVisible(true);
assert.equal(pendingTimers(60000), 1, 'shown again: polling resumes');

/* ── recent: the list ────────────────────────────────────────── */
await settle();
assert.ok(w.root.find('notes-w-list').classList.contains('is-columns'), '4x2: two columns');
assert.deepEqual(w.root.all('notes-w-item').map((i) => i.title), ['Pinned plan', 'Shopping', 'Ideas'], 'pinned first, as the server sends them');
w.root.all('notes-w-item')[1].click();
assert.deepEqual(plain(w.opened.pop()), { note: 'a' }, 'a tap opens the note');
w.root.all('ui-btn').find((b) => b.title === 'New note').click();
assert.deepEqual(plain(w.opened.pop()), { new: true }, 'plus starts a new note in the window');
globalThis.__boxHeight = 60;
w.ctrl.resize({ w: 2, h: 2 });
assert.equal(w.root.all('notes-w-item').length, 2, 'rows that do not fit are left out');
globalThis.__boxHeight = undefined;
w.ctrl.resize({ w: 4, h: 4 });
assert.ok(w.root.find('notes-w-item-date'), '4x4 shows the dates');
w.ctrl.unmount();
assert.equal(pendingTimers(60000), 0);

console.log('notes widget test passed');
