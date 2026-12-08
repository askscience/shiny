/**
 * Videos-window smoke test.
 *
 * There is no headless browser here, so this runs the real window
 * (`plugins/videos/web/plugin.js`) against a small DOM shim with stubbed core
 * imports and a fake plugin API, and drives it the way the assistant and the
 * user do: `videos_play` opens the player on the first video and an action
 * delivered twice plays once; `videos_control` pauses, skips, sets the
 * volume, speed, subtitles and fullscreen (asked of core with `media`); a
 * file the engine cannot play is remuxed by itself and a conversion waits
 * for the user's word; Discover opens a video's page with its licence and
 * plays it through the resolve route; a file opened in Files plays; the
 * desktop search opens a show; Back closes the player; the window reports
 * what plays.
 *
 * Run:  node --experimental-vm-modules plugins/videos/web/plugin.smoke.mjs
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

const vid = (id, extra = {}) => ({
  id, title: `Video ${id.toUpperCase()}`, show: '', season: 0, episode: 0, year: 2020, duration_ms: 600000,
  position_ms: 0, resume_ms: 0, watched: false, favorite: false, plan: 'direct', subs: [], sidecars: [],
  stream_url: `/api/videos/stream/${id}`, thumb_url: `/api/videos/thumb/${id}?v=1`, display_folder: '~/Videos', ...extra,
});
const VIDEOS = {
  a: vid('a', { resume_ms: 120000, sidecars: [{ name: 'a.it.srt', lang: 'it' }, { name: 'a.en.srt', lang: 'en' }] }),
  b: vid('b'),
  r: vid('r', { plan: 'remux', ext: 'mkv' }),
  c: vid('c', { plan: 'convert', ext: 'avi' }),
  e1: vid('e1', { show: 'Show', season: 1, episode: 1, title: 'Pilot', watched: true }),
  e2: vid('e2', { show: 'Show', season: 1, episode: 2, title: 'Second' }),
};
const DISCOVER = [{
  id: 'archive:night_of_the_living_dead', source: 'archive', source_id: 'night_of_the_living_dead', title: 'Night of the Living Dead',
  author: 'George A. Romero', year: 1968, duration_s: 5760, artwork: 'https://archive.org/services/img/notld', description: 'A classic.',
  license: 'Public Domain', license_url: 'https://creativecommons.org/publicdomain/mark/1.0/', page_url: 'https://archive.org/details/notld',
  stream_url: '', captions_url: '',
}];
const calls = { fetches: [], posts: [], toasts: [], menus: [], links: [] };
let prepareState = 'none';

const apiFetch = async (url, opts = {}) => {
  const method = opts.method || 'GET';
  const u = new URL(url, 'http://x');
  if (method !== 'GET') {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.posts.push({ url, method, body });
    if (u.pathname === '/api/videos/discover/resolve') {
      return { success: true, data: { videos: [vid('row1', { title: DISCOVER[0].title, source: 'archive', stream_url: '/api/videos/stream/row1', page_url: DISCOVER[0].page_url })], failed: [] } };
    }
    if (u.pathname.startsWith('/api/videos/prepare/') && method === 'POST') {
      prepareState = 'running';
      return { success: true, data: { plan: 'remux', prepare: { state: 'running', kind: 'remux', progress: 0.2 } } };
    }
    if (u.pathname === '/api/videos/open') {
      const paths = body.paths || [];
      return { success: true, data: { videos: paths.map((p, i) => vid(`file${i}`, { title: p })), count: paths.length } };
    }
    return { success: true, data: { ok: true } };
  }
  calls.fetches.push(url);
  if (u.pathname === '/api/videos/library') {
    return { data: { summary: { videos: 6, shows: 1, films: 4 }, scan: { running: false }, ffmpeg: true } };
  }
  if (u.pathname === '/api/videos/videos') {
    const ids = (u.searchParams.get('ids') || '').split(',').filter(Boolean);
    if (ids.length) return { data: { videos: ids.map((id) => VIDEOS[id]).filter(Boolean) } };
    if (u.searchParams.get('view') === 'continue') return { data: { videos: [VIDEOS.a] } };
    return { data: { videos: [VIDEOS.a, VIDEOS.b] } };
  }
  if (u.pathname === '/api/videos/shows') return { data: { shows: [{ name: 'Show', episodes: 2, seasons: 1, watched: 1, thumb_url: '/t', next_id: 'e2' }] } };
  if (u.pathname === '/api/videos/show') return { data: { name: 'Show', seasons: [1], next_id: 'e2', episodes: [VIDEOS.e1, VIDEOS.e2] } };
  if (u.pathname.startsWith('/api/videos/prepare/')) {
    // Running once, then done: the poll loads the copy.
    const st = prepareState === 'running' ? { state: 'running', kind: 'remux', progress: 0.5 } : prepareState === 'done' ? { state: 'done', progress: 1 } : { state: 'none', progress: 0 };
    if (prepareState === 'running') prepareState = 'done';
    return { data: { plan: u.pathname.endsWith('/c') ? 'convert' : 'remux', prepare: st } };
  }
  if (u.pathname === '/api/videos/discover/sources') {
    return { data: { sources: [{ id: 'archive', name: 'Internet Archive', views: ['films', 'animation'] }, { id: 'nasa', name: 'NASA', views: ['space'] }] } };
  }
  if (u.pathname === '/api/videos/discover/browse') return { data: { source: 'archive', view: 'films', videos: DISCOVER, has_more: false } };
  if (u.pathname === '/api/videos/youtube/home') {
    return { data: { chips: [{ name: 'space', score: 2, count: 2 }], sections: [{ topic: 'space', kind: 'because', videos: YT }], recent: [], count: 1 } };
  }
  if (u.pathname === '/api/videos/youtube/topic') return { data: { topic: 'space', results: YT, count: YT.length } };
  if (u.pathname === '/api/videos/lists') return { data: { lists: [{ id: 'L1', name: 'Watch later', kind: 'later', videos: 0 }] } };
  return { data: {} };
};

const YT = ['y1', 'y2', 'y3', 'y4', 'y5', 'y6', 'y7'].map((n) => ({
  id: `youtube:${n}`, source: 'youtube', kind: 'youtube', video_id: n, title: `Space ${n}`, channel: 'NASA', author: 'NASA',
  duration: '10:00', duration_s: 600, thumbnail: `https://i.ytimg.com/vi/${n}/hqdefault.jpg`, embed_url: `https://www.youtube.com/embed/${n}`,
}));

/* ── Core stubs ───────────────────────────────────────────────── */

