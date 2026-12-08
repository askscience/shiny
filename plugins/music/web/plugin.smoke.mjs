/**
 * Music-window smoke test.
 *
 * There is no headless browser here, so this runs the real window
 * (`plugins/music/web/plugin.js`) against a small DOM shim with stubbed core
 * imports and a fake plugin API: mount it, then drive it the way the
 * assistant and the user do. It checks the seams a Rust test cannot reach:
 * the agent actions become playback (`music_play`, `music_queue`,
 * `music_control`, `music_stop`, `music_radio_play`), an action delivered
 * twice plays once, old Radio cards still play once Radio is gone, the
 * Radio window's last station is carried over once, a file opened from
 * Files plays now with the queue after it, and the window reports what plays.
 * Radio and Discover open straight onto their cards (no rail to go through),
 * chips refresh the grid in place, scrolling loads the next page, a detail
 * page has one Back on a phone and Back brings the same grid back.
 * Discover: the source switch shows Jamendo only with a saved key, results
 * become rows through the resolve route and play from the source's URL in
 * the same queue, an Archive item opens with its licence line, and the
 * settings page keeps the Jamendo client ID masked.
 *
 * Run:  node --experimental-vm-modules plugins/music/web/plugin.smoke.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'plugin.js'), 'utf8');

/* ── DOM shim ─────────────────────────────────────────────────── */

function matchesSimple(el, part) {
  const tag = part.match(/^[a-zA-Z]+/);
  if (tag && el.tagName !== tag[0].toUpperCase()) return false;
  const own = String(el.className || '').split(/\s+/);
  for (const cls of part.matchAll(/\.([\w-]+)/g)) if (!own.includes(cls[1])) return false;
  for (const attr of part.matchAll(/\[([\w-]+)\]/g)) if (el.attrs[attr[1]] === undefined) return false;
  return true;
}
const matches = (el, sel) => String(sel).split(',').some((p) => matchesSimple(el, p.trim()));
function descendants(el, out = []) {
  for (const kid of el.children || []) { out.push(kid); descendants(kid, out); }
  return out;
}

function makeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    attrs: {},
    style: { setProperty() {}, removeProperty() {} },
    className: '',
    hidden: false,
    disabled: false,
    title: '',
    value: '',
    tabIndex: 0,
    scrollTop: 0,
    scrollWidth: 100,
    clientWidth: 100,
    paused: true,
    muted: false,
    volume: 1,
    currentTime: 0,
    duration: NaN,
    _listeners: {},
    _parent: null,
    append(...kids) { for (const k of kids) { if (k) { k._parent = el; el.children.push(k); } } },
    appendChild(k) { k._parent = el; el.children.push(k); return k; },
    remove() { if (el._parent) el._parent.children = el._parent.children.filter((c) => c !== el); el._parent = null; },
    setAttribute(n, v) { el.attrs[n] = String(v); },
    getAttribute(n) { return el.attrs[n] ?? null; },
    removeAttribute(n) { delete el.attrs[n]; },
    querySelector(s) { return descendants(el).find((n) => matches(n, s)) || null; },
    querySelectorAll(s) { return descendants(el).filter((n) => matches(n, s)); },
    matches(s) { return matches(el, s); },
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }; },
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { el._listeners[type] = (el._listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type, extra = {}) {
      const ev = { type, target: el, currentTarget: el, preventDefault() {}, stopPropagation() {}, ...extra };
      for (const fn of [...(el._listeners[type] || [])]) fn(ev);
    },
    focus() {},
    load() {},
    play() { el.paused = false; el.dispatch('play'); return Promise.resolve(); },
    pause() { if (!el.paused) { el.paused = true; el.dispatch('pause'); } },
  };
  let text = '';
  Object.defineProperty(el, 'textContent', {
    get() { return text; },
    set(v) { text = String(v ?? ''); el.children = []; },
  });
  Object.defineProperty(el, 'isConnected', { get: () => true });
  Object.defineProperty(el, 'firstChild', { get: () => el.children[0] || null });
  el.classList = {
    _r: () => String(el.className || '').split(/\s+/).filter(Boolean),
    add(...c) { el.className = [...new Set([...this._r(), ...c])].join(' '); },
    remove(...c) { el.className = this._r().filter((x) => !c.includes(x)).join(' '); },
    toggle(c, on) { const want = on === undefined ? !this.contains(c) : !!on; if (want) this.add(c); else this.remove(c); return want; },
    contains(c) { return this._r().includes(c); },
  };
  el.dataset = new Proxy({}, {
    set(_t, k, v) { el.attrs[`data-${String(k).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`] = String(v); return true; },
    get(_t, k) { return el.attrs[`data-${String(k).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`]; },
  });
  return el;
}

const head = makeElement('head');
const documentStub = {
  head,
  body: makeElement('body'),
  hidden: false,
  documentElement: makeElement('html'),
  createElement: makeElement,
  getElementById: (id) => head.children.find((c) => c.id === id) || null,
};

