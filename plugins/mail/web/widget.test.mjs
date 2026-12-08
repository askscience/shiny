// Run: node plugins/mail/web/widget.test.mjs
//
// The Inbox widget (widget.js) against a small DOM shim, with the real
// widget pieces of web/ui and stubbed core imports: each size, no account,
// an unavailable server, opening a message and the compose hand-off, the
// changes poll, the account setting and unmount stopping the timer.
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
  .replace(/import\.meta\.url/g, "'http://x/plugins/mail/widget.js?v=1'")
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
const widget = __exports.default.inbox;
assert.ok(widget?.mount, 'the module exports inbox');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size, config = {}) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  const cfg = { ...config };
  let visible = null;
  const ctx = {
    plugin: 'mail', widget: 'inbox', size,
    get config() { return { ...cfg }; },
    setConfig(patch) { Object.assign(cfg, patch); },
    open: (args = {}) => opened.push(args),
    visible: () => true,
    onVisible: (cb) => { visible = cb; return () => { visible = null; }; },
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, opened, ctx, cfg, show: (on) => visible?.(on) };
}

/* ── No account ─────────────────────────────────────────────── */
api = { '/api/mail/status': () => ({ configured: false, accounts: [] }) };
let w = mount({ w: 2, h: 2 });
await settle();
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/mail/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.el.text, /No mail account/);
w.el.find('ui-widget-empty-action').click();
assert.deepEqual(plain(w.opened), [{}], 'the empty state opens Mail');
w.ctrl.unmount();

/* ── Server down ─────────────────────────────────────────────── */
api = {};
w = mount({ w: 4, h: 2 });
await settle();
assert.match(w.el.text, /Mail not available/);
w.ctrl.unmount();

/* ── Two accounts with mail ─────────────────────────────────── */
let version = 7;
let unreadA = 2;
api = {
  '/api/mail/status': () => ({ configured: true, accounts: [
    { id: 'a', email: 'me@a.org', label: 'Work', verified: true },
    { id: 'b', email: 'me@b.org', label: '', verified: true },
    { id: 'c', email: 'off@c.org', verified: false },
  ] }),
  '/api/mail/changes': () => ({ version, new: [], accounts: { a: { unread: unreadA }, b: { unread: 1 }, c: { unread: 9 } } }),
  '/api/mail/list': (u) => ({
    messages: u.searchParams.get('account') === 'a'
      ? [
        { id: '11', folder: 'INBOX', from: 'Anna Rossi <anna@x.org>', subject: 'Lunch?', date: '2026-12-08T10:00:00Z', seen: false },
        { id: '10', folder: 'INBOX', from: 'bob@y.org', subject: '', date: '2026-12-06T09:00:00Z', seen: true },
      ]
      : [{ id: '5', folder: 'INBOX', from: '"Carla" <c@z.org>', subject: 'Invoice', date: '2026-12-07T09:00:00Z', seen: false }],
  }),
};
w = mount({ w: 2, h: 2 });
await settle();
assert.ok(!calls.some((c) => c.includes('account=c')), 'unverified accounts are skipped');
assert.equal(w.el.find('ui-widget-stat-value').textContent, '3', 'unread summed over the verified accounts');
assert.deepEqual(plain(w.el.all('mail-w-from').map((x) => x.textContent)), ['Anna Rossi', 'Carla', 'bob@y.org'], '2x2: senders newest first');
assert.ok(w.el.all('mail-w-line')[0].classList.contains('is-unread'), 'unread lines are marked');
assert.equal(w.el.all('mail-w-subject')[2].textContent, '(no subject)');
w.el.all('mail-w-line')[1].click();
assert.deepEqual(plain(w.opened.pop()), { account: 'b', folder: 'INBOX', message: '5' }, 'a line opens the message');
w.el.find('mail-w-compose').click();
assert.deepEqual(plain(w.opened.pop()), { compose: true }, 'the pencil opens a new message');
assert.equal(w.el.find('mail-w-compose').getAttribute('aria-label'), 'New message', 'the pencil is named');

w.ctrl.resize({ w: 2, h: 1 });
assert.ok(w.el.find('mail-w-bar') && !w.el.find('mail-w-line'), '2x1: the count only');
assert.equal(w.el.find('ui-widget-stat-value').textContent, '3');
w.ctrl.resize({ w: 4, h: 2 });
assert.ok(w.el.find('mail-w-split'), '4x2: the count beside the list');
assert.equal(w.el.all('mail-w-row').length, 3);
assert.ok(!w.el.find('mail-w-time'), '4x2 has no time');
w.ctrl.resize({ w: 4, h: 4 });
assert.ok(!w.el.find('ui-widget-stat') && w.el.find('mail-w-count').textContent === '3', '4x4: the count in the head');
assert.equal(w.el.all('mail-w-time').length, 3, '4x4: the time on each row');
w.el.all('mail-w-row')[0].click();
assert.deepEqual(plain(w.opened.pop()), { account: 'a', folder: 'INBOX', message: '11' });

/* ── The poll: the count moves alone, a new version reloads ──── */
calls.length = 0;
unreadA = 5;
runTimers();
await settle();
assert.deepEqual(calls, ['/api/mail/changes'], 'same version: only the cheap poll');
assert.equal(w.el.find('mail-w-count').textContent, '6');
calls.length = 0;
version = 8;
runTimers();
await settle();
assert.ok(calls.some((c) => c.startsWith('/api/mail/list')), 'a new version reloads the list');
calls.length = 0;
window.dispatchEvent(new CustomEvent('agent:actions', { detail: [{ action: 'mail_send', result: 'ok' }] }));
await settle();
assert.ok(calls.some((c) => c.startsWith('/api/mail/list')), 'an assistant mail action reloads');

/* ── Settings: one account ──────────────────────────────────── */
const items = widget.settings(w.ctx);
assert.deepEqual(plain(items.map((i) => [i.label, i.checked])), [['All accounts', true], ['Work', false], ['me@b.org', false]]);
calls.length = 0;
items[2].onClick();
await settle();
assert.equal(w.cfg.account, 'b');
assert.ok(calls.some((c) => c.includes('account=b')) && !calls.some((c) => c.includes('account=a')), 'only the picked account loads');
assert.equal(w.el.find('mail-w-count').textContent, '1');

/* ── Visibility and unmount ─────────────────────────────────── */
assert.ok(timers.size >= 1, 'a poll is scheduled while visible');
w.show(false);
assert.equal(timers.size, 0, 'hidden: the poll stops');
w.show(true);
assert.ok(timers.size >= 1);
w.ctrl.unmount();
assert.equal(timers.size, 0, 'unmount stops the poll');
assert.equal((listeners['agent:actions'] || []).length, 0, 'unmount drops the listeners');
assert.equal((listeners['mail-widget:config'] || []).length, 0);

console.log('mail widget test passed');