const iconEl = (name) => { const el = makeElement('span'); el.className = 'ui-icon'; el.attrs['data-icon'] = name; el.dataset.iconName = name; return el; };
const iconButton = ({ icon, label, onClick, className } = {}) => {
  const el = makeElement('button');
  el.className = `ui-btn ui-btn--icon ${className || ''}`;
  if (icon) el.appendChild(iconEl(icon));
  if (label) { el.title = label; el.setAttribute('aria-label', label); }
  if (onClick) el.addEventListener('click', onClick);
  return el;
};
const backHandlers = [];
const fileOpeners = {};
const stubs = {
  icon: (name) => iconEl(name),
  toolButton: (icon, label, onClick, o = {}) => iconButton({ icon, label, onClick, className: `ui-tool ${o.className || ''}` }),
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
  mediaCard: ({ title, onClick, className, prefix, src } = {}) => {
    const el = makeElement('div');
    el.className = `ui-media-card ${className || ''}`;
    const art = makeElement('span');
    art.className = `${prefix}-art`;
    if (src) { const img = makeElement('img'); img.src = src; art.appendChild(img); }
    const name = makeElement('span');
    name.className = `${prefix}-name`;
    name.textContent = title;
    el.append(art, name);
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
    return el;
  },
  slider: ({ value, onInput } = {}) => {
    const el = makeElement('input');
    el.className = 'ui-slider';
    el.value = String(value ?? 0);
    if (onInput) el.addEventListener('input', () => onInput(Number(el.value)));
    return el;
  },
  paneStack: (root, opts) => ({ opts, show() {}, back() { return false; }, isStacked: () => false, isOpen: () => false, destroy() {} }),
  pushBack: (fn) => { backHandlers.push(fn); return () => { const i = backHandlers.indexOf(fn); if (i !== -1) backHandlers.splice(i, 1); }; },
  emptyState: ({ title } = {}) => { const el = makeElement('div'); el.className = 'ui-empty'; el.textContent = title || ''; return el; },
  spinner: () => { const el = makeElement('div'); el.className = 'ui-spinner'; return el; },
  progress: () => { const el = makeElement('div'); el.className = 'ui-progress'; el.set = (v) => { el.value = v; }; return el; },
  toast: (msg, opts) => { calls.toasts.push({ msg, opts }); },
  listReveal: async () => {},
  input: ({ placeholder } = {}) => { const el = makeElement('input'); el.placeholder = placeholder || ''; return el; },
  chip: ({ label, active, onClick } = {}) => {
    const el = makeElement('button');
    el.className = `ui-chip${active ? ' is-active' : ''}`;
    el.textContent = label;
    el.setActive = (on) => el.classList.toggle('is-active', on);
    if (onClick) el.addEventListener('click', onClick);
    return el;
  },
  openUrl: async (url) => { calls.links.push(url); return true; },
  confirmDialog: async () => true,
  promptDialog: async () => 'Weekend',
  apiFetch,
  t: (key, params, fallback) => (fallback ?? key),
  tp: (key, n, params, fallback) => (fallback ?? key),
  openContextMenu: (entries) => { calls.menus.push(entries); },
  onOpenFromFiles: (plugin, handler) => { fileOpeners[plugin] = handler; },
};

