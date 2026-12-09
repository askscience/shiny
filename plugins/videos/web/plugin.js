import {
  mediaCard, icon, toolButton, searchBar, segmented, slider, paneStack,
  emptyState, spinner, toast, listReveal, input, confirmDialog, promptDialog,
  chip, pushBack, progress,
  heroBanner, shelf, shelfCard,
} from '../../ui/index.js';
/**
 * The Videos plugin's window: one player for the user's own videos and for
 * free, legal streaming (Discover: the Internet Archive, PeerTube, Wikimedia
 * Commons and NASA). Paid services stay in the Browser.
 *
 * Layout, as in Music: the window bar carries the Library | Discover | Lists
 * switch, the search field and the library tools (rescan, folders). Below it
 * a paneStack holds the library's rail (Home, Continue, Shows, Films,
 * Folders, Recent, Favourites) and the content pane (16:9 card grids, a
 * show's episodes, a folder, a list, a Discover video's page). Discover and
 * Lists have no rail. Playing a video opens the player over the window: a
 * `<video>` element with controls that hide while it plays, subtitles,
 * speed and fullscreen (the window's own fullscreen, asked of core with
 * `app:fullscreen-window` and `media: true`).
 *
 * Everything comes from the plugin's routes under /api/videos: the library
 * index, the bytes (ranged, or a converted copy for files the engine cannot
 * play: `prepare`), thumbnails, subtitles as WebVTT, watch progress, lists,
 * and Discover's sources. The window reports what plays to
 * POST /api/videos/state for the assistant.
 *
 * AI wiring: the plugin's tools return what to play and the window acts on
 * the `agent:actions` event (`videos_play`, `videos_control`, and refreshes
 * after `videos_lists` and `videos_library`). Video files opened in Files
 * arrive through `onOpenFromFiles`; the desktop search hands over
 * `{ list }` and `{ show }`, the desktop widget (widget.js) `{ play: id }`.
 */

import { apiFetch } from '../../js/api.js';
import { t, tp } from '../../js/i18n.js';
import { openUrl } from '../../js/linkRouter.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { onOpenFromFiles } from '../../js/files.js';

export const VIDEOS_PLUGIN = 'videos';

const STORE = {
  volume: 'videos.volume',
  muted: 'videos.muted',
  section: 'videos.section',
  libView: 'videos.libView',
  discover: 'videos.discover',
  subLang: 'videos.subLang',
};

const SCAN_POLL_MS = 1500;
const PREPARE_POLL_MS = 1000;
const PROGRESS_MS = 10000;
const REPORT_MS = 15000;
const HIDE_CONTROLS_MS = 2800;
const SKIP_S = 10;
const COUNT_AFTER_S = 20;
const PAGE = 60;
const DISCOVER_PAGE = 30;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

const SECTIONS = ['home', 'library', 'discover', 'lists'];
const LIB_VIEWS = [
  { id: 'overview', icon: 'ui/grid', fb: 'Overview' },
  { id: 'continue', icon: 'ui/history', fb: 'Continue watching' },
  { id: 'shows', icon: 'ui/layers', fb: 'Shows' },
  { id: 'films', icon: 'ui/video', fb: 'Films' },
  { id: 'folders', icon: 'ui/folder', fb: 'Folders' },
  { id: 'recent', icon: 'ui/refresh', fb: 'Recently watched' },
  { id: 'favorites', icon: 'ui/star', fb: 'Favourites' },
];
/** Shown until GET /api/videos/discover/sources answers. */
const FALLBACK_SOURCES = [
  { id: 'archive', name: 'Internet Archive', views: ['films', 'animation', 'documentary', 'tv', 'silent', 'scifi', 'comedy'] },
  { id: 'peertube', name: 'PeerTube', views: ['popular', 'recent', 'films', 'science', 'education', 'animals', 'art'] },
  { id: 'commons', name: 'Wikimedia Commons', views: ['nature', 'space', 'history', 'animals', 'science', 'cities'] },
  { id: 'nasa', name: 'NASA', views: ['space', 'earth', 'mars', 'moon', 'launches', 'telescopes'] },
];
const SOURCE_ICON = { archive: 'ui/archive', peertube: 'ui/network', commons: 'ui/image', nasa: 'ui/navigator', ted: 'ui/present', podcast: 'ui/broadcast', youtube: 'ui/youtube' };
const VIEW_FB = {
  films: 'Films', animation: 'Animation', documentary: 'Documentaries', tv: 'TV', silent: 'Silent films',
  scifi: 'Sci-fi and horror', comedy: 'Comedy', popular: 'Popular', recent: 'Recent', science: 'Science',
  education: 'Education', animals: 'Animals', art: 'Art', nature: 'Nature', space: 'Space', history: 'History',
  cities: 'Cities', earth: 'Earth', mars: 'Mars', moon: 'Moon', launches: 'Launches', telescopes: 'Telescopes',
  latest: 'Latest', society: 'Society', arts: 'Arts', kids: 'Kids and family', music: 'Music', news: 'News and politics', teded: 'TED-Ed',
};

const m = (key, params, fallback) => t(`plugin.videos.${key}`, params, fallback);

/* ── Storage and API ────────────────────────────────────────── */

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (_) { return fallback; }
}

function save(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (_) { /* private mode or full: settings stay in memory */ }
}

async function get(path) {
  const res = await apiFetch(path);
  return res?.data ?? res;
}

async function send(path, body = {}, method = 'POST') {
  const res = await apiFetch(path, { method, body: JSON.stringify(body) });
  return res?.data ?? res;
}

const qs = (params) => Object.entries(params)
  .filter(([, v]) => v !== undefined && v !== null && v !== '')
  .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
  .join('&');

/** Videos by id, in the given order. */
async function fetchVideos(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const data = await get(`/api/videos/videos?${qs({ ids: chunk.join(',') })}`);
    const byId = new Map((data?.videos || []).map((v) => [v.id, v]));
    for (const id of chunk) if (byId.has(id)) out.push(byId.get(id));
  }
  return out;
}

/* ── Formatting ─────────────────────────────────────────────── */

function clock(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

const pad2 = (n) => String(n).padStart(2, '0');
const episodeTag = (v) => (v.season || v.episode ? `S${pad2(v.season || 0)}E${pad2(v.episode || 0)}` : '');
const videoCount = (n) => tp('plugin.videos.meta.videos', n, { n }, `${n} videos`);
const episodeCount = (n) => tp('plugin.videos.meta.episodes', n, { n }, `${n} episodes`);
const sourceName = (id) => ui.sources.find((s) => s.id === id)?.name || FALLBACK_SOURCES.find((s) => s.id === id)?.name || id;
const viewLabel = (id) => m(`discover.view.${id}`, null, VIEW_FB[id] || id);

/** The muted line under a video's title. */
function videoSub(v) {
  if (v.show) return [episodeTag(v), v.show].filter(Boolean).join(' · ');
  if (v.source) return [v.author, v.year || ''].filter(Boolean).join(' · ') || sourceName(v.source);
  return [v.year || '', v.display_folder].filter(Boolean).join(' · ');
}

function videoTitle(v) {
  if (v.title) return v.title;
  if (v.show && v.episode) return m('meta.episode', { n: v.episode }, `Episode ${v.episode}`);
  return m('unknown.title', null, 'Untitled');
}

/* ── Player state ───────────────────────────────────────────── */

const player = {
  queue: [],
  index: -1,
  open: false,
  playing: false,
  fullscreen: false,
  volume: Math.min(1, Math.max(0, Number(load(STORE.volume, 1)) || 0)),
  muted: !!load(STORE.muted, false),
  rate: 1,
  subtitle: '',          // the chosen track's key, '' for off
  tracks: [],            // { key, label, url }
  counted: false,
  startAt: 0,
  preparing: null,       // { id, state, kind, progress }
};

let video = null;
let frame = null;        // the YouTube embed, for kind "youtube"
let prepareTimer = 0;
let progressTimer = 0;
let reportTimer = 0;
let hideTimer = 0;
let releasePlayerBack = null;
let lastSaved = 0;
const handledActions = new WeakSet();

const current = () => player.queue[player.index] || null;

/* ── UI state ───────────────────────────────────────────────── */

const ui = {
  // The window always opens on the home (the showcase).
  section: 'home',
  libView: LIB_VIEWS.some((v) => v.id === load(STORE.libView, 'overview')) ? load(STORE.libView, 'overview') : 'overview',
  discover: { source: 'archive', view: '', ...(load(STORE.discover, null) || {}) },
  sources: FALLBACK_SOURCES,
  detail: null,
  trail: [],
  query: '',
  status: null,
  renderToken: 0,
};

let tileEl = null;
let navEl = null;
let contentEl = null;
let headTitleEl = null;
let headSubEl = null;
let headActionsEl = null;
let backBtn = null;
let scrollEl = null;
let filtersEl = null;
let bodyEl = null;
let panes = null;
let panesKind = '';
let releaseDetailBack = null;
let feed = null;
let sectionSwitch = null;
let search = null;
let rescanBtn = null;
let foldersBtn = null;
let scanTimer = 0;
let searchTimer = 0;

const P = {};            // player overlay parts

/* ── Player ─────────────────────────────────────────────────── */

function makeVideo() {
  const v = document.createElement('video');
  v.className = 'videos-video';
  v.preload = 'metadata';
  v.setAttribute('playsinline', '');
  v.addEventListener('play', () => setPlaying(true));
  v.addEventListener('pause', () => { setPlaying(false); void saveProgress(true); });
  v.addEventListener('ended', onEnded);
  v.addEventListener('timeupdate', onTimeUpdate);
  v.addEventListener('loadedmetadata', onMetadata);
  v.addEventListener('waiting', () => P.root?.classList.add('is-waiting'));
  v.addEventListener('playing', () => P.root?.classList.remove('is-waiting'));
  v.addEventListener('canplay', () => P.root?.classList.remove('is-waiting'));
  v.addEventListener('error', onVideoError);
  v.addEventListener('volumechange', () => renderVolume());
  return v;
}

function applyVolume() {
  if (!video) return;
  video.volume = player.volume;
  video.muted = player.muted;
}

function setPlaying(on) {
  player.playing = on;
  P.root?.classList.toggle('is-playing', on);
  if (P.play) setButtonIcon(P.play, on ? 'ui/pause' : 'ui/play', on ? m('action.pause', null, 'Pause') : m('action.play', null, 'Play'));
  if (on) {
    window.clearInterval(progressTimer);
    progressTimer = window.setInterval(() => void saveProgress(false), PROGRESS_MS);
    wakeControls();
  } else {
    window.clearInterval(progressTimer);
    progressTimer = 0;
    showControls(true);
  }
  scheduleReport();
}

function setButtonIcon(btn, name, label) {
  const size = btn.classList?.contains('videos-playbtn') ? 20 : 16;
  const now = btn.querySelector?.('.ui-icon');
  if (now?.dataset?.iconName !== name) {
    btn.querySelectorAll?.('.ui-icon').forEach((el) => el.remove());
    const fresh = icon(name, { size });
    if (btn.insertBefore && btn.firstChild) btn.insertBefore(fresh, btn.firstChild);
    else btn.appendChild(fresh);
  }
  if (label) {
    btn.setAttribute('aria-label', label);
    btn.title = label;
  }
}

/** Play a list of videos, from `start`; `position` (seconds) overrides the resume point. */
function playQueue(items, { start = 0, position = null, fullscreen = false } = {}) {
  const list = (items || []).filter(Boolean);
  if (!list.length) return;
  player.queue = list;
  openPlayer();
  if (fullscreen) setFullscreen(true);
  playIndex(Math.min(Math.max(0, start), list.length - 1), { position });
}

function playIndex(i, { position = null } = {}) {
  const v = player.queue[i];
  if (!v) return;
  void saveProgress(true);
  player.index = i;
  player.counted = false;
  player.startAt = position ?? ((v.resume_ms || 0) / 1000);
  player.rate = 1;
  player.subtitle = '';
  stopPrepare();
  renderPlayer();
  scheduleReport();
  if (v.plan && v.plan !== 'direct') void prepare(v);
  else loadSource(v);
}

/** Point the element at the video's bytes (or YouTube's player at the video). */
function loadSource(v) {
  if (!video) return;
  clearTracks();
  showPrepare(null);
  if (isYouTube(v)) { loadEmbed(v); return; }
  leaveEmbed();
  video.src = v.stream_url || `/api/videos/stream/${encodeURIComponent(v.id)}`;
  video.playbackRate = 1;
  applyVolume();
  addTracks(v);
  const p = video.play();
  if (p?.catch) p.catch(() => setPlaying(false));
}

const isYouTube = (v) => v?.kind === 'youtube' || v?.source === 'youtube';
const ytId = (v) => v?.video_id || v?.source_id || String(v?.id || '').replace(/^youtube:/, '');

function embedSrc(v) {
  const origin = encodeURIComponent(window.location?.origin || '');
  return `https://www.youtube.com/embed/${encodeURIComponent(ytId(v))}?autoplay=1&rel=0&playsinline=1&enablejsapi=1&origin=${origin}`;
}

/**
 * A YouTube video plays in YouTube's own player (an iframe over the stage):
 * the window's seek row and keys step aside, the top bar stays. The watch
 * teaches the suggestions (POST /youtube/watched, which also stores the
 * video as a played row for Recently watched and the lists).
 */
function loadEmbed(v) {
  video.pause();
  video.removeAttribute('src');
  try { video.load(); } catch (_) { /* nothing loaded */ }
  P.root?.classList.add('is-embed');
  P.root?.classList.remove('is-idle', 'is-waiting');
  if (frame) frame.src = embedSrc(v);
  setPlaying(true);
  window.clearInterval(progressTimer);
  progressTimer = 0;
  void send('/api/videos/youtube/watched', {
    video_id: ytId(v), title: v.title || '', channel: v.channel || v.author || '',
    duration: v.duration || (v.duration_s ? clock(v.duration_s) : ''), thumbnail: v.thumbnail || v.artwork || '',
  }).catch(() => {});
}

function leaveEmbed() {
  if (!P.root?.classList.contains('is-embed')) return;
  P.root.classList.remove('is-embed');
  frame?.removeAttribute('src');
}

/** The embed's state reports (IFrame API messages): 0 is "ended". */
function onEmbedMessage(event) {
  if (!frame || event.source !== frame.contentWindow) return;
  if (!/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(event.origin || '')) return;
  let data = event.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (_) { return; }
  }
  const ended = (data?.event === 'onStateChange' && data.info === 0)
    || (data?.event === 'infoDelivery' && data.info?.playerState === 0);
  if (ended) void onEmbedEnded();
}

