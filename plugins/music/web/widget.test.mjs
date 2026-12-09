// Run: node plugins/music/web/widget.test.mjs
//
// The Now playing widget (widget.js) against a small DOM shim with stubbed
// core imports: nothing played yet, what played last with the window closed
// (play opens the window with a resume hand-off), the window's live
// snapshot (`music:player`) and the buttons it sends back (`music:command`),
// a station, and the queue at 4x4.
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
  .replace(/import\.meta\.url/g, "'http://x/plugins/music/widget.js?v=1'")
  .replace(/^export default /m, '__exports.default = ')
  .replace("import('../../js/tiles.js')", '__importTiles()');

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
  setTimeout: (fn) => { queueMicrotask(fn); return 1; },
  setInterval: () => 1,
  clearInterval: () => {},
};
class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

const storage = new Map();
const localStorage = { getItem: (k) => storage.get(k) ?? null };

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
const widgetHead = ({ label }) => { const el = makeElement('div'); el.className = 'ui-widget-head'; el.textContent = label; return el; };
const widgetMeter = (v) => { const el = makeElement('div'); el.className = 'ui-widget-meter'; el.value = v; el.set = (x) => { el.value = x; }; return el; };
const widgetEmpty = ({ text, action }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-empty';
  el.textContent = text;
  const b = makeElement('button');
  b.className = 'ui-widget-empty-action';
  b.textContent = action.label;
  b.addEventListener('click', (e) => { e.stopPropagation(); action.onClick(); });
  el.append(b);
  return el;
};
const widgetRow = ({ title }) => { const el = makeElement('div'); el.className = 'ui-widget-row'; el.textContent = title; return el; };

let api = {};
const posts = [];
const apiFetch = async (url, opts = {}) => {
  if (opts.method === 'POST') { posts.push({ url, body: JSON.parse(opts.body) }); return { success: true, data: {} }; }
  const u = new URL(url, 'http://x');
  return { success: true, data: api[u.pathname]?.(u) ?? {} };
};
const t = (key, params, fallback) => fallback ?? key;

const __exports = {};
/* The shell's tiles.js as the widget loads it: `null` is a shell without
 * loadPluginModule (older), else the Music module's widgetControl calls. */
