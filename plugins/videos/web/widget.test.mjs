// Run: node plugins/videos/web/widget.test.mjs
//
// The Continue watching widget (widget.js) against a small DOM shim with
// stubbed core imports: nothing to continue, the first video with its
// progress at 2x2, two more as rows at 4x2, and play handing the video's id
// to the window (`{ play: id }`).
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
  .replace(/import\.meta\.url/g, "'http://x/plugins/videos/widget.js?v=1'")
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

let videos = [];
const fetched = [];
const apiFetch = async (url) => {
  fetched.push(url);
  return { success: true, data: { videos, count: videos.length } };
};
const t = (key, params, fallback) => fallback ?? key;

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise, encodeURIComponent,
  queueMicrotask, console,
  icon, iconButton, widgetHead, widgetMeter, widgetEmpty, __exports,
  apiFetch, t,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.continue;
assert.ok(widget?.mount, 'the module exports continue');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let visible = null;
  const ctx = {
    plugin: 'videos', widget: 'continue', size, config: {}, setConfig() {},
    open: (args) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, show: () => visible?.(true) };
}

/* ── Nothing to continue ─────────────────────────────────────── */
let w = mount({ w: 4, h: 2 });
await settle();
assert.equal(fetched[0], '/api/videos/videos?view=continue&limit=3', 'it reads the continue list');
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/videos/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.ok(w.el.find('ui-widget-empty'), 'nothing to continue: the empty state');
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'its action opens Videos');

/* ── Videos stopped halfway ──────────────────────────────────── */
videos = [
  { id: 'v1', title: 'Blender basics', author: 'Blender Guru', kind: 'youtube', resume_ms: 900000, duration_ms: 2000000, thumb_url: 'https://i.ytimg.com/a.jpg' },
  { id: 'v2', title: '', show: 'Show', season: 1, episode: 2, resume_ms: 600000, duration_ms: 1200000, thumb_url: '/api/videos/thumb/v2' },
  { id: 'v3', title: 'Talk', author: 'TED', resume_ms: 60000, duration_ms: 600000, thumb_url: '' },
];
w.show();
await settle();
assert.match(w.el.text, /Continue watching/);
assert.match(w.el.text, /Blender basics/);
assert.match(w.el.text, /Blender Guru · 18 min left/, 'who made it and the time left');
assert.equal(w.el.find('ui-widget-meter').value, 0.45, 'its progress');
assert.ok(w.el.classList.contains('ui-widget--bleed') && w.el.classList.contains('is-split'), '4x2: the picture and the side rows');
const rows = w.el.all('videos-w-row');
assert.equal(rows.length, 2, 'two more as rows');
assert.match(rows[0].text, /Episode 2/, 'an untitled episode is named by its number');
assert.ok(rows[1].find('is-empty'), 'no thumbnail: the icon');
w.el.find('videos-w-play').click();
assert.deepEqual(plain(w.opened.at(-1)), { play: 'v1' }, 'play hands the id to the window');
rows[1].click();
assert.deepEqual(plain(w.opened.at(-1)), { play: 'v3' }, 'a row plays that one');
const before = w.opened.length;
w.el.click();
assert.equal(w.opened.length, before + 1, 'a tap elsewhere opens Videos');
assert.deepEqual(plain(w.opened.at(-1)), {});

w.ctrl.resize({ w: 2, h: 2 });
assert.ok(!w.el.classList.contains('is-split') && w.el.all('videos-w-row').length === 0, '2x2: the first video alone');
assert.ok(w.el.find('videos-w-play'), '2x2 keeps play');
w.ctrl.unmount();

console.log('videos widget test passed');