/** Next in the queue, or (like YouTube) the first suggestion for what just played. */
async function onEmbedEnded() {
  const v = current();
  if (!v) return;
  if (player.index < player.queue.length - 1) { playIndex(player.index + 1); return; }
  try {
    const data = await get(`/api/videos/youtube/suggest?${qs({ video: ytId(v), title: v.title || '', channel: v.channel || v.author || '', limit: 12 })}`);
    const more = (data?.results || []).filter((x) => ytId(x) !== ytId(v));
    if (!more.length || current() !== v) return;
    player.queue = [...player.queue, ...more];
    playIndex(player.index + 1);
  } catch (_) { /* stays on the ended video */ }
}

function onFrameLoad() {
  if (!frame?.contentWindow || !frame.getAttribute('src')) return;
  try {
    frame.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'videos-window', channel: 'widget' }), 'https://www.youtube.com');
  } catch (_) { /* not the player */ }
}

function onMetadata() {
  const v = current();
  if (!video || !v) return;
  const d = video.duration;
  if (player.startAt > 0 && Number.isFinite(d) && player.startAt < d - 5) video.currentTime = player.startAt;
  player.startAt = 0;
  video.playbackRate = player.rate;
  renderProgress();
}

function onTimeUpdate() {
  renderProgress();
  const v = current();
  if (!v || player.counted || !video) return;
  if (video.currentTime >= COUNT_AFTER_S || (Number.isFinite(video.duration) && video.currentTime >= video.duration * 0.5)) {
    player.counted = true;
    void send('/api/videos/played', { id: v.id }).catch(() => {});
  }
}

function onEnded() {
  void saveProgress(true, true);
  if (player.index < player.queue.length - 1) playIndex(player.index + 1, { position: 0 });
  else {
    setPlaying(false);
    if (player.fullscreen) setFullscreen(false);
  }
}

function onVideoError() {
  const v = current();
  if (!v || !video?.getAttribute?.('src')) return;
  setPlaying(false);
  showPrepare({ state: 'failed', error: v.source
    ? m('player.streamFailed', { source: sourceName(v.source) }, `This video could not be loaded from ${sourceName(v.source)}`)
    : m('player.failed', null, 'This video could not be played') });
}

/** Where the user is, for resuming. `force` writes even without a change. */
async function saveProgress(force, ended = false) {
  const v = current();
  if (!v || !video || isYouTube(v)) return;
  const d = Number.isFinite(video.duration) ? video.duration : (v.duration_ms || 0) / 1000;
  const pos = ended ? d : video.currentTime;
  if (!d || !Number.isFinite(pos) || pos < 1) return;
  if (!force && Math.abs(pos - lastSaved) < 3) return;
  lastSaved = pos;
  const watched = d > 0 && pos >= d * 0.92;
  v.resume_ms = watched ? 0 : Math.round(pos * 1000);
  if (watched) v.watched = true;
  try {
    await send('/api/videos/progress', { id: v.id, position_s: pos, duration_s: d });
  } catch (_) { /* the next save catches up */ }
}

function togglePlay() {
  if (!video || !current() || isYouTube(current())) return;
  if (video.paused) {
    const p = video.play();
    if (p?.catch) p.catch(() => {});
  } else video.pause();
}

function pause() { if (video && !video.paused) video.pause(); }
function resume() { if (video?.paused && current()) togglePlay(); }

function seekTo(seconds) {
  if (!video) return;
  const d = Number.isFinite(video.duration) ? video.duration : Infinity;
  video.currentTime = Math.max(0, Math.min(d - 0.5, Number(seconds) || 0));
  renderProgress();
  wakeControls();
}

function skip(delta) {
  if (video) seekTo(video.currentTime + delta);
}

function next() {
  if (player.index < player.queue.length - 1) playIndex(player.index + 1, { position: 0 });
}

function previous() {
  if (video && video.currentTime > 5) seekTo(0);
  else if (player.index > 0) playIndex(player.index - 1, { position: 0 });
  else seekTo(0);
}

function setVolume(v) {
  player.volume = Math.min(1, Math.max(0, v));
  if (player.volume > 0 && player.muted) player.muted = false;
  save(STORE.volume, player.volume);
  save(STORE.muted, player.muted);
  applyVolume();
  renderVolume();
  scheduleReport();
}

function setMuted(on) {
  player.muted = !!on;
  save(STORE.muted, player.muted);
  applyVolume();
  renderVolume();
  scheduleReport();
}

function setRate(r) {
  const rate = Math.min(4, Math.max(0.25, Number(r) || 1));
  player.rate = rate;
  if (video) video.playbackRate = rate;
  if (P.speed) P.speed.dataset.rate = String(rate);
  scheduleReport();
}

/** Close the player: the position is saved, the window comes back. */
function closePlayer() {
  void saveProgress(true);
  stopPrepare();
  if (player.fullscreen) setFullscreen(false);
  if (video) {
    video.pause();
    video.removeAttribute('src');
    try { video.load(); } catch (_) { /* nothing loaded */ }
  }
  clearTracks();
  leaveEmbed();
  player.open = false;
  player.playing = false;
  player.queue = [];
  player.index = -1;
  window.clearInterval(progressTimer);
  progressTimer = 0;
  window.clearTimeout(hideTimer);
  releasePlayerBack?.();
  releasePlayerBack = null;
  if (P.root) P.root.hidden = true;
  tileEl?.classList.remove('videos-tile--playing');
  scheduleReport();
  // The cards show the new resume points.
  if (tileEl) void renderContent();
}

function openPlayer() {
  ensurePlayer();
  player.open = true;
  P.root.hidden = false;
  tileEl?.classList.add('videos-tile--playing');
  if (!releasePlayerBack) {
    releasePlayerBack = pushBack(() => {
      if (!player.open) return false;
      if (player.fullscreen) setFullscreen(false);
      else closePlayer();
      return true;
    });
  }
  showControls(true);
  P.root.focus?.({ preventScroll: true });
}

/* ── Fullscreen: the window's own, the player fills it ──────── */

function setFullscreen(on) {
  const want = !!on && player.open;
  if (want === player.fullscreen) return;
  player.fullscreen = want;
  tileEl?.classList.toggle('videos-tile--fullscreen', want);
  if (P.full) setButtonIcon(P.full, want ? 'ui/compress' : 'ui/expand', want ? m('action.exitFullscreen', null, 'Exit fullscreen') : m('action.fullscreen', null, 'Fullscreen'));
  window.dispatchEvent(new CustomEvent('app:fullscreen-window', { detail: { name: VIDEOS_PLUGIN, on: want, media: want } }));
  scheduleReport();
}

function onFullscreenChange(e) {
  const d = e.detail || {};
  // Core left fullscreen (its bubble, a workspace switch): follow it.
  if (player.fullscreen && d.plugin !== VIDEOS_PLUGIN) {
    player.fullscreen = false;
    tileEl?.classList.remove('videos-tile--fullscreen');
    if (P.full) setButtonIcon(P.full, 'ui/expand', m('action.fullscreen', null, 'Fullscreen'));
    scheduleReport();
  }
}

/* ── Files the engine cannot play: a copy made by ffmpeg ────── */

async function prepare(v) {
  showPrepare({ state: 'queued', kind: v.plan, progress: 0 });
  let status;
  try {
    status = await get(`/api/videos/prepare/${encodeURIComponent(v.id)}`);
  } catch (e) {
    showPrepare({ state: 'failed', error: e?.message });
    return;
  }
  if (current()?.id !== v.id) return;
  const st = status?.prepare || {};
  if (st.state === 'done') { loadSource(v); return; }
  if (!ui.status?.ffmpeg && ui.status) {
    showPrepare({ state: 'failed', error: m('prepare.noFfmpeg', null, 'This video needs ffmpeg to play, and ffmpeg is not installed') });
    return;
  }
  // A remux is quick (no re-encoding): it starts by itself. A conversion takes
  // a while and uses the processor, so it waits for the user's word.
  if (st.state === 'running' || st.state === 'queued' || v.plan === 'remux') {
    if (st.state !== 'running' && st.state !== 'queued') await startPrepare(v);
    else pollPrepare(v, st);
    return;
  }
  showPrepare({ state: 'ask', kind: v.plan });
}

async function startPrepare(v) {
  try {
    const data = await send(`/api/videos/prepare/${encodeURIComponent(v.id)}`, {});
    pollPrepare(v, data?.prepare || { state: 'queued' });
  } catch (e) {
    showPrepare({ state: 'failed', error: e?.message });
  }
}

function pollPrepare(v, st) {
  if (current()?.id !== v.id) return;
  if (st.state === 'done') { loadSource(v); return; }
  if (st.state === 'failed' || st.state === 'cancelled') {
    showPrepare({ state: st.state, error: st.error });
    return;
  }
  showPrepare({ ...st, kind: st.kind || v.plan });
  window.clearTimeout(prepareTimer);
  prepareTimer = window.setTimeout(async () => {
    if (current()?.id !== v.id) return;
    try {
      const data = await get(`/api/videos/prepare/${encodeURIComponent(v.id)}`);
      pollPrepare(v, data?.prepare || {});
    } catch (e) {
      showPrepare({ state: 'failed', error: e?.message });
    }
  }, PREPARE_POLL_MS);
}

function stopPrepare() {
  window.clearTimeout(prepareTimer);
  prepareTimer = 0;
  player.preparing = null;
}

async function cancelPrepare() {
  const v = current();
  stopPrepare();
  if (v) await send(`/api/videos/prepare/${encodeURIComponent(v.id)}`, {}, 'DELETE').catch(() => {});
  showPrepare({ state: 'cancelled' });
}

/** The panel over the video while a copy is made (or a load failed). `null` hides it. */
function showPrepare(st) {
  player.preparing = st;
  if (!P.prep) return;
  P.prep.hidden = !st;
  if (!st) return;
  P.prep.textContent = '';
  const box = document.createElement('div');
  box.className = 'videos-prep-box';
  const title = document.createElement('div');
  title.className = 'videos-prep-title';
  const body = document.createElement('div');
  body.className = 'videos-prep-body';
  const actions = document.createElement('div');
  actions.className = 'videos-prep-actions';
  const v = current();
  if (st.state === 'ask') {
    title.textContent = m('prepare.askTitle', null, 'This video needs converting');
    body.textContent = m('prepare.askBody', null, 'Its format does not play here. A playable copy is made once and kept; it can take a while.');
    actions.append(
      toolButton('ui/play', m('prepare.convert', null, 'Convert'), () => v && void startPrepare(v)),
    );
  } else if (st.state === 'failed' || st.state === 'cancelled') {
    title.textContent = st.state === 'cancelled' ? m('prepare.cancelled', null, 'Stopped') : m('player.failed', null, 'This video could not be played');
    body.textContent = st.error || '';
    if (v && v.plan && v.plan !== 'direct') actions.append(toolButton('ui/refresh', m('action.retry', null, 'Try again'), () => void startPrepare(v)));
    if (player.index < player.queue.length - 1) actions.append(toolButton('ui/skip-next', m('action.next', null, 'Next'), () => next()));
  } else {
    title.textContent = st.kind === 'convert'
      ? m('prepare.converting', null, 'Converting for playback')
      : m('prepare.remuxing', null, 'Getting the video ready');
    const bar = progress({ value: 0 });
    bar.set(Math.round((st.progress || 0) * 100));
    body.appendChild(bar);
    const pct = document.createElement('div');
    pct.className = 'videos-prep-pct';
    pct.textContent = st.state === 'queued' ? m('prepare.queued', null, 'Waiting for another video') : `${Math.round((st.progress || 0) * 100)}%`;
    body.appendChild(pct);
    actions.append(toolButton('ui/stop', m('action.stop', null, 'Stop'), () => void cancelPrepare()));
  }
  box.append(icon(st.state === 'failed' ? 'ui/warning' : 'ui/video', { size: 26 }), title, body, actions);
  P.prep.appendChild(box);
}

/* ── Subtitles ──────────────────────────────────────────────── */

function langName(code) {
  if (!code) return '';
  try {
    const n = new Intl.DisplayNames([document.documentElement.lang || 'en'], { type: 'language' }).of(code.slice(0, 3).length === 3 && code.length === 3 ? code : code.slice(0, 2));
    return n && n !== code ? n : code;
  } catch (_) { return code; }
}

/** The subtitle choices for a video: files beside it, tracks inside it, a source's captions. */
function subtitleChoices(v) {
  const base = `/api/videos/subtitles/${encodeURIComponent(v.id)}`;
  const out = [];
  for (const s of v.sidecars || []) {
    out.push({ key: `file:${s.name}`, lang: s.lang || '', label: langName(s.lang) || s.name, url: `${base}?${qs({ file: s.name })}` });
  }
  for (const s of v.subs || []) {
    const label = [langName(s.language), s.title].filter(Boolean).join(' · ') || m('player.track', { n: s.index + 1 }, `Track ${s.index + 1}`);
    out.push({ key: `track:${s.index}`, lang: s.language || '', label, url: `${base}?${qs({ track: s.index })}` });
  }
  if (v.source && v.captions_url) out.push({ key: 'captions', lang: '', label: m('player.captions', null, 'Captions'), url: base });
  return out;
}

function clearTracks() {
  if (!video) return;
  for (const tr of [...video.querySelectorAll('track')]) tr.remove();
  player.tracks = [];
}

