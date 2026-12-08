import {
  button, confirmDialog, controlButton, emptyState, field, hairlineList, hairlineRow, icon,
  keyValue, modal, promptDialog, pushBack, searchBar, spinner, toast, toggleRow, toolButton, getThemeManifest,
} from '../../ui/index.js';
/**
 * plugin.js — the Photos window: the photo library.
 *
 * Layout: the window bar (search, zoom out and in between years, months
 * and days, select, scan, settings), a rail of sections (Library,
 * Favourites, Videos, Recently added, Places, Albums, Trash: a column while
 * wide, a strip of icons in a narrow window or on a phone) and the main
 * pane. The main pane is a virtualised grid (model.js lays the groups out
 * as rows; only the rows in view exist in the DOM, so a library of tens of
 * thousands of photos scrolls smoothly), the Places map (Leaflet, the
 * desktop's own tiles, thumbnails clustered by pixel cell) with the list of
 * places, or the albums.
 *
 * A photo opens in the viewer, a lightbox over the window: zoom (wheel,
 * pinch, double click) and pan, swipe or arrow keys to move, the info
 * panel (EXIF, a map), slideshow, video playback, rotate, favourite,
 * share and export, add to an album, Edit, trash and restore.
 *
 * Edit opens the photo editor (`editor/`, formerly the Image plugin) as a
 * layer over the window, above the viewer, with its own bar and a Back.
 * Files' "open with" for pictures, a generated picture and the assistant's
 * `image_*` edits open it too, on that picture.
 *
 * Everything goes through `/api/photos/*` (docs/routes.md); the same
 * operations are agent tools, and their outcomes arrive as `agent:actions`:
 * `photos_show` opens the photos it found, the others reload the view.
 */

import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { onOpenFromFiles, downloadBlob } from '../../js/files.js';
import { compactToolbar } from '../../ui/compact.js';
import { ensureLeaflet } from '../../js/vendorLoader.js';
import { MAP_TILE_URL } from '../../js/map.js';
import * as M from './model.js';
import * as editor from './editor/editor.js';

export const PHOTOS_PLUGIN = 'photos';
const PREF_LEVEL = 'photos.level';
const SLIDE_MS = 4500;

/* ── State ──────────────────────────────────────────────────── */

let view = { kind: 'all' };      // { kind, albumId?, title?, filter?, prev? }
let items = [];                  // compact rows of the current view
let level = 'day';
let status = null;               // GET /api/photos/library
let albums = [];
let selecting = false;
const selection = new Set();
let anchorIndex = -1;
let loadSeq = 0;
let pollTimer = 0;
let searchTimer = 0;

/* ── DOM ────────────────────────────────────────────────────── */

let tileEl = null;
let searchEl = null;
let selectBtn = null;
let zoomInBtn = null;
let zoomOutBtn = null;
let railEl = null;
let statusEl = null;
let headEl = null;
let backBtn = null;
let titleEl = null;
let subEl = null;
let headActionsEl = null;
let selBarEl = null;
let selCountEl = null;
let selActionsEl = null;
let bodyEl = null;
let scrollEl = null;
let canvasEl = null;
let layout = null;
const rendered = new Map();      // key → element
let frame = 0;
let resizeObs = null;
let releaseBack = null;
let placesMap = null;
let editorEl = null;             // the editor layer, built on first use
let editorRelease = null;
let pendingEdit = null;          // { path, name } or { newest: true } before the window mounted

/* ── Helpers ────────────────────────────────────────────────── */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** An empty state in the plugin's own padded box. */
function emptyBox(node) {
  const box = el('div', 'photos-empty');
  box.appendChild(node);
  return box;
}

function isPhone() {
  return document.documentElement?.dataset?.phone === '1';
}

function errorToast(e, fallback) {
  toast((e && e.message) || fallback, { type: 'error' });
}

function ensureStylesheet() {
  const id = 'photos-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/photos/plugin.css';
  document.head.appendChild(link);
}

function thumbUrl(it, size = 256) {
  return `/api/photos/thumb/${it[M.ID]}?size=${size}&v=${encodeURIComponent(it[M.VER] || '')}`;
}

function locale() {
  return getLocale() || undefined;
}

function fmt(ts, opts) {
  try {
    return new Intl.DateTimeFormat(locale(), { timeZone: 'UTC', ...opts }).format(M.wallDate(ts));
  } catch {
    return new Date(ts * 1000).toISOString().slice(0, 10);
  }
}

