// Run: node plugins/capture/web/widget.test.mjs
//
// The Recording widget (widget.js) against a small DOM shim with stubbed
// core imports: both sizes, no video yet and the server away, record
// straight from the card (whole screen) or through the window (a window
// source, the webcam), the live state with pause and stop, the thumbnail
// playing the last video in the window, and unmount clearing its timers.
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
  .replace(/import\.meta\.url/g, "'http://x/plugins/capture/widget.js?v=1'")
  .replace(/^export function /gm, 'function ')
  .replace(/^export default /m, '__exports.directStartBody = directStartBody;\n__exports.default = ');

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
  if (trailing && typeof trailing !== 'string') el.append(trailing);
  return el;
};
const widgetAction = ({ icon: name, label, onClick, tone }) => {
  const el = makeElement('button');
  el.className = `ui-widget-action is-${tone}`;
  el.title = label;
  el.append(icon(name));
  el.addEventListener('click', (e) => { e.stopPropagation(); onClick?.(e); });
  return el;
};
const toasts = [];
const toast = (msg, opts) => toasts.push([msg, opts?.type]);
const formatTimecode = (secs) => {
  const s = Math.max(0, Math.floor(Number(secs) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

let api = {};
let apiDown = false;
const posts = [];
const apiFetch = async (url, opts = {}) => {
  if (apiDown) throw new Error('down');
  const u = new URL(url, 'http://x');
  if (opts.method === 'POST') {
    posts.push({ url: u.pathname, body: JSON.parse(opts.body) });
    if (api[`POST ${u.pathname}`]) return { success: true, data: api[`POST ${u.pathname}`](JSON.parse(opts.body)) };
    return { success: true, data: {} };
  }
  return { success: true, data: api[u.pathname]?.(u) ?? {} };
};
const t = (key, params, fallback) => fallback ?? key;
const getLocale = () => 'en';

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise, encodeURIComponent,
  setTimeout, clearTimeout, console,
  iconButton, widgetHead, widgetAction, toast, formatTimecode, apiFetch, t, getLocale, __exports,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.rec;
assert.ok(widget?.mount, 'the module exports rec');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let visible = null;
  const ctx = {
    plugin: 'capture', widget: 'rec', size, config: {}, setConfig() {},
    open: (args) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, hasVisible: () => !!visible };
}
const recBtn = (w) => w.el.all('ui-widget-action').find((b) => b.title === 'Record the screen');
const pendingMs = () => [...timers.values()].map((x) => x.ms).sort();

/* ── The start body ──────────────────────────────────────────── */
const direct = __exports.directStartBody;
assert.deepEqual(plain(direct({})), {
  source: 'screen', rect: null, window_title: null, fps: 30, cursor: true, mic: 'default', desktop: 'default',
  camera: null, record: true, live: [], quality: 18,
}, 'defaults: the whole screen with mic and desktop sound');
assert.deepEqual(plain(direct({ fps: 60, mic: false, desktopDevice: 'mon', quality: 'small', cursor: false })),
  { source: 'screen', rect: null, window_title: null, fps: 60, cursor: false, mic: null, desktop: 'mon', camera: null, record: true, live: [], quality: 27 });
assert.equal(direct({ source: 'window' }), null, 'a window source needs the window');
assert.equal(direct({ source: 'region' }), null);
assert.equal(direct({ camera: true }), null, 'so does the webcam bubble');

/* ── No video yet, then the server away ──────────────────────── */
api = {
  '/api/capture/status': () => ({ active: false, state: 'idle' }),
  '/api/capture/recordings': () => [],
};
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/capture/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.el.text, /No videos yet/);
assert.ok(recBtn(w) && !recBtn(w).disabled);
assert.deepEqual(pendingMs(), [15000], 'idle: the status every 15 s');
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount clears the status timer');

apiDown = true;
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.el.text, /Capture not available/);
assert.ok(recBtn(w).disabled, 'the server away: no record');
w.ctrl.unmount();
apiDown = false;

/* ── The last video ──────────────────────────────────────────── */
const V1 = { id: 'Capture 2026-12-08 10-00.mkv', bytes: 52428800, modified: Date.now(), meta: { duration_us: 95e6 } };
api['/api/capture/recordings'] = () => [V1, { id: 'old.mkv', bytes: 1, modified: 1, meta: null }];
w = mount({ w: 2, h: 2 });
await settle();
const thumb = w.el.find('capture-w-thumb');
assert.equal(thumb.children[0].src, '/api/capture/media/thumbs?id=Capture%202026-12-08%2010-00.mkv&n=1', '2x2: the newest video');
assert.match(w.el.text, /1:35/, 'its length on the thumbnail');
thumb.click();
assert.deepEqual(plain(w.opened), [{ play: V1.id }], 'a tap plays it in the window');
w.ctrl.resize({ w: 4, h: 2 });
assert.match(w.el.text, /Capture 2026-12-08 10-00/);
assert.match(w.el.text, /50\.0 MB/);