function addTracks(v) {
  player.tracks = subtitleChoices(v);
  // The language picked last time comes back by itself.
  const want = load(STORE.subLang, '');
  const pick = want && player.tracks.find((x) => x.lang && x.lang.slice(0, 2) === want);
  if (pick) setSubtitle(pick.key, { remember: false });
  renderPlayer();
}

function setSubtitle(key, { remember = true } = {}) {
  if (!video) return;
  for (const tr of [...video.querySelectorAll('track')]) tr.remove();
  const choice = player.tracks.find((x) => x.key === key);
  player.subtitle = choice ? key : '';
  if (remember) save(STORE.subLang, choice?.lang ? choice.lang.slice(0, 2) : '');
  if (choice) {
    const tr = document.createElement('track');
    tr.kind = 'subtitles';
    tr.label = choice.label;
    if (choice.lang) tr.srclang = choice.lang;
    tr.src = choice.url;
    tr.default = true;
    video.appendChild(tr);
    tr.addEventListener('load', () => { if (tr.track) tr.track.mode = 'showing'; });
    if (tr.track) tr.track.mode = 'showing';
  }
  P.subs?.classList.toggle('is-on', !!choice);
  scheduleReport();
}

function subtitleMenu(x, y) {
  const entries = [
    { type: 'item', label: m('player.subsOff', null, 'Off'), checked: !player.subtitle, onClick: () => setSubtitle('') },
    ...player.tracks.map((tr) => ({ type: 'item', label: tr.label, checked: tr.key === player.subtitle, onClick: () => setSubtitle(tr.key) })),
  ];
  openContextMenu(entries, x, y);
}

function speedMenu(x, y) {
  openContextMenu(SPEEDS.map((s) => ({
    type: 'item', label: s === 1 ? m('player.normalSpeed', null, 'Normal') : `${s}×`, checked: s === player.rate, onClick: () => setRate(s),
  })), x, y);
}

/* ── The player overlay ─────────────────────────────────────── */

function ensurePlayer() {
  if (P.root || !tileEl) return;
  video = makeVideo();
  applyVolume();
  const root = document.createElement('div');
  root.className = 'videos-player';
  root.hidden = true;
  root.tabIndex = -1;
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', m('player.label', null, 'Video player'));

  const stage = document.createElement('div');
  stage.className = 'videos-stage';
  stage.appendChild(video);
  frame = document.createElement('iframe');
  frame.className = 'videos-embed';
  frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; picture-in-picture');
  frame.setAttribute('allowfullscreen', 'true');
  frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
  frame.setAttribute('title', 'YouTube');
  frame.addEventListener('load', onFrameLoad);
  stage.appendChild(frame);
  stage.addEventListener('click', (e) => {
    if (e.target !== video && e.target !== stage) return;
    if (P.root.classList.contains('is-idle')) { showControls(false); return; }
    togglePlay();
  });
  stage.addEventListener('dblclick', (e) => { if (e.target === video) setFullscreen(!player.fullscreen); });

  const busy = document.createElement('div');
  busy.className = 'videos-busy';
  busy.appendChild(spinner());

  const prep = document.createElement('div');
  prep.className = 'videos-prep';
  prep.hidden = true;

  /* Top: close and the title */
  const top = document.createElement('div');
  top.className = 'videos-ptop';
  const close = toolButton('ui/arrow-left', m('action.closePlayer', null, 'Close player'), () => {
    if (player.fullscreen) setFullscreen(false);
    closePlayer();
  });
  const text = document.createElement('div');
  text.className = 'videos-ptext';
  const title = document.createElement('div');
  title.className = 'videos-ptitle';
  const sub = document.createElement('div');
  sub.className = 'videos-psub';
  text.append(title, sub);
  // YouTube's player has its own controls: the window's fullscreen stays reachable up here.
  const topFull = toolButton('ui/expand', m('action.fullscreen', null, 'Fullscreen'), () => setFullscreen(!player.fullscreen));
  topFull.classList.add('videos-topfull');
  top.append(close, text, topFull);

  /* Bottom: the seek row and the controls */
  const bottom = document.createElement('div');
  bottom.className = 'videos-pbottom';
  const seekRow = document.createElement('div');
  seekRow.className = 'videos-seekrow';
  const timeNow = document.createElement('span');
  timeNow.className = 'videos-time';
  const seek = slider({ min: 0, max: 1000, step: 1, value: 0, onInput: (val) => {
    const d = video?.duration;
    if (Number.isFinite(d)) seekTo((val / 1000) * d);
  } });
  seek.classList.add('videos-seek');
  seek.setAttribute('aria-label', m('player.seek', null, 'Position'));
  const timeAll = document.createElement('span');
  timeAll.className = 'videos-time';
  seekRow.append(timeNow, seek, timeAll);

  const row = document.createElement('div');
  row.className = 'videos-controls';
  const prev = toolButton('ui/skip-previous', m('action.previous', null, 'Previous'), () => previous());
  prev.classList.add('videos-prevbtn');
  const back = toolButton('ui/rotate-left', m('action.back10', { n: SKIP_S }, `Back ${SKIP_S} seconds`), () => skip(-SKIP_S));
  const play = toolButton('ui/play', m('action.play', null, 'Play'), () => togglePlay(), { iconSize: 20 });
  play.classList.add('videos-playbtn');
  const fwd = toolButton('ui/rotate-right', m('action.forward10', { n: SKIP_S }, `Forward ${SKIP_S} seconds`), () => skip(SKIP_S));
  const nxt = toolButton('ui/skip-next', m('action.next', null, 'Next'), () => next());
  const mute = toolButton('ui/volume', m('action.mute', null, 'Mute'), () => setMuted(!player.muted));
  const vol = slider({ min: 0, max: 100, step: 1, value: Math.round(player.volume * 100), onInput: (val) => setVolume(val / 100) });
  vol.classList.add('videos-volume');
  vol.setAttribute('aria-label', m('player.volume', null, 'Volume'));
  const spacer = document.createElement('span');
  spacer.className = 'videos-spacer';
  const subs = toolButton('ui/subtitles', m('player.subtitles', null, 'Subtitles'), (e) => {
    e?.stopPropagation?.();
    const r = subs.getBoundingClientRect();
    subtitleMenu(r.left, r.top);
  });
  subs.setAttribute('aria-haspopup', 'menu');
  const speed = toolButton('ui/speed', m('player.speed', null, 'Speed'), (e) => {
    e?.stopPropagation?.();
    const r = speed.getBoundingClientRect();
    speedMenu(r.left, r.top);
  });
  speed.setAttribute('aria-haspopup', 'menu');
  speed.classList.add('videos-speed');
  const full = toolButton('ui/expand', m('action.fullscreen', null, 'Fullscreen'), () => setFullscreen(!player.fullscreen));
  row.append(prev, back, play, fwd, nxt, mute, vol, spacer, subs, speed, full);
  bottom.append(seekRow, row);

  root.append(stage, busy, prep, top, bottom);
  root.addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') wakeControls(); });
  root.addEventListener('keydown', onPlayerKey);
  bodyEl.appendChild(root);
  Object.assign(P, { root, stage, prep, title, sub, timeNow, timeAll, seek, prev, play, next: nxt, mute, vol, subs, speed, full, bottom });
}

function onPlayerKey(e) {
  if (!player.open || e.target?.closest?.('input[type=text], textarea')) return;
  const k = e.key;
  if (isYouTube(current()) && k !== 'Escape' && k !== 'f') return;
  let handled = true;
  if (k === ' ' || k === 'k') { if (e.target?.tagName !== 'BUTTON' || k === 'k') togglePlay(); else handled = false; }
  else if (k === 'ArrowLeft' || k === 'j') skip(-SKIP_S);
  else if (k === 'ArrowRight' || k === 'l') skip(SKIP_S);
  else if (k === 'ArrowUp') setVolume(player.volume + 0.05);
  else if (k === 'ArrowDown') setVolume(player.volume - 0.05);
  else if (k === 'f') setFullscreen(!player.fullscreen);
  else if (k === 'm') setMuted(!player.muted);
  else if (k === 'c') {
    const i = player.tracks.findIndex((x) => x.key === player.subtitle);
    const nextKey = player.tracks[i + 1]?.key || '';
    setSubtitle(nextKey);
  } else if (k === 'N' && e.shiftKey) next();
  else if (k === 'P' && e.shiftKey) previous();
  else if (k === 'Escape') {
    if (player.fullscreen) setFullscreen(false);
    else closePlayer();
  } else handled = false;
  if (handled) { e.preventDefault(); e.stopPropagation(); wakeControls(); }
}

function showControls(stay) {
  window.clearTimeout(hideTimer);
  P.root?.classList.remove('is-idle');
  if (!stay) wakeControls();
}

/** Controls show, then hide again after a while of playing. */
function wakeControls() {
  if (!P.root) return;
  P.root.classList.remove('is-idle');
  window.clearTimeout(hideTimer);
  if (!player.playing || player.preparing) return;
  hideTimer = window.setTimeout(() => {
    if (player.playing && !P.root?.matches?.(':focus-within .videos-pbottom *')) P.root?.classList.add('is-idle');
  }, HIDE_CONTROLS_MS);
}

function renderProgress() {
  if (!P.seek || !video) return;
  const d = Number.isFinite(video.duration) ? video.duration : (current()?.duration_ms || 0) / 1000;
  const pos = video.currentTime || 0;
  P.seek.value = String(d ? Math.round((pos / d) * 1000) : 0);
  P.seek.style.setProperty('--fill', `${d ? (pos / d) * 100 : 0}%`);
  P.timeNow.textContent = clock(pos);
  P.timeAll.textContent = d ? clock(d) : '–:––';
}

function renderVolume() {
  if (!P.vol) return;
  P.vol.value = String(Math.round((player.muted ? 0 : player.volume) * 100));
  const off = player.muted || player.volume === 0;
  setButtonIcon(P.mute, off ? 'hud/volume-muted' : 'ui/volume', off ? m('action.unmute', null, 'Unmute') : m('action.mute', null, 'Mute'));
}

function renderPlayer() {
  if (!P.root) return;
  const v = current();
  P.title.textContent = v ? videoTitle(v) : '';
  P.sub.textContent = v ? videoSub(v) : '';
  P.prev.disabled = !v;
  P.next.disabled = player.index >= player.queue.length - 1;
  P.subs.hidden = !player.tracks.length;
  P.subs.classList.toggle('is-on', !!player.subtitle);
  renderVolume();
  renderProgress();
}

/* ── Reporting what plays ───────────────────────────────────── */

function nowPlayingState() {
  const v = current();
  if (!v || !player.open) return { kind: 'none', playing: false };
  const tr = player.tracks.find((x) => x.key === player.subtitle);
  return {
    kind: 'video',
    playing: player.playing,
    video_id: v.id,
    title: videoTitle(v),
    show: v.show || '',
    source: v.source || '',
    position_s: video ? video.currentTime || 0 : 0,
    duration_s: video && Number.isFinite(video.duration) ? video.duration : (v.duration_ms || 0) / 1000,
    volume: player.volume,
    muted: player.muted,
    rate: player.rate,
    fullscreen: player.fullscreen,
    subtitles: tr ? tr.label : '',
    queue_length: player.queue.length,
    queue_index: player.index,
  };
}

let reportPending = 0;
function scheduleReport() {
  window.clearTimeout(reportPending);
  reportPending = window.setTimeout(() => {
    void send('/api/videos/state', nowPlayingState()).catch(() => {});
  }, 400);
  window.clearInterval(reportTimer);
  reportTimer = player.playing ? window.setInterval(() => void send('/api/videos/state', nowPlayingState()).catch(() => {}), REPORT_MS) : 0;
}

/* ── Watched, favourites, lists ─────────────────────────────── */

async function setWatched(items, on) {
  try {
    await send('/api/videos/watched', { ids: items.map((v) => v.id), watched: on });
    for (const v of items) { v.watched = on; v.resume_ms = 0; }
    toast(on ? m('toast.markedWatched', null, 'Marked as watched') : m('toast.markedUnwatched', null, 'Marked as not watched'));
    void renderContent();
  } catch (e) { toast(e?.message || m('error.generic', null, 'Something went wrong'), { type: 'error' }); }
}

async function setFavorite(items, on) {
  try {
    await send('/api/videos/favorites', { ids: items.map((v) => v.id), favorite: on });
    for (const v of items) v.favorite = on;
    toast(on ? m('toast.favorited', null, 'Added to favourites') : m('toast.unfavorited', null, 'Removed from favourites'));
    if (ui.section === 'library' && ui.libView === 'favorites') void renderContent();
  } catch (e) { toast(e?.message || m('error.generic', null, 'Something went wrong'), { type: 'error' }); }
}

async function watchLater(items) {
  try {
    await send('/api/videos/later', { video_ids: items.map((v) => v.id) });
    toast(m('toast.later', null, 'Added to Watch later'));
  } catch (e) { toast(e?.message || m('error.generic', null, 'Something went wrong'), { type: 'error' }); }
}

async function addToList(list, items) {
  try {
    await send(`/api/videos/lists/${encodeURIComponent(list.id)}/videos`, { video_ids: items.map((v) => v.id) });
    toast(m('toast.addedTo', { name: listName(list) }, `Added to ${listName(list)}`));
  } catch (e) { toast(e?.message || m('error.generic', null, 'Something went wrong'), { type: 'error' }); }
}

async function createList(items = []) {
  const name = (await promptDialog(m('lists.newPrompt', null, 'Name of the new list'), ''))?.trim();
  if (!name) return null;
  try {
    const data = await send('/api/videos/lists', { name });
    if (items.length && data?.id) await addToList({ id: data.id, name }, items);
    if (ui.section === 'lists' && !ui.detail) void renderContent();
    return data?.id || null;
  } catch (e) {
    toast(e?.message || m('error.generic', null, 'Something went wrong'), { type: 'error' });
    return null;
  }
}