function groupLabel(key, ts) {
  if (key.length === 4) return key;
  if (key.length === 7) return fmt(ts, { month: 'long', year: 'numeric' });
  return fmt(ts, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

function takenLabel(text) {
  const ts = M.parseWall(text);
  if (ts == null) return '';
  return fmt(ts, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/* ── API ────────────────────────────────────────────────────── */

function query(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v == null || v === '' || v === false) continue;
    q.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  return q.toString();
}

const api = {
  status: () => apiFetch('/api/photos/library').then((r) => r?.data || null),
  scan: (full = false) => apiFetch('/api/photos/library/scan', { method: 'POST', body: JSON.stringify({ full }) }).then((r) => r?.data),
  folders: (body) => apiFetch('/api/photos/library/folders', { method: 'POST', body: JSON.stringify(body) }).then((r) => r?.data),
  items: (params) => apiFetch(`/api/photos/items?${query(params)}`).then((r) => r?.data?.items || []),
  item: (id) => apiFetch(`/api/photos/items/${id}`).then((r) => r?.data),
  favorite: (ids, on) => apiFetch('/api/photos/favorite', { method: 'POST', body: JSON.stringify({ ids, on }) }),
  rotate: (id, turns) => apiFetch('/api/photos/rotate', { method: 'POST', body: JSON.stringify({ id, turns }) }).then((r) => r?.data),
  trash: (ids) => apiFetch('/api/photos/trash', { method: 'POST', body: JSON.stringify({ ids }) }).then((r) => r?.data),
  restore: (ids) => apiFetch('/api/photos/restore', { method: 'POST', body: JSON.stringify({ ids }) }).then((r) => r?.data),
  remove: (ids) => apiFetch('/api/photos/delete', { method: 'POST', body: JSON.stringify({ ids }) }).then((r) => r?.data),
  emptyTrash: () => apiFetch('/api/photos/trash/empty', { method: 'POST' }).then((r) => r?.data),
  places: () => apiFetch('/api/photos/places').then((r) => r?.data || { points: [], places: [] }),
  albums: () => apiFetch('/api/photos/albums').then((r) => r?.data?.albums || []),
  createAlbum: (name, ids = []) => apiFetch('/api/photos/albums', { method: 'POST', body: JSON.stringify({ name, ids }) }).then((r) => r?.data),
  updateAlbum: (id, body) => apiFetch(`/api/photos/albums/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteAlbum: (id) => apiFetch(`/api/photos/albums/${id}`, { method: 'DELETE' }),
  albumAdd: (id, ids) => apiFetch(`/api/photos/albums/${id}/add`, { method: 'POST', body: JSON.stringify({ ids }) }).then((r) => r?.data),
  albumRemove: (id, ids) => apiFetch(`/api/photos/albums/${id}/remove`, { method: 'POST', body: JSON.stringify({ ids }) }).then((r) => r?.data),
  exportZip: (ids) => apiFetch('/api/photos/export', { method: 'POST', body: JSON.stringify({ ids }), responseType: 'blob' }),
  exportTo: (ids, folder) => apiFetch('/api/photos/export', { method: 'POST', body: JSON.stringify({ ids, folder }) }).then((r) => r?.data),
};

/* ── Sections ───────────────────────────────────────────────── */

const SECTIONS = [
  { kind: 'all', icon: 'ui/image', key: 'section.library', fallback: 'Library' },
  { kind: 'favorites', icon: 'ui/star', key: 'section.favorites', fallback: 'Favourites' },
  { kind: 'videos', icon: 'ui/video', key: 'section.videos', fallback: 'Videos' },
  { kind: 'recent', icon: 'ui/history', key: 'section.recent', fallback: 'Recently added' },
  { kind: 'places', icon: 'ui/pin', key: 'section.places', fallback: 'Places' },
  { kind: 'albums', icon: 'ui/layers', key: 'section.albums', fallback: 'Albums' },
  { kind: 'trash', icon: 'ui/trash', key: 'section.trash', fallback: 'Trash' },
];

function sectionLabel(s) {
  return t(`plugin.photos.${s.key}`, null, s.fallback);
}

function railKind() {
  if (view.kind === 'album') return 'albums';
  if (view.kind === 'results' || view.kind === 'search') return view.prev?.kind === 'album' ? 'albums' : (view.prev?.kind || 'all');
  return view.kind;
}

function renderRail() {
  if (!railEl) return;
  const active = railKind();
  for (const btn of railEl.querySelectorAll('.photos-rail-item')) {
    const on = btn.dataset.kind === active;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-current', on ? 'page' : 'false');
  }
}

/** Whether a view lists photos in the grid. */
function isGridView(v = view) {
  return !['places', 'albums'].includes(v.kind);
}

/** The listing params of a grid view. */
function paramsOf(v) {
  switch (v.kind) {
    case 'favorites': return { view: 'favorites' };
    case 'videos': return { view: 'videos' };
    case 'recent': return { view: 'recent' };
    case 'trash': return { view: 'trash' };
    case 'album': return { album_id: v.albumId };
    case 'results': return v.filter || {};
    case 'search': return { q: v.query };
    default: return {};
  }
}

/** Day/month/year headers, or none (recent, trash). */
function viewLevel(v = view) {
  if (v.kind === 'recent' || v.kind === 'trash') return null;
  return level;
}

function viewTitle(v = view) {
  switch (v.kind) {
    case 'album': return albums.find((a) => a.id === v.albumId)?.name || t('plugin.photos.section.albums', null, 'Albums');
    case 'results': return v.title || t('plugin.photos.results', null, 'Results');
    case 'search': return t('plugin.photos.search.title', { query: v.query }, `Search: ${v.query}`);
    default: {
      const s = SECTIONS.find((x) => x.kind === v.kind) || SECTIONS[0];
      return sectionLabel(s);
    }
  }
}

function setView(next, { remember = true } = {}) {
  closeViewer();
  setSelecting(false);
  if (remember && (next.kind === 'album' || next.kind === 'results') && !next.prev) {
    next.prev = view.kind === 'search' ? view.prev || { kind: 'all' } : { ...view };
  }
  view = next;
  releaseBack?.();
  releaseBack = null;
  if (view.prev && (view.kind === 'album' || view.kind === 'results' || view.kind === 'search')) {
    releaseBack = pushBack(() => { goBack(); return true; });
  }
  renderRail();
  renderHead();
  void loadView();
}

function goBack() {
  if (view.kind === 'search') {
    searchEl?.input && (searchEl.input.value = '');
  }
  const prev = view.prev || { kind: 'all' };
  setView({ ...prev, prev: prev.prev }, { remember: false });
}

/* ── Header and selection bar ───────────────────────────────── */

function renderHead() {
  if (!headEl) return;
  titleEl.textContent = viewTitle();
  // A top-level section is already named by the selected rail item: no page
  // title or count (docs/core/ui-components.md, Window layout). An album, a
  // result set or a search is content and keeps its name.
  const content = view.kind === 'album' || view.kind === 'results' || view.kind === 'search';
  titleEl.hidden = !content;
  subEl.hidden = !content;
  headEl.toggleAttribute('data-content-title', content);
  backBtn.hidden = !view.prev;
  headActionsEl.textContent = '';
  const add = (iconName, key, fallback, onClick, opts = {}) => {
    headActionsEl.appendChild(toolButton(iconName, t(`plugin.photos.${key}`, null, fallback), onClick, opts));
  };
  if (isGridView() && view.kind !== 'trash') {
    add('ui/present', 'action.slideshow', 'Slideshow', () => { if (items.length) openViewer(0, { slideshow: true }); });
  }
  if (view.kind === 'album') {
    add('ui/pencil', 'album.rename', 'Rename album', () => void renameAlbum(view.albumId));
    add('ui/trash', 'album.delete', 'Delete album', () => void deleteAlbum(view.albumId), { danger: true });
  }
  if (view.kind === 'albums') {
    add('ui/plus', 'album.new', 'New album', () => void newAlbum());
  }
  if (view.kind === 'trash') {
    add('ui/trash', 'trash.empty', 'Empty trash', () => void emptyTrash(), { danger: true });
  }
  renderSub();
}

function renderSub() {
  if (!subEl) return;
  if (isGridView()) {
    subEl.textContent = tp('plugin.photos.count.items', items.length, { count: items.length }, `${items.length} items`);
  } else if (view.kind === 'albums') {
    subEl.textContent = tp('plugin.photos.count.albums', albums.length, { count: albums.length }, `${albums.length} albums`);
  } else {
    subEl.textContent = '';
  }
}

function setSelecting(on) {
  selecting = !!on;
  if (!on) selection.clear();
  anchorIndex = -1;
  tileEl?.classList.toggle('is-selecting', selecting);
  selectBtn?.setAttribute('aria-pressed', String(selecting));
  selectBtn?.classList.toggle('is-active', selecting);
  renderSelBar();
  refreshCells();
}

function renderSelBar() {
  if (!selBarEl) return;
  selBarEl.hidden = !selecting;
  if (!selecting) return;
  selCountEl.textContent = tp('plugin.photos.count.selected', selection.size, { count: selection.size }, `${selection.size} selected`);
  selActionsEl.textContent = '';
  const none = selection.size === 0;
  const add = (iconName, key, fallback, onClick, opts = {}) => {
    const b = toolButton(iconName, t(`plugin.photos.${key}`, null, fallback), onClick, opts);
    b.disabled = none && !opts.always;
    selActionsEl.appendChild(b);
  };
  add('ui/select-all', 'select.all', 'Select all', () => { items.forEach((it) => selection.add(it[M.ID])); renderSelBar(); refreshCells(); }, { always: true });
  if (view.kind === 'trash') {
    add('ui/undo', 'action.restore', 'Restore', () => void restoreIds([...selection]));
    add('ui/trash', 'action.deleteForever', 'Delete for good', () => void deleteForever([...selection]), { danger: true });
  } else {
    add('ui/star', 'action.favorite', 'Add to favourites', () => void setFavorite([...selection], true));
    add('ui/layers', 'action.addToAlbum', 'Add to album', () => void pickAlbum([...selection]));
    if (view.kind === 'album') {
      add('ui/minus', 'action.removeFromAlbum', 'Remove from album', () => void removeFromAlbum([...selection]));
    }
    add('ui/download', 'action.export', 'Export', (e) => exportMenu([...selection], e.currentTarget));
    add('ui/trash', 'action.trash', 'Move to trash', () => void trashIds([...selection]), { danger: true });
  }
  add('ui/check', 'select.done', 'Done', () => setSelecting(false), { always: true });
}

/* ── Loading ────────────────────────────────────────────────── */

async function loadView() {
  const seq = ++loadSeq;
  destroyPlacesMap();
  if (scrollEl) scrollEl.scrollTop = 0;
  if (view.kind === 'places') return renderPlaces(seq);
  if (view.kind === 'albums') {
    albums = await api.albums().catch(() => albums);
    if (seq !== loadSeq) return;
    renderHead();
    return renderAlbums();
  }
  showGridShell();
  canvasEl.textContent = '';
  rendered.clear();
  canvasEl.appendChild(el('div', 'photos-loading')).appendChild(spinner({ size: 22 }));
  try {
    if (view.kind === 'album' && !albums.length) albums = await api.albums().catch(() => []);
    const list = await api.items(paramsOf(view));
    if (seq !== loadSeq) return;
    items = list;
  } catch (e) {
    if (seq !== loadSeq) return;
    items = [];
    errorToast(e, t('plugin.photos.toast.loadFailed', null, 'Could not load photos'));
  }
  renderHead();
  renderGrid();
}

/** Reload the items in place (after an edit), keeping the scroll. */
async function refresh() {
  if (!tileEl) return;
  if (!isGridView()) return loadView();
  const top = scrollEl?.scrollTop || 0;
  const seq = ++loadSeq;
  try {
    const list = await api.items(paramsOf(view));
    if (seq !== loadSeq) return;
    items = list;
    const ids = new Set(items.map((it) => it[M.ID]));
    for (const id of [...selection]) if (!ids.has(id)) selection.delete(id);
  } catch (_) { return; }
  renderHead();
  renderGrid();
  if (scrollEl) scrollEl.scrollTop = top;
  renderSelBar();
}

async function loadStatus() {
  try {
    status = await api.status();
  } catch (_) {
    status = null;
  }
  renderStatus();
  if (status?.scan?.running) schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (!tileEl) return;
    const wasRunning = !!status?.scan?.running;
    await loadStatus();
    if (wasRunning && !status?.scan?.running) {
      void refresh();
      api.albums().then((a) => { albums = a; if (view.kind === 'albums') renderAlbums(); }).catch(() => {});
    } else if (status?.scan?.running && status.scan.done && isGridView() && !items.length) {
      void refresh();
    }
  }, 1500);
}

function renderStatus() {
  if (!statusEl) return;
  statusEl.textContent = '';
  const scan = status?.scan;
  if (scan?.running) {
    statusEl.appendChild(spinner({ size: 14 }));
    const text = scan.total
      ? t('plugin.photos.scan.progress', { done: scan.done, total: scan.total }, `Scanning ${scan.done} of ${scan.total}`)
      : t('plugin.photos.scan.listing', null, 'Looking for photos');
    statusEl.appendChild(el('span', 'photos-status-text', text));
    statusEl.title = text;
  } else if (status?.naming_places && status?.places_pending) {
    statusEl.appendChild(spinner({ size: 14 }));
    const text = t('plugin.photos.scan.places', null, 'Naming places');
    statusEl.appendChild(el('span', 'photos-status-text', text));
    statusEl.title = text;
  }
  statusEl.hidden = !statusEl.childNodes.length;
}

async function scanNow(full = false) {
  try {
    await api.scan(full);
    toast(t('plugin.photos.toast.scanning', null, 'Looking for new photos'), { type: 'info', duration: 2000 });
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.scanFailed', null, 'Could not scan'));
  }
  void loadStatus();
  schedulePoll();
}

/* ── The grid ───────────────────────────────────────────────── */

function showGridShell() {
  bodyEl.textContent = '';
  bodyEl.appendChild(scrollEl);
}

function emptyFor() {
  const searchy = view.kind === 'results' || view.kind === 'search';
  if (searchy) return emptyState({ icon: 'ui/search', title: t('plugin.photos.empty.noMatch', null, 'No photos match') });
  if (view.kind === 'favorites') return emptyState({ icon: 'ui/star', title: t('plugin.photos.empty.favorites', null, 'No favourites yet'), body: t('plugin.photos.empty.favoritesBody', null, 'Mark a photo with the star to find it here.') });
  if (view.kind === 'videos') return emptyState({ icon: 'ui/video', title: t('plugin.photos.empty.videos', null, 'No videos') });
  if (view.kind === 'trash') return emptyState({ icon: 'ui/trash', title: t('plugin.photos.empty.trash', null, 'The trash is empty') });
  if (view.kind === 'album') return emptyState({ icon: 'ui/layers', title: t('plugin.photos.empty.album', null, 'This album is empty'), body: t('plugin.photos.empty.albumBody', null, 'Select photos in the library and add them to the album.') });
  if (status?.scan?.running) return emptyState({ icon: 'ui/image', title: t('plugin.photos.scan.listing', null, 'Looking for photos') });
  return emptyState({
    icon: 'ui/image',
    title: t('plugin.photos.empty.title', null, 'No photos yet'),
    body: t('plugin.photos.empty.body', null, 'Photos in your Pictures folder and on plugged-in cameras appear here.'),
    action: button({ icon: 'ui/folder-plus', label: t('plugin.photos.settings.addFolder', null, 'Add a folder'), variant: 'secondary', size: 'sm', onClick: () => void addFolder() }),
  });
}

function renderGrid() {
  if (!canvasEl || !scrollEl) return;
  canvasEl.textContent = '';
  rendered.clear();
  if (!items.length) {
    layout = null;
    canvasEl.style.height = '';
    canvasEl.appendChild(emptyBox(emptyFor()));
    return;
  }
  const width = Math.max(1, scrollEl.clientWidth - 16);
  const lvl = viewLevel();
  const cols = M.columnsFor(width, M.targetCell(lvl || 'day', isPhone()), isPhone() ? 3 : 2);
  layout = M.layoutRows(M.groupItems(items, lvl), { width, cols, gap: lvl === 'year' ? 2 : 3, header: 44 });
  canvasEl.style.height = `${Math.ceil(layout.height) + 16}px`;
  renderVisible();
}

function scheduleVisible() {
  if (frame) return;
  frame = requestAnimationFrame(() => { frame = 0; renderVisible(); });
}

function renderVisible() {
  if (!layout || !scrollEl) return;
  const rows = M.visibleRows(layout.rows, scrollEl.scrollTop, scrollEl.clientHeight || 800, 600);
  const wanted = new Set();
  for (const row of rows) {
    if (row.type === 'header') {
      const key = `h:${row.group.key}`;
      wanted.add(key);
      if (!rendered.has(key)) {
        const h = headerEl(row);
        rendered.set(key, h);
        canvasEl.appendChild(h);
      }
      continue;
    }
    for (let i = row.start; i < row.end; i += 1) {
      const it = items[i];
      const key = `c:${it[M.ID]}`;
      wanted.add(key);
      let c = rendered.get(key);
      if (!c) {
        c = cellEl(it, i);
        rendered.set(key, c);
        canvasEl.appendChild(c);
      }
      const col = i - row.start;
      const x = 8 + col * (layout.cell + layout.gap);
      c.style.transform = `translate(${x}px, ${row.top}px)`;
      c.style.width = c.style.height = `${layout.cell}px`;
      c.dataset.index = String(i);
    }
  }
  for (const [key, node] of rendered) {
    if (!wanted.has(key)) { node.remove(); rendered.delete(key); }
  }
}

function headerEl(row) {
  const h = el('div', 'photos-group-head');
  h.style.transform = `translate(8px, ${row.top}px)`;
  const first = items[row.start];
  h.appendChild(el('span', 'photos-group-label', groupLabel(row.group.key, first[M.TS])));
  const n = row.group.end - row.group.start;
  h.appendChild(el('span', 'photos-group-count', String(n)));
  const pick = toolButton('ui/check', t('plugin.photos.select.group', null, 'Select these'), () => {
    const ids = items.slice(row.group.start, row.group.end).map((x) => x[M.ID]);
    const all = ids.every((id) => selection.has(id));
    if (!selecting) setSelecting(true);
    ids.forEach((id) => (all ? selection.delete(id) : selection.add(id)));
    renderSelBar();
    refreshCells();
  });
  pick.classList.add('photos-group-pick');
  h.appendChild(pick);
  return h;
}

function cellEl(it, index) {
  const c = controlButton();
  c.className = 'photos-cell';
  c.dataset.id = String(it[M.ID]);
  c.dataset.index = String(index);
  const size = layout && layout.cell * (window.devicePixelRatio || 1) > 300 ? 512 : 256;
  const img = el('img');
  img.alt = '';
  img.decoding = 'async';
  img.loading = 'lazy';
  img.draggable = false;
  img.src = thumbUrl(it, size);
  img.addEventListener('error', () => {
    c.classList.add('is-broken');
    img.remove();
    c.prepend(icon(it[M.KIND] ? 'ui/video' : 'ui/image', { size: 22 }));
  }, { once: true });
  c.appendChild(img);
  if (it[M.KIND] === 1) {
    const badge = el('span', 'photos-cell-video');
    badge.appendChild(icon('ui/play', { size: 12 }));
    if (it[M.DUR]) badge.appendChild(el('span', '', M.formatDuration(it[M.DUR])));
    c.appendChild(badge);
  }
  if (it[M.FAV]) {
    const fav = el('span', 'photos-cell-fav');
    fav.appendChild(icon('ui/star', { size: 13 }));
    c.appendChild(fav);
  }
  const check = el('span', 'photos-cell-check');
  check.appendChild(icon('ui/check', { size: 14 }));
  c.appendChild(check);
  const label = t(it[M.KIND] ? 'plugin.photos.cell.video' : 'plugin.photos.cell.photo',
    { date: fmt(it[M.TS], { day: 'numeric', month: 'long', year: 'numeric' }) },
    `${it[M.KIND] ? 'Video' : 'Photo'}, ${fmt(it[M.TS], { day: 'numeric', month: 'long', year: 'numeric' })}`);
  c.setAttribute('aria-label', label);
  paintCell(c, it);
  return c;
}

function paintCell(c, it) {
  const on = selection.has(it[M.ID]);
  c.classList.toggle('is-selected', on);
  if (selecting) c.setAttribute('aria-pressed', String(on));
  else c.removeAttribute('aria-pressed');
}

function refreshCells() {
  for (const [key, node] of rendered) {
    if (!key.startsWith('c:')) continue;
    const it = items[Number(node.dataset.index)];
    if (it) paintCell(node, it);
  }
}

function toggleSelect(index, shift) {
  const it = items[index];
  if (!it) return;
  if (shift && anchorIndex >= 0) {
    M.rangeIds(items, anchorIndex, index).forEach((id) => selection.add(id));
  } else if (selection.has(it[M.ID])) selection.delete(it[M.ID]);
  else selection.add(it[M.ID]);
  anchorIndex = index;
  renderSelBar();
  refreshCells();
}

function wireGrid() {
  let pressTimer = 0;
  let pressed = false;
  canvasEl.addEventListener('click', (e) => {
    const c = e.target.closest?.('.photos-cell');
    if (!c) return;
    if (pressed) { pressed = false; return; }
    const index = Number(c.dataset.index);
    if (selecting || e.shiftKey || e.ctrlKey || e.metaKey) {
      if (!selecting) setSelecting(true);
      toggleSelect(index, e.shiftKey);
    } else {
      openViewer(index);
    }
  });
  // A long press starts selecting (touch screens have no shift key).
  canvasEl.addEventListener('pointerdown', (e) => {
    const c = e.target.closest?.('.photos-cell');
    if (!c || e.button !== 0) return;
    pressed = false;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      pressed = true;
      if (!selecting) setSelecting(true);
      toggleSelect(Number(c.dataset.index), false);
    }, 520);
  });
  const cancel = () => clearTimeout(pressTimer);
  canvasEl.addEventListener('pointerup', cancel);
  canvasEl.addEventListener('pointercancel', cancel);
  canvasEl.addEventListener('pointermove', (e) => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 4) cancel(); });
  canvasEl.addEventListener('contextmenu', (e) => {
    const c = e.target.closest?.('.photos-cell');
    if (!c) return;
    e.preventDefault();
    const it = items[Number(c.dataset.index)];
    if (!it) return;
    const ids = selection.has(it[M.ID]) && selection.size ? [...selection] : [it[M.ID]];
    openContextMenu(cellMenu(Number(c.dataset.index), ids), e.clientX, e.clientY);
  });
  scrollEl.addEventListener('scroll', scheduleVisible, { passive: true });
  // Ctrl + wheel (and a trackpad pinch) zooms between years, months, days.
  scrollEl.addEventListener('wheel', (e) => {
    if (!e.ctrlKey || !isGridView() || !viewLevel()) return;
    e.preventDefault();
    const now = Date.now();
    if (now - (scrollEl._lastZoom || 0) < 280) return;
    scrollEl._lastZoom = now;
    setLevel(M.stepLevel(level, e.deltaY < 0 ? 1 : -1));
  }, { passive: false });
}

function cellMenu(index, ids) {
  const tr = (k, f) => t(`plugin.photos.${k}`, null, f);
  if (view.kind === 'trash') {
    return [
      { type: 'item', label: tr('action.restore', 'Restore'), icon: 'ui/undo', onClick: () => void restoreIds(ids) },
      { type: 'item', label: tr('action.deleteForever', 'Delete for good'), icon: 'ui/trash', onClick: () => void deleteForever(ids) },
    ];
  }
  const it = items[index];
  const entries = [
    { type: 'item', label: tr('action.open', 'Open'), icon: 'ui/expand', onClick: () => openViewer(index) },
    { type: 'item', label: it?.[M.FAV] ? tr('action.unfavorite', 'Remove from favourites') : tr('action.favorite', 'Add to favourites'), icon: 'ui/star', onClick: () => void setFavorite(ids, !it?.[M.FAV]) },
    { type: 'item', label: tr('action.addToAlbum', 'Add to album'), icon: 'ui/layers', onClick: () => void pickAlbum(ids) },
  ];
  if (view.kind === 'album') {
    entries.push({ type: 'item', label: tr('action.removeFromAlbum', 'Remove from album'), icon: 'ui/minus', onClick: () => void removeFromAlbum(ids) });
    if (ids.length === 1) entries.push({ type: 'item', label: tr('album.useAsCover', 'Use as album cover'), icon: 'ui/image', onClick: () => void setCover(view.albumId, ids[0]) });
  }
  entries.push(
    { type: 'item', label: tr('action.download', 'Download'), icon: 'ui/download', onClick: () => void download(ids) },
    { type: 'item', label: tr('action.copyTo', 'Copy to folder'), icon: 'ui/folder', onClick: () => void copyTo(ids) },
    { type: 'separator' },
    { type: 'item', label: tr('action.trash', 'Move to trash'), icon: 'ui/trash', onClick: () => void trashIds(ids) },
  );
  return entries;
}

function setLevel(next) {
  if (next === level) return;
  // Keep the photo at the top of the view in view.
  const top = scrollEl?.scrollTop || 0;
  let index = -1;
  if (layout) {
    const r = layout.rows[M.firstRowAt(layout.rows, top)];
    index = r ? r.start : -1;
  }
  level = next;
  try { localStorage.setItem(PREF_LEVEL, level); } catch (_) { /* private mode */ }
  paintZoom();
  renderGrid();
  if (index >= 0 && layout) {
    const row = M.rowOfItem(layout.rows, index);
    if (row) scrollEl.scrollTop = Math.max(0, row.top - 44);
    renderVisible();
  }
}

function paintZoom() {
  if (zoomInBtn) zoomInBtn.disabled = level === 'day';
  if (zoomOutBtn) zoomOutBtn.disabled = level === 'year';
}

/* ── Actions ────────────────────────────────────────────────── */

async function setFavorite(ids, on) {
  try {
    await api.favorite(ids, on);
    for (const it of items) if (ids.includes(it[M.ID])) it[M.FAV] = on ? 1 : 0;
    if (view.kind === 'favorites' && !on) await refresh();
    else {
      // Redraw only the cells that changed (their images stay cached).
      for (const id of ids) {
        const node = rendered.get(`c:${id}`);
        if (node) { node.remove(); rendered.delete(`c:${id}`); }
      }
      renderVisible();
    }
    viewerOnChange(ids);
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save'));
  }
}

async function trashIds(ids) {
  if (!ids.length) return;
  try {
    const r = await api.trash(ids);
    toast(tp('plugin.photos.toast.trashed', r?.trashed || 0, { count: r?.trashed || 0 }, `Moved ${r?.trashed || 0} to the trash`), { type: 'info' });
    selection.clear();
    await refresh();
    status && void loadStatus();
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save'));
  }
}

async function restoreIds(ids) {
  try {
    const r = await api.restore(ids);
    toast(tp('plugin.photos.toast.restored', r?.restored || 0, { count: r?.restored || 0 }, `Restored ${r?.restored || 0}`), { type: 'info' });
    selection.clear();
    await refresh();
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save'));
  }
}

async function deleteForever(ids) {
  const ok = await confirmDialog(tp('plugin.photos.confirm.deleteForever', ids.length, { count: ids.length }, `Delete ${ids.length} for good? This cannot be undone.`));
  if (!ok) return;
  try {
    await api.remove(ids);
    selection.clear();
    await refresh();
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save'));
  }
}

async function emptyTrash() {
  if (!items.length) return;
  const ok = await confirmDialog(t('plugin.photos.confirm.emptyTrash', null, 'Delete everything in the trash for good?'));
  if (!ok) return;
  try {
    await api.emptyTrash();
    await refresh();
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save'));
  }
}

async function download(ids) {
  if (!ids.length) return;
  try {
    if (ids.length === 1) {
      const it = viewerItem && viewerItem.id === ids[0] ? viewerItem : await api.item(ids[0]);
      const blob = await apiFetch(it.download_url, { responseType: 'blob' });
      downloadBlob(blob, it.name);
    } else {
      const blob = await api.exportZip(ids);
      downloadBlob(blob, `${t('plugin.photos.exportName', null, 'Photos')}.zip`);
    }
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.exportFailed', null, 'Could not export'));
  }
}

async function copyTo(ids) {
  const folder = await promptDialog(t('plugin.photos.prompt.copyTo', null, 'Copy to which folder?'), '~/Desktop');
  if (!folder) return;
  try {
    const r = await api.exportTo(ids, folder);
    toast(tp('plugin.photos.toast.copied', r?.copied || 0, { count: r?.copied || 0, folder: r?.folder || folder }, `Copied ${r?.copied || 0} to ${r?.folder || folder}`), { type: 'info' });
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.exportFailed', null, 'Could not export'));
  }
}

async function share(it) {
  try {
    const blob = await apiFetch(it.file_url, { responseType: 'blob' });
    const file = new File([blob], it.name, { type: it.mime || blob.type });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: it.name });
      return;
    }
    downloadBlob(blob, it.name);
  } catch (e) {
    if (e?.name === 'AbortError') return;
    errorToast(e, t('plugin.photos.toast.exportFailed', null, 'Could not export'));
  }
}

function exportMenu(ids, anchor) {
  const r = anchor?.getBoundingClientRect?.() || { left: 40, bottom: 40 };
  openContextMenu([
    { type: 'item', label: t('plugin.photos.action.download', null, 'Download'), icon: 'ui/download', onClick: () => void download(ids) },
    { type: 'item', label: t('plugin.photos.action.copyTo', null, 'Copy to folder'), icon: 'ui/folder', onClick: () => void copyTo(ids) },
  ], r.left, r.bottom + 4);
}

/* ── Albums ─────────────────────────────────────────────────── */

async function reloadAlbums() {
  albums = await api.albums().catch(() => albums);
}

async function newAlbum(ids = []) {
  const name = await promptDialog(t('plugin.photos.prompt.albumName', null, 'Album name'), '');
  if (!name || !name.trim()) return null;
  try {
    const r = await api.createAlbum(name.trim(), ids);
    await reloadAlbums();
    if (view.kind === 'albums') { renderHead(); renderAlbums(); }
    if (ids.length) toast(tp('plugin.photos.toast.addedTo', ids.length, { count: ids.length, name: name.trim() }, `Added ${ids.length} to ${name.trim()}`), { type: 'info' });
    return r?.album_id ?? null;
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save'));
    return null;
  }
}

async function pickAlbum(ids) {
  if (!ids.length) return;
  await reloadAlbums();
  const list = hairlineList('photos-album-pick');
  let dlg = null;
  const close = () => dlg?.close();
  for (const a of albums) {
    const lead = el('span', 'photos-album-pick-cover');
    if (a.cover_url) { const img = el('img'); img.src = a.cover_url; img.alt = ''; lead.appendChild(img); } else lead.appendChild(icon('ui/layers', { size: 16 }));
    list.appendChild(hairlineRow({
      lead,
      title: a.name,
      meta: String(a.count),
      onClick: async () => {
        close();
        try {
          const r = await api.albumAdd(a.id, ids);
          toast(tp('plugin.photos.toast.addedTo', r?.added || 0, { count: r?.added || 0, name: a.name }, `Added ${r?.added || 0} to ${a.name}`), { type: 'info' });
          setSelecting(false);
        } catch (e) { errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save')); }
      },
    }));
  }
  const create = button({
    icon: 'ui/plus', label: t('plugin.photos.album.new', null, 'New album'), variant: 'secondary', size: 'sm',
    onClick: async () => { close(); if ((await newAlbum(ids)) != null) setSelecting(false); },
  });
  dlg = modal({
    title: t('plugin.photos.action.addToAlbum', null, 'Add to album'),
    body: [albums.length ? list : null, create],
    removeOnClose: true,
  });
  dlg.open();
}

async function renameAlbum(id) {
  const a = albums.find((x) => x.id === id);
  const name = await promptDialog(t('plugin.photos.prompt.renameAlbum', null, 'New name'), a?.name || '');
  if (!name || !name.trim()) return;
  try {
    await api.updateAlbum(id, { name: name.trim() });
    await reloadAlbums();
    renderHead();
  } catch (e) { errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save')); }
}

async function deleteAlbum(id) {
  const a = albums.find((x) => x.id === id);
  const ok = await confirmDialog(t('plugin.photos.confirm.deleteAlbum', { name: a?.name || '' }, `Delete the album "${a?.name || ''}"? The photos stay in the library.`));
  if (!ok) return;
  try {
    await api.deleteAlbum(id);
    await reloadAlbums();
    setView({ kind: 'albums' }, { remember: false });
  } catch (e) { errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save')); }
}

async function removeFromAlbum(ids) {
  if (view.kind !== 'album') return;
  try {
    await api.albumRemove(view.albumId, ids);
    selection.clear();
    await refresh();
  } catch (e) { errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save')); }
}

async function setCover(albumId, id) {
  try {
    await api.updateAlbum(albumId, { cover_id: id });
    await reloadAlbums();
    toast(t('plugin.photos.toast.coverSet', null, 'Album cover changed'), { type: 'info', duration: 1800 });
  } catch (e) { errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save')); }
}

function renderAlbums() {
  bodyEl.textContent = '';
  const wrap = el('div', 'photos-albums');
  const grid = el('div', 'photos-album-grid');
  const create = controlButton();
  create.className = 'photos-album-card photos-album-new';
  const plate = el('span', 'photos-album-cover');
  plate.appendChild(icon('ui/plus', { size: 26 }));
  create.append(plate, el('span', 'photos-album-name', t('plugin.photos.album.new', null, 'New album')));
  create.addEventListener('click', () => void newAlbum());
  grid.appendChild(create);
  for (const a of albums) {
    const card = controlButton();
    card.className = 'photos-album-card';
    const cover = el('span', 'photos-album-cover');
    if (a.cover_url) {
      const img = el('img');
      img.src = a.cover_url;
      img.alt = '';
      img.loading = 'lazy';
      cover.appendChild(img);
    } else cover.appendChild(icon('ui/layers', { size: 26 }));
    card.append(cover, el('span', 'photos-album-name', a.name), el('span', 'photos-album-count', tp('plugin.photos.count.items', a.count, { count: a.count }, `${a.count} items`)));
    card.addEventListener('click', () => setView({ kind: 'album', albumId: a.id }));
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu([
        { type: 'item', label: t('plugin.photos.album.rename', null, 'Rename album'), icon: 'ui/pencil', onClick: async () => { await renameAlbum(a.id); renderAlbums(); } },
        { type: 'item', label: t('plugin.photos.album.delete', null, 'Delete album'), icon: 'ui/trash', onClick: () => void deleteAlbum(a.id) },
      ], e.clientX, e.clientY);
    });
    grid.appendChild(card);
  }
  wrap.appendChild(grid);
  bodyEl.appendChild(wrap);
  renderSub();
}

/* ── Places ─────────────────────────────────────────────────── */

function destroyPlacesMap() {
  if (placesMap) {
    try { placesMap.remove(); } catch (_) { /* already gone */ }
    placesMap = null;
  }
}

function placeName(p) {
  if (p.name) return p.country ? `${p.name}, ${p.country}` : p.name;
  return M.formatCoords(p.lat, p.lon) || t('plugin.photos.places.unnamed', null, 'Unnamed place');
}

async function renderPlaces(seq) {
  bodyEl.textContent = '';
  const wrap = el('div', 'photos-places');
  const mapBox = el('div', 'photos-map');
  const list = el('div', 'photos-place-list');
  wrap.append(mapBox, list);
  bodyEl.appendChild(wrap);
  list.appendChild(el('div', 'photos-loading')).appendChild(spinner({ size: 20 }));
  let data;
  try {
    data = await api.places();
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.loadFailed', null, 'Could not load photos'));
    return;
  }
  if (seq !== loadSeq) return;
  list.textContent = '';
  subEl.textContent = tp('plugin.photos.count.places', data.places.length, { count: data.places.length }, `${data.places.length} places`);
  if (!data.points.length) {
    wrap.textContent = '';
    wrap.appendChild(emptyBox(emptyState({ icon: 'ui/pin', title: t('plugin.photos.empty.places', null, 'No photos with a location'), body: t('plugin.photos.empty.placesBody', null, 'Photos taken with location turned on appear on the map.') })));
    return;
  }
  for (const p of data.places) {
    const row = controlButton();
    row.className = 'photos-place';
    const cover = el('span', 'photos-place-cover');
    if (p.cover_id) { const img = el('img'); img.src = `/api/photos/thumb/${p.cover_id}?size=256`; img.alt = ''; img.loading = 'lazy'; cover.appendChild(img); }
    const text = el('span', 'photos-place-text');
    text.append(el('span', 'photos-place-name', placeName(p)), el('span', 'photos-place-count', tp('plugin.photos.count.items', p.count, { count: p.count }, `${p.count} items`)));
    row.append(cover, text);
    row.addEventListener('click', () => setView({ kind: 'results', title: placeName(p), filter: { place_key: p.keys.join(';') } }));
    row.addEventListener('mouseenter', () => placesMap?.panTo?.([p.lat, p.lon]));
    list.appendChild(row);
  }
  try {
    await ensureLeaflet();
  } catch (_) {
    mapBox.hidden = true;
    return;
  }
  if (seq !== loadSeq || !mapBox.isConnected) return;
  const L = window.L;
  placesMap = L.map(mapBox, { zoomControl: false, attributionControl: false, worldCopyJump: true });
  const light = getThemeManifest()?.modes?.[0] === 'light';
  L.tileLayer(MAP_TILE_URL, { maxZoom: 19, crossOrigin: 'anonymous', className: light ? 'map-tiles-light' : 'map-tiles-dark' }).addTo(placesMap);
  const latlngs = data.points.map((p) => [p[1], p[2]]);
  placesMap.fitBounds(L.latLngBounds(latlngs).pad(0.15), { maxZoom: 12 });
  const layer = L.layerGroup().addTo(placesMap);
  const redraw = () => {
    layer.clearLayers();
    const size = placesMap.getSize();
    const pts = [];
    for (const p of data.points) {
      const pt = placesMap.latLngToContainerPoint([p[1], p[2]]);
      if (pt.x < -60 || pt.y < -60 || pt.x > size.x + 60 || pt.y > size.y + 60) continue;
      pts.push({ id: p[0], x: pt.x, y: pt.y });
    }
    for (const c of M.clusterPoints(pts, 76)) {
      const ll = placesMap.containerPointToLatLng([c.x, c.y]);
      const count = c.ids.length > 1 ? `<span class="photos-pin-count">${c.ids.length}</span>` : '';
      const marker = L.marker(ll, {
        icon: L.divIcon({ className: 'photos-pin', iconSize: [56, 56], iconAnchor: [28, 28], html: `<img alt="" src="/api/photos/thumb/${Number(c.ids[0])}?size=256">${count}` }),
        keyboard: true,
        title: tp('plugin.photos.count.items', c.ids.length, { count: c.ids.length }, `${c.ids.length} items`),
      });
      marker.on('click', () => {
        const here = () => setView({ kind: 'results', title: t('plugin.photos.places.here', null, 'Photos here'), filter: { ids: c.ids } });
        if (c.ids.length > 1 && placesMap.getZoom() < 15) {
          const bounds = L.latLngBounds(c.ids.map((id) => { const p = data.points.find((x) => x[0] === id); return [p[1], p[2]]; }));
          if (!bounds.getNorthEast().equals(bounds.getSouthWest())) { placesMap.flyToBounds(bounds.pad(0.3)); return; }
        }
        here();
      });
      layer.addLayer(marker);
    }
  };
  placesMap.on('moveend zoomend', redraw);
  redraw();
  setTimeout(() => placesMap?.invalidateSize(), 60);
}

/* ── Viewer ─────────────────────────────────────────────────── */

let viewerEl = null;
let viewerIndex = -1;
let viewerItem = null;
let viewerStage = null;
let viewerImg = null;
let viewerVideo = null;
let viewerTitle = null;
let viewerSub = null;
let viewerActions = null;
let viewerInfo = null;
let viewerInfoMap = null;
let viewerRelease = null;
let viewerSeq = 0;
let infoOpen = false;
let slideTimer = 0;
let slideshow = false;
let idleTimer = 0;
const cache = new Map();         // id → full item
const zoom = { z: 1, x: 0, y: 0, rot: 0 };

function itemFor(id) {
  if (cache.has(id)) return Promise.resolve(cache.get(id));
  return api.item(id).then((it) => { cache.set(id, it); if (cache.size > 300) cache.delete(cache.keys().next().value); return it; });
}

function buildViewer() {
  viewerEl = el('div', 'photos-viewer');
  viewerEl.hidden = true;
  viewerEl.setAttribute('role', 'dialog');
  viewerEl.setAttribute('aria-modal', 'true');
  viewerEl.setAttribute('aria-label', t('plugin.photos.viewer.label', null, 'Photo viewer'));
  viewerEl.tabIndex = -1;
  const bar = el('div', 'photos-viewer-bar');
  // The top bar's window menu reads the viewer's actions while it is open.
  bar.dataset.windowMenuSource = '';
  const close = toolButton('ui/arrow-left', t('plugin.photos.viewer.close', null, 'Back to the photos'), () => closeViewer());
  const titles = el('div', 'photos-viewer-titles');
  viewerTitle = el('span', 'photos-viewer-title');
  viewerSub = el('span', 'photos-viewer-sub');
  titles.append(viewerTitle, viewerSub);
  viewerActions = el('div', 'photos-viewer-actions');
  bar.append(close, titles, viewerActions);
  viewerStage = el('div', 'photos-viewer-stage');
  const prev = toolButton('ui/chevron-left', t('plugin.photos.viewer.prev', null, 'Previous'), () => step(-1));
  prev.classList.add('photos-viewer-nav', 'is-prev');
  const next = toolButton('ui/chevron-right', t('plugin.photos.viewer.next', null, 'Next'), () => step(1));
  next.classList.add('photos-viewer-nav', 'is-next');
  viewerInfo = el('aside', 'photos-viewer-info');
  viewerInfo.hidden = true;
  const main = el('div', 'photos-viewer-main');
  main.append(viewerStage, prev, next);
  const row = el('div', 'photos-viewer-row');
  row.append(main, viewerInfo);
  viewerEl.append(bar, row);
  wireStage();
  viewerEl.addEventListener('pointermove', wake);
  viewerEl.addEventListener('keydown', onViewerKey);
  return viewerEl;
}

function wake() {
  viewerEl?.classList.remove('is-idle');
  clearTimeout(idleTimer);
  if (slideshow) idleTimer = setTimeout(() => viewerEl?.classList.add('is-idle'), 2200);
}

function openViewer(index, { slideshow: play = false } = {}) {
  if (!items[index] || !viewerEl) return;
  setSelecting(false);
  viewerEl.hidden = false;
  tileEl.classList.add('has-viewer');
  viewerRelease?.();
  viewerRelease = pushBack(() => { closeViewer(); return true; });
  show(index);
  viewerEl.focus({ preventScroll: true });
  if (play) startSlideshow();
}

function closeViewer() {
  if (!viewerEl || viewerEl.hidden) return;
  stopSlideshow();
  viewerEl.hidden = true;
  tileEl?.classList.remove('has-viewer');
  viewerRelease?.();
  viewerRelease = null;
  if (viewerVideo) { viewerVideo.pause(); viewerVideo.removeAttribute('src'); viewerVideo.load?.(); }
  destroyInfoMap();
  viewerItem = null;
  viewerIndex = -1;
  // Back in the grid, on the photo the viewer ended at.
  const focusId = lastViewedId;
  if (focusId != null) {
    const i = items.findIndex((x) => x[M.ID] === focusId);
    const row = i >= 0 && layout ? M.rowOfItem(layout.rows, i) : null;
    if (row && scrollEl && (row.top < scrollEl.scrollTop || row.top > scrollEl.scrollTop + scrollEl.clientHeight - row.height)) {
      scrollEl.scrollTop = Math.max(0, row.top - 60);
      renderVisible();
    }
    canvasEl?.querySelector(`.photos-cell[data-id="${focusId}"]`)?.focus({ preventScroll: true });
  }
}

let lastViewedId = null;

function resetZoom() {
  zoom.z = 1; zoom.x = 0; zoom.y = 0;
  applyZoom();
}

function applyZoom() {
  if (!viewerImg) return;
  const stage = viewerStage.getBoundingClientRect();
  const quarter = ((zoom.rot % 180) + 180) % 180 === 90;
  if (quarter && stage.width && stage.height) {
    viewerImg.style.width = `${stage.height}px`;
    viewerImg.style.height = `${stage.width}px`;
    viewerImg.style.left = `${(stage.width - stage.height) / 2}px`;
    viewerImg.style.top = `${(stage.height - stage.width) / 2}px`;
  } else {
    viewerImg.style.width = viewerImg.style.height = '100%';
    viewerImg.style.left = viewerImg.style.top = '0';
  }
  viewerImg.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.z}) rotate(${zoom.rot}deg)`;
  viewerStage.classList.toggle('is-zoomed', zoom.z > 1.01);
}

function zoomAt(nz, cx = 0, cy = 0) {
  nz = Math.min(8, Math.max(1, nz));
  const k = nz / zoom.z;
  zoom.x = cx - (cx - zoom.x) * k;
  zoom.y = cy - (cy - zoom.y) * k;
  zoom.z = nz;
  if (nz <= 1.001) { zoom.x = 0; zoom.y = 0; }
  applyZoom();
}

function stageCenterOffset(e) {
  const r = viewerStage.getBoundingClientRect();
  return [e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2];
}

function wireStage() {
  const pointers = new Map();
  let pinch = null;
  let drag = null;
  viewerStage.addEventListener('wheel', (e) => {
    if (!viewerImg || viewerVideo?.isConnected) return;
    e.preventDefault();
    const [cx, cy] = stageCenterOffset(e);
    zoomAt(zoom.z * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), cx, cy);
  }, { passive: false });
  viewerStage.addEventListener('dblclick', (e) => {
    if (!viewerImg) return;
    const [cx, cy] = stageCenterOffset(e);
    zoomAt(zoom.z > 1.01 ? 1 : 2.5, cx, cy);
  });
  viewerStage.addEventListener('pointerdown', (e) => {
    if (e.target.closest?.('video')) return;
    viewerStage.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), z: zoom.z };
      drag = null;
    } else if (pointers.size === 1) {
      drag = { x: e.clientX, y: e.clientY, ox: zoom.x, oy: zoom.y, moved: false };
    }
  });
  viewerStage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 };
      const [cx, cy] = stageCenterOffset(mid);
      zoomAt(pinch.z * (d / (pinch.d || 1)), cx, cy);
      return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
    if (zoom.z > 1.01) {
      zoom.x = drag.ox + dx;
      zoom.y = drag.oy + dy;
      applyZoom();
    } else if (viewerImg) {
      viewerImg.style.transform = `translate(${dx}px, 0) rotate(${zoom.rot}deg)`;
    }
  });
  const end = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!drag || pointers.size) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    const wasZoomed = zoom.z > 1.01;
    drag = null;
    if (wasZoomed) return;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
    else if (dy > 120 && Math.abs(dy) > Math.abs(dx) * 1.5) closeViewer();
    else applyZoom();
  };
  viewerStage.addEventListener('pointerup', end);
  viewerStage.addEventListener('pointercancel', end);
}

