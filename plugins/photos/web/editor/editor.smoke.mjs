/**
 * Photos editor smoke test (the editor that was the Image window).
 *
 * There is no headless browser in this environment, so this exercises the real
 * editor (`plugins/photos/web/editor/editor.js`) against a small DOM shim: mount
 * the layer, open the newest document as Photos does, then drive the dock — the look filmstrip
 * (preview strip + apply), the sliders (preview vs commit vs re-centre), the
 * one-clicks, and the agent/files integrations — and the canvas tools: crop
 * (handles, ratios, straighten), resize, text boxes, drawing, the eraser,
 * undo / redo (buttons and keys) and Save a Copy.
 *
 * What this protects is the seam a Rust test cannot reach: the dock contract
 * and the `agent:actions` wiring and the import of a home file.
 *
 * Run:  node --experimental-vm-modules plugins/photos/web/editor/editor.smoke.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'editor.js'), 'utf8');

/* ── The DOM shim ─────────────────────────────────────────────── */

function makeContext2d() {
  // Every other 2D call (paths, transforms, dashes) is accepted and ignored.
  const base = { imageSmoothingEnabled: true, putImageData() {}, drawImage() {}, clearRect() {} };
  return new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key];
      return () => {};
    },
    set(target, key, value) { target[key] = value; return true; },
  });
}

function makeStyle() {
  return {
    _p: {},
    setProperty(k, v) { this._p[k] = String(v); },
    removeProperty(k) { delete this._p[k]; },
    getPropertyValue(k) { return this._p[k] || ''; },
  };
}

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: makeStyle(),
    classList: {
      _read(el) { return String(el.className || '').split(/\s+/).filter(Boolean); },
      _write(el, list) { el.className = [...new Set(list)].join(' '); },
      add(...c) { const el = this._owner; this._write(el, [...this._read(el), ...c]); },
      remove(...c) { const el = this._owner; this._write(el, this._read(el).filter((x) => !c.includes(x))); },
      toggle(c, on) {
        const el = this._owner;
        const has = this._read(el).includes(c);
        const want = on === undefined ? !has : !!on;
        if (want) this.add(c); else this.remove(c);
        return want;
      },
      contains(c) { return this._read(this._owner).includes(c); },
    },
    className: '',
    type: '',
    title: '',
    disabled: false,
    src: '',
    alt: '',
    loading: '',
    value: '',
    min: 0,
    max: 100,
    step: 1,
    width: 0,
    height: 0,
    tabIndex: 0,
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: 400,
    clientHeight: 300,
    _listeners: {},
    _parent: null,
    // Real DOM semantics: appending a node moves it out of its old parent.
    append(...kids) { for (const kid of kids) el.appendChild(kid); },
    appendChild(kid) { if (kid.remove) kid.remove(); kid._parent = el; el.children.push(kid); return kid; },
    get parentElement() { return el._parent; },
    remove() {
      const parent = el._parent;
      if (parent) { parent.children = parent.children.filter((c) => c !== el); el._parent = null; }
    },
    removeAttribute(name) { delete el.attrs[name]; },
    setAttribute(name, value) { el.attrs[name] = String(value); },
    getAttribute(name) { return el.attrs[name]; },
    querySelector(sel) {
      const want = String(sel).replace(/^\./, '');
      const stack = [...(el.children || [])];
      while (stack.length) {
        const node = stack.shift();
        if (String(node.className || '').split(/\s+/).includes(want)) return node;
        stack.push(...(node.children || []));
      }
      return null;
    },
    querySelectorAll(sel) {
      const want = String(sel).replace(/^\./, '');
      const out = [];
      const stack = [...(el.children || [])];
      while (stack.length) {
        const node = stack.shift();
        if (String(node.className || '').split(/\s+/).includes(want)) out.push(node);
        stack.push(...(node.children || []));
      }
      return out;
    },
    getBoundingClientRect() {
      return { left: 40, top: 80, width: 400, height: 300, right: 440, bottom: 380 };
    },
    getContext(kind) { return kind === '2d' ? makeContext2d() : null; },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      el._listeners[type] = (el._listeners[type] || []).filter((f) => f !== fn);
    },
    dispatch(type, event = {}) { for (const fn of el._listeners[type] || []) fn(event); },
    setPointerCapture() {},
    releasePointerCapture() {},
    scrollIntoView() {},
    blur() {},
    focus() {},
    closest() { return null; },
  };
  // Real DOM semantics: assigning textContent replaces the children.
  let text = '';
  Object.defineProperty(el, 'textContent', {
    get() { return text; },
    set(value) {
      text = String(value ?? '');
      el.children = [];
    },
  });
  el.classList._owner = el;
  el.dataset = new Proxy({}, {
    set(_t, key, value) {
      const name = `data-${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
      el.attrs[name] = String(value);
      return true;
    },
    get(_t, key) {
      const name = `data-${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
      return el.attrs[name];
    },
  });
  return el;
}