const listName = (l) => (l.kind === 'later' ? m('lists.later', null, 'Watch later') : l.name);

async function listMenuItems(items) {
  let lists = [];
  try { lists = (await get('/api/videos/lists'))?.lists || []; } catch (_) { /* none */ }
  return [
    ...lists.filter((l) => l.kind !== 'later').map((l) => ({ type: 'item', label: listName(l), icon: 'ui/list', onClick: () => void addToList(l, items) })),
    { type: 'item', label: m('lists.new', null, 'New list…'), icon: 'ui/plus', onClick: () => void createList(items) },
  ];
}

/** Discover videos become rows (stored, playable) before anything else. */
async function resolveDiscover(items) {
  const data = await send('/api/videos/discover/resolve', { ids: items.map((x) => x.id) });
  const videos = data?.videos || [];
  if (!videos.length) throw new Error(m('discover.unavailable', null, 'This video is not available right now'));
  return videos;
}

async function withResolved(items, fn) {
  try {
    await fn(await resolveDiscover(items));
  } catch (e) {
    toast(e?.message || m('discover.unavailable', null, 'This video is not available right now'), { type: 'error' });
  }
}

/** The menu for a library video (or a list's row with `list`). */
async function videoMenu(v, items, i, x, y, opts = {}) {
  const entries = [
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => playQueue(items, { start: i }) },
  ];
  if (v.resume_ms > 0) entries.push({ type: 'item', label: m('action.playFromStart', null, 'Play from the start'), icon: 'ui/refresh', onClick: () => playQueue(items, { start: i, position: 0 }) });
  entries.push(
    { type: 'separator' },
    { type: 'item', label: v.watched ? m('action.markUnwatched', null, 'Mark as not watched') : m('action.markWatched', null, 'Mark as watched'), icon: 'ui/check', onClick: () => void setWatched([v], !v.watched) },
    { type: 'item', label: v.favorite ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite'), icon: 'ui/star', onClick: () => void setFavorite([v], !v.favorite) },
  );
  if (!opts.list || opts.list.kind !== 'later') entries.push({ type: 'item', label: m('lists.addLater', null, 'Watch later'), icon: 'ui/history', onClick: () => void watchLater([v]) });
  const add = await listMenuItems([v]);
  entries.push({ type: 'separator' }, ...add);
  if (opts.list) {
    entries.push({ type: 'separator' }, {
      type: 'item', label: m('lists.remove', null, 'Remove from this list'), icon: 'ui/close', onClick: async () => {
        await send(`/api/videos/lists/${encodeURIComponent(opts.list.id)}/remove`, { positions: [i] }).catch(() => {});
        void renderContent();
      },
    });
  }
  if (v.show && !(ui.detail?.kind === 'show' && ui.detail.name === v.show)) {
    entries.push({ type: 'item', label: m('action.openShow', null, 'Open the show'), icon: 'ui/layers', onClick: () => openDetail({ kind: 'show', name: v.show }) });
  }
  if (v.page_url) entries.push({ type: 'item', label: m('discover.openPage', { source: sourceName(v.source) }, `Open on ${sourceName(v.source)}`), icon: 'ui/link', onClick: () => openLink(v.page_url) });
  openContextMenu(entries, x, y);
}

async function discoverMenu(d, items, i, x, y) {
  const entries = [
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => void playDiscover(d) },
    { type: 'item', label: m('discover.details', null, 'Details'), icon: 'ui/info', onClick: () => openDetail({ kind: 'dvideo', item: d }) },
    { type: 'separator' },
    { type: 'item', label: m('lists.addLater', null, 'Watch later'), icon: 'ui/history', onClick: () => void withResolved([d], (rows) => watchLater(rows)) },
    { type: 'item', label: m('lists.addTo', null, 'Add to list…'), icon: 'ui/list', onClick: () => void withResolved([d], async (rows) => {
      const entriesList = await listMenuItems(rows);
      openContextMenu(entriesList, x, y);
    }) },
  ];
  if (d.page_url) entries.push({ type: 'separator' }, { type: 'item', label: m('discover.openPage', { source: sourceName(d.source) }, `Open on ${sourceName(d.source)}`), icon: 'ui/link', onClick: () => openLink(d.page_url) });
  openContextMenu(entries, x, y);
}

async function playDiscover(d) {
  await withResolved([d], (rows) => playQueue(rows, { start: 0 }));
}

function openLink(url) {
  try { openUrl(url); } catch (_) { window.open(url, '_blank', 'noopener'); }
}

/* ── Cards and rows ─────────────────────────────────────────── */

function longPress(el, fn) {
  let timer = 0;
  let fired = 0;
  const clear = () => { window.clearTimeout(timer); timer = 0; };
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    clear();
    const x = e.clientX;
    const y = e.clientY;
    timer = window.setTimeout(() => { fired = Date.now(); fn(x, y); }, 520);
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave', 'pointermove']) {
    el.addEventListener(type, (e) => { if (type !== 'pointermove' || Math.abs(e.movementX || 0) + Math.abs(e.movementY || 0) > 3) clear(); });
  }
  el.addEventListener('click', (e) => { if (Date.now() - fired < 700) { e.stopImmediatePropagation?.(); e.preventDefault(); } }, true);
  return () => Date.now() - fired < 900;
}

/**
 * A 16:9 card that acts on a tap: a thumbnail (or an icon), the title and a
 * muted line, a progress bar for a started video, a menu button for the rest
 * (also right-click and press and hold).
 */
function card({ title, subtitle, src, fallbackIcon = 'ui/video', duration, fraction = 0, watched = false, onOpen, onMenu, current: isCurrent = false }) {
  let justHeld = () => false;
  const cell = mediaCard({
    title, subtitle, src, duration, className: 'videos-card', prefix: 'videos-card',
    onClick: (e) => { if (!e?.target?.closest?.('.videos-card-more')) onOpen(); },
  });
  cell.classList.toggle('is-current', isCurrent);
  cell.classList.toggle('is-watched', watched);
  const art = cell.querySelector?.('.videos-card-art');
  if (art) {
    const fallback = () => { if (!art.querySelector('.videos-card-icon')) art.appendChild(icon(fallbackIcon, { size: 26, className: 'videos-card-icon' })); };
    const img = art.querySelector('img');
    if (img) img.addEventListener('error', fallback);
    else fallback();
    if (fraction > 0) {
      const bar = document.createElement('span');
      bar.className = 'videos-card-bar';
      const fill = document.createElement('span');
      fill.style.width = `${Math.min(100, Math.max(2, fraction * 100))}%`;
      bar.appendChild(fill);
      art.appendChild(bar);
    }
    if (watched) {
      const tick = document.createElement('span');
      tick.className = 'videos-card-watched';
      tick.title = m('meta.watched', null, 'Watched');
      tick.appendChild(icon('ui/check', { size: 12 }));
      art.appendChild(tick);
    }
  }
  if (onMenu) {
    cell.addEventListener('contextmenu', (e) => { e.preventDefault(); if (!justHeld()) onMenu(e.clientX, e.clientY); });
    const more = toolButton('ui/more', m('action.more', null, 'More'), (e) => {
      e?.stopPropagation?.();
      const r = more.getBoundingClientRect();
      onMenu(r.left, r.bottom);
    }, { iconSize: 14, className: 'videos-card-more' });
    more.addEventListener('keydown', (e) => e.stopPropagation());
    cell.appendChild(more);
    justHeld = longPress(cell, (x, y) => onMenu(x, y));
  }
  return cell;
}

const fractionOf = (v) => (v.duration_ms > 0 && v.resume_ms > 0 ? v.resume_ms / v.duration_ms : 0);

function videoCard(v, items, i, opts = {}) {
  const c = card({
    title: videoTitle(v),
    subtitle: opts.sub ? opts.sub(v) : videoSub(v),
    src: v.thumb_url,
    duration: v.duration_ms ? clock(v.duration_ms / 1000) : '',
    fraction: fractionOf(v),
    watched: !!v.watched,
    current: current()?.id === v.id,
    onOpen: () => playQueue(items, { start: i }),
    onMenu: (x, y) => void videoMenu(v, items, i, x, y, opts),
  });
  c.dataset.videoId = v.id;
  return c;
}

function discoverCard(d, i, f) {
  const c = card({
    title: d.title || m('unknown.title', null, 'Untitled'),
    subtitle: [d.author, d.year || ''].filter(Boolean).join(' · ') || sourceName(d.source),
    src: d.artwork,
    duration: d.duration_s ? clock(d.duration_s) : '',
    onOpen: () => openDetail({ kind: 'dvideo', item: d }),
    onMenu: (x, y) => void discoverMenu(d, f?.items || [d], i, x, y),
  });
  c.dataset.discoverId = d.id;
  return c;
}

function grid(cells) {
  const el = document.createElement('div');
  el.className = 'videos-grid';
  el.append(...cells);
  void listReveal(cells);
  return el;
}

function videoGrid(items, opts = {}) {
  return grid(items.map((v, i) => videoCard(v, items, i, opts)));
}

function showCard(s) {
  const watchedAll = s.episodes > 0 && s.watched >= s.episodes;
  return card({
    title: s.name,
    subtitle: episodeCount(s.episodes),
    src: s.thumb_url,
    fallbackIcon: 'ui/layers',
    watched: watchedAll,
    fraction: s.episodes ? Math.min(1, s.watched / s.episodes) : 0,
    onOpen: () => openDetail({ kind: 'show', name: s.name }),
    onMenu: (x, y) => openContextMenu([
      { type: 'item', label: m('action.playNext', null, 'Play the next episode'), icon: 'ui/play', disabled: !s.next_id, onClick: () => void playShow(s.name) },
      { type: 'item', label: m('action.openShow', null, 'Open the show'), icon: 'ui/layers', onClick: () => openDetail({ kind: 'show', name: s.name }) },
    ], x, y),
  });
}

/** The show's episodes from the next one to watch. */
async function playShow(name, fromId = null) {
  const data = await get(`/api/videos/show?${qs({ name })}`);
  const eps = data?.episodes || [];
  const id = fromId || data?.next_id;
  const start = Math.max(0, eps.findIndex((e) => e.id === id));
  playQueue(eps, { start });
}

function sectionTitle(text) {
  const el = document.createElement('div');
  el.className = 'videos-section-title';
  el.textContent = text;
  return el;
}

function statusBox(node) {
  const wrap = document.createElement('div');
  wrap.className = 'videos-status';
  wrap.appendChild(node);
  return wrap;
}

function failBox(e) {
  return statusBox(emptyState({
    icon: 'ui/warning',
    title: m('error.load', null, 'Could not load this'),
    body: e?.message || m('error.tryAgain', null, 'Try again in a moment'),
  }));
}

function emptyBox(title, body, iconName = 'ui/video') {
  return statusBox(emptyState({ icon: iconName, title, body }));
}

function skeletonCards(n) {
  return Array.from({ length: n }, () => {
    const c = document.createElement('div');
    c.className = 'videos-skel';
    c.setAttribute('aria-hidden', 'true');
    for (const cls of ['videos-skel-art', 'videos-skel-line', 'videos-skel-line is-short']) {
      const part = document.createElement('div');
      part.className = cls;
      c.appendChild(part);
    }
    return c;
  });
}

/**
 * A paged grid: skeletons first, then the first page; more pages load as the
 * scroll nears the end. `fetchPage(offset)` answers `{ items, more }`.
 */
function startFeed({ pageSize, fetchPage, idOf, cell, empty, error }) {
  const node = document.createElement('div');
  node.className = 'videos-browse';
  const gridEl = document.createElement('div');
  gridEl.className = 'videos-grid';
  gridEl.setAttribute('aria-busy', 'true');
  gridEl.append(...skeletonCards(8));
  node.appendChild(gridEl);
  const f = { token: ui.renderToken, node, grid: gridEl, pageSize, fetchPage, idOf, cell, empty, error, items: [], seen: new Set(), offset: 0, done: false, loading: false };
  feed = f;
  void loadFeed(f, true);
  return node;
}

async function loadFeed(f, first = false) {
  if (f.loading || f.done) return;
  f.loading = true;
  const skel = first ? [] : skeletonCards(4);
  f.grid.append(...skel);
  try {
    const { items = [], more = true } = await f.fetchPage(f.offset);
    f.offset += f.pageSize;
    const fresh = items.filter((x) => {
      const id = f.idOf(x);
      if (f.seen.has(id)) return false;
      f.seen.add(id);
      return true;
    });
    if (first) f.grid.textContent = '';
    skel.forEach((x) => x.remove());
    if (!more || items.length < f.pageSize || !fresh.length) f.done = true;
    const start = f.items.length;
    f.items.push(...fresh);
    const cells = fresh.map((x, i) => f.cell(x, start + i, f));
    f.grid.append(...cells);
    if (first) void listReveal(cells);
    if (first && !f.items.length) {
      f.grid.classList.add('is-status');
      f.grid.appendChild(f.empty());
    }
  } catch (e) {
    skel.forEach((x) => x.remove());
    if (first) {
      f.grid.textContent = '';
      f.grid.classList.add('is-status');
      f.grid.appendChild(f.error(e));
    }
    f.done = true;
  } finally {
    f.loading = false;
    f.grid.removeAttribute('aria-busy');
  }
  requestAnimationFrame(() => maybeMore());
}

function maybeMore() {
  if (!feed || !scrollEl || feed.done || feed.loading || feed.token !== ui.renderToken) return;
  if (!scrollEl.contains?.(feed.node) && scrollEl.firstChild !== feed.node) return;
  const left = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  if (left < 600) void loadFeed(feed);
}

/** A grid of library videos for a view, paged. */
function libraryFeed(view, opts = {}) {
  return startFeed({
    pageSize: PAGE,
    idOf: (v) => v.id,
    fetchPage: async (offset) => {
      const data = await get(`/api/videos/videos?${qs({ view, limit: PAGE, offset })}`);
      return { items: data?.videos || [] };
    },
    cell: (v, i, f) => videoCard(v, f.items, i, opts),
    empty: () => emptyBox(opts.emptyTitle || m('empty.view', null, 'Nothing here yet'), opts.emptyBody || ''),
    error: failBox,
  });
}