/* ── Record straight from the card ───────────────────────────── */
api['/api/capture/settings'] = () => ({ source: 'screen', fps: 30, mic: true, desktop: false, quality: 'balanced' });
let changed = 0;
window.addEventListener('capture:changed', () => { changed += 1; });
recBtn(w).click();
await settle();
const start = posts.find((p) => p.url === '/api/capture/start');
assert.ok(start, 'the whole screen starts from here');
assert.equal(start.body.desktop, null);
assert.equal(start.body.quality, 22);
assert.equal(w.opened.length, 1, 'without opening the window');
assert.ok(changed >= 1, 'and tells the top-bar chip');

/* ── Recording: state, time, pause, stop ─────────────────────── */
api['/api/capture/status'] = () => ({ active: true, state: 'recording', recording: true, live: false, paused: false, elapsed_us: 83e6 });
window.dispatchEvent(new CustomEvent('capture:changed'));
await settle();
assert.match(w.el.text, /Recording/);
assert.match(w.el.text, /1:23/);
assert.ok(w.el.find('capture-w-preview'), '4x2 shows the composed frame');
assert.ok(pendingMs().includes(1000) && pendingMs().includes(2000), 'status every second, the frame every two');
const frame = w.el.find('capture-w-preview');
api['/api/capture/status'] = () => ({ active: true, state: 'recording', recording: true, live: false, paused: false, elapsed_us: 84e6 });
window.dispatchEvent(new CustomEvent('capture:changed'));
await settle();
assert.match(w.el.text, /1:24/, 'the time moves');
assert.equal(w.el.find('capture-w-preview'), frame, 'the frame is not rebuilt every second');
w.el.all('ui-btn').find((b) => b.title === 'Pause').click();
await settle();
assert.equal(posts.at(-1).url, '/api/capture/pause');
w.el.all('ui-widget-action').find((b) => b.title === 'Stop').click();
await settle();
assert.equal(posts.at(-1).url, '/api/capture/stop');

/* Live: no pause, the destinations named. */
api['/api/capture/status'] = () => ({ active: true, state: 'recording', live: true, live_labels: ['YouTube', 'Twitch'], elapsed_us: 5e6 });
window.dispatchEvent(new CustomEvent('capture:changed'));
await settle();
assert.match(w.el.text, /Live on YouTube, Twitch/);
assert.ok(!w.el.all('ui-btn').some((b) => b.title === 'Pause'), 'no pause while live');
w.ctrl.resize({ w: 2, h: 2 });
assert.match(w.el.text, /0:05/, '2x2 shows the time too');
assert.ok(!w.el.find('capture-w-preview'), 'and no frame');

/* Stopped: the list reloads. */
let lists = 0;
api['/api/capture/recordings'] = () => { lists += 1; return [{ ...V1, id: 'new.mkv' }]; };
api['/api/capture/status'] = () => ({ active: false, state: 'idle' });
window.dispatchEvent(new CustomEvent('capture:changed'));
await settle();
assert.equal(lists, 1, 'the new video shows once it is saved');
assert.ok(w.el.find('capture-w-thumb').children[0].src.includes('new.mkv'));
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount clears every timer');
assert.equal((listeners['capture:changed'] || []).length, 1, 'unmount drops its listener (the test keeps its own)');
assert.ok(!w.hasVisible());

/* ── A window source: the window starts it ───────────────────── */
api['/api/capture/settings'] = () => ({ source: 'window', camera: false });
posts.length = 0;
w = mount({ w: 2, h: 2 });
await settle();
recBtn(w).click();
await settle();
assert.deepEqual(plain(w.opened), [{ record: true }], 'opens Capture to record');
assert.ok(!posts.some((p) => p.url === '/api/capture/start'), 'without starting here');

/* A refused start (a remote client) says why. */
api['/api/capture/settings'] = () => ({});
apiFetchFail: {
  const orig = api;
  api = { ...orig, 'POST /api/capture/start': () => { throw new Error('Recording is refused for remote clients'); } };
  recBtn(w).click();
  await settle();
  assert.deepEqual(toasts.at(-1), ['Recording is refused for remote clients', 'error']);
  api = orig;
}
w.ctrl.unmount();
assert.equal(timers.size, 0);

console.log('capture widget test passed');