function step(dir) {
  if (viewerIndex < 0) return;
  const next = viewerIndex + dir;
  if (next < 0 || next >= items.length) {
    if (slideshow && dir > 0) { show(0); return; }
    return;
  }
  show(next);
}

function show(index) {
  const it = items[index];
  if (!it) return;
  const seq = ++viewerSeq;
  viewerIndex = index;
  lastViewedId = it[M.ID];
  viewerItem = null;
  resetZoom();
  viewerStage.textContent = '';
  viewerImg = null;
  if (viewerVideo) { viewerVideo.pause(); viewerVideo = null; }
  viewerTitle.textContent = fmt(it[M.TS], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  viewerSub.textContent = `${index + 1} / ${items.length}`;
  viewerEl.querySelector('.is-prev').disabled = index === 0;
  viewerEl.querySelector('.is-next').disabled = index === items.length - 1 && !slideshow;
  if (it[M.KIND] === 1) {
    viewerVideo = el('video', 'photos-viewer-video');
    viewerVideo.controls = true;
    viewerVideo.playsInline = true;
    viewerVideo.preload = 'metadata';
    viewerVideo.poster = thumbUrl(it, 1024);
    viewerStage.appendChild(viewerVideo);
  } else {
    viewerImg = el('img', 'photos-viewer-img');
    viewerImg.alt = '';
    viewerImg.draggable = false;
    viewerImg.src = thumbUrl(it, 1024);
    viewerImg.addEventListener('error', () => {
      if (viewerImg && !viewerImg.dataset.fallback) {
        viewerImg.dataset.fallback = '1';
        viewerStage.classList.add('is-broken');
      }
    }, { once: true });
    viewerStage.classList.remove('is-broken');
    viewerStage.appendChild(viewerImg);
  }
  renderViewerActions(null);
  itemFor(it[M.ID]).then((full) => {
    if (seq !== viewerSeq || !full) return;
    viewerItem = full;
    renderViewerActions(full);
    if (full.place?.name) viewerSub.textContent = `${index + 1} / ${items.length} · ${full.place.name}`;
    if (viewerVideo && full.kind === 'video') {
      viewerVideo.src = full.file_url;
      if (slideshow) {
        viewerVideo.muted = true;
        viewerVideo.play().catch(() => {});
      }
    } else if (viewerImg && full.display_url) {
      const pre = new Image();
      pre.decoding = 'async';
      pre.onload = () => {
        if (seq !== viewerSeq || !viewerImg) return;
        viewerImg.src = full.display_url;
        zoom.rot = full.display_rotation || 0;
        applyZoom();
      };
      pre.src = full.display_url;
    }
    if (infoOpen) renderInfo(full);
  }).catch(() => {});
  // Neighbours load ahead.
  for (const d of [1, -1]) {
    const n = items[index + d];
    if (n && n[M.KIND] === 0) { const img = new Image(); img.src = thumbUrl(n, 1024); }
  }
  if (slideshow) scheduleSlide();
}

function viewerOnChange(ids) {
  for (const id of ids) cache.delete(id);
  if (viewerItem && ids.includes(viewerItem.id)) {
    const index = viewerIndex;
    itemFor(viewerItem.id).then((full) => {
      if (viewerIndex !== index || !full) return;
      viewerItem = full;
      renderViewerActions(full);
      if (infoOpen) renderInfo(full);
    }).catch(() => {});
  }
}

function renderViewerActions(it) {
  viewerActions.textContent = '';
  const add = (iconName, key, fallback, onClick, opts = {}) => {
    const b = toolButton(iconName, t(`plugin.photos.${key}`, null, fallback), onClick, opts);
    if (!it && !opts.always) b.disabled = true;
    viewerActions.appendChild(b);
    return b;
  };
  const trashed = !!it?.trashed;
  if (trashed) {
    add('ui/undo', 'action.restore', 'Restore', () => void viewerDo(() => restoreIds([it.id])));
    add('ui/trash', 'action.deleteForever', 'Delete for good', () => void viewerDo(() => deleteForever([it.id])), { danger: true });
  } else {
    const fav = add('ui/star', it?.favorite ? 'action.unfavorite' : 'action.favorite', it?.favorite ? 'Remove from favourites' : 'Add to favourites', () => void setFavorite([it.id], !it.favorite));
    fav.setAttribute('aria-pressed', String(!!it?.favorite));
    fav.classList.toggle('is-active', !!it?.favorite);
    const info = add('ui/info', 'viewer.info', 'Info', () => toggleInfo(), { always: true });
    info.setAttribute('aria-pressed', String(infoOpen));
    info.classList.toggle('is-active', infoOpen);
    add('ui/present', slideshow ? 'viewer.stopSlideshow' : 'action.slideshow', slideshow ? 'Stop slideshow' : 'Slideshow', () => (slideshow ? stopSlideshow() : startSlideshow()), { always: true });
    if (!it || it.can_rotate) {
      add('ui/rotate-left', 'viewer.rotateLeft', 'Rotate left', () => void rotate(-1));
      add('ui/rotate-right', 'viewer.rotateRight', 'Rotate right', () => void rotate(1));
    }
    if (it?.can_edit) add('ui/brush', 'viewer.edit', 'Edit in Image', () => void editInImage(it));
    add('ui/send', 'viewer.share', 'Share', () => void share(it));
    add('ui/more', 'viewer.more', 'More', (e) => moreMenu(it, e.currentTarget));
    add('ui/trash', 'action.trash', 'Move to trash', () => void viewerDo(() => trashIds([it.id])), { danger: true });
  }
}

function moreMenu(it, anchor) {
  if (!it) return;
  const tr = (k, f) => t(`plugin.photos.${k}`, null, f);
  const entries = [
    { type: 'item', label: tr('action.addToAlbum', 'Add to album'), icon: 'ui/layers', onClick: () => void pickAlbum([it.id]) },
  ];
  if (view.kind === 'album') {
    entries.push(
      { type: 'item', label: tr('album.useAsCover', 'Use as album cover'), icon: 'ui/image', onClick: () => void setCover(view.albumId, it.id) },
      { type: 'item', label: tr('action.removeFromAlbum', 'Remove from album'), icon: 'ui/minus', onClick: () => void viewerDo(() => removeFromAlbum([it.id])) },
    );
  }
  entries.push(
    { type: 'item', label: tr('action.download', 'Download'), icon: 'ui/download', onClick: () => void download([it.id]) },
    { type: 'item', label: tr('action.copyTo', 'Copy to folder'), icon: 'ui/folder', onClick: () => void copyTo([it.id]) },
  );
  const r = anchor?.getBoundingClientRect?.() || { left: 40, bottom: 40 };
  openContextMenu(entries, r.left, r.bottom + 4);
}

/** Run an action that removes the photo from this view, then move on. */
async function viewerDo(fn) {
  const index = viewerIndex;
  const before = items.length;
  await fn();
  if (!viewerEl || viewerEl.hidden) return;
  if (!items.length) { closeViewer(); return; }
  if (items.length < before) show(Math.min(index, items.length - 1));
  else show(index);
}

async function rotate(turns) {
  if (!viewerItem) return;
  const id = viewerItem.id;
  try {
    const r = await api.rotate(id, turns);
    cache.set(id, r.item);
    const i = items.findIndex((x) => x[M.ID] === id);
    if (i >= 0) items[i][M.VER] = `${Date.now()}`;
    const node = rendered.get(`c:${id}`);
    if (node) { node.remove(); rendered.delete(`c:${id}`); renderVisible(); }
    if (viewerIndex === i) show(i);
  } catch (e) {
    errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save'));
  }
}

async function editInImage(it) {
  if (!it?.home_path) return;
  await openEditorOn(it.home_path, it.name);
}

/* ── The editor layer ───────────────────────────────────────── */

/** Build the editor layer once, inside the window. Its bar folds what does
 *  not fit into a More menu, like the window bar. */
function ensureEditor() {
  if (editorEl || !tileEl) return editorEl;
  editorEl = editor.mountEditor({ onBack: () => closeEditor(), onShow: () => showEditor() });
  tileEl.appendChild(editorEl);
  const bar = editorEl.querySelector('.image-appbar');
  if (bar) compactToolbar(bar);
  return editorEl;
}

function showEditor() {
  if (!ensureEditor()) return;
  if (!editorEl.hidden) return;
  stopSlideshow();
  editorEl.hidden = false;
  tileEl.classList.add('has-editor');
  editorRelease?.();
  editorRelease = pushBack(() => { closeEditor(); return true; });
  // The canvas had no size while hidden.
  requestAnimationFrame(() => { editor.zoomToFit(); });
}

function closeEditor() {
  if (!editorEl || editorEl.hidden) return;
  editorEl.hidden = true;
  tileEl?.classList.remove('has-editor');
  editorRelease?.();
  editorRelease = null;
  // A copy saved from the editor lands in Pictures: show it.
  void loadStatus();
  schedulePoll();
}

/** Open a home file in the editor (a new editor document over a copy). */
async function openEditorOn(path, name) {
  if (!tileEl) { pendingEdit = { path, name }; return; }
  showEditor();
  await editor.openFromHome(path, name);
}

/** Bring the editor up on the picture it last worked on. */
async function openEditorOnNewest() {
  if (!tileEl) { pendingEdit = { newest: true }; return; }
  showEditor();
  await editor.openNewest();
}

function toggleInfo() {
  infoOpen = !infoOpen;
  viewerInfo.hidden = !infoOpen;
  viewerEl.classList.toggle('has-info', infoOpen);
  if (infoOpen && viewerItem) renderInfo(viewerItem);
  if (!infoOpen) destroyInfoMap();
  renderViewerActions(viewerItem);
  setTimeout(applyZoom, 0);
}

function destroyInfoMap() {
  if (viewerInfoMap) {
    try { viewerInfoMap.remove(); } catch (_) { /* gone */ }
    viewerInfoMap = null;
  }
}

function renderInfo(it) {
  destroyInfoMap();
  viewerInfo.textContent = '';
  const head = el('div', 'photos-info-head');
  head.appendChild(el('span', 'photos-info-title', t('plugin.photos.viewer.info', null, 'Info')));
  head.appendChild(toolButton('ui/close', t('plugin.photos.viewer.closeInfo', null, 'Close info'), () => toggleInfo()));
  viewerInfo.appendChild(head);
  const rows = [];
  const tr = (k, f) => t(`plugin.photos.info.${k}`, null, f);
  rows.push([tr('taken', 'Taken'), takenLabel(it.taken_at)]);
  if (it.date_source === 'name') rows.push(['', tr('dateFromName', 'Date read from the file name')]);
  if (it.date_source === 'file') rows.push(['', tr('dateFromFile', 'No date in the photo: the file date is shown')]);
  if (it.place?.name || it.place?.country) rows.push([tr('place', 'Place'), [it.place.name, it.place.region, it.place.country].filter(Boolean).join(', ')]);
  else if (it.lat != null) rows.push([tr('place', 'Place'), M.formatCoords(it.lat, it.lon)]);
  if (it.camera) rows.push([tr('camera', 'Camera'), it.camera]);
  if (it.lens) rows.push([tr('lens', 'Lens'), it.lens]);
  const exp = M.exposureLine(it);
  if (exp) rows.push([tr('exposure', 'Exposure'), exp]);
  if (it.width && it.height) rows.push([tr('size', 'Size'), `${it.width} × ${it.height}${M.megapixels(it.width, it.height) ? ` · ${M.megapixels(it.width, it.height)}` : ''} · ${M.formatBytes(it.size)}`]);
  if (it.kind === 'video' && it.duration_ms) rows.push([tr('duration', 'Duration'), M.formatDuration(it.duration_ms / 1000)]);
  rows.push([tr('file', 'File'), it.path]);
  if (it.albums?.length) rows.push([tr('albums', 'Albums'), it.albums.map((a) => a.name).join(', ')]);
  viewerInfo.appendChild(keyValue(rows));
  if (it.lat != null && it.lon != null) {
    const box = el('div', 'photos-info-map');
    viewerInfo.appendChild(box);
    ensureLeaflet().then(() => {
      if (!box.isConnected || viewerItem?.id !== it.id) return;
      const L = window.L;
      viewerInfoMap = L.map(box, { zoomControl: false, attributionControl: false, dragging: true, scrollWheelZoom: false }).setView([it.lat, it.lon], 12);
      const light = getThemeManifest()?.modes?.[0] === 'light';
      L.tileLayer(MAP_TILE_URL, { maxZoom: 19, crossOrigin: 'anonymous', className: light ? 'map-tiles-light' : 'map-tiles-dark' }).addTo(viewerInfoMap);
      L.circleMarker([it.lat, it.lon], { radius: 7, weight: 2, color: getComputedStyle(box).color, fillOpacity: 0.85 }).addTo(viewerInfoMap);
      setTimeout(() => viewerInfoMap?.invalidateSize(), 50);
    }).catch(() => { box.remove(); });
  }
}

function startSlideshow() {
  if (!items.length) return;
  slideshow = true;
  viewerEl?.classList.add('is-playing');
  if (viewerEl?.hidden) openViewer(0);
  renderViewerActions(viewerItem);
  wake();
  scheduleSlide();
}

function stopSlideshow() {
  slideshow = false;
  clearTimeout(slideTimer);
  clearTimeout(idleTimer);
  viewerEl?.classList.remove('is-playing', 'is-idle');
  if (viewerEl && !viewerEl.hidden) renderViewerActions(viewerItem);
}

function scheduleSlide() {
  clearTimeout(slideTimer);
  if (!slideshow) return;
  const it = items[viewerIndex];
  if (it && it[M.KIND] === 1) {
    // A video plays to its end (or 30 s at most), then the show moves on.
    const onEnd = () => step(1);
    const wait = () => { if (viewerVideo) viewerVideo.addEventListener('ended', onEnd, { once: true }); };
    setTimeout(wait, 0);
    slideTimer = setTimeout(() => step(1), Math.min(30, it[M.DUR] || 10) * 1000 + 800);
    return;
  }
  slideTimer = setTimeout(() => step(1), SLIDE_MS);
}

function onViewerKey(e) {
  if (e.target.closest?.('input, textarea, [contenteditable="true"]')) return;
  switch (e.key) {
    case 'ArrowRight': step(1); break;
    case 'ArrowLeft': step(-1); break;
    case 'Escape': if (slideshow) stopSlideshow(); else closeViewer(); break;
    case '+': case '=': zoomAt(zoom.z * 1.4); break;
    case '-': zoomAt(zoom.z / 1.4); break;
    case '0': resetZoom(); break;
    case 'i': toggleInfo(); break;
    case 'f': if (viewerItem && !viewerItem.trashed) void setFavorite([viewerItem.id], !viewerItem.favorite); break;
    case ' ': if (viewerVideo) return; (slideshow ? stopSlideshow() : startSlideshow()); break;
    case 'Delete': if (viewerItem && !viewerItem.trashed) void viewerDo(() => trashIds([viewerItem.id])); break;
    default: return;
  }
  e.preventDefault();
  e.stopPropagation();
}

/* ── Settings ───────────────────────────────────────────────── */

async function addFolder() {
  const folder = await promptDialog(t('plugin.photos.prompt.addFolder', null, 'Folder to add to the library (for example ~/Photos)'), '~/');
  if (!folder || !folder.trim()) return;
  try {
    await api.folders({ add: folder.trim() });
    toast(t('plugin.photos.toast.folderAdded', null, 'Folder added: looking for photos'), { type: 'info' });
    void loadStatus();
    schedulePoll();
  } catch (e) { errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save')); }
}

async function openSettings() {
  await loadStatus();
  const lib = status?.library || {};
  const list = hairlineList('photos-folder-list');
  const fill = (l) => {
    list.textContent = '';
    const kinds = { default: t('plugin.photos.settings.kindDefault', null, 'Pictures'), drive: t('plugin.photos.settings.kindDrive', null, 'Drive'), custom: '' };
    for (const f of [...(l.defaults || []), ...(l.folders || []), ...(l.drives || [])]) {
      const lead = icon(f.kind === 'drive' ? 'ui/usb-drive' : 'ui/folder', { size: 16 });
      const trail = f.kind === 'custom'
        ? toolButton('ui/close', t('plugin.photos.settings.removeFolder', null, 'Remove from the library'), async () => {
          try { fill(await api.folders({ remove: f.path })); void refresh(); } catch (e) { errorToast(e, t('plugin.photos.toast.saveFailed', null, 'Could not save')); }
        })
        : null;
      list.appendChild(hairlineRow({ lead, title: f.display, meta: kinds[f.kind] || '', trail }));
    }
  };
  fill(lib);
  const addBtn = button({ icon: 'ui/folder-plus', label: t('plugin.photos.settings.addFolder', null, 'Add a folder'), variant: 'secondary', size: 'sm', onClick: async () => { await addFolder(); await loadStatus(); fill(status?.library || {}); } });
  const drives = toggleRow({
    label: t('plugin.photos.settings.drives', null, 'Include cameras and memory cards'),
    checked: lib.include_drives !== false,
    onChange: (v) => { api.folders({ include_drives: !!v }).then(fill).catch((e) => errorToast(e)); },
  });
  const places = toggleRow({
    label: t('plugin.photos.settings.places', null, 'Name places online'),
    hint: t('plugin.photos.settings.placesHint', null, 'Sends the approximate location of geotagged photos (about 5 km) to OpenStreetMap to show city names.'),
    checked: lib.online_places !== false,
    onChange: (v) => { api.folders({ online_places: !!v }).catch((e) => errorToast(e)); },
  });
  const rescan = button({ icon: 'ui/refresh', label: t('plugin.photos.settings.rescan', null, 'Read every photo again'), variant: 'secondary', size: 'sm', onClick: () => { void scanNow(true); dlg.close(); } });
  const foldersField = field({ label: t('plugin.photos.settings.folders', null, 'Folders'), control: list });
  const dlg = modal({
    title: t('plugin.photos.settings.title', null, 'Photos settings'),
    wide: true,
    body: [foldersField, addBtn, drives, places, rescan],
    removeOnClose: true,
  });
  dlg.open();
}

/* ── Search ─────────────────────────────────────────────────── */

function onSearch(value) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = String(value || '').trim();
    if (!q) {
      if (view.kind === 'search') goBack();
      return;
    }
    if (view.kind === 'search') {
      view.query = q;
      renderHead();
      void loadView();
      return;
    }
    const prev = view.kind === 'results' ? view.prev || { kind: 'all' } : { ...view };
    setView({ kind: 'search', query: q, prev }, { remember: false });
  }, 280);
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

