/**
 * Browser-window smoke test.
 *
 * There is no headless browser in this environment, so this exercises the real
 * plugin surface (`plugins/browser/web/plugin.js`) against a small DOM shim:
 * mount the window, drive tab create/close, navigation, the native IPC
 * contract, the shield toggle, incognito tabs and the downloads panel.
 *
 * The window renders pages in a native child webview owned by the shell, so
 * this test asserts the *commands* the window sends (`window.ipc.postMessage`)
 * rather than iframe URLs. It is not a substitute for a browser; it is a
 * substitute for *no* test. The value is in the seams a Rust test cannot reach:
 * the tab model, the checksum of the IPC contract, the shield POST + IPC, the
 * incognito flag, the home `srcdoc` and the downloads panel.
 *
 * Run:  node --experimental-vm-modules plugins/browser/web/plugin.smoke.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'plugin.js'), 'utf8');

/* ── The DOM shim ─────────────────────────────────────────────── */

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: {},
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
    textContent: '',
    innerHTML: '',
    className: '',
    type: '',
    title: '',
    disabled: false,
    src: '',
    value: '',
    placeholder: '',
    contentWindow: null,
    _listeners: {},
    _parent: null,
    _queryOne: null,
    append(...kids) { for (const kid of kids) { kid._parent = el; el.children.push(kid); } },
    appendChild(kid) { kid._parent = el; el.children.push(kid); return kid; },
    remove() {
      const parent = el._parent;
      if (parent) { parent.children = parent.children.filter((c) => c !== el); el._parent = null; }
    },
    replaceChildren(...kids) { el.children = [...kids]; for (const k of kids) k._parent = el; },
    removeAttribute(name) { delete el.attrs[name]; },
    setAttribute(name, value) { el.attrs[name] = String(value); },
    getAttribute(name) { return el.attrs[name]; },
    querySelector(sel) {
      // Only the badge lookup uses this; return the first matching descendant.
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
      // The window queries its own popovers for engine checks / occluders.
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
    // A non-zero viewport so `viewportRect()`/`occluderHoles()` actually run:
    // a native view cannot be sized from a zero rect, and the mask contract is
    // only exercised when the page reports where it is.
    getBoundingClientRect() {
      return { left: 40, top: 80, width: 400, height: 300, right: 440, bottom: 380 };
    },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      el._listeners[type] = (el._listeners[type] || []).filter((f) => f !== fn);
    },
    dispatch(type, event) { for (const fn of el._listeners[type] || []) fn(event); },
    blur() {},
    focus() {},
    closest() { return null; },
  };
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

const head = makeElement('head');
const body = makeElement('body');
const documentStub = {
  head, body,
  activeElement: null,
  createElement: makeElement,
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: (event) => { documentEvents.push(event); return true; },
};
/** Events the window dispatches on the document (replayed page keys). */
const documentEvents = [];

