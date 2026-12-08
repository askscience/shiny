// Run: node plugins/impress/web/widget.test.mjs
//
// The Recent widget (widget.js) against a small DOM shim with stubbed core
// imports: each size, the empty and the error state, a tap that opens the
// document (and the + that asks for a new one), the 4x4 preview, a reload
// on the plugin's assistant actions, and unmount stopping the timer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const strip = (text) => text.replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '').replace(/^export (function|const) /gm, '$1 ');
const uiDir = join(here, '../../../web/ui/components');
const sharedSource = strip(readFileSync(join(uiDir, 'widgetRecent.js'), 'utf8'))
  + strip(readFileSync(join(uiDir, 'widget.js'), 'utf8')).replace(/[\s\S]*?(?=function fitRows)/, '');
const source = sharedSource + readFileSync(join(here, 'widget.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/impress/widget.js?v=1'")
  .replace(/^export default /m, '__exports.default = ');

/* ── DOM shim ─────────────────────────────────────────────────── */

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: { setProperty(k, v) { this[k] = v; } },
    className: '',
    title: '',
    _listeners: {},
    _parent: null,
    append(...kids) { for (const k of kids) if (k) { k._parent?.children && (k._parent.children = k._parent.children.filter((c) => c !== k)); k._parent = el; el.children.push(k); } },
    appendChild(k) { el.append(k); return k; },
    remove() { if (el._parent) el._parent.children = el._parent.children.filter((c) => c !== el); el._parent = null; },
    setAttribute(n, v) { el.attrs[n] = String(v); },
    getAttribute(n) { return el.attrs[n] ?? null; },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    emit(type) { for (const fn of el._listeners[type] || []) fn({ type }); },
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
    set(v) { text = String(v ?? ''); for (const k of el.children) k._parent = null; el.children = []; },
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
const window = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  dispatchEvent: (ev) => { for (const fn of [...(listeners[ev.type] || [])]) fn(ev); },
};
const fire = (type, detail) => window.dispatchEvent({ type, detail });

const timers = new Map();
let timerSeq = 0;
const setTimeout = (fn, ms) => { timerSeq += 1; timers.set(timerSeq, { fn, ms }); return timerSeq; };
const clearTimeout = (id) => { timers.delete(id); };

/* ── Core stubs and a fake plugin API ─────────────────────────── */

const icon = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; return el; };
const iconButton = ({ icon: name, label, className, onClick } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--icon ${className || ''}`;
  el.append(icon(name));
  el.title = label;
  el.setAttribute('aria-label', label);
  if (onClick) el.addEventListener('click', onClick);
  return el;
};
const widgetHead = ({ icon: name, label, trailing }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-head';
  el.append(icon(name));
  const l = makeElement('span');
  l.textContent = label;
  el.append(l);
  if (trailing) el.append(trailing);
  return el;
};
const widgetEmpty = ({ icon: name, text }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-empty';
  el.append(icon(name));
  const s = makeElement('span');
  s.textContent = text;
  el.append(s);
  return el;
};

let api = {};
let calls = [];
const apiFetch = async (url, opts = {}) => {
  const u = new URL(url, 'http://x');
  calls.push({ path: u.pathname, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
  const h = api[`${opts.method || 'GET'} ${u.pathname}`];
  if (!h) throw new Error(`no route ${u.pathname}`);
  return { success: true, data: h(u, opts) };
};
const t = (key, params, fallback) => fallback ?? key;
const tp = (key, n, params, fallback) => fallback ?? key;
const getLocale = () => 'en';

const specSrc = readFileSync(join(here, 'slide-spec.js'), 'utf8');
const SPEC = JSON.parse(specSrc.slice(specSrc.indexOf('{'), specSrc.lastIndexOf('}') + 1));

const __exports = {};
const context = vm.createContext({
  document, window, setTimeout, clearTimeout, URL, URLSearchParams, JSON, Date, Math, Map, Set, Number, String, Array, Object, Boolean, Promise, Intl,
  encodeURIComponent, queueMicrotask, console,
  icon, iconButton, widgetHead, widgetEmpty, apiFetch, t, tp, getLocale, __exports, SPEC,
});
vm.runInContext(source, context);
const widget = __exports.default.recent;
assert.ok(widget?.mount, 'the module exports recent');

const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size, { visible = true } = {}) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let onVis = null;
  const ctx = {
    plugin: 'impress', widget: 'recent', size, config: {}, setConfig() {},
    open: (args) => opened.push(args),
    visible: () => visible,
    onVisible: (cb) => { onVis = cb; return () => { onVis = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, setVisible: (v) => { visible = v; onVis?.(v); }, hasVisListener: () => !!onVis };
}

const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString().replace('T', ' ').slice(0, 19);

/* ── Fixtures for this plugin ─────────────────────────────────── */

const DOCS = [
  { id: 'k1', title: 'Quarterly', theme: 'ocean', slide_count: 4, cover: { layout: 'title', title: 'Q3 results', subtitle: 'The plan' }, updated_at: iso(5 * 60e3) },
  { id: 'k2', title: 'Pitch', theme: 'nope', slide_count: 1, cover: null, updated_at: iso(3 * 86400e3) },
];
const routes = (docs) => ({ 'GET /api/presentations': () => docs });
const EMPTY_TEXT = 'No presentations yet';
const FIRST_TITLE = 'Quarterly';
const FIRST_OPEN = { deck_id: 'k1' };
const SECOND_OPEN = { deck_id: 'k2' };
const CAN_CREATE = true;
const NEW_LABEL = 'New presentation';
const AGENT_ACTION = 'slide_add';
const WIDE_DETAIL = null;
async function checkPreview(box) {
  const slide = box.children[0];
  assert.ok(slide?.classList.contains('impress-w-slide'), 'the cover slide');
  assert.match(slide.style.background, /linear-gradient\(150deg, #082f49, #0c4a6e\)/, 'in the deck theme');
  assert.match(slide.text, /Q3 results/);
  assert.match(slide.text, /The plan/);
  // The rows under it carry a small wide cover, without text.
  const card = box._parent._parent._parent;
  const rowArt = card.find('ui-wrecent-row').find('ui-wrecent-art');
  assert.ok(rowArt.classList.contains('is-wide'));
  assert.ok(rowArt.find('impress-w-slide'));
  assert.equal(rowArt.find('impress-w-slide-title'), null);
}

/* ── The stylesheet, and an empty list ────────────────────────── */
api = routes([]);
let w = mount({ w: 2, h: 2 });
assert.ok(document.getElementById('impress-w-css'), 'the stylesheet is added once');
assert.match(document.getElementById('impress-w-css').href, /widget\.css\?v=1$/, 'with the module version');
assert.ok(w.el.classList.contains('impress-w'), 'the card gets the plugin class');
await settle();
const empty = w.el.find('ui-widget-empty');
assert.ok(empty, 'no documents: the empty state');
assert.match(empty.text, new RegExp(EMPTY_TEXT));
empty.click();
assert.deepEqual(JSON.parse(JSON.stringify(w.opened)), [{}], 'a tap on the empty state opens the app');
w.ctrl.unmount();

/* ── An error ─────────────────────────────────────────────────── */
api = {};
w = mount({ w: 2, h: 2 });
await settle();
assert.match(w.el.find('ui-widget-empty')?.text || '', /Not available right now/, 'a failed load says so');
assert.equal(w.el.find('ui-wrecent-row'), null);
w.ctrl.unmount();

/* ── 2x2: rows, newest first, with when they were edited ───────── */
api = routes(DOCS);
w = mount({ w: 2, h: 2 });
await settle();
assert.equal(w.el.dataset.size, '2x2');
let rows = w.el.all('ui-wrecent-row');
assert.equal(rows.length, DOCS.length, 'one row per document (the host trims what does not fit)');
assert.equal(rows[0].find('ui-wrecent-title').textContent, FIRST_TITLE);
assert.match(rows[0].find('ui-wrecent-when').textContent, /min/, 'edited a few minutes ago');
assert.equal(w.el.find('ui-wrecent-hero'), null, 'no big preview at 2x2');
rows[1].click();
assert.deepEqual(JSON.parse(JSON.stringify(w.opened.pop())), SECOND_OPEN, 'a tap opens that document');
const plus = w.el.find('ui-wrecent-new');
if (CAN_CREATE) {
  assert.ok(plus, 'the + button');
  assert.equal(plus.getAttribute('aria-label'), NEW_LABEL);
  plus.click();
  const args = w.opened.pop();
  assert.ok(args && args.new, 'the + asks the window for a new document');
} else {
  assert.equal(plus, null, 'no + where the app cannot create documents');
}

/* ── Reloads: assistant actions while visible, the timer, unmount ─ */
const before = calls.length;
fire('agent:actions', [{ action: 'unrelated_tool' }]);
await settle();
assert.equal(calls.length, before, 'other plugins\' actions do not reload');
fire('agent:actions', [{ action: AGENT_ACTION }]);
await settle();
assert.ok(calls.length > before, 'its own assistant actions reload');
assert.equal(timers.size, 1, 'one refresh timer while visible');
w.setVisible(false);
assert.equal(timers.size, 0, 'hidden: the timer stops');
w.setVisible(true);
await settle();
assert.equal(timers.size, 1, 'visible again: reloads and polls');
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount stops the timer');
assert.equal(w.hasVisListener(), false, 'and drops the visibility listener');
assert.equal((listeners['agent:actions'] || []).length, 0, 'and the window listeners');

/* ── 4x2: two columns' worth of rows, the detail line on wide cards ── */
w = mount({ w: 4, h: 2 });
await settle();
assert.equal(w.el.dataset.size, '4x2');
rows = w.el.all('ui-wrecent-row');
assert.equal(rows.length, DOCS.length);
if (WIDE_DETAIL) assert.match(rows[0].find('ui-wrecent-when').textContent, new RegExp(WIDE_DETAIL), 'the wide card adds the detail');
w.ctrl.resize({ w: 2, h: 2 });
assert.equal(w.el.dataset.size, '2x2', 'resize redraws');
if (WIDE_DETAIL) assert.doesNotMatch(w.el.find('ui-wrecent-when').textContent, new RegExp(WIDE_DETAIL), 'not on 2x2');
w.ctrl.unmount();

/* ── 4x4: the latest one big, the others under it ─────────────── */
w = mount({ w: 4, h: 4 });
await settle();
const hero = w.el.find('ui-wrecent-hero');
assert.ok(hero, 'the big preview');
assert.equal(hero.find('ui-wrecent-title').textContent, FIRST_TITLE);
assert.equal(w.el.all('ui-wrecent-row').length, DOCS.length - 1, 'the rest are rows');
const shown = hero.find('ui-wrecent-preview');
assert.ok(shown, 'a preview box');
await checkPreview(shown);
hero.click();
assert.deepEqual(JSON.parse(JSON.stringify(w.opened.pop())), FIRST_OPEN, 'a tap on the preview opens the latest');
// A reload keeps the same preview node (no new request for the picture).
fire('agent:actions', [{ action: AGENT_ACTION }]);
await settle();
assert.equal(w.el.find('ui-wrecent-preview'), shown, 'the preview survives a redraw');
w.ctrl.unmount();

/* ── Not visible at mount: one load, no timer ─────────────────── */
w = mount({ w: 2, h: 2 }, { visible: false });
await settle();
assert.equal(w.el.all('ui-wrecent-row').length, DOCS.length, 'drawn once');
assert.equal(timers.size, 0, 'no polling while hidden');
w.ctrl.unmount();

console.log('impress widget tests passed');