export function mountPhotosTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  try {
    const saved = localStorage.getItem(PREF_LEVEL);
    if (M.LEVELS.includes(saved)) level = saved;
  } catch (_) { /* private mode */ }

  tileEl = el('section', 'tile photos-tile');
  tileEl.dataset.plugin = PHOTOS_PLUGIN;

  const bar = el('div', 'photos-bar');
  bar.dataset.windowBar = '';
  searchEl = searchBar({
    placeholder: t('plugin.photos.search.placeholder', null, 'Search places, dates, cameras, albums'),
    label: t('plugin.photos.search.label', null, 'Search photos'),
    onInput: (v) => onSearch(v),
    onClear: () => onSearch(''),
  });
  searchEl.classList.add('photos-search');
  zoomOutBtn = toolButton('ui/zoom-out', t('plugin.photos.zoom.out', null, 'Fewer details (months, years)'), () => setLevel(M.stepLevel(level, -1)));
  zoomInBtn = toolButton('ui/zoom-in', t('plugin.photos.zoom.in', null, 'More details (days)'), () => setLevel(M.stepLevel(level, 1)));
  selectBtn = toolButton('ui/select-all', t('plugin.photos.select.title', null, 'Select'), () => setSelecting(!selecting));
  selectBtn.setAttribute('aria-pressed', 'false');
  const scanBtn = toolButton('ui/refresh', t('plugin.photos.action.scan', null, 'Look for new photos'), () => void scanNow(false));
  bar.append(
    searchEl, zoomOutBtn, zoomInBtn, selectBtn, scanBtn,
    toolButton('ui/settings', t('plugin.photos.settings.title', null, 'Photos settings'), () => void openSettings()),
  );
  tileEl.appendChild(bar);

  const shell = el('div', 'photos-shell');
  railEl = el('nav', 'photos-rail');
  railEl.setAttribute('aria-label', t('plugin.photos.sections', null, 'Sections'));
  for (const s of SECTIONS) {
    const b = controlButton();
    b.className = 'photos-rail-item';
    b.dataset.kind = s.kind;
    const label = sectionLabel(s);
    b.setAttribute('aria-label', label);
    b.title = label;
    b.append(icon(s.icon, { size: 17 }), el('span', 'photos-rail-label', label));
    b.addEventListener('click', () => {
      if (searchEl?.input) searchEl.input.value = '';
      setView({ kind: s.kind }, { remember: false });
    });
    railEl.appendChild(b);
  }
  statusEl = el('div', 'photos-status');
  statusEl.hidden = true;
  statusEl.setAttribute('role', 'status');
  railEl.appendChild(statusEl);

  const main = el('div', 'photos-main');
  headEl = el('div', 'photos-head');
  backBtn = toolButton('ui/arrow-left', t('plugin.photos.back', null, 'Back'), () => goBack());
  backBtn.hidden = true;
  const titles = el('div', 'photos-head-titles');
  titleEl = el('h2', 'photos-title');
  subEl = el('span', 'photos-sub');
  titles.append(titleEl, subEl);
  headActionsEl = el('div', 'photos-head-actions');
  headEl.append(backBtn, titles, headActionsEl);

  selBarEl = el('div', 'photos-selbar');
  selBarEl.hidden = true;
  selCountEl = el('span', 'photos-selbar-count');
  selActionsEl = el('div', 'photos-selbar-actions');
  selBarEl.append(selCountEl, selActionsEl);

  bodyEl = el('div', 'photos-body');
  scrollEl = el('div', 'photos-scroll');
  canvasEl = el('div', 'photos-canvas');
  scrollEl.appendChild(canvasEl);
  bodyEl.appendChild(scrollEl);
  main.append(headEl, selBarEl, bodyEl);
  shell.append(railEl, main);
  tileEl.appendChild(shell);

  tileEl.appendChild(buildViewer());
  wireGrid();
  if (typeof ResizeObserver !== 'undefined') {
    let lastW = 0;
    resizeObs = new ResizeObserver(() => {
      const w = scrollEl.clientWidth;
      if (w && Math.abs(w - lastW) > 1 && isGridView() && items.length) { lastW = w; renderGrid(); }
      if (viewerEl && !viewerEl.hidden) applyZoom();
      placesMap?.invalidateSize?.();
    });
    resizeObs.observe(tileEl);
  }
  paintZoom();
  renderRail();
  renderHead();
  void loadStatus();
  void reloadAlbums();
  // A pending `photos_show` (the window opened for it) takes over.
  const pending = takePendingShow();
  const hit = pending ? null : takeHandOff();
  if (pending) applyShow(pending);
  else if (hit) void showSearchHit(hit);
  else void loadView();
  // A picture asked for before the window existed (Files, the assistant).
  if (pendingEdit) {
    const edit = pendingEdit;
    pendingEdit = null;
    setTimeout(() => void (edit.newest ? openEditorOnNewest() : openEditorOn(edit.path, edit.name)), 0);
  }
  return tileEl;
}

