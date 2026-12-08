// Run: node plugins/recorder/web/widget.test.mjs
//
// The Record widget (widget.js) against a small DOM shim with stubbed core
// imports: every size, no memo yet and the server away, the record button
// with the window closed (it opens Recorder with `{ record: true }`) and
// open (`recorder:command`), the live time with pause and stop from the
// window's `recorder:live`, playing the last memo in the card, and unmount
// clearing its timers and listeners.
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
  .replace(/import\.meta\.url/g, "'http://x/plugins/recorder/widget.js?v=1'")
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
    _listeners: {},
    _parent: null,
    append(...kids) { for (const k of kids) if (k) { k._parent = el; el.children.push(k); } },
    appendChild(k) { el.append(k); return k; },
    remove() { if (el._parent) el._parent.children = el._parent.children.filter((c) => c !== el); el._parent = null; },
    setAttribute(n, v) { el.attrs[n] = String(v); },
    getAttribute(n) { return el.attrs[n] ?? null; },
    removeAttribute(n) { delete el.attrs[n]; },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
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

/* Timers that only run when the test says so. */
const timers = new Map();
let timerSeq = 0;
const setTimeout = (fn, ms) => { timerSeq += 1; timers.set(timerSeq, { fn, ms }); return timerSeq; };
const clearTimeout = (id) => { timers.delete(id); };

class Audio {
  constructor() { this.paused = true; this.currentTime = 0; this.duration = NaN; this.src = ''; this._l = {}; Audio.last = this; }
  addEventListener(type, fn) { (this._l[type] ||= []).push(fn); }
  emit(type) { for (const fn of this._l[type] || []) fn(); }
  play() { this.paused = false; this.emit('play'); return Promise.resolve(); }
  pause() { this.paused = true; this.emit('pause'); }
  removeAttribute() { this.src = ''; }
}

/* ── Core stubs and a fake plugin API ─────────────────────────── */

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
  el.textContent = label;
  if (trailing) el.append(trailing);
  return el;
};
const widgetMeter = (v) => { const el = makeElement('div'); el.className = 'ui-widget-meter'; el.value = v; el.set = (x) => { el.value = x; }; return el; };
const widgetAction = ({ icon: name, label, onClick, tone }) => {
  const el = makeElement('button');
  el.className = `ui-widget-action is-${tone}`;
  el.title = label;
  el.append(icon(name));
  el.addEventListener('click', (e) => { e.stopPropagation(); onClick?.(e); });
  return el;
};

let api = {};
let apiDown = false;
const apiFetch = async (url) => {
  if (apiDown) throw new Error('down');
  const u = new URL(url, 'http://x');
  return { success: true, data: api[u.pathname]?.(u) ?? {} };
};
const t = (key, params, fallback) => fallback ?? key;
const getLocale = () => 'en';
const formatDuration = (secs) => {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise, encodeURIComponent,
  setTimeout, clearTimeout, Audio, console,
  iconButton, widgetHead, widgetMeter, widgetAction, apiFetch, t, getLocale, formatDuration, __exports,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.record;
assert.ok(widget?.mount, 'the module exports record');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let visible = null;
  const ctx = {
    plugin: 'recorder', widget: 'record', size, config: {}, setConfig() {},
    open: (args) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, hasVisible: () => !!visible };
}

const recBtn = (w) => w.el.find('ui-widget-action');

/* ── Nothing recorded yet, then the server away ──────────────── */
api = { '/api/recorder/recordings': () => ({ recordings: [], count: 0 }) };
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/recorder/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.equal(w.el.dataset.size, '2x2');
assert.match(w.el.text, /No recordings yet/);
assert.ok(recBtn(w).classList.contains('is-danger'), 'the record button is the red one');
assert.equal(recBtn(w).title, 'Record');
w.ctrl.unmount();

apiDown = true;
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.el.text, /Recordings not available/);
assert.ok(recBtn(w), 'record still works without the list');
w.ctrl.unmount();
apiDown = false;