/** Capture everything the window posts to the shell's IPC bridge. */
const ipcMessages = [];
const windowListeners = {};
const windowStub = {
  addEventListener: (type, fn) => { (windowListeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => {
    windowListeners[type] = (windowListeners[type] || []).filter((f) => f !== fn);
  },
  dispatchEvent: (event) => { for (const fn of [...(windowListeners[event.type] || [])]) fn(event); return true; },
  document: documentStub,
  // Present at import time, so `nativeAvailable` is true.
  ipc: { postMessage: (message) => ipcMessages.push(String(message)) },
};

/* ── Module stubs for the core imports ────────────────────────── */

const NEWS_PAYLOAD = {
  cards: [{
    title: 'Aurora alert: solar storm could light up northern skies',
    url: 'https://example.com/aurora-alert',
    source: 'Example News',
    snippet: 'NOAA forecasts a G2 storm.',
    image: 'https://imgs.search.brave.com/thumb/aurora.jpg',
    topic: 'aurora',
    age: '2 hours ago',
    score: 7.1,
  }],
  topics: ['aurora'],
  personalized: true,
};

const calls = { navigate: [], settings: [], downloadEvents: [], downloadRemove: [], sessionClose: [], copied: [], state: 0, clears: 0 };

/** The central clipboard service stubs (`js/clipboard.js`). */
const copyText = async (text) => { calls.copied.push(text); return true; };
const readClipboardText = async () => 'https://copied.example/';

/** What `GET /api/browser/settings` would report right now. */
let serverAdblock = true;

const bookmarkCalls = { add: [] };
const zoomPosts = [];
const apiFetch = async (path, options = {}) => {
  if (path === '/api/browser/zoom' && (!options.method || options.method === 'GET')) {
    return { success: true, data: { zoom: { 'remembered.example': 150 } } };
  }
  if (path === '/api/browser/zoom') {
    zoomPosts.push(JSON.parse(options.body));
    return { success: true, data: {} };
  }
  if (path === '/api/browser/bookmarks/add') {
    const body = JSON.parse(options.body);
    bookmarkCalls.add.push(body);
    return { success: true, data: { bookmark: { id: 'b1', ...body } } };
  }
  if (path === '/api/browser/settings' && (!options.method || options.method === 'GET')) {
    return { success: true, data: { adblock: serverAdblock, incognito: false, downloads_dir: '/home/u/Downloads', rules: 12345 } };
  }
  if (path === '/api/browser/settings') {
    const body = JSON.parse(options.body);
    calls.settings.push(body);
    if (typeof body.adblock === 'boolean') serverAdblock = body.adblock;
    return { success: true, data: body };
  }
  if (path.startsWith('/api/browser/downloads/event')) {
    calls.downloadEvents.push(JSON.parse(options.body));
    return { success: true, data: { recorded: true } };
  }
  if (path.startsWith('/api/browser/downloads/remove')) {
    calls.downloadRemove.push(JSON.parse(options.body));
    return { success: true, data: { removed: true } };
  }
  if (path.startsWith('/api/browser/downloads/clear')) {
    calls.clears += 1;
    return { success: true, data: { cleared: true } };
  }
  if (path.startsWith('/api/browser/downloads')) {
    return { success: true, data: { downloads: [{ id: 'h1', file: 'older.pdf', host: 'x', state: 'completed' }] } };
  }
  if (path.startsWith('/api/browser/news/click')) return { success: true, data: { recorded: true } };
  if (path.startsWith('/api/browser/news')) return { success: true, data: NEWS_PAYLOAD };
  if (path === '/api/browser/session/close') {
    calls.sessionClose.push(JSON.parse(options.body));
    return { success: true, data: { closed: true } };
  }
  if (path === '/api/browser/navigate') {
    const body = JSON.parse(options.body);
    calls.navigate.push(body);
    return { success: true, data: { session: { id: `s${calls.navigate.length}` }, url: body.input } };
  }
  return { success: true, data: {} };
};

const icon = (name, { size = 18, label = null } = {}) => {
  const el = makeElement('span');
  el.className = 'ui-icon';
  el.dataset.icon = name;
  el.attrs['data-icon'] = name;
  if (label) el.attrs['aria-label'] = label;
  el.style.width = `${size}px`;
  el.style.height = `${size}px`;
  return el;
};

const iconButton = ({ icon: name = 'ui/info', label = '', size, onClick, disabled } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--ghost ui-btn--icon${size && size !== 'md' ? ` ui-btn--${size}` : ''}`;
  el.type = 'button';
  el.title = label;
  el.setAttribute('aria-label', label);
  el.setAttribute('title', label);
  if (disabled) el.disabled = true;
  el.appendChild(icon(name, { size: size === 'sm' ? 16 : 18 }));
  if (onClick) el.addEventListener('click', onClick);
  return el;
};

/** `button` from the library: icon + label (the label is also the name). */
const button = ({ icon: name = '', label = '', onClick, className = '', variant = 'primary', size } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--${variant}${size && size !== 'md' ? ` ui-btn--${size}` : ''}${className ? ` ${className}` : ''}`;
  el.type = 'button';
  if (name) el.appendChild(icon(name, { size: 16 }));
  const span = makeElement('span');
  span.textContent = label;
  el.appendChild(span);
  if (name && label) { el.classList.add('ui-btn--labelled'); el.setAttribute('aria-label', label); }
  if (onClick) el.addEventListener('click', onClick);
  return el;
};

/** The pane stack (ui/panes.js): never stacked here, as a desktop window. */
const paneStack = () => ({
  isStacked: () => false, isOpen: () => false, show: () => false, back: () => false,
  reset: () => false, refresh() {}, destroy() {},
});
const loadIconSvg = () => Promise.resolve('<svg></svg>');

const searchBar = ({ placeholder = 'Search…', value } = {}) => {
  const wrap = makeElement('div');
  wrap.className = 'ui-search';
  const el = makeElement('input');
  el.className = 'ui-input';
  el.type = 'text';
  el.placeholder = placeholder;
  if (value != null) el.value = value;
  wrap.appendChild(el);
  const action = makeElement('button');
  action.className = 'ui-search-action';
  action.appendChild(icon('ui/search'));
  wrap.appendChild(action);
  wrap.input = el;
  return wrap;
};

/** The shared tab strip (web/ui/components/tabs.js), with the same classes. */
const tabStrip = ({ label, className = '' } = {}) => {
  const strip = makeElement('div');
  strip.className = `ui-tabstrip ${className}`.trim();
  strip.setAttribute('role', 'tablist');
  if (label) strip.setAttribute('aria-label', label);
  strip.dataset.windowBar = '';
  strip.dataset.compact = 'off';
  return strip;
};
const tabItem = ({ label, title, active, onSelect, onClose, closeLabel, leading, className = '' } = {}) => {
  const el = makeElement('div');
  el.className = `ui-tab ${className}${active ? ' is-active' : ''}`.trim();
  el.setAttribute('role', 'tab');
  el.setAttribute('aria-selected', String(!!active));
  const name = makeElement('button');
  name.type = 'button';
  name.className = 'ui-tab-label';
  if (leading) name.appendChild(leading);
  const text = makeElement('span');
  text.className = 'ui-tab-text';
  text.textContent = label || '';
  name.appendChild(text);
  name.title = title || label || '';
  if (onSelect) name.addEventListener('click', () => onSelect());
  el.appendChild(name);
  if (onClose) {
    const close = makeElement('button');
    close.type = 'button';
    close.className = 'ui-tab-close';
    close.setAttribute('aria-label', closeLabel || label || '');
    close.addEventListener('click', (e) => { e?.stopPropagation?.(); onClose(); });
    el.appendChild(close);
  }
  return el;
};

/** Files-plugin helpers imported by the window. */
const openWithPlugin = async () => {};
const pluginForFile = () => null;
const revealInFiles = () => {};

/** Core's link-router registration, captured so hand-offs can be driven. */
const linkHandlers = {};
const onOpenUrl = (plugin, handler) => { linkHandlers[plugin] = handler; };

/** Captures core context-menu opens, so the page menu can be asserted. */
const openedMenus = [];
/** Toasts the window raised (print feedback). */
const toasts = [];
const openContextMenu = (entries, x, y) => { openedMenus.push({ entries, x, y }); };
/** Core's window menu for a plugin (window verbs + the app's entries). */
const pluginWindowMenu = (name) => [{ type: 'heading', label: `window:${name}` }];

/** Core chrome holes the real `nativeOccluders.js` would return. */
let coreOccluderHoles = [];
const nativeOccluderHoles = () => coreOccluderHoles.slice();
const watchNativeOccluders = () => () => {};

/** The password manager (passwords.js): its own tests cover the panel; the
 *  window is checked for the wiring — a panel, an open, and the page bridge. */
let passwordDeps = null;
let passwordOpens = 0;
const createPasswordsPanel = (deps) => {
  passwordDeps = deps;
  const element = deps.popover('browser-passwords-panel');
  return { element, open: async () => { passwordOpens += 1; } };
};
const fillScript = (origin, username, password) => `FILL ${origin} ${username} ${password}`;
/** The import panel (import-panel.js, tested on its own): opened from the menu. */
let importOpens = 0;
const createImportPanel = (deps) => ({
  element: deps.popover('browser-import-panel'),
  open: async () => { importOpens += 1; },
  vaultUnlocked: () => {},
  hasPending: () => false,
});
/** The automatic save/fill (login-assist.js, tested on its own): the window
 *  must feed it the tab's load and address events. */
const assistEvents = [];
let assistDeps = null;
/** The address bar's suggestions (address-suggest.js has its own test). */
let suggestDeps = null;
const createAddressSuggest = (deps) => {
  suggestDeps = deps;
  const panel = makeElement('div');
  panel.className = 'browser-popover browser-suggest hidden';
  return { panel, close: () => {}, isOpen: () => false };
};
const createLoginAssist = (deps) => {
  assistDeps = deps;
  const record = (name) => (tab) => { assistEvents.push({ name, id: tab?.id }); };
  return {
    element: deps.popover('browser-pw-offer'),
    pageLoaded: record('loaded'),
    pageLeaving: record('leaving'),
    addressChanged: record('address'),
    tabActivated: record('activated'),
    tabClosed: record('closed'),
    refill: record('refill'),
    hide: () => {},
  };
};
const readScript = () => 'READ';

function findAll(root, predicate, out = []) {
  if (predicate(root)) out.push(root);
  for (const kid of root.children || []) findAll(kid, predicate, out);
  return out;
}

/* The transform strips static import declarations, then re-exports what the file defines. */
const moduleSource = source
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .concat(
    `\nexport { ${['mountBrowserTile', 'unmountBrowserTile', 'getBrowserTileElement', 'wireBrowserEvents', 'browserContextMenu']
      .filter((name) => !new RegExp(`export\\s+(function|const|let|var)\\s+${name}\\b`).test(source))
      .join(', ')} };\n`,
  );

const context = vm.createContext({
  console, document: documentStub, window: windowStub,
  KeyboardEvent: class { constructor(type, init = {}) { Object.assign(this, init); this.type = type; } },
  CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
  apiFetch, icon, iconButton, button, paneStack, loadIconSvg, searchBar, tabStrip, tabItem, openWithPlugin, pluginForFile, revealInFiles,
  toolbar: (children = [], { className = '' } = {}) => { const node = makeElement('div'); node.className = `ui-toolbar ${className}`; node.append(...children); return node; },
  controlButton: () => { const node = makeElement('button'); node.type = 'button'; return node; },
  onOpenUrl,
  // Imported by the window from the core UI library; stubbed so mount() and the
  // settings/theming paths can run without the real shell.
  themeMode: () => 'dark',
  // Motion: rows revealed when a panel opens.
  listReveal: () => Promise.resolve(),
  openCoreWindow: () => {},
  copyText, readClipboardText,
  openContextMenu,
  pluginWindowMenu,
  nativeOccluderHoles,
  watchNativeOccluders,
  createPasswordsPanel,
  createLoginAssist,
  createAddressSuggest,
  toast: (message) => { toasts.push(String(message)); },
  toolButton: (name, label, onClick) => {
    const el = makeElement('button');
    el.className = 'ui-btn ui-btn--ghost ui-btn--icon';
    el.type = 'button';
    el.setAttribute('aria-label', label);
    el.appendChild(icon(name));
    if (onClick) el.addEventListener('click', onClick);
    return el;
  },
  NodeFilter: {},
  createImportPanel,
  rememberNativeView: () => {},
  forgetNativeView: () => {},
  fillScript,
  readScript,
  // The i18n runtime: resolve to the inline English fallback, as the catalog does.
  t: (key, params, fallback) => fallback ?? key,
  tp: (key, count, params, fallback) => fallback ?? key,
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  URL, setTimeout, clearTimeout, setInterval, clearInterval,
  JSON, String, Number, Array, Object, Math, RegExp, parseInt, parseFloat, Error, Promise, Set, Map,
});

/* page-tools.js is the window's own module: evaluate its real source into the
   same context (imports stripped), so its functions are the ones under test. */
const pageToolsSource = readFileSync(join(here, 'page-tools.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/^export\s+/gm, '');
vm.runInContext(pageToolsSource.replace(/^const (\w+) =/gm, 'var $1 ='), context);

const mod = new vm.SourceTextModule(moduleSource, { context });
await mod.link(() => { throw new Error('unexpected import'); });
await mod.evaluate();

/* ── Assertions ───────────────────────────────────────────────── */

const failures = [];
const check = (name, condition, detail = '') => {
  if (condition) console.log(`  ok   ${name}`);
  else { failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

const viewCommands = () => ipcMessages
  .filter((m) => m.startsWith('liteaura:view:'))
  .map((m) => JSON.parse(m.slice('liteaura:view:'.length)));
const rawCommands = () => ipcMessages.filter((m) => !m.startsWith('liteaura:view:'));
const lastView = (op) => viewCommands().filter((c) => c.op === op).pop();

console.log('browser window smoke test');

check('module exports the window surface', typeof mod.namespace.mountBrowserTile === 'function');

const tile = mod.namespace.mountBrowserTile();
mod.namespace.wireBrowserEvents();
check('mount returns a tile element', !!tile);
check('tile is tagged for its plugin', tile.attrs['data-plugin'] === 'browser', tile.attrs['data-plugin']);

await tick(160);

const bar = findAll(tile, (el) => String(el.className).includes('ui-btn--icon'));
const byLabel = (label) => bar.find((b) => b.attrs['aria-label'] === label);
check('there is a Back button', !!byLabel('Back'));
check('there is a Forward button', !!byLabel('Forward'));
check('there is a Reload control', !!byLabel('Reload'));
check('there is a Home control', !!byLabel('Home'));
check('there is a New tab control', !!byLabel('New tab'));
const shieldControl = findAll(tile, (el) => String(el.className).includes('browser-shield'))[0];
check('there is an Ad blocking (shield) control', !!shieldControl);
check(
  'the shield reflects ad blocking in its label',
  /Ad blocking/.test(shieldControl?.attrs?.['aria-label'] || ''),
  shieldControl?.attrs?.['aria-label'],
);
check('there is a Downloads control', !!byLabel('Downloads'));
check('there is a New incognito tab control', !!byLabel('New incognito tab'));

/* The shell was told the settings + where downloads go. */
const settingsMsg = rawCommands().find((m) => m.startsWith('liteaura:settings:'));
check('mount pushes settings to the shell', !!settingsMsg, rawCommands().join(' | ').slice(0, 120));
if (settingsMsg) {
  const parsed = JSON.parse(settingsMsg.slice('liteaura:settings:'.length));
  check('settings carry adblock + downloads dir', parsed.adblock === true && parsed.downloadsDir === '/home/u/Downloads', JSON.stringify(parsed));
}

/* Home surface renders in the sandboxed local frame. */
const frameWrap = findAll(tile, (el) => String(el.className) === 'browser-frames')[0];
const frames = () => (frameWrap?.children || []).filter((c) => String(c.className).includes('browser-frame'));
check('viewport has a frames container', !!frameWrap);
check('one tab is open on mount', frames().length === 1, String(frames().length));
check('the home surface is sandboxed', frames()[0]?.attrs?.sandbox === 'allow-scripts');
check('the home surface lists news', String(frames()[0]?.srcdoc || '').includes('https://example.com/aurora-alert'));
check('the home surface carries its own theme root and no page title',
  /:root\{color-scheme:(dark|light);/.test(String(frames()[0]?.srcdoc || ''))
  && !String(frames()[0]?.srcdoc || '').includes('<h1'));
check('the home frame is marked as the local start page', frames()[0]?.dataset?.home === '');

/* Navigation: a URL submit reaches the server and opens a native view. */
const addressForm = findAll(tile, (el) => String(el.className).includes('browser-address'))[0];
addressForm.input.value = 'https://example.com/story';
addressForm.input.blur();
addressForm.dispatch('submit', { preventDefault() {} });
await tick(80);
check('navigating tells the server', calls.navigate.some((n) => n.input === 'https://example.com/story'));
const navOpen = lastView('open');
check('navigating opens a native view', navOpen?.op === 'open' && navOpen.url === 'https://example.com/story', JSON.stringify(navOpen));
check('a normal tab is not incognito', navOpen?.incognito === false);
check('the address bar reflects the navigation', addressForm.input.value === 'https://example.com/story');

/* The star saves the page in the active tab. */
const bookmarkPosts = [];
const starBtn = findAll(tile, (el) => String(el.className).includes('browser-bookmark'))[0];
check('there is a bookmark star', !!starBtn);
starBtn?.dispatch('click', {});
await tick(30);
check('the star asks the server to save the page', bookmarkCalls.add.some((b) => b.url === 'https://example.com/story'),
  JSON.stringify(bookmarkCalls.add));

/* The native child view is positioned and its mask contract is exercised. */
check('the native view is told its bounds', !!lastView('setBounds'), JSON.stringify(lastView('setBounds')));
check(
  'the native view starts with an empty mask',
  lastView('setMask')?.holes?.length === 0,
  JSON.stringify(lastView('setMask')),
);

/* Core chrome — the chat panel is the reported case — must punch through the
   page too. The real helper computes these; here we inject one. */
coreOccluderHoles = [{ x: 0, y: 0, w: 120, h: 120, dpr: 1 }];
for (const fn of windowListeners.resize || []) fn();
await tick(30);
check(
  'a core overlay punches a hole in the native page',
  lastView('setMask')?.holes?.some((h) => h.w === 120 && h.h === 120),
  JSON.stringify(lastView('setMask')),
);
coreOccluderHoles = [];
for (const fn of windowListeners.resize || []) fn();
await tick(30);
check(
  'clearing the core overlay clears its hole',
  lastView('setMask')?.holes?.length === 0,
  JSON.stringify(lastView('setMask')),
);

/* The shield toggles ad blocking and tells the shell. */
const shield = shieldControl;
const reloads = () => viewCommands().filter((c) => c.op === 'reload').length;
const lastFilter = () => rawCommands().filter((m) => m.startsWith('liteaura:filter:')).pop();
const shieldReloadsBefore = reloads();
shield.dispatch('click', {});
await tick(30);
check('the shield persists the choice', calls.settings.some((s) => s.adblock === false), JSON.stringify(calls.settings));
check('the shield tells the shell to disable', rawCommands().some((m) => m === 'liteaura:filter:{"enabled":false}'), rawCommands().join(' | ').slice(0, 120));
check('the shield reflects its off state', String(shield.className).includes('is-off'));
// Half the filter is a document-start script: an open page only gets the new
// state when it loads again, so the shield reloads it (this is what makes
// "off" really let ads through on the page the user is looking at).
const visibleTab = viewCommands().filter((c) => c.op === 'open' || c.op === 'navigate').pop();
check(
  'the shield reloads the page it just changed',
  reloads() === shieldReloadsBefore + 1 && lastView('reload')?.id === visibleTab?.id,
  JSON.stringify({ reload: lastView('reload'), visibleTab }),
);
shield.dispatch('click', {});
await tick(30);
check('the shield can be turned back on', rawCommands().some((m) => m === 'liteaura:filter:{"enabled":true}'));
check('turning it back on reloads again', reloads() === shieldReloadsBefore + 2, String(reloads()));

/* Core's Settings window writes the same preference: follow it live. */
serverAdblock = false; // what that window's save would have left on the server
const settingsListeners = windowListeners['settings:change'] || [];
check('the window listens for settings changes', settingsListeners.length > 0);
const pushesBefore = rawCommands().filter((m) => m.startsWith('liteaura:settings:')).length;
const reloadsBeforeSettings = reloads();
for (const fn of settingsListeners) fn({ detail: { section: 'browser' } });
await tick(60);
check(
  'a settings change re-pushes the state to the shell',
  rawCommands().filter((m) => m.startsWith('liteaura:settings:')).length > pushesBefore
    && JSON.parse(rawCommands().filter((m) => m.startsWith('liteaura:settings:')).pop().slice('liteaura:settings:'.length)).adblock === false,
  rawCommands().slice(-2).join(' | '),
);
check(
  'a settings change reloads the open page too',
  reloads() === reloadsBeforeSettings + 1,
  String(reloads()),
);

/* A tab on its home surface has no page to reload. */
byLabel('Home').dispatch('click', {});
await tick(60);
const reloadsAtHome = reloads();
shield.dispatch('click', {});
await tick(30);
check('a home tab is not reloaded by the shield', reloads() === reloadsAtHome, String(reloads()));
check('the shield still tells the shell from a home tab', lastFilter() === 'liteaura:filter:{"enabled":true}', lastFilter());

/* The window keeps the shell's block count live while it is open. */
await tick(3200);
check(
  'the window polls the shell for the live shield state',
  rawCommands().includes('liteaura:shield:query'),
  rawCommands().slice(-3).join(' | '),
);

/* Incognito: the tab is private, and navigating it asks for the OTR profile. */
const beforeIncognito = viewCommands().filter((c) => c.op === 'open').length;
byLabel('New incognito tab').dispatch('click', {});
await tick(40);
check(
  'the incognito button opens a private tab',
  !!findAll(tile, (el) => String(el.className).includes('browser-tab') && String(el.className).includes('is-incognito'))[0],
);
addressForm.input.value = 'https://private.example/';
addressForm.input.blur();
addressForm.dispatch('submit', { preventDefault() {} });
await tick(80);
const incognitoOpen = lastView('open');
check('a private navigation opens a view', viewCommands().filter((c) => c.op === 'open').length > beforeIncognito);
check('the incognito tab asks for the OTR profile', incognitoOpen?.incognito === true, JSON.stringify(incognitoOpen));
check(
  'the context menu offers incognito',
  (mod.namespace.browserContextMenu?.() || []).some((e) => e.label === 'New incognito tab'),
);

/* Passwords on their own: the load events reach login-assist.js. */
const assistTab = lastView('open')?.id;
windowStub.__liteauraViewEvent({ id: assistTab, type: 'load', phase: 'started' });
windowStub.__liteauraViewEvent({ id: assistTab, type: 'url', url: 'https://login.example/' });
windowStub.__liteauraViewEvent({ id: assistTab, type: 'load', phase: 'finished' });
await tick(10);
check('a starting load lets the form hand over its login',
  assistEvents.some((e) => e.name === 'leaving' && e.id === assistTab));
check('a finished load lets it watch, fill and offer',
  assistEvents.some((e) => e.name === 'loaded' && e.id === assistTab));
check('an address change during a load is not taken for a single-page app',
  !assistEvents.some((e) => e.name === 'address'));
windowStub.__liteauraViewEvent({ id: assistTab, type: 'url', url: 'https://login.example/home' });
await tick(10);
check('an address change after it is', assistEvents.some((e) => e.name === 'address' && e.id === assistTab));
check('the offer is one of the window popovers', !!findAll(tile, (el) => String(el.className).includes('browser-pw-offer'))[0]);
check('the assist sees the loaded origin', assistDeps?.originOf({ native: true, url: 'https://a.example/x' }) === 'https://a.example');

/* Import: the main menu opens it. */
const importItem = findAll(tile, (el) => String(el.className).includes('browser-menu-item')
  && findAll(el, (k) => k.textContent === 'Import from another browser…').length)[0];
check('the main menu offers the import', !!importItem);
importItem?.dispatch('click', {});
await tick(20);
const importEl = findAll(tile, (el) => String(el.className).includes('browser-import-panel'))[0];
check('it opens the import panel', importOpens === 1 && importEl && !importEl.classList.contains('hidden'));
importItem?.dispatch('click', {});
await tick(10);

/* Downloads: shell events feed the panel and get persisted. */
windowStub.__liteauraViewEvent({
  type: 'download',
  kind: 'completed',
  download: { id: 'd1', file: 'pexels-cat.jpg', host: 'images.pexels.com', state: 'completed', total: 2048, received: 2048 },
});
await tick(30);
check('a download event reaches the panel', !!findAll(tile, (el) => String(el.className).includes('browser-download is-completed'))[0]);
check('a download event is persisted', calls.downloadEvents.some((d) => d.id === 'd1'));

windowStub.__liteauraViewEvent({
  type: 'download',
  kind: 'progress',
  download: { id: 'd2', file: 'big.iso', host: 'example.com', state: 'downloading', total: 100, received: 50 },
});
await tick(30);
const badge = findAll(tile, (el) => String(el.className).includes('browser-downloads-badge'))[0];
check('the badge counts active downloads', badge?.textContent === '1', badge?.textContent);

const panel = findAll(tile, (el) => String(el.className).includes('browser-downloads-panel'))[0];
byLabel('Downloads').dispatch('click', {});
await tick(60);
check('the downloads button opens the panel', panel && !panel.classList.contains('hidden'));
check('the panel lists history + live downloads', panel?.children?.[1]?.children?.length >= 2, String(panel?.children?.[1]?.children?.length));

/* The open panel must be punched through the native page... */
check(
  'an open panel punches a hole in the native page',
  lastView('setMask')?.holes?.length >= 1,
  JSON.stringify(lastView('setMask')),
);
byLabel('Downloads').dispatch('click', {});
await tick(60);
/* ...and closing it must clear the hole, not leave it clipping the page. */
check(
  'closing the panel clears the hole',
  lastView('setMask')?.holes?.length === 0,
  JSON.stringify(lastView('setMask')),
);

/* The page lives in the shell's own scene: a window drag must NOT drop it (that
   was the white flash), and it must be back in place when the drag ends. */
tile.classList.add('is-dragging');
await tick(320);
check(
  'dragging keeps the page visible',
  lastView('setVisible')?.visible !== false,
  JSON.stringify(lastView('setVisible')),
);
tile.classList.remove('is-dragging');
await tick(320);

/* A *real* hide (a workspace switch) must re-send its mask on the way back:
   otherwise a stale hole from before the hide clips the page when it moves. */
const masksBeforeHide = viewCommands().filter((c) => c.op === 'setMask').length;
tile.classList.add('hidden');
// The fallback bounds tick is 1 s; observers cover the real browser, but this
// harness has no MutationObserver.
await tick(1100);
check(
  'a hidden tile hides the page',
  lastView('setVisible')?.visible === false,
  JSON.stringify(lastView('setVisible')),
);
tile.classList.remove('hidden');
await tick(1100);
check(
  'coming back from a hide re-sends the mask even when empty',
  viewCommands().filter((c) => c.op === 'setMask').length > masksBeforeHide,
);
check(
  'the page comes back after a hide',
  lastView('setVisible')?.visible === true,
  JSON.stringify(lastView('setVisible')),
);

/* Tab switcher: the count opens a list of every tab. */
const tabCount = findAll(tile, (el) => String(el.className).includes('browser-tabcount'))[0];
check('the strip shows the open-tab count', Number(tabCount?.textContent) >= 1, tabCount?.textContent);
tabCount?.dispatch('click', {});
await tick(20);
const tabsPanelEl = findAll(tile, (el) => String(el.className).includes('browser-tabs-panel'))[0];
check('the count opens the tab switcher', tabsPanelEl && !tabsPanelEl.classList.contains('hidden'));
check(
  'the switcher lists every tab',
  findAll(tabsPanelEl, (el) => String(el.className).includes('browser-tabs-row')).length === Number(tabCount?.textContent),
);
check('an open switcher keeps its input over the page', lastView('setMask')?.holes?.length >= 1);
tabCount?.dispatch('click', {});
await tick(20);

/* Passwords: the toolbar opens the manager, and its page bridge round-trips
   through the shell's runJs / page-js contract. */
byLabel('Passwords')?.dispatch('click', {});
await tick(20);
const passwordsPanelEl = findAll(tile, (el) => String(el.className).includes('browser-passwords-panel'))[0];
check('the lock button opens the password manager', passwordOpens === 1 && passwordsPanelEl
  && !passwordsPanelEl.classList.contains('hidden'));
const pagePasswordUrl = passwordDeps?.pageUrl?.() || '';
check('the manager sees the page address', /^https?:/.test(pagePasswordUrl), pagePasswordUrl);
const filling = passwordDeps.fillPage('me', 'pw');
await tick(10);
const fillCmd = lastView('runJs');
check(
  'filling runs a script bound to the page origin',
  fillCmd?.script === `FILL ${new URL(pagePasswordUrl).origin} me pw` && !!fillCmd?.token,
  JSON.stringify(fillCmd),
);
windowStub.__liteauraViewEvent({ id: fillCmd.id, type: 'page-js', token: fillCmd.token, result: 'ok' });
check('the page answer resolves the fill', (await filling) === 'ok');
check('a filled page gets the keyboard', lastView('focus')?.id === fillCmd.id);
byLabel('Passwords')?.dispatch('click', {});
await tick(20);

/* Closing a tab tells the server. */
const firstTabClose = findAll(tile, (el) => String(el.className).includes('ui-tab-close'))[0];
firstTabClose.dispatch('click', { stopPropagation() {} });
await tick(40);
check('closing a tab tells the server', calls.sessionClose.length >= 1);

/* AI-driven navigation. */
const savedListeners = windowListeners['artifact:saved'] || [];
check('the window listens for saved artifacts', savedListeners.length === 1);
if (savedListeners[0]) {
  const before = calls.navigate.length;
  savedListeners[0]({ detail: { type: 'browser_page', title: 'x', narrative: 'https://www.ilfattoquotidiano.it' } });
  await tick(60);
  check('an AI-opened page loads in the active tab', calls.navigate.length > before && calls.navigate.some((n) => n.input === 'https://www.ilfattoquotidiano.it'));
}

/* Clipboard: page copies land in the history menu, and a menu pick pastes
   into the focused native page through the shell. */
const menu = mod.namespace.browserContextMenu?.() || [];
check('the context menu offers Paste and go', menu.some((e) => e.label === 'Paste and go'));
check('the context menu can copy the page address', menu.some((e) => e.label === 'Copy page address'));

const pasteListeners = windowListeners['clipboard:paste'] || [];
check('the window listens for clipboard picks', pasteListeners.length === 1);
if (pasteListeners[0]) {
  const before = viewCommands().filter((c) => c.op === 'paste').length;
  pasteListeners[0]({ detail: { text: 'hello from the menu', focused: 'browser' } });
  await tick(20);
  const pasted = lastView('paste');
  check(
    'a clipboard pick pastes into the active native view',
    viewCommands().filter((c) => c.op === 'paste').length > before
      && pasted?.text === 'hello from the menu'
      && typeof pasted?.id === 'string',
    JSON.stringify(pasted),
  );
  const count = viewCommands().filter((c) => c.op === 'paste').length;
  pasteListeners[0]({ detail: { text: 'for the terminal', focused: 'terminal' } });
  await tick(20);
  check(
    'a pick aimed at another window is ignored',
    viewCommands().filter((c) => c.op === 'paste').length === count,
  );
}

/* Right-click inside a page: the shell forwards the request, the window opens
   core's own menu at the cursor (frame origin + position, scaled by dpr) and
   routes the verbs back as `liteaura:view` commands. */
const activeTabId = viewCommands().filter((c) => c.op === 'open').pop()?.id;
openedMenus.length = 0;
windowStub.__liteauraViewEvent({
  type: 'context-menu',
  id: activeTabId,
  menu: { x: 10, y: 20, linkUrl: '', editable: false, selection: 'hello' },
});
const opened = openedMenus[0];
check('a page right-click opens the core menu', openedMenus.length === 1);
/* The rect shim reports left=40 / top=80 with devicePixelRatio 1. */
check('the page menu sits at the cursor', opened?.x === 50 && opened?.y === 100, JSON.stringify({ x: opened?.x, y: opened?.y }));
check(
  'the page menu carries navigation + edit entries',
  opened?.entries?.some((e) => e.label === 'Back')
    && opened?.entries?.some((e) => e.label === 'Reload')
    && opened?.entries?.some((e) => e.label === 'Select all')
    && opened?.entries?.find((e) => e.label === 'Copy')?.disabled === false,
  JSON.stringify(opened?.entries?.map((e) => e.label)),
);
check(
  'the page menu ends with the window menu every app shows',
  opened?.entries?.some((e) => e.label === 'window:browser'),
  JSON.stringify(opened?.entries?.map((e) => e.label)),
);
const reloadsBefore = viewCommands().filter((c) => c.op === 'reload').length;
opened?.entries?.find((e) => e.label === 'Reload')?.onClick?.();
check(
  'a page menu action reaches the shell',
  viewCommands().filter((c) => c.op === 'reload').length > reloadsBefore,
  JSON.stringify(lastView('reload')),
);

openedMenus.length = 0;
windowStub.__liteauraViewEvent({
  type: 'context-menu',
  id: activeTabId,
  menu: { x: 1, y: 2, linkUrl: 'https://example.com/', editable: true, selection: '' },
});
const editableMenu = openedMenus[0];
check(
  'an editable page gets the edit verbs',
  editableMenu?.entries?.some((e) => e.label === 'Cut')
    && editableMenu?.entries?.some((e) => e.label === 'Paste'),
  JSON.stringify(editableMenu?.entries?.map((e) => e.label)),
);
check('a link adds Copy link address', editableMenu?.entries?.[0]?.label === 'Copy link address');
const actionsBefore = viewCommands().filter((c) => c.op === 'action').length;
editableMenu?.entries?.find((e) => e.label === 'Cut')?.onClick?.();
const action = lastView('action');
check(
  'an edit verb travels as an action command',
  viewCommands().filter((c) => c.op === 'action').length > actionsBefore
    && action?.verb === 'Cut'
    && action?.id === activeTabId,
  JSON.stringify(action),
);

/* Find in page, zoom and print (page-tools.js). */
{
  addressForm.input.value = 'https://news.example.org/a';
  addressForm.dispatch('submit', { preventDefault() {} });
  await tick(80);
  const pageCmd = viewCommands().filter((c) => c.op === 'open' || c.op === 'navigate').pop();
  const pageId = pageCmd?.id;
  windowStub.__liteauraViewEvent({ id: pageId, type: 'url', url: 'https://news.example.org/a' });
  windowStub.__liteauraViewEvent({ id: pageId, type: 'load', phase: 'finished' });
  await tick(10);
  const findBarEl = findAll(tile, (el) => String(el.className).includes('browser-findbar'))[0];
  check('the window has a find bar, hidden', !!findBarEl && String(findBarEl.className).includes('hidden'));
  const jsBefore = viewCommands().filter((c) => c.op === 'runJs').length;
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'find' });
  check('a forwarded Ctrl+F opens the find bar', !String(findBarEl.className).includes('hidden'));
  const field = findAll(findBarEl, (el) => el.tagName === 'INPUT')[0];
  field.value = 'storm';
  field.dispatch('keydown', { key: 'Enter', preventDefault() {} });
  await tick(5);
  const findCmd = viewCommands().filter((c) => c.op === 'runJs').pop();
  check('find runs window.find in the page (script fallback)',
    viewCommands().filter((c) => c.op === 'runJs').length > jsBefore
      && findCmd.id === pageId && findCmd.script.includes('window.find') && findCmd.script.includes('"storm"'),
    findCmd?.script?.slice(0, 60));
  windowStub.__liteauraViewEvent({ id: pageId, type: 'page-js', token: findCmd.token, result: '{"found":true,"count":4,"index":2}' });
  await tick(5);
  const countEl = findAll(findBarEl, (el) => String(el.className).includes('browser-find-count'))[0];
  check('the counter shows the match position', countEl?.textContent === '2 of 4', countEl?.textContent);

  windowStub.__liteauraCaps = { viewFind: true, viewZoom: true };
  field.dispatch('keydown', { key: 'Enter', shiftKey: true, preventDefault() {} });
  const nativeFind = lastView('find');
  check('with the shell capability, find is a native op', nativeFind?.text === 'storm' && nativeFind.backwards === true,
    JSON.stringify(nativeFind));
  windowStub.__liteauraViewEvent({ id: pageId, type: 'find', matches: 7, active: 7 });
  check('a native find event updates the counter', countEl?.textContent === '7 of 7', countEl?.textContent);
  field.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  check('Escape closes the find bar and clears the highlight',
    String(findBarEl.className).includes('hidden') && lastView('find')?.text === '');

  // Zoom: native op with the capability, remembered per host.
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'zoom-in' });
  await tick(5);
  check('Ctrl+= zooms the page natively', lastView('zoom')?.factor === 1.1, JSON.stringify(lastView('zoom')));
  check('the level is remembered for the site', zoomPosts.at(-1)?.host === 'news.example.org' && zoomPosts.at(-1)?.zoom === 110,
    JSON.stringify(zoomPosts.at(-1)));
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'zoom-reset' });
  check('Ctrl+0 resets to 100%', lastView('zoom')?.factor === 1 && zoomPosts.at(-1)?.zoom === 100);
  windowStub.__liteauraViewEvent({ id: pageId, type: 'url', url: 'https://remembered.example/x' });
  check('opening a remembered site applies its level', lastView('zoom')?.factor === 1.5, JSON.stringify(lastView('zoom')));

  // Script fallback zoom.
  windowStub.__liteauraCaps = {};
  windowStub.__liteauraViewEvent({ id: pageId, type: 'load', phase: 'finished' });
  const zoomJs = viewCommands().filter((c) => c.op === 'runJs').pop();
  check('without the capability, zoom is CSS zoom re-applied on load', zoomJs?.script?.includes('style.zoom="1.5"'),
    zoomJs?.script);

  // Print.
  const printsBefore = viewCommands().filter((c) => c.op === 'print').length;
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'print' });
  check('without the capability, print explains instead of failing silently',
    viewCommands().filter((c) => c.op === 'print').length === printsBefore && toasts.length > 0);
  windowStub.__liteauraCaps = { viewPrint: true };
  windowStub.__liteauraViewEvent({ id: pageId, type: 'title', title: 'Big: News?' });
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'print' });
  // Without the print service (no spool path here) Print falls back to a PDF.
  for (let i = 0; i < 50 && !lastView('print'); i += 1) await new Promise((r) => setTimeout(r, 10));
  const printCmd = lastView('print');
  check('without the print service, print asks the shell for a PDF in Downloads',
    printCmd?.id === pageId && printCmd.path === '/home/u/Downloads/Big News.pdf', JSON.stringify(printCmd));
  windowStub.__liteauraViewEvent({ id: pageId, type: 'printed', ok: true, path: '/home/u/Downloads/Big News.pdf' });
  check('a finished print is announced', toasts.at(-1)?.includes('Big News.pdf'), toasts.at(-1));

  // Keys the shell's filter forwards from a focused page.
  windowStub.__liteauraCaps = { viewFind: true, viewZoom: true, viewPrint: true };
  field.value = 'storm';
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'find-next' });
  check('a forwarded Ctrl+G opens a closed find bar', !String(findBarEl.className).includes('hidden')
    && lastView('find')?.text === 'storm');
  const findsBefore = viewCommands().filter((c) => c.op === 'find').length;
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'find-next' });
  const next = lastView('find');
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'find-previous' });
  const previous = lastView('find');
  check('Ctrl+G and Shift+Ctrl+G step the open find',
    viewCommands().filter((c) => c.op === 'find').length === findsBefore + 2
      && next?.backwards === false && previous?.backwards === true && previous?.text === 'storm',
    JSON.stringify([next, previous]));
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'find-close' });
  check('a forwarded Escape closes the find bar', String(findBarEl.className).includes('hidden')
    && lastView('find')?.text === '');
  const printsHeld = viewCommands().filter((c) => c.op === 'print').length;
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'print', repeat: true });
  check('a held Ctrl+P does not print again', viewCommands().filter((c) => c.op === 'print').length === printsHeld);
  const zoomsHeld = viewCommands().filter((c) => c.op === 'zoom').length;
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'zoom-in', repeat: true });
  check('a held Ctrl+Plus keeps zooming', viewCommands().filter((c) => c.op === 'zoom').length === zoomsHeld + 1);
  // Back to the remembered 150% the AI checks below start from.
  windowStub.__liteauraViewEvent({ id: pageId, type: 'shortcut', action: 'zoom-out' });
  documentEvents.length = 0;
  windowStub.__liteauraViewEvent({
    id: pageId, type: 'shortcut', action: 'screenshot-region', keys: 'shift+print',
    key: 'PrintScreen', code: 'PrintScreen', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false,
  });
  const replayed = documentEvents[0];
  check('another plugin\'s key is replayed as a keydown on the document',
    replayed?.type === 'keydown' && replayed.key === 'PrintScreen' && replayed.shiftKey === true && replayed.bubbles === true,
    JSON.stringify(replayed));

  // The AI's tools reach the window through agent:actions.
  windowStub.__liteauraCaps = { viewFind: true, viewZoom: true };
  for (const fn of windowListeners['agent:actions'] || []) {
    fn({ detail: [{ action: 'browser_find', result: 'ok', data: { query: 'aurora' } }] });
  }
  check('browser_find opens the find bar with the query',
    !String(findBarEl.className).includes('hidden') && field.value === 'aurora' && lastView('find')?.text === 'aurora');
  for (const fn of windowListeners['agent:actions'] || []) {
    fn({ detail: [{ action: 'browser_zoom', result: 'ok', data: { level: 'out' } }] });
  }
  check('browser_zoom steps the active site', zoomPosts.at(-1)?.host === 'remembered.example' && zoomPosts.at(-1)?.zoom === 125,
    JSON.stringify(zoomPosts.at(-1)));
  const menuLabels = findAll(tile, (el) => String(el.className).includes('browser-menu-item')).map((el) => el.children?.[1]?.textContent);
  check('the menu offers find and print', menuLabels.includes('Find in page') && menuLabels.includes('Print…'),
    JSON.stringify(menuLabels));
  windowStub.__liteauraCaps = undefined;
  findBarEl && field.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
}