export function unmountPhotosTile() {
  if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
  frame = 0;
  clearTimeout(pollTimer);
  clearTimeout(searchTimer);
  stopSlideshow();
  closeEditor();
  if (editorEl) editor.unmountEditor();
  editorEl = null;
  closeViewer();
  destroyPlacesMap();
  resizeObs?.disconnect();
  resizeObs = null;
  releaseBack?.();
  releaseBack = null;
  tileEl?.remove();
  tileEl = null;
  searchEl = selectBtn = zoomInBtn = zoomOutBtn = railEl = statusEl = headEl = backBtn = null;
  titleEl = subEl = headActionsEl = selBarEl = selCountEl = selActionsEl = bodyEl = scrollEl = canvasEl = null;
  viewerEl = viewerStage = viewerImg = viewerVideo = viewerTitle = viewerSub = viewerActions = viewerInfo = null;
  rendered.clear();
  layout = null;
  selecting = false;
  selection.clear();
  view = { kind: 'all' };
  items = [];
}

export function getPhotosTileElement() {
  return tileEl;
}

/* ── Opening an album or a place from outside (the launcher's search) ── */

/** The hand-off's args (`{ photo, album? }` from the desktop widget,
 *  `{ album }` or `{ place, country }` from the search), if any. */
function searchHitOf(d) {
  if (!d || d.name !== PHOTOS_PLUGIN) return null;
  if (Number.isInteger(d.photo)) return { photo: d.photo, album: Number.isInteger(d.album) ? d.album : null };
  if (Number.isInteger(d.album)) return { album: d.album };
  if (typeof d.place === 'string' && d.place) return { place: d.place, country: typeof d.country === 'string' ? d.country : '' };
  return null;
}