/* ── Navigation ─────────────────────────────────────────────── */

function libLabel(v) {
  return m(`view.${v.id}`, null, v.fb);
}

function renderNav() {
  if (!navEl) return;
  navEl.textContent = '';
  if (ui.section !== 'library') return;
  for (const v of LIB_VIEWS) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'videos-nav-item';
    item.dataset.view = v.id;
    const on = v.id === ui.libView && !ui.detail && !ui.query;
    item.classList.toggle('is-active', on);
    item.setAttribute('aria-current', String(on));
    item.append(icon(v.icon, { size: 16 }));
    const label = document.createElement('span');
    label.textContent = libLabel(v);
    item.appendChild(label);
    item.addEventListener('click', () => selectView(v.id));
    navEl.appendChild(item);
  }
}

function selectView(id) {
  ui.libView = id;
  save(STORE.libView, id);
  ui.detail = null;
  ui.trail = [];
  clearQuery();
  renderNav();
  panes?.show('content');
  void renderContent();
  syncBack();
}

function clearQuery() {
  if (!ui.query) return;
  ui.query = '';
  if (search) search.input.value = '';
}

function buildPanes() {
  if (!bodyEl) return;
  const want = ui.section === 'library' ? 'library' : 'single';
  if (panes && panesKind === want) return;
  panes?.destroy?.();
  panesKind = want;
  if (navEl) navEl.hidden = want !== 'library';
  panes = paneStack(bodyEl, {
    panes: want === 'library'
      ? [{ id: 'nav', el: navEl }, { id: 'content', el: contentEl, back: false }]
      : [{ id: 'content', el: contentEl }],
  });
}

function syncBack() {
  if (!backBtn) return;
  const toRail = ui.section === 'library' && !!panes?.isStacked?.() && !!panes?.isOpen?.('content');
  backBtn.hidden = !(ui.detail || toRail);
  const head = backBtn.parentElement;
  if (head && !ui.detail && !toRail && !headActionsEl?.children.length) head.hidden = true;
  else if (head) head.hidden = false;
  if (ui.detail && !releaseDetailBack) {
    releaseDetailBack = pushBack(() => {
      if (!ui.detail) return false;
      goBack();
      return true;
    });
  } else if (!ui.detail && releaseDetailBack) {
    releaseDetailBack();
    releaseDetailBack = null;
  }
}

function onBack() {
  if (ui.detail) goBack();
  else panes?.back?.();
  syncBack();
}

const DETAIL_SECTION = { show: 'library', folder: 'library', settings: 'library', dvideo: 'discover', list: 'lists', ytopic: 'home' };

function applySection(section) {
  ui.section = SECTIONS.includes(section) ? section : 'home';
  save(STORE.section, ui.section);
  if (search) {
    search.input.placeholder = {
      home: m('search.home', null, 'Search YouTube and your videos'),
      library: m('search.library', null, 'Films, shows, videos'),
      discover: m('search.discover', null, 'Search free videos'),
      lists: m('search.library', null, 'Films, shows, videos'),
    }[ui.section];
  }
  sectionSwitch?.setValue(ui.section, { silent: true });
  if (rescanBtn) rescanBtn.hidden = ui.section !== 'library';
  if (foldersBtn) foldersBtn.hidden = ui.section !== 'library';
  tileEl?.classList.toggle('videos-tile--norail', ui.section !== 'library');
  tileEl?.classList.toggle('videos-tile--home', ui.section === 'home');
  buildPanes();
}

function setSection(section) {
  ui.backHome = false;
  applySection(section);
  ui.detail = null;
  ui.trail = [];
  clearQuery();
  renderNav();
  void renderContent();
  syncBack();
}

function openDetail(detail) {
  const want = DETAIL_SECTION[detail.kind] || ui.section;
  if (ui.section !== want) {
    // A page opened from the home goes back to the home.
    const fromHome = ui.section === 'home';
    applySection(want);
    ui.detail = null;
    ui.trail = [];
    ui.backHome = fromHome;
  }
  if (ui.detail) ui.trail.push(ui.detail);
  ui.detail = detail;
  renderNav();
  if (ui.section === 'library') panes?.show('content');
  void renderContent();
  syncBack();
}

function goBack() {
  if (!ui.trail.length && ui.backHome && ui.section !== 'home') {
    ui.backHome = false;
    setSection('home');
    return;
  }
  ui.detail = ui.trail.pop() || null;
  renderNav();
  void renderContent();
  syncBack();
}

/**
 * The pane's head. Only an open item (a show, a folder, a list, a video's
 * page) has a title: the rail and the bar already name the section, so a
 * section's view shows its actions alone, or no head at all.
 */
function setHead(title, sub = '', actions = []) {
  if (!headTitleEl) return;
  const content = !!ui.detail;
  headTitleEl.textContent = content ? title : '';
  headTitleEl.hidden = !content || !title;
  headTitleEl.toggleAttribute?.('data-content-title', content);
  headSubEl.textContent = content ? sub : '';
  headSubEl.hidden = !content || !sub;
  headActionsEl.textContent = '';
  const list = actions.filter(Boolean);
  headActionsEl.append(...list);
  syncBack();
}

/* ── Content ────────────────────────────────────────────────── */

async function renderContent() {
  if (!scrollEl) return;
  const token = ++ui.renderToken;
  const stale = () => token !== ui.renderToken || !scrollEl;
  feed = null;
  renderFilters();
  const browsing = ui.section === 'discover' && !ui.detail;
  tileEl?.classList.toggle('videos-tile--browsing', browsing);
  scrollEl.textContent = '';
  if (!browsing) scrollEl.appendChild(statusBox(spinner()));
  try {
    let node;
    const d = ui.detail;
    if (d?.kind === 'settings') node = await renderSettings(stale);
    else if (d?.kind === 'show') node = await renderShow(d, stale);
    else if (d?.kind === 'folder') node = await renderFolder(d.path, stale);
    else if (d?.kind === 'list') node = await renderList(d, stale);
    else if (d?.kind === 'dvideo') node = renderDVideo(d.item);
    else if (d?.kind === 'ytopic') node = await renderYtTopic(d, stale);
    else if (ui.section === 'home' && ui.query) node = await renderHomeSearch(stale);
    else if (ui.section === 'home') node = await renderShowcase(stale);
    else if (ui.section === 'discover') node = renderDiscover();
    else if (ui.query) node = await renderSearch(stale);
    else if (ui.section === 'lists') node = await renderLists(stale);
    else node = await renderLibraryView(stale);
    if (stale()) return;
    scrollEl.textContent = '';
    if (node) scrollEl.appendChild(node);
    scrollEl.scrollTop = 0;
  } catch (e) {
    if (stale()) return;
    scrollEl.textContent = '';
    scrollEl.appendChild(failBox(e));
  }
}

function libraryMeta() {
  const s = ui.status;
  if (s?.scan?.running) {
    const sc = s.scan;
    return sc.total ? m('scan.progress', { done: sc.done, total: sc.total }, `Scanning ${sc.done} of ${sc.total}`) : m('scan.running', null, 'Scanning…');
  }
  const sum = s?.summary;
  return sum ? videoCount(sum.videos || 0) : '';
}

/** No videos yet: the bar's folders and rescan buttons are the way on. */
function emptyLibrary() {
  return statusBox(emptyState({
    icon: 'ui/video',
    title: m('empty.library', null, 'No videos yet'),
    body: m('empty.libraryBody', null, 'Videos in your Videos folder show up here. Add other folders or scan again.'),
  }));
}

async function renderLibraryView(stale) {
  const v = LIB_VIEWS.find((x) => x.id === ui.libView) || LIB_VIEWS[0];
  setHead(libLabel(v), libraryMeta());
  if (!ui.status) await refreshStatus();
  if (stale()) return null;
  setHead(libLabel(v), libraryMeta());
  if (!ui.status?.summary?.videos && !ui.status?.scan?.running) return emptyLibrary();
  switch (v.id) {
    case 'overview': return renderOverview(stale);
    case 'continue': return libraryFeed('continue', { emptyTitle: m('empty.continue', null, 'Nothing to continue'), emptyBody: m('empty.continueBody', null, 'Videos you stop halfway wait here.') });
    case 'films': return libraryFeed('films');
    case 'recent': return libraryFeed('recent', { emptyTitle: m('empty.recent', null, 'Nothing watched yet') });
    case 'favorites': return libraryFeed('favorites', { emptyTitle: m('empty.favorites', null, 'No favourites yet'), emptyBody: m('empty.favoritesBody', null, 'Mark videos with the star in their menu.') });
    case 'shows': return renderShows(stale);
    case 'folders': return renderFolder('', stale);
    default: return null;
  }
}

async function renderOverview(stale) {
  const [cont, added, shows] = await Promise.all([
    get(`/api/videos/videos?${qs({ view: 'continue', limit: 12 })}`).catch(() => null),
    get(`/api/videos/videos?${qs({ view: 'added', limit: 24 })}`).catch(() => null),
    get('/api/videos/shows').catch(() => null),
  ]);
  if (stale()) return null;
  const wrap = document.createElement('div');
  wrap.className = 'videos-home';
  const c = cont?.videos || [];
  if (c.length) wrap.append(sectionTitle(m('view.continue', null, 'Continue watching')), videoGrid(c));
  const s = (shows?.shows || []).slice().sort((a, b) => String(b.last_played || '').localeCompare(String(a.last_played || ''))).slice(0, 12);
  if (s.length) wrap.append(sectionTitle(m('view.shows', null, 'Shows')), grid(s.map(showCard)));
  const a = added?.videos || [];
  if (a.length) wrap.append(sectionTitle(m('view.added', null, 'Recently added')), videoGrid(a));
  if (!wrap.children.length) return emptyLibrary();
  return wrap;
}

async function renderShows(stale) {
  const data = await get('/api/videos/shows');
  if (stale()) return null;
  const shows = data?.shows || [];
  if (!shows.length) return emptyBox(m('empty.shows', null, 'No shows yet'), m('empty.showsBody', null, 'Episodes named like “Show S01E02” are grouped into shows.'), 'ui/layers');
  return grid(shows.map(showCard));
}

function detailHero({ src, title, meta, wide = false, fallbackIcon = 'ui/video' }) {
  const hero = document.createElement('div');
  hero.className = 'videos-hero';
  hero.dataset.contentTitle = '';
  const art = document.createElement('div');
  art.className = `videos-hero-art${wide ? ' is-wide' : ''}`;
  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.onerror = () => { img.remove(); art.appendChild(icon(fallbackIcon, { size: 28 })); };
    art.appendChild(img);
  } else art.appendChild(icon(fallbackIcon, { size: 28 }));
  const text = document.createElement('div');
  text.className = 'videos-hero-text';
  const h = document.createElement('div');
  h.className = 'videos-hero-title';
  h.textContent = title;
  h.hidden = !title;
  const sub = document.createElement('div');
  sub.className = 'videos-hero-meta';
  sub.textContent = meta;
  text.append(h, sub);
  hero.append(art, text);
  return hero;
}

/** Episode rows: thumbnail, number and title, a progress bar, the length. */
function episodeList(eps, onPlay, opts = {}) {
  const el = document.createElement('div');
  el.className = 'videos-rows';
  el.setAttribute('role', 'list');
  eps.forEach((v, i) => {
    const row = document.createElement('div');
    row.className = 'videos-row';
    row.setAttribute('role', 'listitem');
    row.tabIndex = 0;
    row.dataset.videoId = v.id;
    row.classList.toggle('is-current', current()?.id === v.id);
    row.classList.toggle('is-watched', !!v.watched);
    const art = document.createElement('div');
    art.className = 'videos-row-art';
    if (v.thumb_url) {
      const img = document.createElement('img');
      img.src = v.thumb_url;
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => { img.remove(); art.appendChild(icon('ui/video', { size: 18 })); };
      art.appendChild(img);
    } else art.appendChild(icon('ui/video', { size: 18 }));
    const f = fractionOf(v);
    if (f > 0) {
      const bar = document.createElement('span');
      bar.className = 'videos-card-bar';
      const fill = document.createElement('span');
      fill.style.width = `${Math.min(100, Math.max(2, f * 100))}%`;
      bar.appendChild(fill);
      art.appendChild(bar);
    }
    const main = document.createElement('div');
    main.className = 'videos-row-main';
    const name = document.createElement('div');
    name.className = 'videos-row-title';
    name.textContent = videoTitle(v);
    const sub = document.createElement('div');
    sub.className = 'videos-row-sub';
    sub.textContent = [opts.numbered ? episodeTag(v) : videoSub(v), v.duration_ms ? clock(v.duration_ms / 1000) : '', v.watched ? m('meta.watched', null, 'Watched') : ''].filter(Boolean).join(' · ');
    main.append(name, sub);
    const more = toolButton('ui/more', m('action.more', null, 'More'), (e) => {
      e?.stopPropagation?.();
      const r = more.getBoundingClientRect();
      void videoMenu(v, eps, i, r.left, r.bottom, opts);
    });
    row.append(art, main, more);
    const play = () => onPlay(i);
    row.addEventListener('click', play);
    row.addEventListener('keydown', (e) => {
      if (e.target !== row) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); }
    });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); void videoMenu(v, eps, i, e.clientX, e.clientY, opts); });
    el.appendChild(row);
  });
  return el;
}

