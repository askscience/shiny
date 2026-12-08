// Run: node plugins/contacts/web/widget.test.mjs
//
// The Favorites widget (widget.js) against a small DOM shim, with the real
// widget pieces of web/ui and stubbed core imports: each size, an empty and
// an unavailable address book, favourites first (else the first contacts),
// initials and photos, opening a contact, reloads and unmount.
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
const strip = (src) => src
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/contacts/widget.js?v=1'")
  .replace(/^export default /m, '__exports.default = ')
  .replace(/^export (function|const|let|class) /gm, '$1 ');
const pieces = strip(readFileSync(join(here, '../../../web/ui/components/widget.js'), 'utf8'));
const source = strip(readFileSync(join(here, 'widget.js'), 'utf8'));

/* ── DOM shim ─────────────────────────────────────────────────── */

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: {},
    className: '',
    title: '',
    _listeners: {},
    _parent: null,
    append(...kids) { for (const k of kids) if (k != null) { const n = typeof k === 'string' ? Object.assign(makeElement('#text'), { textContent: k }) : k; n._parent = el; el.children.push(n); } },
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
    get firstChild() { return el.children[0] || null; },
    get lastChild() { return el.children.at(-1) || null; },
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
const window = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
  dispatchEvent: (ev) => { for (const fn of [...(listeners[ev.type] || [])]) fn(ev); },
};
class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

const timers = new Map();
let nextTimer = 1;
const setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
const clearTimeout = (id) => { timers.delete(id); };
const runTimers = () => { const due = [...timers]; timers.clear(); for (const [, x] of due) x.fn(); };

/* ── Core stubs and a fake plugin API ─────────────────────────── */

const icon = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; return el; };
const iconButton = ({ icon: name, label, className, onClick } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--icon ${className || ''}`;
  el.append(icon(name));
  el.title = label;
  el.attrs['aria-label'] = label;
  if (onClick) el.addEventListener('click', onClick);
  return el;
};

let api = {};
const calls = [];
const apiFetch = async (url) => {
  const u = new URL(url, 'http://x');
  calls.push(u.pathname + u.search);
  const fn = api[u.pathname];
  if (!fn) throw new Error(`no route ${u.pathname}`);
  return { success: true, data: fn(u) };
};
const t = (key, params, fallback) => fallback ?? key;
const getLocale = () => 'en';

const __exports = {};
const context = vm.createContext({
  document, window, CustomEvent, URL, URLSearchParams, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise, Object, Set,
  console, setTimeout, clearTimeout,
  icon, iconButton, apiFetch, t, getLocale, __exports,
});
vm.runInContext(`${sharedUi}\n${pieces}\n${source}`, context);
const widget = __exports.default.favorites;
assert.ok(widget?.mount, 'the module exports favorites');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  let visible = null;
  const ctx = {
    plugin: 'contacts', widget: 'favorites', size, config: {}, setConfig() {},
    open: (args = {}) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, show: (on) => visible?.(on) };
}
const faces = (w) => w.el.all('ui-widget-tile-face');

/* ── Unavailable, then empty ────────────────────────────────── */
api = {};
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/contacts/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.el.text, /Contacts not available/);
w.ctrl.unmount();

api = { '/api/contacts': () => ({ contacts: [], count: 0 }) };
w = mount({ w: 2, h: 2 });
await settle();
assert.match(w.el.text, /No contacts yet/);
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'the empty state opens Contacts');
w.ctrl.unmount();

/* ── No favourites: the first contacts ──────────────────────── */
const people = Array.from({ length: 20 }, (_, i) => ({
  contact_id: `c${i}`, display_name: `Person${i} Surname${i}`, given_name: `Person${i}`, family_name: `Surname${i}`,
  favorite: false, photo_url: null,
}));
api = { '/api/contacts': () => ({ contacts: people }) };
w = mount({ w: 2, h: 2 });
await settle();
assert.match(w.el.find('ui-widget-head').text, /Contacts/, 'no favourites: the head says Contacts');
assert.equal(faces(w).length, 6, '2x2: six tiles');
assert.equal(faces(w)[0].textContent, 'PS', 'two initials from the full name');
assert.equal(w.el.all('ui-widget-tile-text')[0].textContent, 'Person0', 'the first name under the face');
w.ctrl.unmount();

/* ── Favourites ─────────────────────────────────────────────── */
people[3].favorite = true;
people[7].favorite = true;
people[7].photo_url = '/api/contacts/c7/photo?v=2';
people[9] = { contact_id: 'c9', display_name: 'ACME Srl', given_name: '', company: 'ACME Srl', favorite: true, photo_url: null };
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.el.find('ui-widget-head').text, /Favourites/);
assert.equal(faces(w).length, 3, 'only the favourites');
assert.equal(w.el.find('ui-widget-tiles').style.gridTemplateColumns, 'repeat(6, minmax(0, 1fr))', '4x2: six columns');
assert.equal(faces(w)[1].children[0].tagName, 'IMG', 'a photo when there is one');
assert.equal(faces(w)[1].children[0].src, '/api/contacts/c7/photo?v=2');
assert.equal(w.el.all('ui-widget-tile-text')[2].textContent, 'ACME', 'a company: its first word');
assert.equal(w.el.all('ui-widget-tile')[2].getAttribute('aria-label'), 'ACME Srl', 'the tile is named');
w.el.all('ui-widget-tile')[1].click();
assert.deepEqual(plain(w.opened), [{ contact_id: 'c7' }], 'a tile opens the contact');

for (let i = 10; i < 20; i += 1) people[i].favorite = true;
window.dispatchEvent(new CustomEvent('contacts:changed', { detail: { source: 'window' } }));
await settle();
assert.equal(faces(w).length, 12, '4x2 after a change: twelve tiles');
w.ctrl.resize({ w: 4, h: 4 });
assert.equal(faces(w).length, 13, '4x4: up to sixteen, all thirteen favourites');
assert.equal(w.el.find('ui-widget-tiles').style.gridTemplateColumns, 'repeat(4, minmax(0, 1fr))');
w.ctrl.resize({ w: 2, h: 2 });
assert.equal(faces(w).length, 6);

people[3].favorite = false;
window.dispatchEvent(new CustomEvent('agent:actions', { detail: [{ action: 'contacts_update', result: 'ok' }] }));
await settle();
assert.equal(w.el.all('ui-widget-tile')[0].getAttribute('aria-label'), 'Person7 Surname7', 'an assistant action reloads');

/* ── Visibility and unmount ─────────────────────────────────── */
assert.equal(timers.size, 1, 'a reload is scheduled while visible');
w.show(false);
assert.equal(timers.size, 0, 'hidden: no reloads');
w.show(true);
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount stops the timer');
assert.equal((listeners['contacts:changed'] || []).length, 0, 'unmount drops the listeners');
assert.equal((listeners['agent:actions'] || []).length, 0);

console.log('contacts widget test passed');
