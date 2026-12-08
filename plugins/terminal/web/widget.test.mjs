// Run: node plugins/terminal/web/widget.test.mjs
//
// The Command widget (widget.js) against a small DOM shim with stubbed core
// imports: no commands (the empty state adds one), every size, a tap
// opening Terminal with the command (run or only typed), the last run's
// output from localStorage and `terminal:run`, the settings (add, rename,
// edit, Enter, move, remove), and unmount dropping its listeners.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

/* The shared web/ui helpers the widget imports, from their real sources. */
const sharedFn = (file, name) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../../web/ui/components', file), 'utf8')
  .match(new RegExp(`^export function ${name}\\([\\s\\S]*?^}\n`, 'm'))[0].replace(/^export /, '');
const sharedUi = sharedFn('widgetRecent.js', 'widgetStylesheet') + sharedFn('widget.js', 'fitRows');

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'widget.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/import\.meta\.url/g, "'http://x/plugins/terminal/widget.js?v=1'")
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


const storage = new Map();
const localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) };

/* ── Core stubs ───────────────────────────────────────────────── */

const icon = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; return el; };
const widgetHead = ({ label, trailing }) => {
  const el = makeElement('div');
  el.className = 'ui-widget-head';
  el.textContent = label;
  if (trailing) { const tail = makeElement('span'); tail.textContent = trailing; el.append(tail); }
  return el;
};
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
let answers = [];
const prompts = [];
const promptDialog = async (message, value) => { prompts.push([message, value]); return answers.shift() ?? null; };
const t = (key, params, fallback) => fallback ?? key;
const getLocale = () => 'en';

const __exports = {};
const context = vm.createContext({
  document, window, localStorage, CustomEvent, URL, JSON, Date, Math, Map, Number, String, Array, Boolean, Promise,
  setTimeout, clearTimeout, console,
  icon, widgetHead, widgetEmpty, promptDialog, t, getLocale, __exports,
});
vm.runInContext(`${sharedUi}\n${source}`, context);
const widget = __exports.default.command;
assert.ok(widget?.mount, 'the module exports command');

const plain = (x) => JSON.parse(JSON.stringify(x));
const settle = async () => { for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r)); };

function mount(size, config = {}) {
  const el = makeElement('div');
  el.className = 'ui-widget';
  const opened = [];
  const ctx = {
    plugin: 'terminal', widget: 'command', size,
    get config() { return { ...config }; },
    setConfig(patch) { Object.assign(config, patch); },
    open: (args) => opened.push(args),
    visible: () => true,
    onVisible: () => () => {},
  };
  const ctrl = widget.mount(el, ctx);
  return { el, ctrl, ctx, opened, config };
}
const cmds = (w) => w.el.all('terminal-w-cmd');