/* Links clicked anywhere in the app: core activates this window and hands the
   URL over (`url:open`), and it opens as a new tab. The hand-off can arrive
   before the tile exists (module load precedes mount), so it must wait for
   mount instead of being dropped. */
check('the window registers as a core link handler', typeof linkHandlers.browser === 'function');

/* A blank start page is a tab waiting for a destination: a link or bookmark
   opened from it replaces it instead of adding a tab next to it. */
byLabel('New tab')?.dispatch('click', {});
await tick(40);
const tabsOnHome = frames().length;
const homeNavBefore = calls.navigate.length;
linkHandlers.browser('https://links.example/from-home');
await tick(60);
check('a link opened over a blank start page reuses it',
  frames().length === tabsOnHome
    && calls.navigate.length === homeNavBefore + 1
    && calls.navigate.at(-1).input === 'https://links.example/from-home',
  `${frames().length} vs ${tabsOnHome}`);

/* The address bar's suggestion list navigates the active tab. */
const pickNavBefore = calls.navigate.length;
suggestDeps?.onPick('https://picked.example/');
await tick(60);
check('a picked suggestion navigates', calls.navigate.length === pickNavBefore + 1
  && calls.navigate.at(-1).input === 'https://picked.example/', JSON.stringify(calls.navigate.at(-1)));