const moduleSource = source.replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '');
const context = vm.createContext({
  console,
  document: documentStub,
  window: windowStub,
  localStorage: localStorageStub,
  navigator: {},
  CustomEvent: CustomEventStub,
  requestAnimationFrame: () => 1,
  cancelAnimationFrame: () => {},
  queueMicrotask,
  Intl,
  JSON, String, Number, Array, Object, Math, RegExp, parseInt, parseFloat, Error, Promise, Set, Map, WeakSet, Date, URL,
  encodeURIComponent,
  ...stubs,
});

let failures = 0;
function check(name, ok, extra = '') {
  if (ok) console.log(`ok   ${name}`);
  else { failures += 1; console.log(`FAIL ${name} ${extra}`); }
}
const settle = async () => { for (let i = 0; i < 16; i += 1) await new Promise((r) => setImmediate(r)); };
const posted = (path, pred = () => true) => calls.posts.filter((p) => p.url === path && pred(p.body || {}));

const mod = new vm.SourceTextModule(moduleSource, { context });
await mod.link(() => { throw new Error('unexpected import'); });
await mod.evaluate();
const api = mod.namespace;
const surface = api.default;

check('module exports the window surface', surface.name === 'videos' && typeof surface.mount === 'function');

surface.wireEvents();
const tile = surface.mount();
await settle();

check('the window is a videos tile', tile.className.includes('videos-tile'));
const bar = tile.querySelector('[data-window-bar]');
check('the window bar is marked for the shell', !!bar);
check('the sections are kept on a phone', bar?.querySelector('.ui-segmented')?.attrs['data-keep'] === '');
check('every section has an icon', bar.querySelector('.ui-segmented').options.every((o) => !!o.icon));
check('the stylesheet is loaded from the plugin', head.children.some((c) => String(c.href).includes('/plugins/videos/plugin.css')));
check('the library status is read', calls.fetches.includes('/api/videos/library'));
/* ── The window opens on the home (the showcase) ─────────────── */
check('the window opens on the home', tile.className.includes('videos-tile--home') && !!tile.querySelector('.videos-showcase'));
const heroEl = tile.querySelector('.ui-hero');
check('the banner shows what the YouTube suggestions pick', heroEl?.items?.length === 5 && heroEl.items[0].title === 'Space y1');
const shelfTitles = tile.querySelectorAll('.ui-shelf').map((x) => x.title);
check('the home has continue watching, YouTube and classic film shelves', shelfTitles.includes('Continua a guardare') || shelfTitles.length >= 3, shelfTitles.join('|'));
check('a YouTube topic becomes a home chip', tile.querySelector('.videos-showcase').querySelectorAll('.ui-chip').some((c) => c.textContent === 'space' || c.label === 'space'));
heroEl.items[0].actions[0].onClick();
await settle();
let yst = api._playerState();
check('a YouTube video plays in YouTube\'s player, the shelf after it', yst.open && yst.queue.length === 7 && tile.querySelector('.videos-player').className.includes('is-embed'));
check('the frame points at the embed', String(tile.querySelector('iframe')?.src || '').startsWith('https://www.youtube.com/embed/y1'));
check('the watch teaches the suggestions', posted('/api/videos/youtube/watched', (b) => b.video_id === 'y1').length === 1);
tile.querySelector('.videos-ptop').children[0].dispatch('click');
await settle();
check('closing the player leaves the embed', !tile.querySelector('.videos-player').className.includes('is-embed') && !api._playerState().open);
bar.querySelector('.ui-segmented').setValue('library');
await settle();
check('the rail lists the library views', tile.querySelectorAll('.videos-nav-item').length === 7);
check('the library overview shows continue watching', calls.fetches.some((u) => u.includes('view=continue')) && tile.querySelectorAll('.videos-card').length >= 2);
check('the player waits hidden', tile.querySelector('.videos-player')?.hidden === true);