/** A hand-off left before the window mounted (`openPluginWith`). */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  const hit = searchHitOf(pending);
  if (!hit) return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? hit : null;
}

/** Show an album, or the photos of a named place (as its Places row does). */
async function showSearchHit(hit) {
  if (!tileEl) return;
  closeEditor();
  if (hit.photo != null) return showPhoto(hit);
  if (hit.album != null) {
    await reloadAlbums();
    if (!tileEl) return;
    setView(albums.some((a) => a.id === hit.album) ? { kind: 'album', albumId: hit.album } : { kind: 'albums' });
    return;
  }
  let place = null;
  try {
    const data = await api.places();
    place = (data?.places || []).find((p) => p.name === hit.place && (p.country || '') === hit.country) || null;
  } catch (_) { /* fall back to the Places view */ }
  if (!tileEl) return;
  if (place) setView({ kind: 'results', title: placeName(place), filter: { place_key: place.keys.join(';') } });
  else setView({ kind: 'places' });
}

/**
 * One photo in the viewer (the desktop widget's tap), inside its album when
 * one is given and still there, else among all photos, so the arrows go on.
 */
async function showPhoto({ photo, album }) {
  if (album != null) await reloadAlbums();
  if (!tileEl) return;
  const target = album != null && albums.some((a) => a.id === album) ? { kind: 'album', albumId: album } : { kind: 'all' };
  // Wait for this listing, not the one on screen.
  items = [];
  setView(target);
  const seq = loadSeq;
  const wait = (n = 0) => {
    if (seq !== loadSeq || !tileEl) return;
    if (!items.length && n <= 50) { setTimeout(() => wait(n + 1), 100); return; }
    const index = items.findIndex((it) => it[M.ID] === photo);
    if (index >= 0) openViewer(index);
  };
  setTimeout(wait, 50);
}