async function renderShow(d, stale) {
  const data = await get(`/api/videos/show?${qs({ name: d.name })}`);
  if (stale()) return null;
  const eps = data?.episodes || [];
  const seasons = data?.seasons || [];
  const nextEp = eps.find((e) => e.id === data?.next_id);
  const watched = eps.filter((e) => e.watched).length;
  const playNext = nextEp && toolButton('ui/play', nextEp.resume_ms > 0
    ? m('action.resumeEpisode', { ep: episodeTag(nextEp) }, `Resume ${episodeTag(nextEp)}`)
    : m('action.playEpisode', { ep: episodeTag(nextEp) || videoTitle(nextEp) }, `Play ${episodeTag(nextEp) || videoTitle(nextEp)}`), () => playQueue(eps, { start: eps.indexOf(nextEp) }));
  setHead(d.name, `${episodeCount(eps.length)} · ${m('meta.watchedOf', { n: watched, total: eps.length }, `${watched} of ${eps.length} watched`)}`, [playNext]);
  const wrap = document.createElement('div');
  // The head names the show; the hero is the episode up next, a tap plays it.
  if (nextEp) {
    const hero = detailHero({ src: nextEp.thumb_url, title: videoTitle(nextEp), meta: [m('meta.upNext', null, 'Up next'), episodeTag(nextEp), nextEp.duration_ms ? clock(nextEp.duration_ms / 1000) : ''].filter(Boolean).join(' · '), wide: true, fallbackIcon: 'ui/layers' });
    hero.classList.add('is-playable');
    hero.querySelector?.('.videos-hero-art')?.addEventListener('click', () => playQueue(eps, { start: eps.indexOf(nextEp) }));
    wrap.appendChild(hero);
  }
  if (!eps.length) { wrap.appendChild(emptyBox(m('empty.view', null, 'Nothing here yet'), '')); return wrap; }
  let season = d.season ?? (nextEp ? nextEp.season : seasons[0]);
  if (!seasons.includes(season)) season = seasons[0];
  const listHolder = document.createElement('div');
  const drawSeason = () => {
    const list = seasons.length > 1 ? eps.filter((e) => e.season === season) : eps;
    listHolder.textContent = '';
    listHolder.appendChild(episodeList(list, (i) => playQueue(eps, { start: eps.indexOf(list[i]) }), { numbered: true }));
  };
  if (seasons.length > 1) {
    const row = document.createElement('div');
    row.className = 'videos-chips';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', m('meta.seasons', null, 'Seasons'));
    const chips = seasons.map((s) => {
      const c = chip({
        label: s ? m('meta.season', { n: s }, `Season ${s}`) : m('meta.specials', null, 'Extras'),
        active: s === season,
        onClick: () => {
          season = s;
          d.season = s;
          chips.forEach((x, i) => x.setActive?.(seasons[i] === s));
          drawSeason();
        },
      });
      c.dataset.season = String(s);
      return c;
    });
    row.append(...chips);
    wrap.appendChild(row);
  }
  drawSeason();
  wrap.appendChild(listHolder);
  return wrap;
}

async function renderFolder(path, stale) {
  const data = await get(`/api/videos/folders?${qs({ path })}`);
  if (stale()) return null;
  const isRoot = !data?.path;
  const vids = data?.videos || [];
  const playAll = vids.length ? toolButton('ui/play', m('action.playAll', null, 'Play all'), () => playQueue(vids, { start: 0 })) : null;
  if (isRoot) setHead(m('view.folders', null, 'Folders'), libraryMeta());
  else setHead(data.name || data.display, data.display || '', [playAll]);
  const wrap = document.createElement('div');
  const folders = data?.folders || [];
  if (folders.length) {
    const list = document.createElement('div');
    list.className = 'videos-folders';
    for (const f of folders) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'videos-folder';
      row.dataset.path = f.path;
      const name = document.createElement('span');
      name.className = 'videos-row-title';
      name.textContent = f.name;
      const count = document.createElement('span');
      count.className = 'videos-row-sub';
      count.textContent = f.videos != null ? videoCount(f.videos) : '';
      row.append(icon('ui/folder', { size: 18 }), name, count, icon('ui/chevron-right', { size: 14 }));
      row.addEventListener('click', () => openDetail({ kind: 'folder', path: f.path }));
      list.appendChild(row);
    }
    wrap.appendChild(list);
  }
  if (vids.length) wrap.appendChild(videoGrid(vids));
  if (!folders.length && !vids.length) wrap.appendChild(emptyBox(m('empty.folder', null, 'No videos in this folder'), ''));
  return wrap;
}

async function renderSearch(stale) {
  const q = ui.query;
  setHead(m('search.results', { q }, `“${q}”`));
  const data = await get(`/api/videos/search?${qs({ q })}`);
  if (stale()) return null;
  const vids = data?.videos || [];
  const shows = data?.shows || [];
  const wrap = document.createElement('div');
  if (shows.length) wrap.append(sectionTitle(m('view.shows', null, 'Shows')), grid(shows.map(showCard)));
  if (vids.length) wrap.append(sectionTitle(m('view.videos', null, 'Videos')), videoGrid(vids));
  if (!wrap.children.length) {
    const box = emptyBox(m('search.none', null, 'Nothing found in your videos'), '', 'ui/search');
    const actions = document.createElement('div');
    actions.className = 'videos-status-actions';
    actions.append(toolButton('ui/network', m('search.tryDiscover', null, 'Search free videos'), () => {
      const query = q;
      applySection('discover');
      ui.detail = null;
      ui.trail = [];
      ui.query = query;
      if (search) search.input.value = query;
      renderNav();
      void renderContent();
      syncBack();
    }));
    box.appendChild(actions);
    wrap.appendChild(box);
  }
  return wrap;
}

/* ── Home: the showcase that opens with the window ─────────── */

const ytThumbHi = (v) => `https://i.ytimg.com/vi/${encodeURIComponent(ytId(v))}/maxresdefault.jpg`;
const durationOf = (v) => v.duration || (v.duration_s ? clock(v.duration_s) : v.duration_ms ? clock(v.duration_ms / 1000) : '');

/** The menu of a YouTube video: play, keep for later, add to a list, YouTube's page. */
async function ytMenu(v, items, i, x, y) {
  const one = [{ id: `youtube:${ytId(v)}` }];
  openContextMenu([
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => playQueue(items, { start: i }) },
    { type: 'separator' },
    { type: 'item', label: m('lists.addLater', null, 'Watch later'), icon: 'ui/history', onClick: () => void withResolved(one, (rows) => watchLater(rows)) },
    { type: 'item', label: m('lists.addTo', null, 'Add to list…'), icon: 'ui/list', onClick: () => void withResolved(one, async (rows) => openContextMenu(await listMenuItems(rows), x, y)) },
    { type: 'separator' },
    { type: 'item', label: m('discover.openPage', { source: 'YouTube' }, 'Open on YouTube'), icon: 'ui/link', onClick: () => openLink(v.page_url || `https://www.youtube.com/watch?v=${ytId(v)}`) },
  ], x, y);
}

/** A card for a shelf: YouTube videos play at once (the shelf goes on after them). */
function ytShelfCard(v, items, i) {
  return shelfCard({
    title: v.title || m('unknown.title', null, 'Untitled'),
    subtitle: [v.channel || v.author, v.views].filter(Boolean).join(' · '),
    src: v.thumbnail || v.artwork,
    badge: 'YouTube',
    duration: durationOf(v),
    current: isYouTube(current()) && ytId(current()) === ytId(v),
    onClick: () => playQueue(items, { start: i }),
    onMenu: (x, y) => void ytMenu(v, items, i, x, y),
  });
}

function discoverShelfCard(d, items, i) {
  return shelfCard({
    title: d.title || m('unknown.title', null, 'Untitled'),
    subtitle: [d.show || d.author, d.year || ''].filter(Boolean).join(' · ') || sourceName(d.source),
    src: d.artwork,
    badge: sourceName(d.source),
    duration: durationOf(d),
    onClick: () => openDetail({ kind: 'dvideo', item: d }),
    onMenu: (x, y) => void discoverMenu(d, items, i, x, y),
  });
}

function libraryShelfCard(v, items, i) {
  return shelfCard({
    title: videoTitle(v),
    subtitle: videoSub(v),
    src: v.thumb_url || v.artwork || v.thumbnail,
    badge: v.source ? sourceName(v.source) : '',
    duration: durationOf(v),
    progress: fractionOf(v),
    fallbackIcon: 'ui/video',
    current: current()?.id === v.id,
    onClick: () => playQueue(items, { start: i }),
    onMenu: (x, y) => void videoMenu(v, items, i, x, y),
  });
}

/** A YouTube home shelf's title: why it is there. */
function ytSectionTitle(sec) {
  const topic = String(sec.topic || '');
  if (sec.kind === 'trending') return m('home.trending', null, 'Trending');
  if (sec.kind === 'because') return m('home.because', { topic }, `Because you watched ${topic}`);
  return topic ? topic.charAt(0).toUpperCase() + topic.slice(1) : m('home.forYou', null, 'For you');
}

/**
 * The home: topic chips (fixed ones and the YouTube topics the user returns
 * to), a banner with what the suggestions pick, then shelves: continue
 * watching, the YouTube shelves, shows, the newest video podcast episodes,
 * classic films, NASA and TED. Each shelf fills its own slot when its source
 * answers, so a slow one never holds the others back.
 */
async function renderShowcase(stale) {
  setHead('', '');
  if (!ui.status) void refreshStatus();
  const root = document.createElement('div');
  root.className = 'videos-showcase';

  const chips = document.createElement('div');
  chips.className = 'videos-home-chips';
  const addChip = (label, onClick, active = false) => chips.appendChild(chip({ label, active, onClick }));
  addChip(m('home.forYou', null, 'For you'), null, true);
  addChip(m('home.yourVideos', null, 'Your videos'), () => setSection('library'));
  addChip(m('discover.view.films', null, 'Films'), () => openDiscover('archive', 'films'));
  addChip(m('home.podcasts', null, 'Podcasts'), () => openDiscover('podcast', 'latest'));
  addChip('TED', () => openDiscover('ted', 'latest'));
  root.appendChild(chips);

  const heroSlot = document.createElement('div');
  heroSlot.className = 'videos-hero-slot';
  root.appendChild(heroSlot);
  const slot = () => { const el = document.createElement('div'); el.className = 'videos-shelf-slot'; root.appendChild(el); return el; };
  const slots = { cont: slot(), yt: slot(), shows: slot(), films: slot(), podcast: slot(), yt2: slot(), nasa: slot(), ted: slot() };
  const put = (key, node) => { if (!stale() && node) { slots[key].textContent = ''; slots[key].appendChild(node); } };
  const browse = (source, view, limit = 16) => get(`/api/videos/discover/browse?${qs({ source, view, limit })}`).then((d) => d?.videos || []);

  let heroDone = false;
  const setHero = (items) => {
    if (heroDone || stale() || !items.length) return;
    heroDone = true;
    heroSlot.textContent = '';
    heroSlot.appendChild(heroBanner({ items, className: 'videos-home-hero' }));
  };

  const yt = get(`/api/videos/youtube/home?${qs({ per_topic: 14, max_topics: 5 })}`).then((home) => {
    if (stale()) return;
    for (const c of (home?.chips || []).slice(0, 8)) addChip(c.name, () => openDetail({ kind: 'ytopic', name: c.name }));
    const sections = (home?.sections || []).filter((x) => x.videos?.length);
    const first = sections[0]?.videos || [];
    const picks = first.slice(0, 5);
    setHero(picks.map((v, i) => ({
      image: ytThumbHi(v),
      fallback: v.thumbnail,
      kicker: m('home.picked', null, 'Picked for you'),
      kickerIcon: 'ui/youtube',
      title: v.title,
      meta: [v.channel, durationOf(v), v.views].filter(Boolean).join(' · '),
      actions: [
        { label: m('action.watch', null, 'Watch'), icon: 'ui/play', primary: true, onClick: () => playQueue(first, { start: i }) },
        { label: m('home.later', null, 'Later'), icon: 'ui/plus', onClick: () => void withResolved([{ id: `youtube:${ytId(v)}` }], (rows) => watchLater(rows)) },
      ],
    })));
    // Two YouTube shelves up top, the rest after the films and podcasts.
    const wrap = document.createElement('div');
    const later = document.createElement('div');
    sections.forEach((sec, k) => {
      const vids = k === 0 ? sec.videos.slice(5) : sec.videos;
      if (!vids.length) return;
      (k < 2 ? wrap : later).appendChild(shelf({ title: ytSectionTitle(sec), items: vids.map((v, i) => ytShelfCard(v, vids, i)) }));
    });
    put('yt', wrap.children.length ? wrap : null);
    put('yt2', later.children.length ? later : null);
  }).catch(() => {});

  const cont = get(`/api/videos/videos?${qs({ view: 'continue', limit: 16 })}`).then((d) => {
    const vids = d?.videos || [];
    if (vids.length) put('cont', shelf({ title: m('view.continue', null, 'Continue watching'), items: vids.map((v, i) => libraryShelfCard(v, vids, i)) }));
  }).catch(() => {});

  const shows = get('/api/videos/shows').then((d) => {
    const list = (d?.shows || []).slice().sort((a, b) => String(b.last_played || '').localeCompare(String(a.last_played || ''))).slice(0, 16);
    if (!list.length) return;
    put('shows', shelf({ title: m('view.shows', null, 'Shows'), items: list.map((x) => shelfCard({
      title: x.name,
      subtitle: episodeCount(x.episodes),
      src: x.thumb_url,
      fallbackIcon: 'ui/layers',
      progress: x.episodes ? Math.min(1, x.watched / x.episodes) : 0,
      onClick: () => openDetail({ kind: 'show', name: x.name }),
    })) }));
  }).catch(() => {});

  const films = browse('archive', 'films').then((vids) => {
    if (vids.length) put('films', shelf({ title: m('home.classics', null, 'Classic films'), items: vids.map((d, i) => discoverShelfCard(d, vids, i)) }));
    return vids;
  }).catch(() => []);
  const podcast = browse('podcast', 'latest').then((vids) => {
    if (vids.length) put('podcast', shelf({ title: m('home.podcastsNew', null, 'New in video podcasts'), items: vids.map((d, i) => discoverShelfCard(d, vids, i)) }));
  }).catch(() => {});
  const nasa = browse('nasa', 'space').then((vids) => {
    if (vids.length) put('nasa', shelf({ title: m('home.space', null, 'From space'), items: vids.map((d, i) => discoverShelfCard(d, vids, i)) }));
  }).catch(() => {});
  const ted = browse('ted', 'latest').then((vids) => {
    if (vids.length) put('ted', shelf({ title: m('home.ted', null, 'TED talks'), items: vids.map((d, i) => discoverShelfCard(d, vids, i)) }));
  }).catch(() => {});

  // Without YouTube (offline, blocked), the banner shows classic films instead.
  void Promise.allSettled([yt, films]).then(async () => {
    if (heroDone || stale()) return;
    const vids = await films;
    setHero(vids.slice(0, 5).map((d) => ({
      image: d.artwork,
      kicker: sourceName(d.source),
      kickerIcon: SOURCE_ICON[d.source] || 'ui/video',
      title: d.title,
      meta: [d.author, d.year || '', durationOf(d)].filter(Boolean).join(' · '),
      actions: [
        { label: m('action.watch', null, 'Watch'), icon: 'ui/play', primary: true, onClick: () => void playDiscover(d) },
        { label: m('discover.details', null, 'Details'), icon: 'ui/info', onClick: () => openDetail({ kind: 'dvideo', item: d }) },
      ],
    })));
  });
  void Promise.allSettled([yt, cont, shows, films, podcast, nasa, ted]).then(() => {
    if (stale() || heroDone || root.querySelector('.ui-shelf')) return;
    root.appendChild(emptyBox(m('home.empty', null, 'Nothing to show yet'), m('discover.offlineAll', null, 'The free video sources did not answer. Try again in a moment.'), 'ui/video'));
  });
  return root;
}