/* ── videos_play ──────────────────────────────────────────────── */
const play = { action: 'videos_play', result: 'ok', data: { video_ids: ['a', 'b'], start: 0, fullscreen: false } };
fire('agent:actions', [play]);
await settle();
let st = api._playerState();
const videoEl = tile.querySelector('video');
check('videos_play fills the queue in order', st.queue.join(',') === 'a,b', st.queue.join(','));
check('videos_play opens the player', st.open && tile.querySelector('.videos-player').hidden === false);
check('the video loads from the stream route', videoEl?.src === '/api/videos/stream/a');
check('it plays', st.playing === true);
check('the window reports what plays', posted('/api/videos/state', (b) => b.video_id === 'a' && b.kind === 'video').length > 0);
check('the subtitle files are offered', st.tracks.join(',') === 'file:a.it.srt,file:a.en.srt', st.tracks.join(','));

fire('agent:actions', [play]);
await settle();
check('the same action delivered twice plays once', api._playerState().queue.length === 2);

// The metadata arrives: it resumes where the user left off.
videoEl.duration = 600;
videoEl.dispatch('loadedmetadata');
check('it resumes at the saved position', videoEl.currentTime === 120, String(videoEl.currentTime));
videoEl.currentTime = 150;
videoEl.dispatch('timeupdate');
videoEl.dispatch('timeupdate');
check('a play is counted once', posted('/api/videos/played').length === 1);

/* ── videos_control ───────────────────────────────────────────── */
const ctl = (command, value) => fire('agent:actions', [{ action: 'videos_control', result: 'ok', data: { command, value } }]);
ctl('pause');
await settle();
check('pause pauses', api._playerState().playing === false);
check('pausing saves the position', posted('/api/videos/progress', (b) => b.id === 'a' && b.position_s === 150).length > 0);
ctl('play');
await settle();
check('play plays again', api._playerState().playing === true);
ctl('volume', 30);
await settle();
check('volume is set from 0 to 100', Math.abs(api._playerState().volume - 0.3) < 1e-9);
ctl('speed', 1.5);
await settle();
check('speed is set', api._playerState().rate === 1.5 && videoEl.playbackRate === 1.5);
ctl('forward', 30);
await settle();
check('forward skips', videoEl.currentTime === 180, String(videoEl.currentTime));
ctl('subtitles', 'it');
await settle();
const track = videoEl.querySelector('track');
check('subtitles by language load a track', track?.src === '/api/videos/subtitles/a?file=a.it.srt', track?.src);
check('the language is remembered', storage.get('videos.subLang') === '"it"');
ctl('subtitles', 'off');
await settle();
check('subtitles turn off', !videoEl.querySelector('track'));
ctl('fullscreen');
await settle();
const fs = dispatched.filter((e) => e.type === 'app:fullscreen-window').pop();
check('fullscreen asks core for the window with media', fs?.detail?.name === 'videos' && fs.detail.on === true && fs.detail.media === true);
check('the tile goes fullscreen', tile.className.includes('videos-tile--fullscreen'));
fire('fullscreen:change', { fullscreen: false, plugin: null });
await settle();
check('core leaving fullscreen is followed', !api._playerState().fullscreen && !tile.className.includes('videos-tile--fullscreen'));
ctl('next');
await settle();
check('next moves on', api._playerState().index === 1 && videoEl.src === '/api/videos/stream/b');