/* ── AI wiring ──────────────────────────────────────────────── */

let pendingShow = null;

function takePendingShow() {
  const p = pendingShow;
  pendingShow = null;
  return p;
}

function applyShow(data) {
  const ids = Array.isArray(data.ids) ? data.ids : [];
  if (!ids.length) {
    const kind = ['favorites', 'videos', 'recent', 'trash'].includes(data.view) ? data.view : 'all';
    setView({ kind }, { remember: false });
  } else {
    setView({ kind: 'results', title: data.title || '', filter: { ids }, prev: { kind: 'all' } }, { remember: false });
  }
  if (data.viewer || data.slideshow) {
    const open = () => { if (items.length) openViewer(0, { slideshow: !!data.slideshow }); };
    // After the listing arrives.
    const seq = loadSeq;
    const wait = (n = 0) => {
      if (seq !== loadSeq) return;
      if (items.length || n > 50) { open(); return; }
      setTimeout(() => wait(n + 1), 100);
    };
    setTimeout(wait, 50);
  }
}

function onAgentActions(e) {
  // The editor's tools: build the layer first, so its own listener (wired
  // after this one) finds it and opens the picture they touched.
  const edits = (e.detail || []).filter((a) => /^image_/.test(a?.action || '') && a?.result !== 'error');
  if (edits.length) {
    if (tileEl) showEditor();
    else {
      pendingEdit = { newest: true };
      window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: PHOTOS_PLUGIN } }));
    }
  }
  const actions = (e.detail || []).filter((a) => /^photos_/.test(a?.action || '') && a?.result !== 'error');
  if (!actions.length) return;
  const show = [...actions].reverse().find((a) => a.action === 'photos_show');
  if (show?.data) {
    if (!tileEl) { pendingShow = show.data; return; }
    applyShow(show.data);
    return;
  }
  if (!tileEl) return;
  cache.clear();
  if (actions.some((a) => a.action === 'photos_albums')) void reloadAlbums().then(() => { if (view.kind === 'albums') renderAlbums(); renderHead(); });
  if (actions.some((a) => a.action === 'photos_library')) { void loadStatus(); schedulePoll(); }
  if (actions.some((a) => /^photos_(favorite|trash|rotate|albums)$/.test(a.action))) void refresh();
}