function openDiscover(source, view) {
  Object.assign(ui.discover, { source, view });
  save(STORE.discover, ui.discover);
  setSection('discover');
}

/** One YouTube topic (a home chip): a grid of its videos. */
async function renderYtTopic(d, stale) {
  setHead(d.name, 'YouTube');
  const data = await get(`/api/videos/youtube/topic?${qs({ name: d.name })}`);
  if (stale()) return null;
  const vids = data?.videos || data?.results || [];
  if (!vids.length) return emptyBox(m('discover.none', null, 'No videos found'), '', 'ui/search');
  return ytGrid(vids);
}

function ytGrid(vids) {
  return grid(vids.map((v, i) => {
    const c = card({
      title: v.title || m('unknown.title', null, 'Untitled'),
      subtitle: [v.channel || v.author, v.views].filter(Boolean).join(' · '),
      src: v.thumbnail,
      duration: durationOf(v),
      onOpen: () => playQueue(vids, { start: i }),
      onMenu: (x, y) => void ytMenu(v, vids, i, x, y),
    });
    c.dataset.youtubeId = ytId(v);
    return c;
  }));
}

/** Searching from the home: your own videos first, then YouTube. */
async function renderHomeSearch(stale) {
  const q = ui.query;
  setHead('', '');
  const [mine, yt] = await Promise.allSettled([
    get(`/api/videos/search?${qs({ q })}`),
    get(`/api/videos/youtube/search?${qs({ q, limit: 24 })}`),
  ]);
  if (stale()) return null;
  const wrap = document.createElement('div');
  const lib = mine.status === 'fulfilled' ? mine.value : null;
  const shows = lib?.shows || [];
  const vids = lib?.videos || [];
  if (shows.length) wrap.append(sectionTitle(m('view.shows', null, 'Shows')), grid(shows.map(showCard)));
  if (vids.length) wrap.append(sectionTitle(m('home.yourVideos', null, 'Your videos')), videoGrid(vids));
  const ytv = yt.status === 'fulfilled' ? (yt.value?.results || yt.value?.videos || []) : [];
  if (ytv.length) wrap.append(sectionTitle('YouTube'), ytGrid(ytv));
  if (!wrap.children.length) wrap.appendChild(emptyBox(m('search.none', null, 'Nothing found in your videos'), '', 'ui/search'));
  return wrap;
}

/* ── Lists ──────────────────────────────────────────────────── */

async function renderLists(stale) {
  const data = await get('/api/videos/lists');
  if (stale()) return null;
  const lists = data?.lists || [];
  setHead(m('section.lists', null, 'Lists'), '', [toolButton('ui/plus', m('lists.new', null, 'New list…'), () => void createList())]);
  const cells = lists.map((l) => card({
    title: listName(l),
    subtitle: videoCount(l.videos || 0),
    src: l.thumb_url || '',
    fallbackIcon: l.kind === 'later' ? 'ui/history' : 'ui/list',
    onOpen: () => openDetail({ kind: 'list', id: l.id }),
    onMenu: l.kind === 'later' ? null : (x, y) => openContextMenu([
      { type: 'item', label: m('lists.rename', null, 'Rename'), icon: 'ui/pencil', onClick: () => void renameList(l) },
      { type: 'item', label: m('lists.delete', null, 'Delete'), icon: 'ui/trash', onClick: () => void deleteList(l) },
    ], x, y),
  }));
  if (!cells.length) return emptyBox(m('empty.lists', null, 'No lists yet'), '', 'ui/list');
  return grid(cells);
}

async function renameList(l) {
  const name = (await promptDialog(m('lists.renamePrompt', null, 'New name'), l.name))?.trim();
  if (!name || name === l.name) return;
  await send(`/api/videos/lists/${encodeURIComponent(l.id)}`, { name }, 'PUT').catch((e) => toast(e?.message || '', { type: 'error' }));
  void renderContent();
}

async function deleteList(l) {
  if (!(await confirmDialog(m('lists.deleteConfirm', { name: l.name }, `Delete the list “${l.name}”? The videos stay in your library.`)))) return;
  await send(`/api/videos/lists/${encodeURIComponent(l.id)}`, {}, 'DELETE').catch((e) => toast(e?.message || '', { type: 'error' }));
  if (ui.detail?.kind === 'list' && ui.detail.id === l.id) goBack();
  else void renderContent();
}

async function renderList(d, stale) {
  const data = await get(`/api/videos/lists/${encodeURIComponent(d.id)}`);
  if (stale()) return null;
  const list = { id: data.id, name: data.name, kind: data.kind };
  const vids = data?.videos || [];
  const actions = [
    vids.length ? toolButton('ui/play', m('action.playAll', null, 'Play all'), () => playQueue(vids, { start: 0 })) : null,
    list.kind !== 'later' ? toolButton('ui/pencil', m('lists.rename', null, 'Rename'), () => void renameList(list)) : null,
    list.kind !== 'later' ? toolButton('ui/trash', m('lists.delete', null, 'Delete'), () => void deleteList(list), { danger: true }) : null,
  ];
  setHead(listName(list), videoCount(vids.length), actions);
  if (!vids.length) {
    return list.kind === 'later'
      ? emptyBox(m('empty.later', null, 'Nothing to watch later'), m('empty.laterBody', null, 'Add videos from their menu; a video leaves the list once watched.'), 'ui/history')
      : emptyBox(m('empty.list', null, 'This list is empty'), m('empty.listBody', null, 'Add videos from their menu.'), 'ui/list');
  }
  return episodeList(vids, (i) => playQueue(vids, { start: i }), { list });
}

/* ── Discover ───────────────────────────────────────────────── */

function discoverSource() {
  return ui.sources.find((s) => s.id === ui.discover.source) || ui.sources[0];
}

function discoverViewId() {
  const src = discoverSource();
  return src.views.includes(ui.discover.view) ? ui.discover.view : src.views[0];
}

function saveDiscover(patch) {
  Object.assign(ui.discover, patch);
  save(STORE.discover, ui.discover);
  if (patch.view !== undefined || patch.source !== undefined) clearQuery();
  void renderContent();
}

async function loadSources() {
  try {
    const data = await get('/api/videos/discover/sources');
    if (Array.isArray(data?.sources) && data.sources.length) ui.sources = data.sources;
  } catch (_) { /* the built-in list stays */ }
}

function renderFilters() {
  if (!filtersEl) return;
  filtersEl.textContent = '';
  const show = ui.section === 'discover' && !ui.detail;
  filtersEl.hidden = !show;
  if (!show) return;
  const row = document.createElement('div');
  row.className = 'videos-chips videos-chips--scroll';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', m('filters', null, 'Filters'));
  row.style.flexWrap = 'nowrap';
  const src = discoverSource();
  const source = chip({ icon: SOURCE_ICON[src.id] || 'ui/network', label: src.name, onClick: () => {
    const r = source.getBoundingClientRect();
    openContextMenu(ui.sources.map((s) => ({
      type: 'item', label: s.name, icon: SOURCE_ICON[s.id] || 'ui/network', checked: s.id === src.id,
      onClick: () => saveDiscover({ source: s.id, view: '' }),
    })), r.left, r.bottom);
  } });
  source.classList.add('videos-source-chip');
  source.dataset.filter = 'source';
  source.setAttribute('aria-haspopup', 'menu');
  source.setAttribute('aria-label', `${m('discover.source', null, 'Source')}: ${src.name}`);
  row.appendChild(source);
  const view = discoverViewId();
  for (const v of src.views) {
    const c = chip({ label: viewLabel(v), active: v === view && !ui.query, onClick: () => saveDiscover({ view: v }) });
    c.dataset.view = v;
    row.appendChild(c);
  }
  filtersEl.appendChild(row);
}

function renderDiscover() {
  const src = discoverSource();
  const view = discoverViewId();
  setHead(src.name, '');
  return startFeed({
    pageSize: DISCOVER_PAGE,
    idOf: (d) => d.id,
    fetchPage: async (offset) => {
      const data = await get(`/api/videos/discover/browse?${qs({ source: src.id, view, q: ui.query, limit: DISCOVER_PAGE, offset })}`);
      return { items: data?.videos || [], more: !!data?.has_more };
    },
    cell: discoverCard,
    empty: () => emptyBox(m('discover.none', null, 'No videos found'), ui.query ? m('discover.noneQuery', { source: src.name }, `Try other words, or another source than ${src.name}.`) : '', 'ui/search'),
    error: (e) => failBox({ message: m('discover.offline', { source: src.name }, `${src.name} did not answer. Try again in a moment.`) || e?.message }),
  });
}

function licenceLine(d) {
  const line = document.createElement('div');
  line.className = 'videos-licence';
  line.appendChild(icon('ui/info', { size: 14 }));
  const text = d.license
    ? m('discover.licence', { name: d.license }, `Licence: ${d.license}`)
    : m('discover.streamOnly', { source: sourceName(d.source) }, `Free to watch from ${sourceName(d.source)}`);
  const url = d.license_url || d.page_url;
  if (url) {
    const a = document.createElement('a');
    a.className = 'videos-licence-link';
    a.setAttribute('href', url);
    a.setAttribute('rel', 'noopener');
    a.textContent = text;
    a.addEventListener('click', (e) => { e.preventDefault(); openLink(url); });
    line.appendChild(a);
  } else {
    const span = document.createElement('span');
    span.textContent = text;
    line.appendChild(span);
  }
  return line;
}

function renderDVideo(d) {
  const meta = [d.author, d.year || '', d.duration_s ? clock(d.duration_s) : '', sourceName(d.source)].filter(Boolean).join(' · ');
  const play = toolButton('ui/play', m('action.play', null, 'Play'), () => void playDiscover(d));
  const later = toolButton('ui/history', m('lists.addLater', null, 'Watch later'), () => void withResolved([d], (rows) => watchLater(rows)));
  const page = d.page_url ? toolButton('ui/link', m('discover.openPage', { source: sourceName(d.source) }, `Open on ${sourceName(d.source)}`), () => openLink(d.page_url)) : null;
  setHead(d.title || m('unknown.title', null, 'Untitled'), sourceName(d.source), [play, later, page]);
  const wrap = document.createElement('div');
  wrap.className = 'videos-dvideo';
  const hero = detailHero({ src: d.artwork, title: '', meta, wide: true });
  hero.querySelector?.('.videos-hero-art')?.addEventListener('click', () => void playDiscover(d));
  hero.classList.add('is-playable');
  wrap.append(hero, licenceLine(d));
  if (d.description) {
    const p = document.createElement('p');
    p.className = 'videos-description';
    p.textContent = d.description;
    wrap.appendChild(p);
  }
  return wrap;
}

/* ── Settings: the folders the library reads ────────────────── */

async function renderSettings(stale) {
  const data = await get('/api/videos/library/folders');
  if (stale()) return null;
  setHead(m('settings.title', null, 'Video folders'), '');
  const wrap = document.createElement('div');
  wrap.className = 'videos-settings';
  const folders = (data?.folders || []).map((f) => f.path);
  const list = document.createElement('div');
  list.className = 'videos-folders';
  const saveFolders = async (next) => {
    try {
      await send('/api/videos/library/folders', { folders: next }, 'PUT');
      ui.status = null;
      pollScan();
      void renderContent();
    } catch (e) { toast(e?.message || m('error.generic', null, 'Something went wrong'), { type: 'error' }); }
  };
  for (const f of data?.folders || []) {
    const row = document.createElement('div');
    row.className = 'videos-folder';
    const name = document.createElement('span');
    name.className = 'videos-row-title';
    name.textContent = f.display || f.path;
    const note = document.createElement('span');
    note.className = 'videos-row-sub';
    note.textContent = f.exists ? '' : m('settings.missing', null, 'Not found');
    const remove = toolButton('ui/close', m('settings.remove', null, 'Remove'), () => void saveFolders(folders.filter((p) => p !== f.path)));
    row.append(icon('ui/folder', { size: 18 }), name, note, remove);
    list.appendChild(row);
  }
  wrap.appendChild(list);
  const add = document.createElement('div');
  add.className = 'videos-folder-add';
  const field = input({ placeholder: m('settings.addPlaceholder', null, 'A folder in your home, e.g. Movies') });
  const addBtn = toolButton('ui/plus', m('settings.add', null, 'Add folder'), async () => {
    let p = field.value.trim();
    if (!p) {
      // Nothing typed: choose the folder in the shell's folder picker (a
      // shell without it keeps the typed path as the only way).
      const picker = await import('../../js/filePicker.js').catch(() => null);
      const picked = await picker?.pickFolder?.();
      if (picked == null) { field.focus(); return; }
      p = picked ? `~/${picked}` : '~';
    }
    field.value = '';
    if (!folders.includes(p)) void saveFolders([...folders, p]);
  });
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter') addBtn.click(); });
  add.append(field, addBtn);
  wrap.appendChild(add);
  if (data?.custom) {
    wrap.appendChild(toolButton('ui/undo', m('settings.reset', null, 'Back to the default folders'), () => void saveFolders([])));
  }
  return wrap;
}