/* ── Files the engine cannot play ─────────────────────────────── */
fire('agent:actions', [{ action: 'videos_play', result: 'ok', data: { video_ids: ['r'], start: 0 } }]);
await settle();
check('a remux starts by itself', posted('/api/videos/prepare/r').length === 1);
check('once the copy is ready it plays', videoEl.src === '/api/videos/stream/r', videoEl.src);

prepareState = 'none';
fire('agent:actions', [{ action: 'videos_play', result: 'ok', data: { video_ids: ['c'], start: 0 } }]);
await settle();
const prep = tile.querySelector('.videos-prep');
check('a conversion waits for the user', posted('/api/videos/prepare/c').length === 0 && prep.hidden === false);
const convertBtn = prep.querySelectorAll('.ui-tool').find((b) => b.title === 'Convert');
convertBtn?.dispatch('click');
await settle();
check('the user can start the conversion', posted('/api/videos/prepare/c').length === 1);

/* ── Back closes the player ───────────────────────────────────── */
const handled = backHandlers[backHandlers.length - 1]?.();
await settle();
check('Back closes the player', handled === true && !api._playerState().open && tile.querySelector('.videos-player').hidden === true);

/* ── Discover ─────────────────────────────────────────────────── */
const seg = bar.querySelector('.ui-segmented');
seg.setValue('discover');
await settle();
check('Discover reads the sources', calls.fetches.includes('/api/videos/discover/sources'));
check('Discover browses the source', calls.fetches.some((u) => u.startsWith('/api/videos/discover/browse?source=archive')));
check('Discover has no rail', tile.className.includes('videos-tile--norail'));
const dcard = tile.querySelectorAll('.videos-card').find((c) => c.dataset.discoverId === DISCOVER[0].id);
check('a Discover card is drawn', !!dcard);
dcard?.dispatch('click');
await settle();
check('a card opens the video page with its licence', tile.querySelector('.videos-licence-link')?.textContent === 'Licence: Public Domain');
check('the page has a description', tile.querySelector('.videos-description')?.textContent === 'A classic.');
const playBtn = tile.querySelector('.videos-head-actions').querySelectorAll('.ui-tool').find((b) => b.title === 'Play');
playBtn?.dispatch('click');
await settle();
check('play resolves the Discover video', posted('/api/videos/discover/resolve', (b) => b.ids?.[0] === DISCOVER[0].id).length === 1);
check('the resolved row plays', api._playerState().queue[0] === 'row1' && videoEl.src === '/api/videos/stream/row1');
backHandlers[backHandlers.length - 1]?.();
await settle();

/* ── Open from Files, desktop search ──────────────────────────── */
await fileOpeners.videos({ path: 'Downloads/clip.mkv' });
await settle();
check('a file opened in Files plays', posted('/api/videos/open', (b) => b.paths?.[0] === 'Downloads/clip.mkv').length === 1 && api._playerState().queue[0] === 'file0');
backHandlers[backHandlers.length - 1]?.();
await settle();

fire('plugin:focus', { name: 'videos', show: 'Show' });
await settle();
check('the desktop search opens a show', calls.fetches.some((u) => u === '/api/videos/show?name=Show') && tile.querySelectorAll('.videos-row').length === 2);
const resume = tile.querySelector('.videos-head-actions').querySelectorAll('.ui-tool')[0];
check('the show offers the next episode', resume?.title === 'Play S01E02', resume?.title);

/* ── The desktop widget's play hand-off ───────────────────────── */
fire('plugin:focus', { name: 'videos', play: 'a' });
await settle();
fire('plugin:focus', { name: 'videos', play: 'a' });
await settle();
st = api._playerState();
check('the widget hand-off plays that video', st.open && st.queue.join(',') === 'a' && st.index === 0, st.queue.join(','));
check('the same hand-off twice plays it once', calls.fetches.filter((u) => u === '/api/videos/videos?ids=a').length === 1);

/* ── Window menu and unmount ──────────────────────────────────── */
const menu = surface.contextMenu();
check('the window menu offers play or pause', menu[0].type === 'item' && typeof menu[0].onClick === 'function');
surface.unmount();
await settle();
check('closing the window reports nothing playing', posted('/api/videos/state').pop()?.body?.kind === 'none');

if (failures) {
  console.log(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nvideos window smoke test passed');