const storage = new Map();
const localStorageStub = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => { storage.set(k, String(v)); },
  removeItem: (k) => { storage.delete(k); },
};

const windowListeners = {};
const dispatched = [];
const windowStub = {
  addEventListener: (type, fn) => { (windowListeners[type] ||= []).push(fn); },
  removeEventListener: (type, fn) => { windowListeners[type] = (windowListeners[type] || []).filter((f) => f !== fn); },
  dispatchEvent: (ev) => { dispatched.push(ev); for (const fn of [...(windowListeners[ev.type] || [])]) fn(ev); },
  setTimeout: (fn) => { queueMicrotask(fn); return 1; },
  clearTimeout: () => {},
  setInterval: () => 1,
  clearInterval: () => {},
};
const fire = (type, detail) => windowStub.dispatchEvent({ type, detail });

class CustomEventStub { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

/* ── Fake plugin API ──────────────────────────────────────────── */

const TRACKS = ['a', 'b', 'c', 'd'].map((id, i) => ({
  id, title: `Song ${id.toUpperCase()}`, artist: 'Miles', album: 'Blue', album_artist: 'Miles',
  track_no: i + 1, duration_ms: 200000, stream_url: `/api/music/stream/${id}`, cover_url: null, favorite: false,
}));
const calls = { fetches: [], posts: [], toasts: [], menus: [], links: [] };
const DISCOVER_TRACKS = ['x1', 'x2'].map((n, i) => ({
  id: `audius:t:${n}`, source: 'audius', source_id: n, title: `Free ${n}`, artist: 'Indie', album: '', duration_s: 180 + i,
  artwork: `https://cdn.example/${n}.jpg`, license: '', license_url: '', page_url: `https://audius.co/indie/${n}`,
  stream_url: `https://api.audius.co/v1/tracks/${n}/stream?app_name=LiteAura`, downloadable: false, favorite: false,
}));
const ARCHIVE_TRACKS = [{
  id: 'archive:t:gd77/d1t01.mp3', source: 'archive', source_id: 'gd77/d1t01.mp3', title: 'Minglewood Blues', artist: 'Grateful Dead',
  album: 'Live at Barton Hall', duration_s: 381, artwork: 'https://archive.org/services/img/gd77', license: 'CC BY-NC-SA 3.0',
  license_url: 'http://creativecommons.org/licenses/by-nc-sa/3.0/', page_url: 'https://archive.org/details/gd77',
  stream_url: 'https://archive.org/download/gd77/d1t01.mp3', downloadable: true, favorite: false,
}];
let jamendoKey = '';

const apiFetch = async (url, opts = {}) => {
  const method = opts.method || 'GET';
  if (method !== 'GET') {
    calls.posts.push({ url, method, body: opts.body ? JSON.parse(opts.body) : null });
    if (url === '/api/music/discover/resolve') {
      const ids = JSON.parse(opts.body).ids || [];
      const rows = ids.flatMap((id) => (id.startsWith('archive:i:') ? ARCHIVE_TRACKS : DISCOVER_TRACKS.filter((t) => t.id === id)))
        .map((t) => ({ ...t, id: `row-${t.id}`, discover_id: t.id, cover_url: t.artwork, duration_ms: t.duration_s * 1000 }));
      return { success: true, data: { tracks: rows, count: rows.length } };
    }
    if (url === '/api/music/discover/settings') {
      jamendoKey = JSON.parse(opts.body).jamendo_client_id || '';
      return { success: true, data: { jamendo: { configured: !!jamendoKey, masked: jamendoKey ? '••••••04' : null } } };
    }
    if (url === '/api/music/open') {
      const paths = JSON.parse(opts.body).paths || [];
      if (paths.includes('Downloads/broken.mp3')) throw new Error('not found');
      return { success: true, data: { tracks: paths.map((p, i) => ({ ...TRACKS[0], id: `file${i}`, title: p, stream_url: `/api/music/stream/file${i}` })) } };
    }
    return { success: true, data: { ok: true } };
  }
  calls.fetches.push(url);
  const u = new URL(url, 'http://x');
  if (u.pathname === '/api/music/library') {
    return { data: { summary: { tracks: 4, albums: 1, artists: 1, duration_ms: 800000 }, scan: { running: false } } };
  }
  if (u.pathname === '/api/music/albums') return { data: { albums: [{ name: 'Blue', artist: 'Miles', tracks: 4 }] } };
  if (u.pathname === '/api/music/tracks') {
    const ids = (u.searchParams.get('ids') || '').split(',').filter(Boolean);
    return { data: { tracks: ids.length ? TRACKS.filter((t) => ids.includes(t.id)) : TRACKS } };
  }
  if (u.pathname === '/api/music/radio/search') {
    // A full first page (so "load more" has something to ask for), a short second one.
    const offset = Number(u.searchParams.get('offset') || 0);
    const n = offset ? 5 : Number(u.searchParams.get('limit') || 24);
    return { data: { stations: Array.from({ length: n }, (_, i) => ({
      stationuuid: `s${offset + i + 1}`, name: offset + i ? `Station ${offset + i + 1}` : 'Jazz FM', url_resolved: `https://jazz.example/stream${offset + i ? offset + i + 1 : ''}`,
      favicon: '', country: 'Italy', countrycode: 'IT', tags: 'jazz',
    })) } };
  }
  if (u.pathname === '/api/music/radio/nowplaying') return { data: { title: null } };
  if (u.pathname === '/api/music/discover/sources') {
    const sources = [{ id: 'audius', name: 'Audius' }, { id: 'archive', name: 'Internet Archive' }];
    if (jamendoKey) sources.push({ id: 'jamendo', name: 'Jamendo' });
    return { data: { sources } };
  }
  if (u.pathname === '/api/music/discover/browse') {
    if (u.searchParams.get('source') === 'archive') {
      return { data: { source: 'archive', tracks: [], collections: [{ id: 'archive:i:gd77', source: 'archive', title: 'Live at Barton Hall', artist: 'Grateful Dead', year: '1977', artwork: 'https://archive.org/services/img/gd77' }] } };
    }
    return { data: { source: 'audius', tracks: DISCOVER_TRACKS, collections: [] } };
  }
  if (u.pathname === '/api/music/discover/collection') {
    return { data: {
      collection: { id: 'archive:i:gd77', source: 'archive', title: 'Live at Barton Hall', artist: 'Grateful Dead', license: 'CC BY-NC-SA 3.0', license_url: 'http://creativecommons.org/licenses/by-nc-sa/3.0/' },
      tracks: ARCHIVE_TRACKS,
    } };
  }
  if (u.pathname === '/api/music/discover/settings') {
    return { data: { jamendo: { configured: !!jamendoKey, masked: jamendoKey ? '••••••04' : null, developer_url: 'https://devportal.jamendo.com/' } } };
  }
  if (u.pathname === '/api/music/library/folders') return { data: { folders: [], custom: false, online_lookup: true } };
  return { data: {} };
};

/* ── Core stubs ───────────────────────────────────────────────── */

const iconEl = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; return el; };
const iconButton = ({ icon, label, onClick, className } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--icon ${className || ''}`;
  if (icon) el.appendChild(iconEl(icon));
  if (label) { el.title = label; el.setAttribute('aria-label', label); }
  if (onClick) el.addEventListener('click', onClick);
  return el;
};
const stubs = {
  icon: (name) => iconEl(name),
  iconButton,
  toolButton: (icon, label, onClick, o = {}) => iconButton({ icon, label, onClick, className: `ui-tool ${o.className || ''}` }),
  mediaCard: ({ title, onClick, className } = {}) => {
    const el = makeElement('div');
    el.className = `ui-media-card ${className || ''}`;
    el.textContent = title;
    el.addEventListener('click', onClick);
    return el;
  },
  searchBar: () => {
    const wrap = makeElement('div');
    wrap.className = 'ui-search';
    wrap.input = makeElement('input');
    wrap.appendChild(wrap.input);
    return wrap;
  },
  segmented: ({ options, value, onChange }) => {
    const el = makeElement('div');
    el.className = 'ui-segmented';
    let v = value;
    el.options = options;
    el.setValue = (next, { silent } = {}) => { const ch = next !== v; v = next; if (ch && !silent) onChange?.(next); };
    Object.defineProperty(el, 'value', { get: () => v });
    return el;
  },
  slider: ({ value, onInput } = {}) => {
    const el = makeElement('input');
    el.className = 'ui-slider';
    el.value = String(value ?? 0);
    if (onInput) el.addEventListener('input', () => onInput(Number(el.value)));
    return el;
  },
  // A phone: the stack is stacked; each window shape gets a new one.
  paneStack: (root, opts) => {
    const st = { opts, open: [], destroyed: false, show(id) { if (id !== opts.panes[0].id && !this.open.includes(id)) this.open.push(id); }, back() { return !!this.open.pop(); }, isStacked: () => true, isOpen(id) { return this.open.includes(id); }, destroy() { this.destroyed = true; } };
    paneStacks.push(st);
    return st;
  },
  sheet: (o) => overlayStub('sheet', o),
  modal: (o) => overlayStub('modal', o),
  pushBack: (fn) => { backHandlers.push(fn); return () => { const i = backHandlers.indexOf(fn); if (i !== -1) backHandlers.splice(i, 1); }; },
  emptyState: ({ title } = {}) => { const el = makeElement('div'); el.className = 'ui-empty'; el.textContent = title || ''; return el; },
  spinner: () => { const el = makeElement('div'); el.className = 'ui-spinner'; return el; },
  toast: (msg, opts) => { calls.toasts.push({ msg, opts }); },
  notify: () => {},
  setTileGlowFromUrl: async () => {},
  listReveal: async () => {},
  decodeText: (el, text) => { el.textContent = text; },
  toggleRow: () => { const el = makeElement('div'); el.className = 'ui-toggle-row'; return el; },
  input: ({ placeholder, type } = {}) => { const el = makeElement('input'); el.placeholder = placeholder || ''; el.type = type || 'text'; return el; },
  chip: ({ label, active, onClick } = {}) => {
    const el = makeElement('button');
    el.className = `ui-chip${active ? ' is-active' : ''}`;
    el.textContent = label;
    if (onClick) el.addEventListener('click', onClick);
    return el;
  },
  heroBanner: ({ items = [], className } = {}) => {
    const el = makeElement('section');
    el.className = `ui-hero ${className || ''}`;
    el.items = items;
    return el;
  },
  shelf: ({ title, items = [], size } = {}) => {
    const el = makeElement('section');
    el.className = `ui-shelf ui-shelf--${size || 'wide'}`;
    el.title = title;
    el.append(...items);
    return el;
  },
  shelfCard: ({ title, onClick } = {}) => {
    const el = makeElement('div');
    el.className = 'ui-shelf-card';
    el.textContent = title;
    if (onClick) el.addEventListener('click', onClick);
    return el;
  },
  getLocale: () => 'it',
  openUrl: async (url) => { calls.links.push(url); return true; },
  confirmDialog: async () => true,
  promptDialog: async () => 'Mix',
  apiFetch,
  t: (key, params, fallback) => (fallback ?? key),
  tp: (key, n, params, fallback) => (fallback ?? key),
  openContextMenu: (entries) => { calls.menus.push(entries); },
  isPluginActive: (name) => radioActive && name === 'radio',
  onOpenFromFiles: (plugin, handler) => { fileOpeners[plugin] = handler; },
};
const fileOpeners = {};
const overlays = [];
function overlayStub(kind, o) {
  const el = makeElement('div');
  const api = { kind, el, body: o.body, opened: false, open() { this.opened = true; overlays.push(this); }, close() { this.opened = false; }, destroy() { this.opened = false; } };
  return api;
}
/** The chip with `value` in the filter sheet the strip's filter chip opens. */
async function pickInSheet(strip, attr, value) {
  strip.querySelectorAll('.ui-chip').find((c) => c.dataset.filter === 'more').dispatch('click');
  await settle();
  const sheet = overlays[overlays.length - 1];
  const c = sheet?.opened ? sheet.body.querySelectorAll('.ui-chip').find((x) => x.dataset[attr] === value) : null;
  c?.dispatch('click');
  await settle();
  return { sheet, chip: c };
}
const paneStacks = [];
const backHandlers = [];
let radioActive = false;

const moduleSource = source.replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '');
const context = vm.createContext({
  console,
  document: documentStub,
  window: windowStub,
  localStorage: localStorageStub,
  navigator: {},
  Audio: function Audio() { return makeElement('audio'); },
  CustomEvent: CustomEventStub,
  requestAnimationFrame: () => 1,
  cancelAnimationFrame: () => {},
  queueMicrotask,
  JSON, String, Number, Array, Object, Math, RegExp, parseInt, parseFloat, Error, Promise, Set, Map, WeakSet, Date, URL,
  encodeURIComponent,
  ...stubs,
});

let failures = 0;
function check(name, ok, extra = '') {
  if (ok) console.log(`ok   ${name}`);
  else { failures += 1; console.log(`FAIL ${name} ${extra}`); }
}
const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };

/* ── The Radio window's last station, before the module loads ─── */
storage.set('radio.now_playing', JSON.stringify({ name: 'Old FM', streamUrl: 'https://old.example/stream', stationuuid: 'old' }));

const mod = new vm.SourceTextModule(moduleSource, { context });
await mod.link(() => { throw new Error('unexpected import'); });
await mod.evaluate();
const api = mod.namespace;
const surface = api.default;

check('module exports the window surface', surface.name === 'music' && typeof surface.mount === 'function');

surface.wireEvents();
const tile = surface.mount();
await settle();

check('the window is a music tile', tile.className.includes('music-tile'));
check('the window bar is marked for the shell', !!tile.querySelector('[data-window-bar]'));
check('the stylesheet is loaded from the plugin', head.children.some((c) => String(c.href).includes('/plugins/music/plugin.css')));
check('the library status is read', calls.fetches.includes('/api/music/library'));

/* ── The window opens on the home (the showcase) ─────────────── */
check('the window opens on the home', tile.className.includes('music-tile--home'));
const homeEl = tile.querySelector('.music-home');
check('the home has topic chips', (homeEl?.querySelectorAll('.ui-chip') || []).length >= 5);
const heroEl = homeEl?.querySelector('.ui-hero');
check('the banner shows the top trending tracks', heroEl?.items?.length >= 1 && heroEl.items[0].title === DISCOVER_TRACKS[0].title, heroEl?.items?.[0]?.title);
const shelvesEl = homeEl?.querySelectorAll('.ui-shelf') || [];
check('the home has shelves (stations among them)', shelvesEl.length >= 2 && shelvesEl.some((x) => x.className.includes('ui-shelf--round')), String(shelvesEl.length));
check('a restored station keeps the player pill on screen', !tile.className.includes('music-tile--idle'));
tile.querySelector('.music-sections').setValue('library');
await settle();
check('a player bar is drawn', !!tile.querySelector('.music-player'));

const station = JSON.parse(storage.get('music.station') || 'null');
check('the Radio station is carried over once', station?.streamUrl === 'https://old.example/stream');
check('the old Radio key is dropped once Radio is gone', !storage.has('radio.now_playing'));
check('the carried station waits in the player', api._playerState().kind === 'station');

/* ── music_play ───────────────────────────────────────────────── */
const play = { action: 'music_play', result: 'ok', data: { track_ids: ['a', 'b', 'c'], start: 0, shuffle: false } };
fire('agent:actions', [play]);
await settle();
let st = api._playerState();
check('music_play fills the queue in order', st.queue.join(',') === 'a,b,c', st.queue.join(','));
check('music_play starts the first track', st.kind === 'track' && st.index === 0 && st.playing);
check('the window reports what plays', calls.posts.some((p) => p.url === '/api/music/state' && p.body.track_id === 'a'));
check('the report also goes out as an event', dispatched.some((e) => e.type === 'music:nowplaying' && e.detail.kind === 'track'));

/* ── The desktop widget's side ────────────────────────────────── */
let snap = windowStub.__musicPlayer;
check('the widget gets a live snapshot', snap?.live === true && snap.kind === 'track' && snap.track_id === 'a' && snap.playing === true);
check('the snapshot lists the next tracks', (snap?.upcoming || []).map((x) => x.id).join(',') === 'b,c');
check('the snapshot also goes out as an event', dispatched.some((e) => e.type === 'music:player' && e.detail.live));
fire('music:command', { command: 'next' });
await settle();
check('the widget skips to the next track', api._playerState().index === 1);
fire('music:command', { command: 'previous' });
await settle();
check('the widget goes back a track', api._playerState().index === 0);
fire('music:command', { command: 'favorite' });
await settle();
check('the widget marks the track a favourite', calls.posts.some((p) => p.url === '/api/music/favorites' && p.body.on === true && p.body.track_ids[0] === 'a')
  && windowStub.__musicPlayer.favorite === true);
fire('music:command', { command: 'toggle' });
await settle();
check('the widget pauses', api._playerState().playing === false);
fire('music:command', { command: 'toggle' });
await settle();
check('the widget plays again', api._playerState().playing === true);

fire('agent:actions', [play]);
await settle();
check('the same action delivered twice plays once', api._playerState().queue.length === 3);

/* ── music_control ────────────────────────────────────────────── */
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'next' } }]);
await settle();
check('next moves on', api._playerState().index === 1);
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'volume', value: 30 } }]);
await settle();
check('volume is set from 0 to 100', Math.abs(api._playerState().volume - 0.3) < 1e-9);
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'volume', value: '+10' } }]);
await settle();
check('relative volume adds', Math.abs(api._playerState().volume - 0.4) < 1e-9);
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'repeat', value: 'one' } }]);
await settle();
check('repeat takes one', api._playerState().repeat === 'one');
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'pause' } }]);
await settle();
check('pause pauses', api._playerState().playing === false);
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'resume' } }]);
await settle();
check('resume plays again', api._playerState().playing === true);
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'repeat', value: 'off' } }]);

/* ── music_queue ──────────────────────────────────────────────── */
fire('agent:actions', [{ action: 'music_queue', result: 'ok', data: { track_ids: ['d'], position: 'next' } }]);
await settle();
st = api._playerState();
check('music_queue next goes after the current track', st.queue.join(',') === 'a,b,d,c', st.queue.join(','));

/* ── Played counts ────────────────────────────────────────────── */
check('a play is not counted before 30 seconds', !calls.posts.some((p) => p.url === '/api/music/played'));

/* ── Radio ────────────────────────────────────────────────────── */
fire('agent:actions', [{
  action: 'music_radio_play', result: 'ok',
  data: { station: 'Jazz FM', stationuuid: 's1', stream_url: 'https://jazz.example/stream', favicon: '' },
}]);
await settle();
st = api._playerState();
check('music_radio_play tunes in', st.kind === 'station' && st.station?.streamUrl === 'https://jazz.example/stream');
check('a played station joins the recent list', calls.posts.some((p) => p.url === '/api/music/radio/played' && p.body.stationuuid === 's1'));

fire('agent:actions', [{ action: 'music_stop', result: 'ok', data: { stopped: true } }]);
await settle();
st = api._playerState();
check('music_stop stops the station', !st.playing && st.station === null);
check('the queue survives a stopped station', st.kind === 'track' && st.queue.length === 4);

/* ── Old Radio cards ──────────────────────────────────────────── */
radioActive = true;
fire('artifact:action', { action: { tool: 'radio_play', params: { stream_url: 'https://legacy.example/s', name: 'Legacy' } }, artifact: { title: 'Legacy' } });
await settle();
check('an old Radio card is left to Radio while it is installed', api._playerState().station === null);
radioActive = false;
fire('artifact:action', { action: { tool: 'radio_play', params: { stream_url: 'https://legacy.example/s', name: 'Legacy' } }, artifact: { title: 'Legacy' } });
await settle();
check('an old Radio card plays here once Radio is gone', api._playerState().station?.streamUrl === 'https://legacy.example/s');
fire('artifact:action', { action: { tool: 'radio_stop', params: {} }, artifact: {} });
await settle();
check('an old Radio stop card stops', api._playerState().station === null);

/* ── A music card replays its tracks ──────────────────────────── */
fire('artifact:action', { action: { tool: 'music_play', params: { track_ids: ['c', 'a'], shuffle: false } }, artifact: {} });
await settle();
check('a music card plays its tracks', api._playerState().queue.join(',') === 'c,a');

/* ── A file from the Files app plays now, the queue goes on after ─ */
check('the window registers as the opener for audio files', typeof fileOpeners.music === 'function');
await fileOpeners.music({ plugin: 'music', path: 'Downloads/song.mp3', name: 'song.mp3' });
await settle();
st = api._playerState();
const openCall = calls.posts.find((p) => p.url === '/api/music/open');
check('the file goes to the open route', openCall?.body?.paths?.[0] === 'Downloads/song.mp3');
check('the file plays right after the current track', st.queue.join(',') === 'c,file0,a' && st.index === 1 && st.playing, `${st.queue.join(',')} @${st.index}`);
check('the file asks the shell to bring the window forward', dispatched.some((e) => e.type === 'plugin:focus' && e.detail?.name === 'music'));
const toastsBefore = calls.toasts.length;
await fileOpeners.music({ plugin: 'music', path: 'Downloads/broken.mp3', name: 'broken.mp3' });
await settle();
check('a file that cannot be opened says so and keeps the queue', calls.toasts.length === toastsBefore + 1 && api._playerState().queue.join(',') === 'c,file0,a');

/* ── Radio opens straight onto a grid of stations ─────────────── */
const seg = tile.querySelector('.music-sections');
const libraryStack = paneStacks[paneStacks.length - 1];
check('the library keeps its rail, with one Back (the stack adds none to the content)', libraryStack.opts.panes.map((x) => x.id).join(',') === 'nav,content' && libraryStack.opts.panes[1].back === false);
seg.setValue('radio');
await settle();
const radioStack = paneStacks[paneStacks.length - 1];
check('Radio has no rail: the content is the whole stack', radioStack.opts.panes.map((x) => x.id).join(',') === 'content' && libraryStack.destroyed);
const radioSearch = calls.fetches.filter((u) => u.startsWith('/api/music/radio/search')).pop() || '';
check('opening Radio lists popular stations of the desktop country', radioSearch.includes('country=IT') && !radioSearch.includes('offset'), radioSearch);
let cards = tile.querySelectorAll('.music-card');
check('station cards show with no extra click', cards.length === 36, String(cards.length));
const filters = tile.querySelector('.music-filters');
const strips = filters?.querySelectorAll('.music-chips') || [];
check('one short chip strip above the grid', !filters.hidden && strips.length === 1 && strips[0].className.includes('music-chips--scroll') && filters.querySelectorAll('.ui-chip').length <= 6,
  `${strips.length} rows, ${filters.querySelectorAll('.ui-chip').length} chips`);
check('every card has its menu button', cards.every((c) => !!c.querySelector('.music-card-more')));
cards[0].dispatch('click');
await settle();
check('a tap on a station card plays it', api._playerState().station?.stationuuid === 's1');
cards[1].querySelector('.music-card-more').dispatch('click');
await settle();
const smenu = calls.menus.pop() || [];
check('the card menu offers play and favourite', smenu.some((e) => e.label === 'Play') && smenu.some((e) => e.label === 'Favourite'));

// Scrolling near the end asks for the next page.
const scroller = tile.querySelector('.music-scroll');
Object.assign(scroller, { scrollHeight: 2000, clientHeight: 600, scrollTop: 1000 });
scroller.dispatch('scroll');
await settle();
check('scrolling near the end loads more stations', calls.fetches.some((u) => u.startsWith('/api/music/radio/search') && u.includes('offset=36')));
check('the next page joins the same grid', tile.querySelectorAll('.music-card').length === 41, String(tile.querySelectorAll('.music-card').length));

// A genre chip refreshes the grid in place: same filter bar, no page to enter.
const shownBefore = radioStack.open.length;
documentStub.documentElement.dataset.phone = '1';
const picked = await pickInSheet(filters, 'value', 'jazz');
check('genres wait behind the filter chip, in a sheet on a phone', !!picked.chip && picked.sheet.kind === 'sheet' && !picked.sheet.opened);
const tagged = calls.fetches.filter((u) => u.startsWith('/api/music/radio/search')).pop() || '';
check('a genre chip refreshes the grid in place', tagged.includes('tag=jazz') && tagged.includes('country=IT') && tile.querySelector('.music-filters') === filters && radioStack.open.length === shownBefore, tagged);
check('the picked genre shows as one removable chip in the strip', filters.querySelectorAll('.ui-chip').some((c) => c.dataset.picked === 'jazz'));
check('the radio filter is remembered', JSON.parse(storage.get('music.radio') || '{}').tag === 'jazz');
filters.querySelectorAll('.ui-chip').find((c) => c.dataset.filter === 'popular').dispatch('click');
await settle();

/* ── Discover ─────────────────────────────────────────────────── */
seg.setValue('discover');
await settle();
check('the Discover section asks which sources this user has', calls.fetches.includes('/api/music/discover/sources'));
const browse = calls.fetches.find((u) => u.startsWith('/api/music/discover/browse'));
check('Discover browses Audius trending in the desktop language', !!browse && browse.includes('source=audius') && browse.includes('lang=it'), browse);
const sourceChip = () => tile.querySelector('.music-filters').querySelectorAll('.ui-chip').find((c) => c.dataset.filter === 'source');
const sourceMenu = async () => { sourceChip().dispatch('click'); await settle(); return calls.menus.pop() || []; };
check('without a Jamendo key only Audius and the Archive are offered', (await sourceMenu()).map((e) => e.label).join(',') === 'Audius,Internet Archive');
let drows = tile.querySelectorAll('.music-card').filter((c) => c.dataset.discoverId);
check('opening Discover shows track cards with no extra click', drows.length === 2);
check('the source is one chip in the strip', !!sourceChip() && tile.querySelector('.music-filters').querySelectorAll('.music-chips').length === 1);
drows[1].dispatch('click');
await settle();
const resolveCall = calls.posts.filter((p) => p.url === '/api/music/discover/resolve').pop();
check('playing a result stores the list through the resolve route', resolveCall?.body?.ids?.join(',') === 'audius:t:x1,audius:t:x2');
st = api._playerState();
check('the clicked result plays in the shared queue', st.queue.join(',') === 'row-audius:t:x1,row-audius:t:x2' && st.index === 1 && st.playing, `${st.queue.join(',')} @${st.index}`);
const dAudio = (() => { let a = null; for (const ev of dispatched) if (ev.type === 'music:nowplaying') a = ev.detail; return a; })();
check('a streamed track reports like a file', dAudio?.kind === 'track' && dAudio?.track_id === 'row-audius:t:x2');
fire('agent:actions', [{ action: 'music_control', result: 'ok', data: { command: 'previous' } }]);
await settle();
check('previous works for streams too', api._playerState().index === 0);

// Genre chips refresh the grid in place.
const dFilters = tile.querySelector('.music-filters');
const browsesBefore = calls.fetches.filter((u) => u.startsWith('/api/music/discover/browse')).length;
await pickInSheet(dFilters.querySelector('.music-chips'), 'value', 'jazz');
const jazz = calls.fetches.filter((u) => u.startsWith('/api/music/discover/browse')).pop() || '';
check('a genre chip refreshes the Discover grid in place', jazz.includes('genre=jazz') && jazz.includes('source=audius') && tile.querySelector('.music-filters') === dFilters
  && calls.fetches.filter((u) => u.startsWith('/api/music/discover/browse')).length === browsesBefore + 1, jazz);
dFilters.querySelectorAll('.ui-chip').find((c) => c.dataset.picked === 'jazz').dispatch('click');
await settle();
check('the removable genre chip clears it', !(calls.fetches.filter((u) => u.startsWith('/api/music/discover/browse')).pop() || '').includes('genre='));

// The Archive: items open with their tracks and the licence.
(await sourceMenu()).find((e) => e.label === 'Internet Archive').onClick();
await settle();
check('the Archive lists live concerts by default', calls.fetches.some((u) => u.includes('source=archive') && u.includes('collection=live')));
check('the last source is remembered', JSON.parse(storage.get('music.discover') || '{}').source === 'archive');
const cells = tile.querySelectorAll('.music-card');
check('Archive items are drawn as cards', cells.length === 1 && cells[0].dataset.collectionId === 'archive:i:gd77');
const archiveBrowses = calls.fetches.filter((u) => u.startsWith('/api/music/discover/browse')).length;
tile.querySelector('.music-scroll').scrollTop = 420;
cells[0].dispatch('click');
await settle();
check('an item opens with its tracks', calls.fetches.some((u) => u.startsWith('/api/music/discover/collection?id=archive%3Ai%3Agd77')));
const backs = tile.querySelectorAll('.music-back').filter((b) => !b.hidden).length + tile.querySelectorAll('.ui-pane-back').length;
check('one Back on a phone in a detail page', backs === 1, String(backs));
check('the filters step aside on a detail page', tile.querySelector('.music-filters').hidden === true);
check('the system Back is wired to the detail page', backHandlers.length === 1);
const lic = tile.querySelector('.music-licence-link');
check('the licence is one line with a link', lic?.textContent === 'Licence: CC BY-NC-SA 3.0' && lic.getAttribute('href') === 'http://creativecommons.org/licenses/by-nc-sa/3.0/');
lic.dispatch('click');
await settle();
check('the licence link opens through the desktop', calls.links.includes('http://creativecommons.org/licenses/by-nc-sa/3.0/'));
const more = tile.querySelectorAll('.music-track--art')[0].querySelectorAll('.ui-tool').find((b) => b.title === 'More');
more.dispatch('click');
await settle();
const dmenu = calls.menus.pop() || [];
check('a downloadable result offers Download', dmenu.some((e) => e.label === 'Download'));
dmenu.find((e) => e.label === 'Download').onClick();
await settle();
check('Download posts the discover id', calls.posts.some((p) => p.url === '/api/music/discover/download' && p.body.id === 'archive:t:gd77/d1t01.mp3'));
check('a result offers Go to artist', dmenu.some((e) => e.label === 'Go to artist'));
const artistLink = tile.querySelectorAll('.music-row-link')[0];
check('the artist in a row is a link', artistLink?.textContent === 'Grateful Dead');
tile.querySelector('.music-back').dispatch('click');
await settle();
check('Back returns to the same grid without reloading it', calls.fetches.filter((u) => u.startsWith('/api/music/discover/browse')).length === archiveBrowses
  && tile.querySelectorAll('.music-card')[0] === cells[0]);
check('the grid keeps its scroll position', tile.querySelector('.music-scroll').scrollTop === 420);
check('on the grid there is no Back at all', tile.querySelector('.music-back').hidden === true && backHandlers.length === 0);
// An Archive artist has no page of their own: their name is searched instead.
tile.querySelectorAll('.music-card')[0].dispatch('click');
await settle();
tile.querySelectorAll('.music-row-link')[0].dispatch('click');
await settle();
check('an Archive artist opens a Discover search for the name', calls.fetches.at(-1).startsWith('/api/music/discover/browse')
  && calls.fetches.at(-1).includes('q=Grateful%20Dead'), calls.fetches.slice(-2).join(' '));

// Jamendo appears once a key is saved in the settings.
tile.querySelectorAll('.ui-tool').find((b) => b.title === 'Settings').dispatch('click');
await settle();
const keyField = tile.querySelector('.music-key').querySelector('input');
check('the settings page has the Jamendo client ID field', !!keyField && keyField.type === 'password');
keyField.value = 'b6747d04';
tile.querySelector('.music-key').querySelectorAll('.ui-tool').find((b) => b.title === 'Save the client ID').dispatch('click');
await settle();
check('the key is saved on the server', calls.posts.some((p) => p.url === '/api/music/discover/settings' && p.body.jamendo_client_id === 'b6747d04'));
const masked = tile.querySelector('.music-key')?.querySelector('input');
check('once saved the key shows masked', masked?.placeholder === '••••••04' && masked.value === '');
seg.setValue('library');
await settle();
seg.setValue('discover');
await settle();
check('with a key Jamendo joins the sources', (await sourceMenu()).some((e) => e.label === 'Jamendo'));

fire('agent:actions', [{ action: 'music_download', result: 'ok', data: { path: '~/Music/Grateful Dead/Live/Minglewood Blues.mp3' } }]);
await settle();
check('music_download says where the file went', calls.toasts.some((t) => String(t.msg).includes('~/Music/Grateful Dead')));

/* ── Window menu and unmount ──────────────────────────────────── */
const menu = surface.contextMenu();
check('the window menu offers play or pause', menu[0].type === 'item' && typeof menu[0].onClick === 'function');
surface.unmount();
await settle();
check('closing the window silences it', api._playerState().playing === false);
check('closing the window keeps the station', JSON.parse(storage.get('music.station') || 'null')?.stationuuid === 's1');
check('the widget learns the window closed', windowStub.__musicPlayer?.live === false && windowStub.__musicPlayer.playing === false);

/* ── The widget's play with the window closed reopens and resumes ── */
windowStub.__pendingPluginFocus = { name: 'music', resume: 'station', track: null, ts: Date.now() };
surface.mount();
await settle();
check('the widget hand-off resumes what played last', api._playerState().playing === true && api._playerState().kind === 'station');
check('the hand-off is taken once', windowStub.__pendingPluginFocus === null);
fire('plugin:focus', { name: 'music', resume: 'station' });
await settle();
check('the same hand-off through focus does not pause it again', api._playerState().playing === true);
surface.unmount();
await settle();

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nmusic window smoke test passed');
