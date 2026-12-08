// Run: node plugins/studio/web/widget.test.mjs
//
// The Studio widget (widget.js) against a small DOM shim with stubbed core
// imports and a fake API: no projects, projects with their length and when
// they were edited (a row opens its project), the last render under
// Music/Studio/ played and paused here, both sizes, the server failing, and
// unmount stopping the timer and the playback.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet') + sharedFn('widget.js', 'fitRows');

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
    .replace(/import\.meta\.url/g, "'http://x/plugins/studio/widget.js?v=1'")
    .replace(/^export default /m, '__exports.default = ');
  const __exports = {};
  const context = vm.createContext({ ...env.globals, URL, console, queueMicrotask, __exports, ...extra });
  vm.runInContext(`${sharedUi}\n${source}`, context);
  return __exports.default;
}

const env = makeEnv();
let arrangements = [];
let files = [];
let fail = false;
const calls = [];
const apiFetch = async (url, opts = {}) => {
  calls.push(url);
  if (fail) throw new Error('offline');
  if (opts.responseType === 'blob') return { blob: url };
  const path = url.split('?')[0];
  if (path === '/api/studio/arrangement') return { success: true, data: { arrangements, count: arrangements.length } };
  if (path === '/api/studio/audio/library') return { success: true, data: { files, count: files.length } };
  throw new Error(`unexpected ${url}`);
};
const audios = [];
class Audio {
  constructor(src) { this.src = src; this.paused = true; this.currentTime = 0; this.duration = 0; this._l = {}; audios.push(this); }
  addEventListener(type, fn) { (this._l[type] ||= []).push(fn); }
  emit(type) { for (const fn of this._l[type] || []) fn({ type }); }
  play() { this.paused = false; this.emit('play'); return Promise.resolve(); }
  pause() { if (!this.paused) { this.paused = true; this.emit('pause'); } }
}
const revoked = [];
class TestURL extends URL {
  static createObjectURL() { return 'blob:render'; }
  static revokeObjectURL(u) { revoked.push(u); }
}
const widget = load(env, { apiFetch, Audio, URL: TestURL }).projects;
assert.ok(widget?.mount, 'the module exports projects');

/* ── No projects ─────────────────────────────────────────────── */
let w = mountWith(widget, { w: 4, h: 2 });
await settle();
assert.ok(env.head.children.some((c) => String(c.href).includes('/plugins/studio/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.ok(w.el.find('ui-widget-empty'), 'no projects: the empty state');
assert.match(w.el.text, /No projects yet/);
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'its action opens Studio');
w.ctrl.unmount();

/* ── Projects and a render ───────────────────────────────────── */
const now = new Date();
const stamp = (msAgo) => new Date(now.getTime() - msAgo).toISOString().slice(0, 19).replace('T', ' ');
arrangements = [
  { id: 'a1', title: 'Night Drive', bpm: 120, length_beats: 184, updated_at: stamp(5 * 60000) },
  { id: 'a2', title: '', bpm: 90, length_beats: 0, updated_at: stamp(3 * 86400000) },
];
files = [
  { path: 'Music/Generated/song.wav', name: 'song.wav', modified: Math.floor(now / 1000) },
  { path: 'Music/Studio/night-drive.wav', name: 'night-drive.wav', modified: Math.floor(now / 1000) - 3600 },
  { path: 'Music/Studio/old.wav', name: 'old.wav', modified: 1000 },
];
w = mountWith(widget, { w: 4, h: 2 });
await settle();
const rows = w.el.all('studio-w-row');
assert.deepEqual(rows.map((r) => r.textContent), ['Night Drive', 'Untitled'], 'newest first, a nameless one untitled');
assert.equal(rows[0].subtitle, '1:32 · 5 minutes ago', 'length from beats and bpm, and when it was edited');
assert.equal(rows[1].subtitle, '3 days ago', 'no length when the project is empty');
rows[0].click();
assert.deepEqual(plain(w.opened), [{ project: 'a1' }], 'a row opens its project');
assert.match(w.el.text, /Last render/);
assert.match(w.el.text, /night-drive/, 'the newest WAV under Music/Studio/, not a generated song');
assert.equal(env.timers.size, 1, 'one refresh timer while visible');

/* Play here, pause, play again without fetching twice. */
w.el.find('ui-widget-action').click();
await settle();
assert.ok(calls.includes('/api/studio/audio/file?path=Music%2FStudio%2Fnight-drive.wav'), 'play fetches the render');
assert.equal(audios.length, 1);
assert.equal(audios[0].paused, false, 'and plays it');
assert.equal(w.el.find('ui-widget-action').title, 'Pause', 'the button turns to pause');
audios[0].duration = 100;
audios[0].currentTime = 25;
audios[0].emit('timeupdate');
assert.equal(w.el.find('ui-widget-meter').value, 0.25, 'the bar follows the playback');
assert.match(w.el.text, /0:25 \/ 1:40/);
w.el.find('ui-widget-action').click();
assert.equal(audios[0].paused, true, 'pause');
w.el.find('ui-widget-action').click();
await settle();
assert.equal(audios.length, 1, 'playing again reuses the fetched audio');
assert.equal(w.opened.length, 1, 'the play button does not open the window');

/* 2x2: the list, the play button in the head. */
w.ctrl.resize({ w: 2, h: 2 });
assert.ok(!w.el.find('studio-w-render'), '2x2 has no render card');
const mini = w.el.find('studio-w-mini');
assert.ok(mini, '2x2: a small play button in the head');
assert.equal(mini.title, 'Pause', 'showing the playback state');
mini.click();
assert.equal(audios[0].paused, true, 'it pauses');
assert.equal(w.el.all('studio-w-row').length, 2);

/* Unmount stops everything. */
w.ctrl.unmount();
assert.equal(env.timers.size, 0, 'unmount stops the timer');
assert.equal(audios[0].src, '', 'unmount drops the audio');
assert.deepEqual(revoked, ['blob:render'], 'and frees its blob');
assert.equal((env.listeners['agent:actions'] || []).length, 0, 'unmount drops the assistant listener');

/* ── No render: the list alone ───────────────────────────────── */
files = [];
w = mountWith(widget, { w: 4, h: 2 });
await settle();
assert.ok(!w.el.find('studio-w-render'), 'no render card without a render');
assert.ok(!w.el.find('studio-w-body').classList.contains('has-render'));
const before = calls.length;
env.window.dispatchEvent({ type: 'agent:actions', detail: [{ action: 'studio_arrangement_save', result: 'ok' }] });
await settle();
assert.ok(calls.length > before, 'a studio_* assistant action reloads');
w.ctrl.unmount();

/* ── The server failing ──────────────────────────────────────── */
fail = true;
w = mountWith(widget, { w: 2, h: 2 });
await settle();
assert.match(w.el.text, /Studio not available/);
w.ctrl.unmount();

console.log('studio widget test passed');