check('the suggestion list is one of the masked popovers', !!suggestDeps && typeof suggestDeps.onChange === 'function');
const linksBefore = calls.navigate.length;
linkHandlers.browser('https://links.example/story');
await tick(60);
check(
  'a link from core opens in a new tab',
  calls.navigate.length > linksBefore
    && calls.navigate.some((n) => n.input === 'https://links.example/story'),
  JSON.stringify(calls.navigate.slice(-2)),
);

mod.namespace.unmountBrowserTile?.();
check('unmount is safe', true);

/* Closed with its X and reopened: core does not call wireEvents again, so
   the window must re-wire itself — the home shelf's clicks still land. */
mod.namespace.unmountBrowserTile();
check('closing drops the shelf listener', !(windowListeners.message || []).length);
mod.namespace.mountBrowserTile();
await tick(30);
check('reopening wires the shelf listener again', (windowListeners.message || []).length === 1,
  String((windowListeners.message || []).length));
mod.namespace.unmountBrowserTile();

/* No tile: the URL waits for mount. */
const lateBefore = calls.navigate.length;
linkHandlers.browser('https://links.example/late');
await tick(20);
check('a pre-mount link is held, not dropped', calls.navigate.length === lateBefore);
mod.namespace.mountBrowserTile();
await tick(60);
check(
  'a pre-mount link opens once the window mounts',
  calls.navigate.length > lateBefore
    && calls.navigate.some((n) => n.input === 'https://links.example/late'),
  JSON.stringify(calls.navigate.slice(-2)),
);
mod.namespace.unmountBrowserTile?.();