let pluginModule = null;
const controlled = [];
const __importTiles = async () => (pluginModule ? { loadPluginModule: async (name) => (name === 'music' ? pluginModule : null) } : {});
const context = vm.createContext({
  document, window, localStorage, CustomEvent, URL, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise, encodeURIComponent,
  queueMicrotask, console,
  icon, iconButton, widgetHead, widgetMeter, widgetEmpty, widgetRow, apiFetch, t, __exports, __importTiles,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default['now-playing'];
assert.ok(widget?.mount, 'the module exports now-playing');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let visible = null;
  const ctx = {
    plugin: 'music', widget: 'now-playing', size, config: {}, setConfig() {},
    open: (args) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, show: () => visible?.(true) };
}

/* ── Nothing played yet ──────────────────────────────────────── */
api = {
  '/api/music/state': () => ({ kind: 'none', playing: false }),
  '/api/music/recent': () => ({ tracks: [] }),
};
let w = mount({ w: 4, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/music/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.ok(w.el.find('ui-widget-empty'), 'nothing played: the empty state');
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'its action opens Music');
w.ctrl.unmount();

/* ── The window closed: what played last ─────────────────────── */
storage.set('music.queue', JSON.stringify({ ids: ['a', 'b', 'c'], index: 0, position: 30 }));
const TR = {
  a: { id: 'a', title: 'So What', artist: 'Miles Davis', cover_url: '/c/a', duration_ms: 545000, favorite: false },
  b: { id: 'b', title: 'Freddie Freeloader', artist: 'Miles Davis', cover_url: null, duration_ms: 590000 },
  c: { id: 'c', title: 'Blue in Green', artist: 'Miles Davis', cover_url: null, duration_ms: 330000 },
};
api = {
  '/api/music/state': () => ({ kind: 'track', playing: false, track_id: 'a', title: 'So What', artist: 'Miles Davis', cover_url: '/c/a', position_s: 100, duration_s: 545 }),
  '/api/music/tracks': (u) => ({ tracks: u.searchParams.get('ids').split(',').map((id) => TR[id]).filter(Boolean) }),
};
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.el.text, /Last played/);
assert.match(w.el.text, /So What/);
assert.equal(Math.round(w.el.find('ui-widget-meter').value * 100), 18, 'progress from the saved position');
assert.ok(!w.el.all('ui-btn').find((b) => b.title === 'Next').disabled, 'next works with the window closed');
w.el.all('ui-btn').find((b) => b.title === 'Play').click();
await settle();
assert.deepEqual(plain(w.opened), [{ resume: 'track', track: 'a' }], 'an older shell: play opens the window and resumes the track');
pluginModule = { widgetControl: async (command, hint) => { controlled.push({ command, ...hint }); } };
for (const [label, command] of [['Play', 'toggle'], ['Next', 'next'], ['Previous', 'previous']]) {
  w.el.all('ui-btn').find((b) => b.title === label).click();
  await settle();
  assert.deepEqual(plain(controlled.at(-1)), { command, kind: 'track', track: 'a' }, `${label} drives the plugin's player without the window`);
}
assert.equal(w.opened.length, 1, 'the closed-window buttons do not open the window');
pluginModule = null;
w.el.find('music-w-fav').click();
await settle();
assert.deepEqual(plain(posts.pop()), { url: '/api/music/favorites', body: { track_ids: ['a'], on: true } }, 'the star works with the window closed');
assert.ok(w.el.find('music-w-fav').classList.contains('is-on'));
w.ctrl.resize({ w: 4, h: 4 });
assert.deepEqual(plain(w.el.all('ui-widget-row').map((r) => r.textContent)), ['Freddie Freeloader', 'Blue in Green'], '4x4 lists the saved queue');
w.ctrl.resize({ w: 1, h: 1 });
assert.ok(w.el.classList.contains('ui-widget--bleed') && w.el.find('is-float'), '1x1: the cover with play');
assert.ok(!w.el.find('music-w-title'), '1x1 has no text');
w.ctrl.resize({ w: 2, h: 2 });
assert.ok(w.el.find('ui-widget-scrim') && w.el.find('music-w-title').textContent === 'So What', '2x2: the title over the cover');

/* ── The window open: its live snapshot and the buttons ──────── */
const live = {
  live: true, kind: 'track', playing: true, track_id: 'b', title: 'Freddie Freeloader', artist: 'Miles Davis', cover_url: null,
  position_s: 10, duration_s: 590, favorite: true, at: Date.now(),
  upcoming: [{ id: 'c', title: 'Blue in Green', artist: 'Miles Davis', cover_url: null }],
};
window.__musicPlayer = live;
window.dispatchEvent(new CustomEvent('music:player', { detail: live }));
w.ctrl.resize({ w: 4, h: 2 });
assert.match(w.el.text, /Now playing/);
assert.match(w.el.text, /Freddie Freeloader/);
for (const [label, command] of [['Pause', 'toggle'], ['Next', 'next'], ['Previous', 'previous'], ['Remove from favourites', 'favorite']]) {
  w.el.all('ui-btn').find((b) => b.title === label).click();
  assert.deepEqual(plain(sent.at(-1).detail), { command }, `${label} goes to the window`);
}
assert.equal(w.opened.length, 1, 'the buttons do not open the window');
w.el.click();
assert.deepEqual(plain(w.opened.at(-1)), {}, 'a tap elsewhere on the card opens Music');

/* ── A station ───────────────────────────────────────────────── */
const radio = { live: true, kind: 'station', playing: true, title: 'Bohemian Rhapsody', artist: 'Queen', station: 'Rai Radio 2', cover_url: null, favorite: false, upcoming: [], at: Date.now() };
window.__musicPlayer = radio;
window.dispatchEvent(new CustomEvent('music:player', { detail: radio }));
assert.match(w.el.text, /Queen · Rai Radio 2/, 'the ICY title with the station');
assert.ok(!w.el.all('ui-btn').some((b) => b.title === 'Next' || b.title === 'Previous'), 'no skipping on a station');
assert.ok(!w.el.find('ui-widget-meter'), 'no progress on a station');
w.ctrl.resize({ w: 4, h: 4 });
assert.ok(w.el.classList.contains('ui-widget--bleed'), '4x4 without a queue: the cover full-bleed');

/* ── The window closes: back to the server's report ──────────── */
window.__musicPlayer = { live: false, kind: 'track', playing: false };
window.dispatchEvent(new CustomEvent('music:player', { detail: window.__musicPlayer }));
await settle();
assert.match(w.el.text, /Last played/);
w.ctrl.unmount();
assert.equal((listeners['music:player'] || []).length, 0, 'unmount drops the listener');

console.log('music widget test passed');