let wired = false;
export function wirePhotosEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('plugin:focus', (e) => {
    const hit = searchHitOf(e.detail);
    if (!hit || !tileEl) return;
    if (window.__pendingPluginFocus?.name === PHOTOS_PLUGIN) window.__pendingPluginFocus = null;
    void showSearchHit(hit);
  });
  editor.wireEditorEvents();
  // Pictures opened from Files (and generated ones) open in the editor.
  onOpenFromFiles(PHOTOS_PLUGIN, (d) => openEditorOn(d.path, d.name));
}

export function photosContextMenu() {
  // The editor's own entries while it is open.
  if (editorEl && !editorEl.hidden) return editor.editorContextMenu();
  return [
    { type: 'item', label: t('plugin.photos.action.scan', null, 'Look for new photos'), icon: 'ui/refresh', onClick: () => void scanNow(false) },
    { type: 'item', label: t('plugin.photos.action.slideshow', null, 'Slideshow'), icon: 'ui/present', onClick: () => { if (isGridView() && items.length) openViewer(0, { slideshow: true }); } },
    { type: 'item', label: t('plugin.photos.album.new', null, 'New album'), icon: 'ui/plus', onClick: () => void newAlbum() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.photos.settings.title', null, 'Photos settings'), icon: 'ui/settings', onClick: () => void openSettings() },
  ];
}

// Exposed for the smoke test.
export const __test = {
  state: () => ({ view, items, level, selecting, selection, layout, rendered }),
  setItems: (list) => { items = list; renderHead(); renderGrid(); },
  openViewer: (i) => openViewer(i),
  closeViewer: () => closeViewer(),
  viewerIndex: () => viewerIndex,
  step,
  setLevel,
  applyShow,
};

export default {
  name: 'photos',
  icon: 'ui/image',
  mount: mountPhotosTile,
  unmount: unmountPhotosTile,
  getElement: getPhotosTileElement,
  wireEvents: wirePhotosEvents,
  contextMenu: photosContextMenu,
};