/* ── Library status and scanning ────────────────────────────── */

async function refreshStatus() {
  try {
    ui.status = await get('/api/videos/library');
  } catch (_) { ui.status = ui.status || null; }
  rescanBtn?.classList.toggle('is-busy', !!ui.status?.scan?.running);
  return !!ui.status?.scan?.running;
}

function pollScan() {
  window.clearTimeout(scanTimer);
  scanTimer = window.setTimeout(async () => {
    const running = await refreshStatus();
    if (!tileEl) return;
    if (ui.section === 'library' && !ui.detail && !ui.query) {
      if (running) setHead(headTitleEl?.textContent || '', libraryMeta());
      else void renderContent();
    }
    if (running) pollScan();
  }, SCAN_POLL_MS);
}

async function startScan(full) {
  try {
    await send('/api/videos/library/scan', { full });
    toast(m('scan.started', null, 'Scanning your videos'));
    await refreshStatus();
    pollScan();
  } catch (e) { toast(e?.message || m('error.generic', null, 'Something went wrong'), { type: 'error' }); }
}

/* ── AI actions ─────────────────────────────────────────────── */

function control(command, value) {
  const num = Number(value);
  switch (command) {
    case 'play': resume(); break;
    case 'pause': pause(); break;
    case 'toggle': togglePlay(); break;
    case 'stop': closePlayer(); break;
    case 'next': next(); break;
    case 'previous': previous(); break;
    case 'seek': if (Number.isFinite(num)) seekTo(num); break;
    case 'forward': skip(Number.isFinite(num) && num > 0 ? num : SKIP_S); break;
    case 'back': skip(-(Number.isFinite(num) && num > 0 ? num : SKIP_S)); break;
    case 'volume': if (Number.isFinite(num)) setVolume(num / 100); break;
    case 'mute': setMuted(true); break;
    case 'unmute': setMuted(false); break;
    case 'fullscreen': setFullscreen(true); break;
    case 'exit_fullscreen': setFullscreen(false); break;
    case 'speed': if (Number.isFinite(num) && num > 0) setRate(num); break;
    case 'subtitles': {
      const want = String(value ?? '').toLowerCase().trim();
      if (!want || want === 'off' || want === 'false') { setSubtitle(''); break; }
      const pick = player.tracks.find((x) => x.lang.toLowerCase().startsWith(want.slice(0, 2)) || x.label.toLowerCase().includes(want)) || (want === 'on' ? player.tracks[0] : null);
      if (pick) setSubtitle(pick.key);
      break;
    }
    default: break;
  }
}

async function onAgentAction(a) {
  const d = a.data || {};
  switch (a.action) {
    case 'videos_play': {
      const items = await fetchVideos(d.video_ids || []);
      if (!items.length) return;
      await whenMounted();
      window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: VIDEOS_PLUGIN } }));
      playQueue(items, { start: d.start || 0, position: Number.isFinite(d.start_at_s) ? d.start_at_s : null, fullscreen: !!d.fullscreen });
      break;
    }
    case 'videos_control':
      control(d.command, d.value);
      break;
    case 'videos_lists':
    case 'videos_library':
      if (a.action === 'videos_library') { ui.status = null; void refreshStatus().then((r) => { if (r) pollScan(); }); }
      if (tileEl && !player.open) void renderContent();
      break;
    default:
      break;
  }
}

function onAgentActions(e) {
  for (const a of e.detail || []) {
    if (!a || typeof a !== 'object' || handledActions.has(a)) continue;
    handledActions.add(a);
    if (a.result !== 'ok' || !String(a.action || '').startsWith('videos_')) continue;
    void onAgentAction(a).catch(() => {});
  }
}

/* ── Mount ──────────────────────────────────────────────────── */

function stylesheetUrl() {
  try {
    const here = new URL(import.meta.url);
    const url = new URL('./plugin.css', here);
    url.search = here.search;
    return url.pathname.endsWith('/plugin.css') ? url.href : '/plugins/videos/plugin.css';
  } catch (_) {
    return '/plugins/videos/plugin.css';
  }
}

function ensureStylesheet() {
  const id = 'videos-plugin-css';
  const href = stylesheetUrl();
  const old = document.getElementById(id);
  if (old && old.getAttribute?.('href') === href) return;
  old?.remove?.();
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.setAttribute('href', href);
  link.href = href;
  document.head?.appendChild(link);
}

export function mountVideosTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = document.createElement('section');
  tileEl.className = 'tile videos-tile';
  tileEl.dataset.plugin = VIDEOS_PLUGIN;

  /* Window bar */
  const bar = document.createElement('div');
  bar.className = 'videos-bar';
  bar.dataset.windowBar = '';
  sectionSwitch = segmented({
    label: m('title', null, 'Videos'),
    options: [
      { value: 'home', label: m('section.home', null, 'Home'), icon: 'ui/home' },
      { value: 'library', label: m('section.library', null, 'Library'), icon: 'ui/video' },
      { value: 'discover', label: m('section.discover', null, 'Discover'), icon: 'ui/network' },
      { value: 'lists', label: m('section.lists', null, 'Lists'), icon: 'ui/list' },
    ],
    value: ui.section,
    onChange: (v) => setSection(v),
  });
  sectionSwitch.classList.add('videos-sections');
  sectionSwitch.dataset.keep = '';
  search = searchBar({
    placeholder: m('search.library', null, 'Films, shows, videos'),
    onClear: () => { ui.query = ''; renderNav(); void renderContent(); },
  });
  search.classList.add('videos-search');
  search.input.addEventListener('input', (e) => {
    window.clearTimeout(searchTimer);
    const value = e.target.value;
    searchTimer = window.setTimeout(() => {
      ui.query = value.trim();
      ui.detail = null;
      ui.trail = [];
      renderNav();
      if (ui.query && ui.section === 'library') panes?.show('content');
      void renderContent();
      syncBack();
    }, 350);
  });
  rescanBtn = toolButton('ui/refresh', m('action.rescan', null, 'Rescan'), () => void startScan(false));
  foldersBtn = toolButton('ui/folder', m('settings.title', null, 'Video folders'), () => openDetail({ kind: 'settings' }));
  bar.append(sectionSwitch, search, rescanBtn, foldersBtn);

  /* Body: rail and content; the player opens over both */
  const body = document.createElement('div');
  body.className = 'videos-body';
  navEl = document.createElement('nav');
  navEl.className = 'videos-nav';
  navEl.setAttribute('aria-label', m('title', null, 'Videos'));
  contentEl = document.createElement('div');
  contentEl.className = 'videos-content';
  const head = document.createElement('div');
  head.className = 'videos-head';
  head.dataset.paneBar = '';
  backBtn = toolButton('ui/arrow-left', m('action.back', null, 'Back'), () => onBack());
  backBtn.classList.add('videos-back');
  const headText = document.createElement('div');
  headText.className = 'videos-head-text';
  headTitleEl = document.createElement('div');
  headTitleEl.className = 'videos-head-title';
  headSubEl = document.createElement('div');
  headSubEl.className = 'videos-head-sub';
  headText.append(headTitleEl, headSubEl);
  headActionsEl = document.createElement('div');
  headActionsEl.className = 'videos-head-actions';
  head.append(backBtn, headText, headActionsEl);
  filtersEl = document.createElement('div');
  filtersEl.className = 'videos-filters';
  filtersEl.hidden = true;
  scrollEl = document.createElement('div');
  scrollEl.className = 'videos-scroll';
  scrollEl.addEventListener('scroll', () => maybeMore(), { passive: true });
  contentEl.append(head, filtersEl, scrollEl);
  body.append(navEl, contentEl);
  bodyEl = body;
  body.addEventListener('pane:change', () => syncBack());
  tileEl.append(bar, body);
  ensurePlayer();

  setSection(ui.section);
  void loadSources().then(() => { if (ui.section === 'discover' && tileEl) renderFilters(); });
  void refreshStatus().then((running) => {
    if (running) pollScan();
    if (ui.section === 'library' && !ui.detail && !ui.query) void renderContent();
  });
  catchUpAgentActions();
  const hit = takeHandOff();
  if (hit) void showSearchHit(hit);
  return tileEl;
}

function catchUpAgentActions() {
  const last = window.__lastAgentActions;
  if (Array.isArray(last) && last.length) onAgentActions({ detail: last });
}

export function unmountVideosTile() {
  if (player.open) closePlayer();
  window.clearTimeout(scanTimer);
  window.clearTimeout(searchTimer);
  window.clearInterval(reportTimer);
  window.clearTimeout(reportPending);
  reportTimer = 0;
  panes?.destroy?.();
  releaseDetailBack?.();
  releaseDetailBack = null;
  panesKind = '';
  feed = null;
  tileEl?.remove();
  tileEl = null;
  navEl = null;
  contentEl = null;
  scrollEl = null;
  filtersEl = null;
  bodyEl = null;
  panes = null;
  sectionSwitch = null;
  search = null;
  rescanBtn = null;
  foldersBtn = null;
  headTitleEl = null;
  video = null;
  frame = null;
  for (const k of Object.keys(P)) delete P[k];
  void send('/api/videos/state', { kind: 'none', playing: false }).catch(() => {});
}

export function getVideosTileElement() {
  return tileEl;
}

function whenMounted() {
  if (tileEl) return Promise.resolve();
  return new Promise((resolve) => {
    let tries = 0;
    const wait = () => {
      if (tileEl || ++tries > 40) { resolve(); return; }
      window.setTimeout(wait, 100);
    };
    wait();
  });
}

/** Files handed over by the Files app (`{ path }` or `{ paths }`). */
async function openFromFiles(d) {
  const paths = (Array.isArray(d?.paths) && d.paths.length ? d.paths : [d?.path]).filter(Boolean);
  if (!paths.length) return;
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: VIDEOS_PLUGIN } }));
  let items = [];
  try {
    const data = await send('/api/videos/open', { paths });
    items = data?.videos || [];
  } catch (_) { /* answered below */ }
  if (!items.length) {
    toast(m('toast.openFailed', null, 'This video could not be opened'), { type: 'error' });
    return;
  }
  await whenMounted();
  if (tileEl) playQueue(items, { start: 0 });
}

/* ── Opening a list, a show or a video from the desktop ─────── */

function searchHitOf(d) {
  if (!d || d.name !== VIDEOS_PLUGIN) return null;
  if (typeof d.list === 'string' && d.list) return { list: d.list };
  if (typeof d.show === 'string' && d.show) return { show: d.show };
  if (typeof d.play === 'string' && d.play) return { play: d.play };
  return null;
}

function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  const hit = searchHitOf(pending);
  if (!hit) return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? hit : null;
}

let lastPlayHit = { id: '', at: 0 };

/** Play one video by id (the desktop widget's play), once: the mount and
 *  the focus event both deliver the same hand-off. */
async function playFromHandOff(id) {
  if (lastPlayHit.id === id && Date.now() - lastPlayHit.at < 3000) return;
  lastPlayHit = { id, at: Date.now() };
  try {
    const data = await get(`/api/videos/videos?${qs({ ids: id })}`);
    const rows = data?.videos || [];
    if (rows.length && tileEl) playQueue(rows, { start: 0 });
  } catch (_) {
    toast(m('toast.openFailed', null, 'This video could not be opened'), { type: 'error' });
  }
}

function showSearchHit(hit) {
  if (!tileEl) return;
  if (hit.play) { void playFromHandOff(hit.play); return; }
  if (hit.list) openDetail({ kind: 'list', id: hit.list });
  else if (hit.show) openDetail({ kind: 'show', name: hit.show });
}

let wired = false;
export function wireVideosEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('fullscreen:change', onFullscreenChange);
  window.addEventListener('message', onEmbedMessage);
  window.addEventListener('plugin:focus', (e) => {
    const hit = searchHitOf(e.detail);
    if (!hit || !tileEl) return;
    if (window.__pendingPluginFocus?.name === VIDEOS_PLUGIN) window.__pendingPluginFocus = null;
    showSearchHit(hit);
  });
  onOpenFromFiles(VIDEOS_PLUGIN, (d) => openFromFiles(d));
}

export function videosContextMenu() {
  const v = current();
  return [
    {
      type: 'item',
      label: player.playing ? m('action.pause', null, 'Pause') : m('action.play', null, 'Play'),
      icon: player.playing ? 'ui/pause' : 'ui/play',
      disabled: !v,
      onClick: () => togglePlay(),
    },
    { type: 'item', label: m('action.fullscreen', null, 'Fullscreen'), icon: 'ui/expand', disabled: !v, onClick: () => setFullscreen(!player.fullscreen) },
    { type: 'item', label: m('action.closePlayer', null, 'Close player'), icon: 'ui/close', disabled: !player.open, onClick: () => closePlayer() },
    { type: 'separator' },
    { type: 'item', label: m('action.rescan', null, 'Rescan'), icon: 'ui/refresh', onClick: () => void startScan(false) },
  ];
}

/** For tests: the player's state, read only. */
export function _playerState() {
  return { ...player, queue: player.queue.map((v) => v.id), tracks: player.tracks.map((x) => x.key) };
}

export default {
  name: VIDEOS_PLUGIN,
  icon: 'ui/video',
  mount: mountVideosTile,
  unmount: unmountVideosTile,
  getElement: getVideosTileElement,
  wireEvents: wireVideosEvents,
  contextMenu: videosContextMenu,
};