/* The Bookmarks widget's search: `{ query }` before the window mounts, and
   while it is open. */
const queryBefore = calls.navigate.length;
windowStub.__pendingPluginFocus = { name: 'browser', query: '  rust widgets ', ts: Date.now() };
mod.namespace.mountBrowserTile();
await tick(60);
check(
  'a pending widget search opens once the window mounts',
  calls.navigate.slice(queryBefore).some((n) => n.input === 'rust widgets'),
  JSON.stringify(calls.navigate.slice(-2)),
);
const liveBefore = calls.navigate.length;
for (const fn of windowListeners['plugin:focus'] || []) fn({ detail: { name: 'browser', query: 'weather rome' } });
await tick(60);
check('a widget search while open navigates', calls.navigate.slice(liveBefore).some((n) => n.input === 'weather rome'),
  JSON.stringify(calls.navigate.slice(-2)));
const emptyBefore = calls.navigate.length;
for (const fn of windowListeners['plugin:focus'] || []) fn({ detail: { name: 'browser', query: '   ' } });
await tick(30);
check('an empty widget search is ignored', calls.navigate.length === emptyBefore);
mod.namespace.unmountBrowserTile?.();

if (failures.length) {
  console.error(`\n${failures.length} failure(s):`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
console.log('\nall browser window smoke checks passed');