/* ── The last memo, every size ───────────────────────────────── */
api = {
  '/api/recorder/recordings': () => ({
    recordings: [
      { id: 'open', title: 'In progress', state: 'recording', duration: 0, created_at: new Date().toISOString() },
      { id: 'm1', title: 'Budget idea', state: 'ready', duration: 192, created_at: new Date().toISOString(), updated_at: 'u1' },
    ],
  }),
};
w = mount({ w: 2, h: 2 });
await settle();
assert.match(w.el.text, /Budget idea/, 'the newest finished memo, not the one still recording');
assert.match(w.el.text, /3:12/);
w.ctrl.resize({ w: 4, h: 2 });
assert.equal(w.el.dataset.size, '4x2');
assert.match(w.el.text, /Last recording/);
assert.ok(w.el.find('ui-widget-meter'), '4x2 has the progress bar');
w.ctrl.resize({ w: 1, h: 1 });
assert.equal(w.el.children.length, 1, '1x1: the button only');
assert.ok(recBtn(w));
w.ctrl.resize({ w: 4, h: 2 });

/* Play in the card. */
w.el.all('ui-btn').find((b) => b.title === 'Play the last recording').click();
assert.equal(Audio.last.src, '/api/recorder/recordings/m1/audio?v=u1');
assert.equal(Audio.last.paused, false, 'it plays');
Audio.last.duration = 200;
Audio.last.currentTime = 50;
Audio.last.emit('timeupdate');
assert.equal(w.el.find('ui-widget-meter').value, 0.25, 'the bar follows the audio');
w.el.all('ui-btn').find((b) => b.title === 'Pause').click();
assert.equal(Audio.last.paused, true);

/* The title opens the memo. */
w.el.find('recorder-w-text').click();
assert.deepEqual(plain(w.opened), [{ memo: 'm1' }]);

/* ── Record with the window closed: open it, recording ───────── */
recBtn(w).click();
assert.deepEqual(plain(w.opened.at(-1)), { record: true }, 'closed window: open Recorder with record');

/* ── The window open: commands and the live time ─────────────── */
window.__recorderLive = { mounted: true, state: 'idle', title: '', elapsed: 0, at: Date.now() };
window.dispatchEvent(new CustomEvent('recorder:live', { detail: window.__recorderLive }));
const before = w.opened.length;
recBtn(w).click();
assert.deepEqual(plain(sent.at(-1).detail), { command: 'record' }, 'open window: the command goes to it');
assert.equal(w.opened.length, before, 'without opening it again');

window.__recorderLive = { mounted: true, state: 'recording', title: 'Memo 14:03', elapsed: 65, at: Date.now() };
window.dispatchEvent(new CustomEvent('recorder:live', { detail: window.__recorderLive }));
assert.match(w.el.text, /Recording/);
assert.match(w.el.text, /1:05/);
assert.match(w.el.text, /Memo 14:03/);
assert.equal(recBtn(w).title, 'Stop and save');
assert.ok(recBtn(w).classList.contains('is-live'));
assert.ok([...timers.values()].some((x) => x.ms === 500), 'the time ticks while recording');
w.el.all('ui-btn').find((b) => b.title === 'Pause').click();
assert.deepEqual(plain(sent.at(-1).detail), { command: 'pause' });
recBtn(w).click();
assert.deepEqual(plain(sent.at(-1).detail), { command: 'stop' });

w.ctrl.resize({ w: 2, h: 2 });
assert.match(w.el.text, /1:05/, '2x2 shows the time too');

window.__recorderLive = { mounted: true, state: 'saving', title: 'Memo 14:03', elapsed: 70, at: Date.now() };
window.dispatchEvent(new CustomEvent('recorder:live', { detail: window.__recorderLive }));
assert.ok(recBtn(w).disabled, 'no button while saving');
let lists = 0;
api['/api/recorder/recordings'] = () => { lists += 1; return { recordings: [{ id: 'm2', title: 'Memo 14:03', state: 'ready', duration: 70, created_at: new Date().toISOString() }] }; };
window.__recorderLive = { mounted: true, state: 'idle', title: '', elapsed: 0, at: Date.now() };
window.dispatchEvent(new CustomEvent('recorder:live', { detail: window.__recorderLive }));
await settle();
assert.equal(lists, 1, 'the list reloads once the recording is saved');
assert.match(w.el.text, /Memo 14:03/);

/* ── Unmount ─────────────────────────────────────────────────── */
Audio.last.paused = false;
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount clears every timer');
assert.equal((listeners['recorder:live'] || []).length, 0, 'unmount drops the listeners');
assert.equal((listeners['recorder:changed'] || []).length, 0);
assert.equal(Audio.last.paused, true, 'unmount stops the audio');
assert.ok(!w.hasVisible(), 'and the visibility callback');

console.log('recorder widget test passed');