const body = makeElement('body');
const documentStub = {
  body,
  documentElement: makeElement('html'),
  activeElement: null,
  createElement: makeElement,
  createElementNS: (_ns, tag) => makeElement(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => {},
};

const windowListeners = {};
const windowStub = {
  addEventListener: (type, fn) => { (windowListeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => {
    windowListeners[type] = (windowListeners[type] || []).filter((f) => f !== fn);
  },
  confirm: () => true,
  dispatchEvent: () => {},
  document: documentStub,
  setTimeout: (...args) => setTimeout(...args),
  clearTimeout: (id) => clearTimeout(id),
  setInterval: (...args) => setInterval(...args),
  clearInterval: (id) => clearInterval(id),
};

/* ── Module stubs for the core imports ────────────────────────── */

const LOOKS = [
  { key: 'portra', name: 'Portra' },
  { key: 'noir', name: 'Noir' },
  { key: 'neon', name: 'Neon' },
  { key: 'pixel', name: 'Pixel' },
];

const calls = {
  objects: [],
  hist: { pos: 0, length: 0 },
  nextId: 1,
  exports: [],
  saves: [],
  modals: 0,
  rawApply: [],
  createImage: [],
  renders: 0,
  listImages: 0,
  metas: 0,
  looks: 0,
  toasts: [],
  pickFiles: 0,
  contextMenu: [],
  revokes: 0,
  sheetOpens: 0,
  sheetDestroys: 0,
  segmentedDestroys: 0,
};

class BlobStub {
  constructor() { this.size = 3; this.type = 'image/png'; }
}

const META = {
  doc1: { image_id: 'doc1', title: 'photo.png', width: 4, height: 4, updated_at: 'now', looks: LOOKS, look: null, adjust: {} },
  doc2: { image_id: 'doc2', title: 'new.png', width: 4, height: 4, updated_at: 'now', looks: LOOKS, look: null, adjust: {} },
};

/** Mirror the engine's object ops closely enough for the window's needs. */
function simulateObjects(ops) {
  const H = calls.hist;
  for (const op of ops) {
    const id = () => `o${calls.nextId++}`;
    if (op.op === 'undo') { H.pos = Math.max(0, H.pos - 1); continue; }
    if (op.op === 'redo') { H.pos = Math.min(H.length, H.pos + 1); continue; }
    if (op.op === 'text') {
      calls.objects.push({ id: id(), kind: 'text', text: op.text, x: op.x ?? 1, y: op.y ?? 1, size: op.size, color: op.color, align: op.align, shadow: op.shadow, outline: op.outline, font: op.font, bbox: [op.x ?? 1, op.y ?? 1, 2, 1] });
    } else if (op.op === 'draw') {
      calls.objects.push({ id: id(), kind: 'stroke', tool: op.tool, points: op.points, size: op.size, color: op.color, bbox: [0, 0, 4, 4] });
    } else if (['arrow', 'rectangle', 'ellipse', 'line'].includes(op.op)) {
      calls.objects.push({ id: id(), kind: 'shape', shape: op.op, x1: op.x1, y1: op.y1, x2: op.x2, y2: op.y2, size: op.size, bbox: [0, 0, 4, 4] });
    } else if (op.op === 'update') {
      Object.assign(calls.objects.find((o) => o.id === op.id) || {}, op, { op: undefined });
    } else if (op.op === 'move') {
      const o = calls.objects.find((x) => x.id === op.id);
      if (o) { o.x += op.dx; o.y += op.dy; o.bbox = [o.x, o.y, 2, 1]; }
    } else if (op.op === 'delete') {
      const ids = op.ids || [op.id];
      calls.objects = calls.objects.filter((o) => !ids.includes(o.id));
    }
  }
  if (!ops.every((op) => op.op === 'undo' || op.op === 'redo')) { H.length = H.pos + 1; H.pos = H.length; }
}
const histSummary = () => ({ pos: calls.hist.pos, length: calls.hist.length, can_undo: calls.hist.pos > 0, can_redo: calls.hist.pos < calls.hist.length });

const api = {
  listImages: async () => {
    calls.listImages += 1;
    return {
      images: [{ image_id: 'doc1', title: 'photo.png', width: 4, height: 4, updated_at: 'now' }],
      count: 1,
    };
  },
  fetchImageMeta: async (id, opts) => {
    calls.metas += 1;
    if (!META[id]) return null;
    const meta = { ...META[id], objects: calls.objects.map((o) => ({ ...o })), history: histSummary() };
    if (opts?.fonts) meta.fonts = { fonts: [{ name: 'DejaVu Sans' }, { name: 'Noto Serif' }], default: 'DejaVu Sans' };
    return meta;
  },
  fetchRender: async () => {
    calls.renders += 1;
    return { w: 4, h: 4, buf: new ArrayBuffer(4 * 4 * 4) };
  },
  rawApply: async (id, body, opts) => {
    calls.rawApply.push({ id, body, opts });
    if (body.settings) {
      // Mirror the server: partial merge into the live dial state.
      const state = { ...(calls.settingsState || {}) };
      for (const [k, v] of Object.entries(body.settings)) {
        if (!v) delete state[k]; else state[k] = v;
      }
      calls.settingsState = state;
      return { w: 4, h: 4, buf: new ArrayBuffer(4 * 4 * 4), look: calls.lookState || null, adjust: state };
    }
    // Operations: a lone look op swaps the selection (replaceable, not baked);
    // anything else bakes settings + look away (destructive edit).
    const ops = body.operations;
    simulateObjects(ops);
    const pure = ops.length === 1 && ops[0]?.op === 'look';
    const look = pure ? (ops[0].name || null) : null;
    calls.settingsState = pure ? (calls.settingsState || {}) : {};
    calls.lookState = look;
    return { w: 4, h: 4, buf: new ArrayBuffer(4 * 4 * 4), look, adjust: calls.settingsState, history: histSummary() };
  },
  fetchLooks: async () => {
    calls.looks += 1;
    return new BlobStub();
  },
  createImage: async (file) => {
    calls.createImage.push(file);
    return { image_id: 'doc2', title: 'new.png', width: 4, height: 4 };
  },
  deleteImage: async () => ({}),
  fetchPng: async () => new BlobStub(),
  fetchExport: async (id, format, quality) => { calls.exports.push({ id, format, quality }); return new BlobStub(); },
  blobFromHome: async () => new BlobStub(),
};

const button = ({ label = '', icon, variant, size, onClick, disabled } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--${variant || 'primary'}${size && size !== 'md' ? ` ui-btn--${size}` : ''}`;
  el.type = 'button';
  if (label) el.textContent = label;
  if (disabled) el.disabled = true;
  if (icon) el.appendChild(makeElement('span'));
  if (onClick) el.addEventListener('click', onClick);
  return el;
};

const setIcon = async () => {};
const toast = (text, opts) => { calls.toasts.push({ text, opts }); };
const slider = ({ min = 0, max = 100, step = 1, value = 0, onInput } = {}) => {
  const el = makeElement('input');
  el.type = 'range';
  el.min = min;
  el.max = max;
  el.step = step;
  el.value = String(value);
  if (onInput) el.addEventListener('input', () => onInput(Number(el.value), {}));
  return el;
};
const emptyState = ({ title = '', body: text = '' } = {}) => {
  const el = makeElement('div');
  el.className = 'ui-empty';
  const t = makeElement('p');
  t.className = 'ui-empty-title';
  t.textContent = title;
  const b = makeElement('p');
  b.textContent = text;
  el.append(t, b);
  return el;
};
const openContextMenu = (entries) => { calls.contextMenu.push(entries); return makeElement('div'); };
const saveOrDownload = async (blob, opts) => { calls.saves.push(opts); };
const pickFiles = async () => {
  calls.pickFiles += 1;
  return [new FileStub('picked.png')];
};
const onOpenFromFiles = () => {};
class FileStub {
  constructor(name) { this.name = name; this.type = 'image/png'; this.size = 3; }
}

const moduleSource = source.replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '');

const context = vm.createContext({
  console, document: documentStub, window: windowStub,
  button, setIcon, slider, toast, emptyState, openContextMenu,
  confirmDialog: async () => true,
  el: (tag, cls, text) => { const node = makeElement(tag); node.className = cls || ''; if (text != null) node.textContent = text; return node; },
  toolButton: (name, label, onClick, options = {}) => {
    const b = button({ icon: name, label, onClick, variant: 'ghost' });
    b.setAttribute('aria-label', label);
    if (options.className) b.className += ` ${options.className}`;
    if (options.disabled) b.disabled = true;
    return b;
  },
  uiIconButton: (o = {}) => {
    const b = button({ icon: o.icon, onClick: o.onClick, variant: o.variant || 'ghost' });
    b.setAttribute('aria-label', o.label || '');
    if (o.className) b.className += ` ${o.className}`;
    return b;
  },
  swatches: ({ options = [], value, onChange } = {}) => {
    const node = makeElement('div'); node.className = 'ui-swatches';
    let selected = value ?? options[0]?.value;
    node.setValue = (next, { silent = false } = {}) => { if (next !== selected) { selected = next; if (!silent) onChange?.(next); } };
    Object.defineProperty(node, 'value', { get: () => selected });
    node.destroy = () => {};
    return node;
  },
  select: ({ options = [], value, onChange, label } = {}) => {
    const wrap = makeElement('div'); wrap.className = 'ui-select-wrap';
    const sel = makeElement('select'); sel.className = 'ui-select';
    if (label) sel.setAttribute('aria-label', label);
    wrap.setOptions = (opts) => { sel.options = opts.map((o) => ({ value: o.value, label: o.label })); if (!sel.value && sel.options[0]) sel.value = sel.options[0].value; };
    wrap.setOptions(options);
    if (value != null) sel.value = value;
    sel.addEventListener('change', () => onChange?.(sel.value));
    wrap.select = sel;
    wrap.appendChild(sel);
    return wrap;
  },
  input: ({ type = 'text', label, onInput, className } = {}) => {
    const node = makeElement('input'); node.type = type; node.className = `ui-input ${className || ''}`;
    if (label) node.setAttribute('aria-label', label);
    if (onInput) node.addEventListener('input', () => onInput(node.value));
    return node;
  },
  textarea: ({ onInput } = {}) => {
    const node = makeElement('textarea'); node.className = 'ui-textarea';
    if (onInput) node.addEventListener('input', () => onInput(node.value));
    return node;
  },
  field: ({ control } = {}) => { const node = makeElement('div'); node.className = 'ui-field'; if (control) node.appendChild(control); return node; },
  modal: ({ body: nodes = [] } = {}) => {
    const node = makeElement('div'); node.className = 'ui-modal';
    node.append(...nodes);
    return { el: node, open() { calls.modals += 1; }, close() {}, destroy() {}, isOpen: () => false };
  },
  toolbar: (children = [], { className = '' } = {}) => { const node = makeElement('div'); node.className = `ui-toolbar ${className}`; node.append(...children); return node; },
  controlButton: () => { const node = makeElement('button'); node.type = 'button'; return node; },
  eyebrow: (text, cls = '') => { const node = makeElement('span'); node.className = `ui-eyebrow ${cls}`; node.textContent = text; return node; },
  metaLine: (parts = [], cls = '') => {
    const node = makeElement('span');
    node.className = `ui-meta ${cls}`;
    node.set = (next) => { node.textContent = next.filter((p) => p !== '' && p != null).join(' · '); };
    node.set(parts);
    return node;
  },
  listReveal: () => Promise.resolve(),
  cardEnter: () => Promise.resolve(),
  // The phone sheet: the dock body moves in and out of it (see below).
  sheet: ({ body: nodes = [] } = {}) => {
    const el = makeElement('div'); el.className = 'ui-sheet';
    const card = makeElement('div'); card.className = 'ui-sheet-card';
    card.append(...nodes); el.append(card);
    let opened = false;
    const api = { el, card, isOpen: () => opened, open() { opened = true; calls.sheetOpens += 1; }, close() { opened = false; }, destroy() { opened = false; calls.sheetDestroys += 1; } };
    return api;
  },
  segmented: ({ options = [], value, onChange } = {}) => {
    const node = makeElement('div'); node.className = 'ui-segmented';
    let selected = value ?? options[0]?.value;
    node.setValue = (next, { silent = false } = {}) => { if (next !== selected) { selected = next; if (!silent) onChange?.(next); } };
    Object.defineProperty(node, 'value', { get: () => selected });
    node.destroy = () => { calls.segmentedDestroys += 1; };
    return node;
  },
  PHONE_QUERY: { matches: false, addEventListener() {}, removeEventListener() {} },
  MutationObserver: class { observe() {} disconnect() {} },
  t: (key, params, fallback) => fallback ?? key,
  saveOrDownload, pickFiles, onOpenFromFiles, api,
  URL: {
    createObjectURL: () => 'blob:test',
    revokeObjectURL: () => { calls.revokes += 1; },
  },
  ImageData: class { constructor(data, w, h) { this.data = data; this.width = w; this.height = h; } },
  ResizeObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
  File: FileStub,
  CustomEvent: class { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
  Element: class {},
  navigator: {},
  URLSearchParams,
  setTimeout, clearTimeout, setInterval, clearInterval,
  JSON, String, Number, Array, Object, Math, RegExp, parseInt, parseFloat, Error, Promise, Set, Map,
  Blob: BlobStub, Date,
});

// Exercise the real shared dial implementation against the DOM shim.
vm.runInContext(readFileSync(join(here, '../../../../web/ui/components/dial.js'), 'utf8').replace('export function dial', 'function dial'), context);
// The canvas tools (pure helpers + overlay drawing) run for real too.
vm.runInContext(readFileSync(join(here, 'tools.js'), 'utf8').replace(/^export /gm, ''), context);
const mod = new vm.SourceTextModule(moduleSource, { context });
await mod.link(() => { throw new Error('unexpected import'); });
await mod.evaluate();

/* ── Assertions ───────────────────────────────────────────────── */

const failures = [];
const check = (name, condition, detail = '') => {
  if (condition) console.log(`  ok   ${name}`);
  else { failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

function findAll(root, predicate, out = []) {
  if (predicate(root)) out.push(root);
  for (const kid of root.children || []) findAll(kid, predicate, out);
  return out;
}
const findByClass = (root, cls) => findAll(root, (el) => String(el.className).split(/\s+/).includes(cls));
const byLabel = (root, label) => findAll(root, (el) => el.attrs?.['aria-label'] === label)[0];

console.log('photos editor smoke test');

check('module exports the window surface', typeof mod.namespace.mountEditor === 'function');

const layer = { back: 0, show: 0 };
const tile = mod.namespace.mountEditor({ onBack: () => { layer.back += 1; }, onShow: () => { layer.show += 1; } });
mod.namespace.wireEditorEvents();
check('mount returns the layer element', !!tile);
check('the layer is not a window of its own', !String(tile.className).split(/\s+/).includes('tile') && !('data-plugin' in (tile.attrs || {})), tile.className);
check('the layer starts hidden, for Photos to show', tile.hidden === true, String(tile.hidden));
check('its bar is not merged into the window header', !('data-window-bar' in (findByClass(tile, 'image-appbar')[0]?.attrs || {})));
check('its bar feeds the top bar\'s window menu', 'data-window-menu-source' in (findByClass(tile, 'image-appbar')[0]?.attrs || {}));
const back = findByClass(tile, 'image-back')[0];
check('the bar starts with a Back', !!back);
back?.dispatch?.('click', {});
check('Back asks Photos to close the layer', layer.back === 1, String(layer.back));
// Photos shows the layer and opens the newest picture.
tile.hidden = false;
void mod.namespace.openNewest();
check('the stage has a canvas', !!findByClass(tile, 'image-view')[0]);
check('there is no layers UI', findByClass(tile, 'image-layer-row').length === 0);
check('the dock has the look row and the dial bank', !!findByClass(tile, 'image-look-row')[0] && !!findByClass(tile, 'image-dial-row')[0]);

await tick(80);

/* The document loaded. */
const title = findByClass(tile, 'image-appbar-title')[0];
check('the title shows the open image', title?.textContent === 'photo.png', title?.textContent);
const metaText = () => findByClass(tile, 'image-appbar-meta')[0]?.textContent || '';
check('the meta line shows size and zoom', /^4×4 · \d+%$/.test(metaText()), metaText());
check('the zoom chip offers actual size while fitting', findByClass(tile, 'image-zoom-chip')[0]?.textContent === '1:1', findByClass(tile, 'image-zoom-chip')[0]?.textContent);
check('the pixels rendered', calls.renders >= 1, String(calls.renders));

/* The look filmstrip: one thumbnail per look, painted from the strip PNG. */
const chips = () => findByClass(tile, 'image-look-chip');
const lookRow = findByClass(tile, 'image-look-row')[0];
check('the filmstrip has one chip per look', chips().length === LOOKS.length, String(chips().length));
check('chips are labelled (no visible text needed)', chips().every((c, i) => c.attrs['aria-label'] === LOOKS[i].name), JSON.stringify(chips().map((c) => c.attrs['aria-label'])));
check('chips carry their index for the strip slice', chips().every((c, i) => c.style.getPropertyValue('--i') === String(i)));
check('the preview strip was fetched and painted', calls.looks >= 1 && lookRow.style.getPropertyValue('--look-url').includes('blob:'), lookRow.style.getPropertyValue('--look-url'));
check('the strip knows its look count', lookRow.style.getPropertyValue('--look-n') === String(LOOKS.length));

/* Looks are a replaceable selection: pick one, swap it, clear it. */
const before = calls.rawApply.length;
chips()[0].dispatch('click', {});
await tick(40);
check('a chip selects its look', calls.rawApply[before]?.body?.operations?.[0]?.op === 'look' && calls.rawApply[before]?.body?.operations?.[0]?.name === 'portra', JSON.stringify(calls.rawApply[before]));
check('the selected chip is ringed', chips()[0].classList.contains('is-active'));
check('the meta line names the look', /Look: Portra$/.test(metaText()), metaText());
const looksBefore = calls.looks;
chips()[2].dispatch('click', {});
await tick(40);
check(
  'picking another look replaces the selection',
  calls.rawApply.at(-1)?.body?.operations?.[0]?.name === 'neon' && chips()[2].classList.contains('is-active') && !chips()[0].classList.contains('is-active'),
  JSON.stringify(calls.rawApply.at(-1)),
);
await tick(600);
check('swapping a look does not refetch the strip', calls.looks === looksBefore, `${looksBefore} -> ${calls.looks}`);
chips()[2].dispatch('click', {});
await tick(40);
check(
  'clicking the selected look clears it',
  calls.rawApply.at(-1)?.body?.operations?.[0]?.op === 'look' && !calls.rawApply.at(-1)?.body?.operations?.[0]?.name && chips().every((c) => !c.classList.contains('is-active')),
  JSON.stringify(calls.rawApply.at(-1)),
);

/* Dials are persistent settings: values stay put, fine-tuning replaces. */
const dials = findByClass(findByClass(tile, 'image-dial-row')[0], 'ui-dial');
check('the dock has the eight adjustment dials', dials.length === 8, String(dials.length));
const dialValue = (d) => findByClass(d, 'ui-dial-value')[0].textContent;
const dialArc = (d) => findByClass(d, 'ui-dial-arc')[0].attrs['stroke-dasharray'];
const beforeDial = calls.rawApply.length;
dials[0].dispatch('pointerdown', { clientY: 200, pointerId: 1, preventDefault() {} });
dials[0].dispatch('pointermove', { clientY: 130, shiftKey: false });
await tick(30);
const preview = calls.rawApply[beforeDial];
check('dragging previews the value without committing', preview?.opts.commit === false && preview.body.settings?.brightness === 88, JSON.stringify(preview));
check('the arc fills for the drag value', dialArc(dials[0]) === '33 100', dialArc(dials[0]));
dials[0].dispatch('pointerup', { pointerId: 1 });
await tick(30);
check(
  'releasing commits the setting',
  calls.rawApply.at(-1)?.body?.settings?.brightness === 88 && calls.rawApply.at(-1)?.opts.commit === true,
  JSON.stringify(calls.rawApply.at(-1)),
);
check('the dial STAYS at its value', dialValue(dials[0]) === '+88', dialValue(dials[0]));

/* Fine-tune the same dial down: the value is replaced, never stacked. */
dials[0].dispatch('pointerdown', { clientY: 200, pointerId: 1, preventDefault() {} });
dials[0].dispatch('pointermove', { clientY: 216, shiftKey: false });
await tick(30);
check('fine-tuning sends the new value, not a delta', calls.rawApply.at(-1)?.body?.settings?.brightness === 68, JSON.stringify(calls.rawApply.at(-1)));
dials[0].dispatch('pointerup', { pointerId: 1 });
await tick(30);
check('the dial follows the fine-tune', dialValue(dials[0]) === '+68', dialValue(dials[0]));

/* Arrow keys nudge the stored setting; double-click resets one dial. */
dials[1].dispatch('keydown', { key: 'ArrowUp', shiftKey: false, preventDefault() {} });
await tick(30);
check(
  'an arrow key nudges the setting',
  calls.rawApply.at(-1)?.body?.settings?.contrast === 1 && calls.rawApply.at(-1)?.opts.commit === true,
  JSON.stringify(calls.rawApply.at(-1)),
);
check('the nudged dial stays', dialValue(dials[1]) === '+1', dialValue(dials[1]));
dials[1].dispatch('dblclick', {});
await tick(30);
check('double-click resets one dial', calls.rawApply.at(-1)?.body?.settings?.contrast === 0 && dialValue(dials[1]) === '0', dialValue(dials[1]));

/* A settings commit refreshes the strip previews (trailing debounce). */
const looksAfterDial = calls.looks;
await tick(650);
check('committing refreshes the previews', calls.looks > looksAfterDial, String(calls.looks));

/* One-clicks, including revert. A destructive edit clears the live dials. */
const oneClicks = findByClass(tile, 'image-oneclick');
check('the one-click row has five actions plus revert', oneClicks.length === 6, String(oneClicks.length));
oneClicks.find((c) => c.textContent === 'Invert').dispatch('click', {});
await tick(30);
check('one-click invert commits', calls.rawApply.at(-1)?.body?.operations?.[0]?.op === 'invert', JSON.stringify(calls.rawApply.at(-1)));
check('a destructive edit clears the dials', dialValue(dials[0]) === '0' && dialValue(dials[1]) === '0', `${dialValue(dials[0])} / ${dialValue(dials[1])}`);
calls.rawApply.length = 0;
oneClicks.find((c) => c.textContent === 'Revert').dispatch('click', {});
await tick(30);
check('revert sends the reset op', calls.rawApply[0]?.body?.operations?.[0]?.op === 'reset', JSON.stringify(calls.rawApply[0]));

/* The AI refresh path: `agent:actions` reloads the open document. */
const rendersBefore = calls.renders;
const actionListeners = windowListeners['agent:actions'] || [];
check('the window listens for agent actions', actionListeners.length === 1);
if (actionListeners[0]) {
  actionListeners[0]({ detail: [{ action: 'image_edit', result: 'ok', data: { image_id: 'doc1' } }] });
  await tick(80);
  check('an AI edit refreshes the pixels', calls.renders > rendersBefore, String(calls.renders));
  check('an AI edit asks Photos to show the layer', layer.show >= 1, String(layer.show));
}

/* Files → window import (full metadata is fetched so looks survive). */
await mod.namespace.importFromFiles('Pictures/x.png', 'x.png');
await tick(60);
check('importing from Files uploads it as a new document', calls.createImage.length === 1, String(calls.createImage.length));
check('the imported document becomes the open one', title.textContent === 'new.png', title.textContent);
check('the filmstrip rebuilt for the imported document', chips().length === LOOKS.length, String(chips().length));

/* The menu offers the core actions. */
const menu = mod.namespace.editorContextMenu();
check('the context menu offers revert + delete', menu.some((e) => e.label === 'Revert to original') && menu.some((e) => e.label === 'Delete image'), JSON.stringify(menu.map((e) => e.label)));
calls.contextMenu.length = 0;
mod.namespace.openMainMenu(tile);
const entries = calls.contextMenu.at(-1) || [];
check('the main menu offers rotate + flip', entries.some((e) => e.label === 'Rotate right') && entries.some((e) => e.label === 'Flip horizontal'), JSON.stringify(entries.map((e) => e.label)));

/* Rotate goes through the operations engine. */
calls.rawApply.length = 0;
await mod.namespace.rotateCurrent('right');
check('rotating sends the rotate op', calls.rawApply[0]?.body?.operations?.[0]?.op === 'rotate' && calls.rawApply[0]?.body?.operations?.[0]?.angle === 90, JSON.stringify(calls.rawApply[0]));

/* ── Canvas tools ─────────────────────────────────────────────── */

const ns = mod.namespace;
const view = findByClass(tile, 'image-view')[0];
// The view's box is 400×300 at (40, 80) for a 4×4 picture.
const at = (x, y) => ({ clientX: 40 + (x / 4) * 400, clientY: 80 + (y / 4) * 300, pointerId: 7, pointerType: 'mouse', button: 0, preventDefault() {} });
const lastOp = () => calls.rawApply.at(-1)?.body?.operations?.[0];
const down = (x, y) => view.dispatch('pointerdown', at(x, y));
const move = (x, y) => view.dispatch('pointermove', at(x, y));
const up = (x, y) => view.dispatch('pointerup', { ...at(x, y), type: 'pointerup' });

check('there is an overlay canvas over the picture', !!findByClass(tile, 'image-overlay')[0]);
check('the dock has a mode switch', !!ns.S.els.modes && ns.S.mode === 'adjust');
check('the window bar has undo and redo buttons that follow the history', ns.S.els.historyButtons.length === 2 && ns.S.els.historyButtons[0].disabled === !ns.S.history?.can_undo);

/* Crop: the frame starts on the whole picture; a handle drag resizes it. */
ns.setMode('crop');
check('crop mode shows the crop panel and hides the looks and dials', ns.S.els.cropPanel.hidden === false && ns.S.els.dockBody.hidden === true && ns.S.els.toolPanel.hidden === false);
check('the crop frame starts on the whole picture', JSON.stringify(ns.S.crop.rect) === JSON.stringify({ x: 0, y: 0, w: 4, h: 4 }), JSON.stringify(ns.S.crop.rect));
down(4, 4); move(2, 1.5); up(2, 1.5);
check('dragging the corner handle resizes the frame', Math.abs(ns.S.crop.rect.w - 2) < 0.01 && Math.abs(ns.S.crop.rect.h - 1.5) < 0.01, JSON.stringify(ns.S.crop.rect));
check('a crop gesture sends nothing until applied', lastOp()?.op !== 'crop');
await ns.applyCrop();
await tick(20);
check('applying sends one crop op', lastOp()?.op === 'crop' && lastOp().width === 2 && lastOp().height === 2 && lastOp().x === 0, JSON.stringify(lastOp()));
check('applying returns to Adjust', ns.S.mode === 'adjust' && ns.S.els.dockBody.hidden === false && ns.S.els.toolPanel.hidden === true);

ns.setMode('crop');
const ratioSel = ns.S.els.cropRatio.select;
ratioSel.value = '16:9';
ratioSel.dispatch('change', {});
check('a ratio fits the largest box of that shape', Math.abs(ns.S.crop.rect.w / ns.S.crop.rect.h - 16 / 9) < 0.01 && Math.abs(ns.S.crop.rect.w - 4) < 0.01, JSON.stringify(ns.S.crop.rect));
ratioSel.value = 'free';
ratioSel.dispatch('change', {});
ns.S.els.straighten.dispatch('keydown', { key: 'ArrowUp', shiftKey: true, preventDefault() {} });
await tick(10);
check('straightening shrinks the frame to picture only', ns.S.crop.angle > 0 && ns.S.crop.rect.w < 4, `${ns.S.crop.angle} ${JSON.stringify(ns.S.crop.rect)}`);
await ns.applyCrop();
await tick(20);
check('the straighten angle travels with the crop', lastOp()?.op === 'crop' && lastOp().angle > 0, JSON.stringify(lastOp()));

/* Resize: the fields keep proportions and send exact sizes. */
ns.setMode('crop');
const size = ns.S.els.size;
check('the size fields show the picture size', size.w.value === '4' && size.h.value === '4' && size.pct.value === '100', `${size.w.value} ${size.h.value} ${size.pct.value}`);
size.pct.value = '50';
size.pct.dispatch('input', {});
check('a percentage fills both sides', size.w.value === '2' && size.h.value === '2');
await ns.applyResize();
await tick(20);
check('resize sends exact pixel sizes', lastOp()?.op === 'resize' && lastOp().width === 2 && lastOp().height === 2 && lastOp().keep_ratio === false, JSON.stringify(lastOp()));

/* Text: a tap places a box, typing edits it, a drag moves it, Delete drops it. */
ns.setMode('text');
await tick(20);
check('text mode loads the installed fonts', (ns.S.fonts || []).length === 2 && ns.S.textStyle.font === 'DejaVu Sans', JSON.stringify(ns.S.fonts));
down(1, 1); up(1, 1);
await tick(40);
check('a tap on the picture adds a text box there', lastOp()?.op === 'text' && lastOp().x === 1 && lastOp().y === 1 && lastOp().font === 'DejaVu Sans' && lastOp().size > 0, JSON.stringify(lastOp()));
const textId = ns.S.selected;
check('the new box is selected', !!textId && calls.objects.some((o) => o.id === textId));
const textInput = ns.S.els.textInput;
textInput.value = 'Hello';
textInput.dispatch('input', {});
await tick(480);
check('typing edits the selected box', lastOp()?.op === 'update' && lastOp().id === textId && lastOp().text === 'Hello', JSON.stringify(lastOp()));
ns.S.els.textColors.setValue('#e53935');
await tick(20);
check('a colour pick restyles the selected box', lastOp()?.op === 'update' && lastOp().color === '#e53935', JSON.stringify(lastOp()));
down(1.5, 1.5); move(2.5, 2); up(2.5, 2);
await tick(40);
check('dragging the box moves it', lastOp()?.op === 'move' && lastOp().id === textId && Math.abs(lastOp().dx - 1) < 0.01 && Math.abs(lastOp().dy - 0.5) < 0.01, JSON.stringify(lastOp()));
(windowListeners.keydown || []).forEach((fn) => fn({ key: 'Delete', preventDefault() {} }));
await tick(40);
check('Delete removes the selected box', lastOp()?.op === 'delete' && lastOp().id === textId && !calls.objects.some((o) => o.id === textId), JSON.stringify(lastOp()));

/* Draw: a brush stroke, an arrow, then the eraser on the stroke. */
ns.setMode('draw');
check('draw mode shows the draw panel', ns.S.els.drawPanel.hidden === false && ns.S.els.textPanel.hidden === true);
down(0.5, 0.5); move(1.5, 1); move(2.5, 2); up(3, 3);
await tick(40);
check('a brush stroke sends its points', lastOp()?.op === 'draw' && lastOp().tool === 'brush' && lastOp().points.length >= 2 && lastOp().size > 0 && lastOp().color === '#e53935', JSON.stringify(lastOp()));
const strokeId = calls.objects.at(-1)?.id;
ns.S.els.drawTools.setValue('eraser');
down(1.5, 1); up(1.5, 1);
await tick(40);
check('the eraser deletes the stroke it touches', lastOp()?.op === 'delete' && JSON.stringify(lastOp().ids) === JSON.stringify([strokeId]), JSON.stringify(lastOp()));
ns.S.els.drawTools.setValue('arrow');
down(0.5, 3.5); move(3.5, 0.5); up(3.5, 0.5);
await tick(40);
check('the arrow tool sends an arrow shape', lastOp()?.op === 'arrow' && lastOp().x1 === 0.5 && lastOp().x2 === 3.5, JSON.stringify(lastOp()));

/* Undo / redo: buttons follow the history and the keys work. */
check('undo is enabled after edits', ns.S.els.historyButtons[0].disabled === false);
ns.S.els.historyButtons[0].dispatch('click', {});
await tick(40);
check('the Undo button sends undo', lastOp()?.op === 'undo');
check('redo is enabled after an undo', ns.S.els.historyButtons[1].disabled === false);
const key = (k, extra = {}) => (windowListeners.keydown || []).forEach((fn) => fn({ key: k, ctrlKey: true, preventDefault() {}, ...extra }));
key('z', { shiftKey: true });
await tick(40);
check('Ctrl+Shift+Z redoes', lastOp()?.op === 'redo');
key('z');
await tick(40);
check('Ctrl+Z undoes', lastOp()?.op === 'undo');
key('y');
await tick(40);
check('Ctrl+Y redoes', lastOp()?.op === 'redo');

/* Escape leaves the tool. */
(windowListeners.keydown || []).forEach((fn) => fn({ key: 'Escape', preventDefault() {} }));
check('Escape returns to Adjust', ns.S.mode === 'adjust');

/* Save a Copy: the dialog, then an export in the chosen format to Pictures. */
ns.openExportDialog();
check('Save a Copy opens the dialog', calls.modals === 1);
await ns.exportCurrent('jpeg', 80);
check('the copy is exported in the chosen format', calls.exports.at(-1)?.format === 'jpeg' && calls.exports.at(-1)?.quality === 80);
check('the copy is saved to Pictures with the right extension', calls.saves.at(-1)?.dir === 'Pictures' && /\.jpg$/.test(calls.saves.at(-1)?.name || ''), JSON.stringify(calls.saves.at(-1)));
const menuEntries = (() => { calls.contextMenu.length = 0; ns.openMainMenu(tile); return calls.contextMenu.at(-1) || []; })();
check('the main menu offers undo, crop, text, draw and flatten', ['Undo', 'Redo', 'Crop', 'Text', 'Draw', 'Flatten annotations'].every((l) => menuEntries.some((e) => e.label === l)), JSON.stringify(menuEntries.map((e) => e.label)));

/* Phone: the dock body moves into the bottom sheet, the window-bar icons
   open it, the dials keep working there, and a desktop gets the dock back. */
const dockEl = findByClass(tile, 'image-dock')[0];
const dockBody = findByClass(tile, 'image-dock-body')[0];
const sheetWrap = mod.namespace.S.els.sheetWrap;
documentStub.documentElement.dataset.phone = '1';
mod.namespace.syncPhoneLayout();
check('on a phone the dock body lives in the sheet', dockBody.parentElement === sheetWrap && dockEl.hidden === true);
check('the window bar shows the Looks / Adjust / tool icons on a phone', mod.namespace.S.els.toolButtons.every((b) => b.hidden === false));
mod.namespace.openToolSheet('looks');
check('the Looks icon opens the sheet on its looks section', calls.sheetOpens === 1 && sheetWrap.dataset.tab === 'looks', `${calls.sheetOpens} / ${sheetWrap.dataset.tab}`);
calls.rawApply.length = 0;
dials[1].dispatch('keydown', { key: 'ArrowUp', shiftKey: false, preventDefault() {} });
await tick(30);
check('a dial still commits from inside the sheet', calls.rawApply.at(-1)?.body?.settings?.contrast === 1, JSON.stringify(calls.rawApply.at(-1)));
documentStub.documentElement.dataset.phone = '0';
mod.namespace.syncPhoneLayout();
check('back on a desktop the dock body returns to the dock', dockBody.parentElement === dockEl && dockEl.hidden === false && !mod.namespace.S.sheet.isOpen());
check('the window bar icons hide again on a desktop', mod.namespace.S.els.toolButtons.every((b) => b.hidden === true));

/* Phone: no bottom action bar; the window bar's tool icons toggle tools and
   the tool panel sits at the bottom of the window. */
documentStub.documentElement.dataset.phone = '1';
mod.namespace.syncPhoneLayout();
const appbar = findByClass(tile, 'image-appbar')[0];
check('a phone has no bottom action bar', findByClass(tile, 'image-actionbar').length === 0 && findByClass(tile, 'ui-actionbar').length === 0);
check('the window bar carries the three canvas tools', mod.namespace.S.els.modeButtons.length === 3 && mod.namespace.S.els.modeButtons.every((b) => findByClass(appbar, 'image-mode-btn').includes(b)));
mod.namespace.S.els.modeButtons.find((b) => b.dataset.mode === 'draw').dispatch('click', {});
check('the Draw icon turns the tool on, its panel in the window', mod.namespace.S.mode === 'draw' && mod.namespace.S.els.toolPanel.parentElement === tile && mod.namespace.S.els.toolPanel.hidden === false);
mod.namespace.S.els.modeButtons.find((b) => b.dataset.mode === 'draw').dispatch('click', {});
check('tapping it again turns the tool off', mod.namespace.S.mode === 'adjust' && mod.namespace.S.els.toolPanel.hidden === true);
documentStub.documentElement.dataset.phone = '0';
mod.namespace.syncPhoneLayout();
check('back on a desktop the tool panel returns to the dock', mod.namespace.S.els.toolPanel.parentElement === dockEl);

/* Unmount is clean: listeners dropped, preview URL revoked. */
const revokesBefore = calls.revokes;
mod.namespace.unmountEditor();
check('unmount destroys the sheet and every segmented switch', calls.sheetDestroys === 1 && calls.segmentedDestroys === 4, `${calls.sheetDestroys} / ${calls.segmentedDestroys}`);
check('unmount drops the key listener', (windowListeners['keydown'] || []).length === 0, String((windowListeners['keydown'] || []).length));
check('unmount revokes the preview strip URL', calls.revokes > revokesBefore);

if (failures.length) {
  console.error(`\n${failures.length} failure(s):`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
console.log('\nall photos editor smoke checks passed');