/* ── No commands: the empty state adds one ───────────────────── */
let w = mount({ w: 2, h: 2 });
assert.ok(head.children.some((c) => String(c.href).includes('/plugins/terminal/widget.css?v=1')), 'its stylesheet loads with the version query');
assert.match(w.el.text, /No commands yet/);
answers = ['df -h /', 'Disk'];
w.el.find('ui-widget-empty-action').click();
await settle();
assert.deepEqual(plain(prompts.map((p) => p[0])), ['Command to run', 'Name on the button']);
assert.deepEqual(plain(w.config.commands), [{ command: 'df -h /', label: 'Disk', enter: true }]);
assert.equal(cmds(w).length, 1, 'the new command shows at once');
assert.match(w.el.text, /Disk/);
assert.match(w.el.text, /df -h \//, '2x2 shows the command under its name');

/* A tap runs it in Terminal. */
cmds(w)[0].click();
const opened = plain(w.opened);
assert.equal(typeof opened[0].token, 'string', 'the run carries a one-time token');
delete opened[0].token;
assert.deepEqual(opened, [{ run: 'df -h /', enter: true }]);
assert.equal(cmds(w)[0].title, 'Run df -h / in Terminal');
w.ctrl.unmount();
assert.equal((listeners['terminal:run'] || []).length, 0, 'unmount drops the listeners');
assert.equal((listeners['terminal-widget:config'] || []).length, 0);
assert.equal(timers.size, 0, 'nothing polls');

/* ── Sizes, and the last run's output ────────────────────────── */
const config = {
  commands: [
    { command: 'df -h /', label: 'Disk', enter: true },
    { command: 'git status', label: '', enter: true },
    { command: 'sudo apt upgrade', label: 'Upgrade', enter: false },
    { command: '   ' },
    'junk',
  ],
};
w = mount({ w: 4, h: 2 }, config);
assert.equal(cmds(w).length, 3, 'empty and malformed entries are skipped');
assert.ok(!w.el.find('terminal-w-last'), 'no run yet: no output line');
cmds(w)[2].click();
assert.deepEqual((({ token, ...rest }) => rest)(plain(w.opened.at(-1))), { run: 'sudo apt upgrade', enter: false }, 'a typed-only command');
assert.equal(cmds(w)[2].title, 'Type sudo apt upgrade in Terminal');

window.dispatchEvent(new CustomEvent('terminal:run', { detail: { command: 'git status', output: '', running: true, at: Date.now() } }));
assert.match(w.el.find('terminal-w-last').text, /\$ git status \| Running/);
window.dispatchEvent(new CustomEvent('terminal:run', { detail: { command: 'git status', output: 'On branch main\nnothing to commit', running: false, at: Date.now() } }));
assert.match(w.el.find('terminal-w-last').text, /nothing to commit/, '4x2: the last output line');

w.ctrl.resize({ w: 4, h: 4 });
const out = w.el.find('terminal-w-out-text');
assert.equal(out.textContent, 'On branch main\nnothing to commit', '4x4: the output');
assert.match(w.el.find('terminal-w-out').text, /\$ git status/);
w.ctrl.resize({ w: 2, h: 2 });
assert.ok(!w.el.find('terminal-w-out') && !w.el.find('terminal-w-last'), '2x2: commands only');
w.ctrl.unmount();

/* A widget mounted later reads the last run the window stored. */
storage.set('terminal.widget.lastRun', JSON.stringify({ command: 'uptime', output: ' 10:00 up 3 days', running: false, at: Date.now() }));
w = mount({ w: 4, h: 4 }, config);
assert.match(w.el.find('terminal-w-out').text, /up 3 days/);
w.ctrl.unmount();
storage.clear();
w = mount({ w: 4, h: 4 }, config);
assert.ok(w.el.find('terminal-w-out').classList.contains('is-hint'), '4x4 without a run: a hint');

/* ── Settings ────────────────────────────────────────────────── */
let entries = widget.settings(w.ctx);
assert.equal(entries[0].label, 'Add command');
const subs = entries.filter((e) => e.type === 'submenu');
assert.deepEqual(plain(subs.map((s) => s.label)), ['Disk', 'git status', 'Upgrade']);
const item = (sub, label) => sub.items.find((x) => x.label === label);
assert.equal(item(subs[0], 'Move up'), undefined, 'the first cannot move up');

answers = ['Status'];
await item(subs[1], 'Rename').onClick();
assert.equal(w.config.commands[1].label, 'Status');
assert.match(w.el.text, /Status/, 'the widget redraws');

entries = widget.settings(w.ctx);
answers = ['git status -sb'];
await item(entries.filter((e) => e.type === 'submenu')[1], 'Edit command').onClick();
assert.equal(w.config.commands[1].command, 'git status -sb');

entries = widget.settings(w.ctx);
const enter = item(entries.filter((e) => e.type === 'submenu')[0], 'Run it (press Enter)');
assert.equal(enter.checked, true);
enter.onClick();
assert.equal(w.config.commands[0].enter, false);

entries = widget.settings(w.ctx);
item(entries.filter((e) => e.type === 'submenu')[2], 'Move up').onClick();
assert.deepEqual(plain(w.config.commands.map((c) => c.command)), ['df -h /', 'sudo apt upgrade', 'git status -sb']);

entries = widget.settings(w.ctx);
item(entries.filter((e) => e.type === 'submenu')[0], 'Remove').onClick();
assert.deepEqual(plain(w.config.commands.map((c) => c.command)), ['sudo apt upgrade', 'git status -sb']);
assert.equal(cmds(w).length, 2);

answers = [null];
await widget.settings(w.ctx)[0].onClick();
await settle();
assert.equal(w.config.commands.length, 2, 'a cancelled prompt adds nothing');
w.ctrl.unmount();

console.log('terminal widget test passed');
