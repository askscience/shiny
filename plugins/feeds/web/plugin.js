import {
  button, controlButton, toolButton, searchBar, emptyState, toast, confirmDialog, promptDialog,
  largeTitle, metaLine, eyebrow, paneStack, actionBar, icon, pullRefresh, modal, field, input,
  select, toggleRow, slider, spinner, listReveal,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';
import { openUrl } from '../../js/linkRouter.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { saveOrDownload, pickFiles } from '../../js/files.js';
import * as M from './model.js';

/**
 * plugin.js — the Feeds window: news (RSS, Atom, JSON Feed) and podcasts.
 *
 * Three panes in a pane stack (ui paneStack):
 *
 *   feeds   — the smart views (Unread, All, Starred, Podcasts, Queue,
 *             Downloads) with counts, then the folders and subscriptions
 *             with their unread counts. Right-click a feed or folder for its
 *             actions (mark read, refresh, edit, unsubscribe).
 *   items   — a large title, the search field (SQLite FTS5 on the server),
 *             then the articles and episodes of the chosen view, newest
 *             first, loaded page by page. Rows that scroll out above the
 *             top are marked read (a setting).
 *   article — the bar (star, read, open original in the Browser, full
 *             text, and for episodes play, queue, download), the title and
 *             the sanitized content (the server rebuilds it from an allow
 *             list; images come through its proxy, lazily).
 *
 * Wide, the panes sit side by side; narrow or on a phone they stack, feeds
 * -> items -> article, with the shared Back. The player bar at the bottom
 * plays episodes with the shared controls: resume position, speed, skip,
 * queue (next episode when one ends), downloads for offline listening.
 *
 * Keys: j / k next and previous item, s star, m read/unread, o open the
 * original, r refresh, Shift+A mark all read, / search, Space play/pause.
 *
 * AI wiring: `feeds_*` and `podcasts_*` outcomes arrive via `agent:actions`:
 * the window reloads, opens what the assistant read, plays what it asked.
 */

export const FEEDS_PLUGIN = 'feeds';

const PAGE = 50;
const COLLAPSE_KEY = 'feeds.collapsed';
const SCOPE_KEY = 'feeds.scope';
const POSITION_SAVE_MS = 10000;

/* ── State ──────────────────────────────────────────────────── */

let tileEl = null;
let bodyEl = null;
let nav = null;
let feedsPane = null;
let sideList = null;
let itemsPane = null;
let itemsScroll = null;
let hero = null;
let searchEl = null;
let rowsEl = null;
let moreEl = null;
let articlePane = null;
let articleBar = null;
let articleScroll = null;
let articleEmpty = null;
let articleDoc = null;
let playerEl = null;
let mediaEl = null;
let releasePull = null;
let scrollObserver = null;
let progressTimer = 0;

let overview = { feeds: [], folders: [], counts: {}, settings: {} };
let scope = readScope();
let query = '';
let items = [];
let hasMore = false;
let loading = false;
let loadSeq = 0;
let current = null;
let collapsed = readCollapsed();
let searchTimer = 0;
let pendingRead = new Set();
let readTimer = 0;
let lastReveal = '';

/** The player: the episode loaded (summary), and save bookkeeping. */
const player = { item: null, lastSave: 0, ui: null };

function readScope() {
  try {
    const s = JSON.parse(localStorage.getItem(SCOPE_KEY) || 'null');
    if (s && typeof s.kind === 'string' && typeof s.id === 'string') return s;
  } catch (_) { /* ignore */ }
  return { kind: 'view', id: 'unread' };
}

function storeScope() {
  try { localStorage.setItem(SCOPE_KEY, JSON.stringify(scope)); } catch (_) { /* private mode */ }
}

function readCollapsed() {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '[]')); } catch (_) { return new Set(); }
}

function storeCollapsed() {
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed])); } catch (_) { /* private mode */ }
}

/* ── Stylesheet ─────────────────────────────────────────────── */

function ensureStylesheet() {
  const id = 'feeds-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/feeds/plugin.css';
  document.head.appendChild(link);
}

/* ── API ────────────────────────────────────────────────────── */

const enc = encodeURIComponent;

async function api(path, method = 'GET', body = undefined) {
  const opts = { method };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await apiFetch(path, opts);
  return res?.data;
}

function fail(e, key, fallback) {
  toast(e?.message || t(key, null, fallback), { type: 'error' });
}

/* ── Labels ─────────────────────────────────────────────────── */

function viewLabel(id) {
  switch (id) {
    case 'unread': return t('plugin.feeds.view.unread', null, 'Unread');
    case 'all': return t('plugin.feeds.view.all', null, 'All');
    case 'starred': return t('plugin.feeds.view.starred', null, 'Starred');
    case 'podcasts': return t('plugin.feeds.view.podcasts', null, 'Podcasts');
    case 'queue': return t('plugin.feeds.view.queue', null, 'Up next');
    case 'downloads': return t('plugin.feeds.view.downloads', null, 'Downloads');
    default: return id;
  }
}

function scopeTitle() {
  if (scope.kind === 'feed') return feedById(scope.id)?.title || t('plugin.feeds.feed', null, 'Feed');
  if (scope.kind === 'folder') return folderById(scope.id)?.name || t('plugin.feeds.folder', null, 'Folder');
  return viewLabel(scope.id);
}

function durationLabel(seconds) {
  const p = M.durationParts(seconds);
  if (!p.total) return '';
  if (!p.h) return t('plugin.feeds.duration.min', { m: Math.max(1, p.m) }, `${Math.max(1, p.m)} min`);
  return t('plugin.feeds.duration.hm', { h: p.h, m: String(p.m).padStart(2, '0') }, `${p.h} h ${p.m}`);
}

function remainingLabel(media) {
  const left = Math.max(0, (media.duration || 0) - (media.position || 0));
  const p = M.durationParts(left);
  if (!p.total) return '';
  const span = p.h
    ? t('plugin.feeds.duration.hm', { h: p.h, m: String(p.m).padStart(2, '0') }, `${p.h} h ${p.m}`)
    : t('plugin.feeds.duration.min', { m: Math.max(1, p.m) }, `${Math.max(1, p.m)} min`);
  return t('plugin.feeds.episode.left', { time: span }, `${span} left`);
}

const feedById = (id) => overview.feeds.find((f) => f.feed_id === id) || null;
const folderById = (id) => overview.folders.find((f) => f.folder_id === id) || null;
const proxy = () => overview.settings?.proxy_images !== false;

/* ── Overview (sidebar) ─────────────────────────────────────── */

async function loadOverview() {
  try {
    const data = await api('/api/feeds');
    if (!tileEl || !data) return;
    overview = data;
  } catch (e) {
    fail(e, 'plugin.feeds.toast.loadFailed', 'Could not load the feeds');
  }
  if (scope.kind === 'feed' && !feedById(scope.id)) scope = { kind: 'view', id: 'unread' };
  if (scope.kind === 'folder' && !folderById(scope.id)) scope = { kind: 'view', id: 'unread' };
  renderSidebar();
  renderHero();
}

function feedIcon(feed, size = 18) {
  const wrap = document.createElement('span');
  wrap.className = 'feeds-icon';
  wrap.style.setProperty('--size', `${size}px`);
  const letter = () => {
    wrap.textContent = M.initial(feed.title);
    wrap.classList.add('is-letter');
  };
  if (feed.icon_url) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.src = M.imageSrc(feed.icon_url, proxy());
    img.addEventListener('error', () => { img.remove(); letter(); }, { once: true });
    wrap.appendChild(img);
  } else {
    letter();
  }
  return wrap;
}

function sideRow({ label, iconEl, count, active, onClick, onMenu, depth = 0, error = false, className = '' }) {
  const row = controlButton();
  row.className = `feeds-side-row${className ? ` ${className}` : ''}`;
  row.style.setProperty('--depth', String(depth));
  row.classList.toggle('is-active', !!active);
  if (active) row.setAttribute('aria-current', 'true');
  row.appendChild(iconEl);
  const name = document.createElement('span');
  name.className = 'feeds-side-name';
  name.textContent = label;
  row.appendChild(name);
  if (error) {
    const warn = icon('ui/warning', { size: 13 });
    warn.classList.add('feeds-side-error');
    row.appendChild(warn);
  }
  if (count) {
    const c = document.createElement('span');
    c.className = 'feeds-side-count';
    c.textContent = String(count);
    row.appendChild(c);
  }
  row.addEventListener('click', onClick);
  if (onMenu) {
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openContextMenu(onMenu(), e.clientX, e.clientY);
    });
  }
  return row;
}

function renderSidebar() {
  if (!sideList) return;
  sideList.textContent = '';
  const counts = overview.counts || {};
  const views = document.createElement('div');
  views.className = 'feeds-side-group';
  views.setAttribute('role', 'list');
  for (const v of M.VIEWS) {
    if ((v.id === 'queue' || v.id === 'downloads') && !counts[v.count]) continue;
    if (v.id === 'podcasts' && !overview.feeds.some((f) => f.kind === 'podcast') && !counts.podcasts) continue;
    const iconEl = icon(v.icon, { size: 16 });
    iconEl.classList.add('feeds-side-glyph');
    views.appendChild(sideRow({
      label: viewLabel(v.id),
      iconEl,
      count: v.count ? counts[v.count] || 0 : 0,
      active: scope.kind === 'view' && scope.id === v.id,
      onClick: () => selectScope({ kind: 'view', id: v.id }),
      onMenu: v.id === 'unread' || v.id === 'all' ? () => [
        { type: 'item', label: t('plugin.feeds.action.markAllRead', null, 'Mark all as read'), icon: 'ui/check', onClick: () => void markAllRead({}) },
        { type: 'item', label: t('plugin.feeds.action.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void refresh() },
      ] : null,
    }));
  }
  sideList.appendChild(views);

  if (!overview.feeds.length) return;
  const { groups, loose } = M.groupFeeds(overview.feeds, overview.folders);
  const subs = document.createElement('div');
  subs.className = 'feeds-side-group feeds-side-subs';
  const heading = document.createElement('div');
  heading.className = 'feeds-side-heading';
  heading.textContent = t('plugin.feeds.subscriptions', null, 'Subscriptions');
  subs.appendChild(heading);
  for (const g of groups) {
    const open = !collapsed.has(g.folder_id);
    const chevron = icon(open ? 'ui/chevron-down' : 'ui/chevron-right', { size: 14 });
    chevron.classList.add('feeds-side-glyph');
    const folderRow = sideRow({
      label: g.name,
      iconEl: chevron,
      count: g.unread,
      active: scope.kind === 'folder' && scope.id === g.folder_id,
      className: 'is-folder',
      onClick: (e) => {
        // The chevron folds; the name opens the folder's items.
        if (e.target.closest('.feeds-side-glyph')) {
          if (open) collapsed.add(g.folder_id); else collapsed.delete(g.folder_id);
          storeCollapsed();
          renderSidebar();
          return;
        }
        selectScope({ kind: 'folder', id: g.folder_id });
      },
      onMenu: () => folderMenu(g),
    });
    folderRow.setAttribute('aria-expanded', String(open));
    subs.appendChild(folderRow);
    if (open) for (const f of g.feeds) subs.appendChild(feedRow(f, 1));
  }
  for (const f of loose) subs.appendChild(feedRow(f, 0));
  sideList.appendChild(subs);
}

function feedRow(f, depth) {
  return sideRow({
    label: f.title,
    iconEl: feedIcon(f),
    count: f.unread,
    depth,
    error: !!f.error && f.error_count > 1,
    active: scope.kind === 'feed' && scope.id === f.feed_id,
    onClick: () => selectScope({ kind: 'feed', id: f.feed_id }),
    onMenu: () => feedMenu(f),
  });
}

function feedMenu(f) {
  return [
    { type: 'item', label: t('plugin.feeds.action.markAllRead', null, 'Mark all as read'), icon: 'ui/check', onClick: () => void markAllRead({ feed_id: f.feed_id }) },
    { type: 'item', label: t('plugin.feeds.action.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void refresh(f.feed_id) },
    { type: 'item', label: t('plugin.feeds.action.editFeed', null, 'Feed settings'), icon: 'ui/settings', onClick: () => openFeedSettings(f) },
    { type: 'item', label: t('plugin.feeds.action.openSite', null, 'Open website'), icon: 'ui/link', disabled: !f.site_url, onClick: () => void openUrl(f.site_url) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.feeds.action.unsubscribe', null, 'Unsubscribe'), icon: 'ui/trash', danger: true, onClick: () => void unsubscribe(f) },
  ];
}

function folderMenu(g) {
  return [
    { type: 'item', label: t('plugin.feeds.action.markAllRead', null, 'Mark all as read'), icon: 'ui/check', onClick: () => void markAllRead({ folder_id: g.folder_id }) },
    { type: 'item', label: t('plugin.feeds.action.renameFolder', null, 'Rename folder'), icon: 'ui/pencil', onClick: () => void renameFolder(g) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.feeds.action.deleteFolder', null, 'Delete folder'), icon: 'ui/trash', danger: true, onClick: () => void deleteFolder(g) },
  ];
}

function selectScope(next, { show = true } = {}) {
  scope = next;
  storeScope();
  query = '';
  if (searchEl?.input) searchEl.input.value = '';
  renderSidebar();
  renderHero();
  void loadItems({ reset: true });
  if (show) nav?.show('items');
}

/* ── Items ──────────────────────────────────────────────────── */

function itemsUrl(offset) {
  const qs = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
  if (scope.kind === 'view') qs.set('view', scope.id);
  else qs.set('view', 'all');
  if (scope.kind === 'feed') qs.set('feed_id', scope.id);
  if (scope.kind === 'folder') qs.set('folder_id', scope.id);
  if (query.trim()) qs.set('q', query.trim());
  return `/api/feeds/items?${qs}`;
}

async function loadItems({ reset = false } = {}) {
  const seq = ++loadSeq;
  if (reset) {
    items = [];
    hasMore = false;
    renderRows();
  }
  loading = true;
  renderMore();
  try {
    const data = await api(itemsUrl(reset ? 0 : items.length));
    if (seq !== loadSeq || !tileEl) return;
    const page = data?.items || [];
    items = reset ? page : M.mergeItems(items, page);
    hasMore = page.length >= PAGE;
    if (data?.counts) overview.counts = data.counts;
  } catch (e) {
    if (seq !== loadSeq) return;
    fail(e, 'plugin.feeds.toast.loadFailed', 'Could not load the feeds');
  } finally {
    if (seq === loadSeq) loading = false;
  }
  renderRows();
  renderHero();
  scheduleProgressPoll();
}

function renderHero() {
  if (!hero) return;
  hero.setTitle(scopeTitle());
  const parts = [];
  const counts = overview.counts || {};
  if (scope.kind === 'feed') {
    const f = feedById(scope.id);
    if (f) parts.push(tp('plugin.feeds.count.unread', f.unread || 0, null, `${f.unread || 0} unread`));
    if (f?.error) parts.push(t('plugin.feeds.feedError', null, 'Not updating'));
  } else if (scope.kind === 'folder') {
    const g = M.groupFeeds(overview.feeds, overview.folders).groups.find((x) => x.folder_id === scope.id);
    parts.push(tp('plugin.feeds.count.unread', g?.unread || 0, null, `${g?.unread || 0} unread`));
  } else if (scope.id === 'unread' || scope.id === 'all') {
    parts.push(tp('plugin.feeds.count.unread', counts.unread || 0, null, `${counts.unread || 0} unread`));
  } else {
    parts.push(tp('plugin.feeds.count.items', items.length, null, `${items.length} items`));
  }
  if (query.trim()) parts.push(`"${query.trim()}"`);
  hero.setMeta(parts);
}

function rowFor(it) {
  const row = document.createElement('div');
  row.className = 'feeds-row';
  row.setAttribute('role', 'listitem');
  row.dataset.id = it.item_id;
  row.classList.toggle('is-unread', !it.read);
  row.classList.toggle('is-active', current?.item_id === it.item_id);

  const main = controlButton();
  main.className = 'feeds-row-main';
  const text = document.createElement('span');
  text.className = 'feeds-row-text';
  const meta = document.createElement('span');
  meta.className = 'feeds-row-meta';
  const dot = document.createElement('span');
  dot.className = 'feeds-row-dot';
  dot.setAttribute('aria-hidden', 'true');
  meta.appendChild(dot);
  const bits = [];
  if (scope.kind !== 'feed') bits.push(it.feed_title);
  bits.push(M.formatWhen(it.published_at || it.sort_at, getLocale()));
  if (it.media) {
    const len = it.media.played ? t('plugin.feeds.episode.played', null, 'Played')
      : it.media.position > 0 ? remainingLabel(it.media) : durationLabel(it.media.duration);
    if (len) bits.push(len);
  }
  const metaText = document.createElement('span');
  metaText.textContent = bits.filter(Boolean).join(' · ');
  meta.appendChild(metaText);
  if (it.starred) {
    const star = icon('ui/star', { size: 12 });
    star.classList.add('feeds-row-star');
    meta.appendChild(star);
  }
  const title = document.createElement('span');
  title.className = 'feeds-row-title';
  title.textContent = it.title || t('plugin.feeds.untitled', null, 'Untitled');
  text.append(meta, title);
  if (it.excerpt) {
    const ex = document.createElement('span');
    ex.className = 'feeds-row-excerpt';
    ex.textContent = it.excerpt;
    text.appendChild(ex);
  }
  if (it.media && !it.media.played && it.media.position > 0) {
    const bar = document.createElement('span');
    bar.className = 'feeds-row-progress';
    bar.style.setProperty('--p', String(M.progressOf(it.media)));
    text.appendChild(bar);
  }
  main.appendChild(text);
  if (it.image) {
    const img = document.createElement('img');
    img.className = 'feeds-row-thumb';
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.src = M.imageSrc(it.image, proxy());
    img.addEventListener('error', () => img.remove(), { once: true });
    main.appendChild(img);
  }
  main.addEventListener('click', () => void openItem(it.item_id, { show: true }));
  row.appendChild(main);

  if (it.media) {
    const actions = document.createElement('span');
    actions.className = 'feeds-row-actions';
    const playing = player.item?.item_id === it.item_id && mediaEl && !mediaEl.paused;
    actions.appendChild(toolButton(playing ? 'ui/pause' : 'ui/play',
      playing ? t('plugin.feeds.player.pause', null, 'Pause') : t('plugin.feeds.player.play', null, 'Play'),
      () => (playing ? mediaEl.pause() : void playItem(it))));
    actions.appendChild(downloadButton(it));
    row.appendChild(actions);
  }

  row.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(itemMenu(it), e.clientX, e.clientY);
  });
  return row;
}

function downloadButton(it) {
  const state = it.media?.download_state || '';
  if (state === 'downloading' || state === 'queued') {
    const b = toolButton('ui/stop', t('plugin.feeds.download.cancel', null, 'Cancel download'), () => void deleteDownload(it, false));
    b.classList.add('feeds-dl-progress');
    b.style.setProperty('--p', String(it.media.download_progress || 0));
    return b;
  }
  if (state === 'done') {
    const b = toolButton('ui/check', t('plugin.feeds.download.remove', null, 'Remove download'), () => void deleteDownload(it, true));
    b.classList.add('feeds-dl-done');
    return b;
  }
  if (state === 'error') {
    return toolButton('ui/warning', t('plugin.feeds.download.retry', null, 'Download failed: try again'), () => void download(it));
  }
  return toolButton('ui/download', t('plugin.feeds.download.start', null, 'Download'), () => void download(it));
}

function itemMenu(it) {
  const entries = [
    { type: 'item', label: it.read ? t('plugin.feeds.action.markUnread', null, 'Mark as unread') : t('plugin.feeds.action.markRead', null, 'Mark as read'), icon: 'ui/eye', onClick: () => void setRead(it, !it.read) },
    { type: 'item', label: it.starred ? t('plugin.feeds.action.unstar', null, 'Remove star') : t('plugin.feeds.action.star', null, 'Star'), icon: 'ui/star', onClick: () => void setStar(it, !it.starred) },
    { type: 'item', label: t('plugin.feeds.action.openOriginal', null, 'Open original'), icon: 'ui/link', disabled: !it.url, onClick: () => void openUrl(it.url) },
    { type: 'item', label: t('plugin.feeds.action.markOlderRead', null, 'Mark older as read'), icon: 'ui/check', onClick: () => void markAllRead({ ...scopeFilter(), before: it.sort_at }) },
  ];
  if (it.media) {
    entries.push({ type: 'separator' });
    const queued = it.media.queue_pos !== null && it.media.queue_pos !== undefined;
    entries.push({ type: 'item', label: t('plugin.feeds.action.playNext', null, 'Play next'), icon: 'ui/forward', onClick: () => void queueOp('next', it) });
    entries.push(queued
      ? { type: 'item', label: t('plugin.feeds.action.unqueue', null, 'Remove from Up next'), icon: 'ui/minus', onClick: () => void queueOp('remove', it) }
      : { type: 'item', label: t('plugin.feeds.action.queue', null, 'Add to Up next'), icon: 'ui/plus', onClick: () => void queueOp('add', it) });
    entries.push({ type: 'item', label: it.media.played ? t('plugin.feeds.action.markUnplayed', null, 'Mark as unplayed') : t('plugin.feeds.action.markPlayed', null, 'Mark as played'), icon: 'ui/check', onClick: () => void setPlayed(it, !it.media.played) });
  }
  return entries;
}

function renderRows() {
  if (!rowsEl) return;
  scrollObserver?.disconnect();
  rowsEl.textContent = '';
  if (!items.length) {
    if (!loading) rowsEl.appendChild(emptyForScope());
    renderMore();
    return;
  }
  const frag = document.createDocumentFragment();
  for (const it of items) frag.appendChild(rowFor(it));
  rowsEl.appendChild(frag);
  for (const row of rowsEl.children) scrollObserver?.observe(row);
  const key = `${scope.kind}|${scope.id}|${query}`;
  if (key !== lastReveal) {
    lastReveal = key;
    void listReveal([...rowsEl.children].slice(0, 14));
  }
  renderMore();
}

function renderMore() {
  if (!moreEl) return;
  moreEl.textContent = '';
  if (loading) moreEl.appendChild(spinner({ size: 18 }));
  moreEl.hidden = !loading && !hasMore;
}

function emptyForScope() {
  if (!overview.feeds.length) return welcome();
  let title;
  let body;
  if (query.trim()) {
    title = t('plugin.feeds.empty.noMatch', null, 'Nothing found');
    body = t('plugin.feeds.empty.noMatchBody', null, 'No article matches this search.');
  } else if (scope.kind === 'view' && scope.id === 'unread') {
    title = t('plugin.feeds.empty.unread', null, 'All caught up');
    body = t('plugin.feeds.empty.unreadBody', null, 'New articles appear here as your feeds update.');
  } else if (scope.kind === 'view' && scope.id === 'starred') {
    title = t('plugin.feeds.empty.starred', null, 'No starred articles');
    body = t('plugin.feeds.empty.starredBody', null, 'Star an article to keep it here.');
  } else if (scope.kind === 'view' && scope.id === 'queue') {
    title = t('plugin.feeds.empty.queue', null, 'Up next is empty');
    body = t('plugin.feeds.empty.queueBody', null, 'Add episodes to listen to them in order.');
  } else if (scope.kind === 'view' && scope.id === 'downloads') {
    title = t('plugin.feeds.empty.downloads', null, 'No downloads');
    body = t('plugin.feeds.empty.downloadsBody', null, 'Downloaded episodes play without a connection.');
  } else if (scope.kind === 'view' && scope.id === 'podcasts') {
    title = t('plugin.feeds.empty.podcasts', null, 'No episodes');
    body = t('plugin.feeds.empty.podcastsBody', null, 'Subscribe to a podcast to see its episodes here.');
  } else {
    title = t('plugin.feeds.empty.items', null, 'No articles');
    body = t('plugin.feeds.empty.itemsBody', null, 'This feed has nothing yet.');
  }
  return emptyState({ title, body });
}

/** No subscriptions yet: a short welcome with one-tap starters. */
function welcome() {
  const wrap = document.createElement('div');
  wrap.className = 'feeds-welcome';
  wrap.appendChild(emptyState({
    icon: 'ui/broadcast',
    title: t('plugin.feeds.empty.welcome', null, 'Follow news and podcasts'),
    body: t('plugin.feeds.empty.welcomeBody', null, 'Add a site or a feed address, or start from a suggestion.'),
  }));
  const list = document.createElement('div');
  list.className = 'feeds-suggest';
  list.setAttribute('role', 'list');
  wrap.appendChild(list);
  void fillSuggestions(list);
  return wrap;
}

async function fillSuggestions(list, after = null) {
  let data;
  try {
    data = await api(`/api/feeds/suggestions?lang=${enc(getLocale())}`);
  } catch (_) {
    return;
  }
  list.textContent = '';
  for (const s of data?.suggestions || []) {
    const row = document.createElement('div');
    row.className = 'feeds-suggest-row';
    row.setAttribute('role', 'listitem');
    const glyph = icon(s.kind === 'podcast' ? 'ui/mic' : 'ui/broadcast', { size: 16 });
    const name = document.createElement('span');
    name.className = 'feeds-suggest-name';
    name.textContent = s.title;
    const btn = toolButton(s.subscribed ? 'ui/check' : 'ui/plus',
      s.subscribed ? t('plugin.feeds.subscribed', null, 'Subscribed') : t('plugin.feeds.action.subscribeTo', { name: s.title }, `Subscribe to ${s.title}`),
      async () => {
        if (s.subscribed) return;
        btn.disabled = true;
        const ok = await subscribe(s.url, { quiet: true });
        btn.disabled = false;
        if (ok) {
          s.subscribed = true;
          btn.replaceWith(toolButton('ui/check', t('plugin.feeds.subscribed', null, 'Subscribed'), () => {}));
          after?.();
        }
      });
    btn.disabled = !!s.subscribed;
    row.append(glyph, name, btn);
    list.appendChild(row);
  }
}

/* ── Mark read / star / played ──────────────────────────────── */

function patchLocal(id, fn) {
  for (const it of items) if (it.item_id === id) fn(it);
  if (current?.item_id === id) fn(current);
}

function adjustUnread(feedId, delta) {
  const f = feedById(feedId);
  if (f) f.unread = Math.max(0, (f.unread || 0) + delta);
  if (overview.counts) overview.counts.unread = Math.max(0, (overview.counts.unread || 0) + delta);
}

function repaintRow(id) {
  const old = rowsEl?.querySelector(`.feeds-row[data-id="${CSS.escape(id)}"]`);
  const it = items.find((x) => x.item_id === id);
  if (old && it) {
    const next = rowFor(it);
    scrollObserver?.unobserve(old);
    old.replaceWith(next);
    scrollObserver?.observe(next);
  }
}

async function setRead(it, read) {
  if (!!it.read === read) return;
  patchLocal(it.item_id, (x) => { x.read = read; });
  adjustUnread(it.feed_id, read ? -1 : 1);
  repaintRow(it.item_id);
  renderSidebar();
  renderHero();
  renderArticleBar();
  try {
    const data = await api('/api/feeds/items/mark', 'POST', { item_ids: [it.item_id], read });
    if (data?.counts) overview.counts = data.counts;
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

/** Mark read in batches (scrolling past many rows). */
function queueRead(it) {
  if (it.read || pendingRead.has(it.item_id)) return;
  pendingRead.add(it.item_id);
  patchLocal(it.item_id, (x) => { x.read = true; });
  adjustUnread(it.feed_id, -1);
  const row = rowsEl?.querySelector(`.feeds-row[data-id="${CSS.escape(it.item_id)}"]`);
  row?.classList.remove('is-unread');
  window.clearTimeout(readTimer);
  readTimer = window.setTimeout(flushRead, 1200);
}

async function flushRead() {
  if (!pendingRead.size) return;
  const ids = [...pendingRead];
  pendingRead = new Set();
  renderSidebar();
  renderHero();
  try {
    const data = await api('/api/feeds/items/mark', 'POST', { item_ids: ids, read: true });
    if (data?.counts) overview.counts = data.counts;
  } catch (_) { /* the next load shows the truth */ }
}

async function setStar(it, starred) {
  patchLocal(it.item_id, (x) => { x.starred = starred; });
  repaintRow(it.item_id);
  renderArticleBar();
  try {
    const data = await api('/api/feeds/items/mark', 'POST', { item_ids: [it.item_id], starred });
    if (data?.counts) { overview.counts = data.counts; renderSidebar(); }
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

async function setPlayed(it, played) {
  try {
    await api('/api/feeds/items/mark', 'POST', { item_ids: [it.item_id], played });
    await reloadAll();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

function scopeFilter() {
  if (scope.kind === 'feed') return { feed_id: scope.id };
  if (scope.kind === 'folder') return { folder_id: scope.id };
  return {};
}

async function markAllRead(filter = scopeFilter()) {
  let n = overview.counts?.unread || 0;
  if (filter.feed_id) n = feedById(filter.feed_id)?.unread || 0;
  if (filter.folder_id) n = M.groupFeeds(overview.feeds, overview.folders).groups.find((g) => g.folder_id === filter.folder_id)?.unread || 0;
  if (!n && !filter.before) return;
  if (!filter.before && n > 10) {
    const ok = await confirmDialog(tp('plugin.feeds.confirm.markAll', n, null, `Mark ${n} articles as read?`));
    if (!ok) return;
  }
  try {
    await api('/api/feeds/items/mark-all', 'POST', filter);
    await reloadAll();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

async function reloadAll() {
  await loadOverview();
  await loadItems({ reset: true });
  if (current) {
    try {
      const fresh = await api(`/api/feeds/items/${enc(current.item_id)}`);
      if (fresh && current?.item_id === fresh.item_id) { current = fresh; renderArticleBar(); renderEpisodeCard(); }
    } catch (_) { /* removed meanwhile */ }
  }
}

/* ── Article ────────────────────────────────────────────────── */

async function openItem(id, { show = false } = {}) {
  let full;
  try {
    full = await api(`/api/feeds/items/${enc(id)}`);
  } catch (e) {
    fail(e, 'plugin.feeds.toast.openFailed', 'Could not open the article');
    return;
  }
  if (!tileEl || !full) return;
  current = full;
  rowsEl?.querySelectorAll('.feeds-row').forEach((r) => r.classList.toggle('is-active', r.dataset.id === id));
  renderArticle();
  if (show) {
    if (!nav?.isOpen('items')) nav?.show('items');
    nav?.show('article');
  }
  if (!full.read) {
    full.read = false;
    void setRead(full, true);
  }
}

function setArticleEmpty(on) {
  if (articleEmpty) articleEmpty.hidden = !on;
  if (articleDoc) articleDoc.hidden = on;
  renderArticleBar();
}

function renderArticleBar() {
  if (!articleBar) return;
  const it = current;
  articleBar.querySelectorAll('[data-feeds-action]').forEach((b) => b.remove());
  if (!it) return;
  const add = (b, name) => { b.dataset.feedsAction = name; articleBar.appendChild(b); return b; };
  const star = add(toolButton('ui/star', it.starred ? t('plugin.feeds.action.unstar', null, 'Remove star') : t('plugin.feeds.action.star', null, 'Star'), () => void setStar(it, !it.starred)), 'star');
  star.classList.toggle('is-on', !!it.starred);
  star.setAttribute('aria-pressed', String(!!it.starred));
  add(toolButton('ui/eye', it.read ? t('plugin.feeds.action.markUnread', null, 'Mark as unread') : t('plugin.feeds.action.markRead', null, 'Mark as read'), () => void setRead(it, !it.read)), 'read');
  if (it.url) {
    add(toolButton('ui/link', t('plugin.feeds.action.openOriginal', null, 'Open original'), () => void openUrl(it.url)), 'open').dataset.keep = '';
    if (!it.media) {
      const full = add(toolButton('ui/doc', it.has_full_text ? t('plugin.feeds.action.fullTextLoaded', null, 'Full article loaded') : t('plugin.feeds.action.fullText', null, 'Load the full article'), () => void loadFullText()), 'full');
      full.disabled = !!it.has_full_text;
    }
  }
  if (it.media) {
    const queued = it.media.queue_pos !== null && it.media.queue_pos !== undefined;
    add(toolButton(queued ? 'ui/minus' : 'ui/list-ordered', queued ? t('plugin.feeds.action.unqueue', null, 'Remove from Up next') : t('plugin.feeds.action.queue', null, 'Add to Up next'), () => void queueOp(queued ? 'remove' : 'add', it)), 'queue');
    add(downloadButton(it), 'download');
  }
}

function renderArticle() {
  if (!articleDoc) return;
  const it = current;
  if (!it) {
    setArticleEmpty(true);
    return;
  }
  setArticleEmpty(false);
  articleDoc.textContent = '';
  const kicker = eyebrow(it.feed_title || '');
  kicker.classList.add('feeds-doc-feed');
  const h = document.createElement('h1');
  h.className = 'feeds-doc-title';
  h.textContent = it.title || t('plugin.feeds.untitled', null, 'Untitled');
  const meta = metaLine([it.author, M.formatFullDate(it.published_at || it.sort_at, getLocale())], 'feeds-doc-meta');
  articleDoc.append(kicker, h, meta);
  if (it.media) {
    const card = document.createElement('div');
    card.className = 'feeds-episode';
    articleDoc.appendChild(card);
    renderEpisodeCard();
  }
  const content = document.createElement('div');
  content.className = 'feeds-content';
  // Sanitized on the server (allow-listed tags and attributes, no scripts).
  content.innerHTML = it.content_html || '';
  if (!content.textContent.trim() && !content.querySelector('img')) {
    const p = document.createElement('p');
    p.className = 'feeds-content-empty';
    p.textContent = t('plugin.feeds.article.noText', null, 'This item has no text in the feed.');
    content.appendChild(p);
  }
  content.querySelectorAll('img').forEach((img) => img.addEventListener('error', () => img.remove(), { once: true }));
  articleDoc.appendChild(content);
  if (articleScroll) articleScroll.scrollTop = 0;
}

function renderEpisodeCard() {
  const card = articleDoc?.querySelector('.feeds-episode');
  const it = current;
  if (!card || !it?.media) return;
  card.textContent = '';
  if (it.image) {
    const img = document.createElement('img');
    img.className = 'feeds-episode-art';
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.src = M.imageSrc(it.image, proxy());
    img.addEventListener('error', () => img.remove(), { once: true });
    card.appendChild(img);
  }
  const playing = player.item?.item_id === it.item_id && mediaEl && !mediaEl.paused;
  const play = button({
    icon: playing ? 'ui/pause' : 'ui/play',
    label: playing ? t('plugin.feeds.player.pause', null, 'Pause')
      : it.media.position > 0 && !it.media.played ? t('plugin.feeds.player.resume', null, 'Resume') : t('plugin.feeds.player.play', null, 'Play'),
    variant: 'primary',
    size: 'sm',
    onClick: () => (playing ? mediaEl.pause() : void playItem(it)),
  });
  const info = document.createElement('span');
  info.className = 'feeds-episode-info';
  info.textContent = it.media.played ? t('plugin.feeds.episode.played', null, 'Played')
    : it.media.position > 0 ? remainingLabel(it.media) : durationLabel(it.media.duration);
  card.append(play, info);
}

async function loadFullText() {
  const it = current;
  if (!it) return;
  const btn = articleBar?.querySelector('[data-feeds-action="full"]');
  btn?.setAttribute('aria-busy', 'true');
  if (btn) btn.disabled = true;
  try {
    const full = await api(`/api/feeds/items/${enc(it.item_id)}/extract`, 'POST', {});
    if (current?.item_id === it.item_id && full) {
      current = full;
      renderArticle();
    }
  } catch (e) {
    if (btn) btn.disabled = false;
    fail(e, 'plugin.feeds.toast.fullTextFailed', 'Could not load the full article');
  } finally {
    btn?.removeAttribute('aria-busy');
  }
}

function onArticleClick(e) {
  const a = e.target.closest('a[href]');
  if (!a || !articleDoc?.contains(a)) return;
  const href = a.getAttribute('href') || '';
  if (/^https?:/i.test(href)) {
    e.preventDefault();
    void openUrl(href);
  }
}

/* ── Subscriptions ──────────────────────────────────────────── */

async function subscribe(url, { folder = '', quiet = false, choose = null } = {}) {
  try {
    const data = await api('/api/feeds/subscribe', 'POST', { url, folder_id: folder || undefined });
    if (data?.choices?.length) {
      if (choose) return choose(data.choices);
      return subscribe(data.choices[0].url, { folder, quiet });
    }
    const feed = data?.feed;
    if (!feed) return false;
    if (!quiet) {
      toast(data.existed
        ? t('plugin.feeds.toast.alreadySubscribed', { name: feed.title }, `Already subscribed to ${feed.title}`)
        : t('plugin.feeds.toast.subscribed', { name: feed.title }, `Subscribed to ${feed.title}`), { type: 'ok' });
    }
    await loadOverview();
    if (!quiet) selectScope({ kind: 'feed', id: feed.feed_id });
    else void loadItems({ reset: true });
    return true;
  } catch (e) {
    fail(e, 'plugin.feeds.toast.subscribeFailed', 'No feed found at this address');
    return false;
  }
}

function folderOptions(withNone = true) {
  const opts = withNone ? [{ value: '', label: t('plugin.feeds.folder.none', null, 'No folder') }] : [];
  for (const f of overview.folders) opts.push({ value: f.folder_id, label: f.name });
  opts.push({ value: '__new', label: t('plugin.feeds.folder.new', null, 'New folder…') });
  return opts;
}

async function pickFolder(sel, previous) {
  if (sel.value !== '__new') return sel.value;
  const name = await promptDialog(t('plugin.feeds.folder.namePrompt', null, 'Folder name'), '');
  if (!name?.trim()) {
    sel.value = previous || '';
    return previous || '';
  }
  try {
    const f = await api('/api/feeds/folders', 'POST', { name: name.trim() });
    await loadOverview();
    sel.setOptions(folderOptions());
    sel.value = f.folder_id;
    return f.folder_id;
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
    sel.value = previous || '';
    return previous || '';
  }
}

function openAddDialog() {
  const urlInput = input({
    placeholder: t('plugin.feeds.add.placeholder', null, 'Site or feed address'),
    label: t('plugin.feeds.add.address', null, 'Address'),
  });
  urlInput.type = 'url';
  urlInput.autocomplete = 'off';
  urlInput.spellcheck = false;
  const folderSel = select({ label: t('plugin.feeds.folder', null, 'Folder'), options: folderOptions(), value: '' });
  let folder = '';
  folderSel.select.addEventListener('change', async () => { folder = await pickFolder(folderSel.select, folder); });
  const choices = document.createElement('div');
  choices.className = 'feeds-choices';
  choices.setAttribute('role', 'list');
  choices.hidden = true;
  const go = toolButton('ui/plus', t('plugin.feeds.action.subscribe', null, 'Subscribe'), () => void submit(), { variant: 'primary' });
  go.dataset.keep = '';
  const row = document.createElement('div');
  row.className = 'feeds-add-row';
  row.append(urlInput, go);
  const suggestTitle = document.createElement('div');
  suggestTitle.className = 'feeds-side-heading';
  suggestTitle.textContent = t('plugin.feeds.add.suggestions', null, 'Suggestions');
  const suggest = document.createElement('div');
  suggest.className = 'feeds-suggest';
  suggest.setAttribute('role', 'list');
  const dlg = modal({
    title: t('plugin.feeds.add.title', null, 'Add a feed'),
    body: [
      field({ label: t('plugin.feeds.add.address', null, 'Address'), control: row, htmlFor: urlInput.id || undefined }),
      field({ label: t('plugin.feeds.folder', null, 'Folder'), control: folderSel }),
      choices,
      suggestTitle,
      suggest,
    ],
    removeOnClose: true,
  });
  async function submit() {
    const url = urlInput.value.trim();
    if (!url) { urlInput.focus(); return; }
    go.disabled = true;
    go.setAttribute('aria-busy', 'true');
    const ok = await subscribe(url, {
      folder,
      choose: (list) => {
        choices.textContent = '';
        choices.hidden = false;
        const hint = document.createElement('p');
        hint.className = 'feeds-choices-hint';
        hint.textContent = t('plugin.feeds.add.choose', null, 'This site offers several feeds:');
        choices.appendChild(hint);
        for (const c of list) {
          const r = controlButton();
          r.className = 'feeds-choice';
          r.setAttribute('role', 'listitem');
          const name = document.createElement('span');
          name.className = 'feeds-choice-name';
          name.textContent = c.title || c.url;
          const u = document.createElement('span');
          u.className = 'feeds-choice-url';
          u.textContent = c.url;
          r.append(icon('ui/broadcast', { size: 16 }), name, u);
          r.addEventListener('click', async () => {
            r.disabled = true;
            if (await subscribe(c.url, { folder })) dlg.close();
            r.disabled = false;
          });
          choices.appendChild(r);
        }
        return false;
      },
    });
    go.disabled = false;
    go.removeAttribute('aria-busy');
    if (ok) dlg.close();
  }
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void submit(); } });
  dlg.open();
  urlInput.focus();
  void fillSuggestions(suggest, () => void loadOverview());
}

async function unsubscribe(f) {
  const ok = await confirmDialog(t('plugin.feeds.confirm.unsubscribe', { name: f.title }, `Unsubscribe from ${f.title}? Its articles and downloads are removed.`));
  if (!ok) return;
  try {
    await api(`/api/feeds/subs/${enc(f.feed_id)}`, 'DELETE');
    if (player.item?.feed_id === f.feed_id) stopPlayer();
    if (current?.feed_id === f.feed_id) { current = null; renderArticle(); }
    if (scope.kind === 'feed' && scope.id === f.feed_id) scope = { kind: 'view', id: 'unread' };
    toast(t('plugin.feeds.toast.unsubscribed', { name: f.title }, `Unsubscribed from ${f.title}`), { type: 'ok' });
    await reloadAll();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

async function renameFolder(g) {
  const name = await promptDialog(t('plugin.feeds.folder.namePrompt', null, 'Folder name'), g.name);
  if (!name?.trim() || name.trim() === g.name) return;
  try {
    await api(`/api/feeds/folders/${enc(g.folder_id)}`, 'PUT', { name: name.trim() });
    await loadOverview();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

async function deleteFolder(g) {
  const ok = await confirmDialog(t('plugin.feeds.confirm.deleteFolder', { name: g.name }, `Delete the folder ${g.name}? Its feeds stay, without a folder.`));
  if (!ok) return;
  try {
    await api(`/api/feeds/folders/${enc(g.folder_id)}`, 'DELETE');
    if (scope.kind === 'folder' && scope.id === g.folder_id) scope = { kind: 'view', id: 'unread' };
    await reloadAll();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

function keepOptions(choices, labelFor) {
  return [{ value: '0', label: t('plugin.feeds.settings.default', null, 'Default') }, ...choices.map((n) => ({ value: String(n), label: labelFor(n) }))];
}

const daysLabel = (n) => tp('plugin.feeds.settings.days', n, null, `${n} days`);
const itemsLabel = (n) => tp('plugin.feeds.count.items', n, null, `${n} items`);

function openFeedSettings(f) {
  const save = async (patch) => {
    try {
      const updated = await api(`/api/feeds/subs/${enc(f.feed_id)}`, 'PUT', patch);
      Object.assign(f, updated);
      await loadOverview();
    } catch (e) {
      fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
    }
  };
  const titleInput = input({ value: f.custom_title || '', placeholder: f.feed_title || f.title, label: t('plugin.feeds.feedSettings.name', null, 'Name') });
  titleInput.addEventListener('change', () => void save({ title: titleInput.value }));
  const urlInput = input({ value: f.url, label: t('plugin.feeds.feedSettings.url', null, 'Feed address') });
  urlInput.spellcheck = false;
  urlInput.addEventListener('change', () => { if (urlInput.value.trim() && urlInput.value.trim() !== f.url) void save({ url: urlInput.value.trim() }); });
  const folderSel = select({ label: t('plugin.feeds.folder', null, 'Folder'), options: folderOptions(), value: f.folder_id || '' });
  let folder = f.folder_id || '';
  folderSel.select.addEventListener('change', async () => {
    folder = await pickFolder(folderSel.select, folder);
    void save({ folder_id: folder });
  });
  const notifyRow = toggleRow({
    label: t('plugin.feeds.feedSettings.notify', null, 'Notify about new articles'),
    checked: !!f.notify,
    onChange: (v) => void save({ notify: v }),
  });
  const fullRow = toggleRow({
    label: t('plugin.feeds.feedSettings.fullText', null, 'Download full articles'),
    hint: t('plugin.feeds.feedSettings.fullTextHint', null, 'For feeds that only carry a summary'),
    checked: !!f.full_text,
    onChange: (v) => void save({ full_text: v }),
  });
  const days = select({ label: t('plugin.feeds.settings.keepDays', null, 'Keep read articles'), options: keepOptions(M.KEEP_DAY_CHOICES, daysLabel), value: String(f.keep_days || 0) });
  days.select.addEventListener('change', () => void save({ keep_days: Number(days.select.value) }));
  const count = select({ label: t('plugin.feeds.settings.keepItems', null, 'Articles per feed'), options: keepOptions(M.KEEP_ITEM_CHOICES, itemsLabel), value: String(f.keep_items || 0) });
  count.select.addEventListener('change', () => void save({ keep_items: Number(count.select.value) }));
  const status = metaLine([
    f.last_ok_at ? t('plugin.feeds.feedSettings.updated', { when: M.formatWhen(f.last_ok_at, getLocale()) }, `Updated ${f.last_ok_at}`) : '',
    f.error ? t('plugin.feeds.feedSettings.error', { error: f.error }, `Problem: ${f.error}`) : '',
  ], 'feeds-settings-status');
  const actions = document.createElement('div');
  actions.className = 'feeds-settings-actions';
  actions.append(
    toolButton('ui/refresh', t('plugin.feeds.action.refresh', null, 'Refresh'), () => void refresh(f.feed_id)),
    toolButton('ui/link', t('plugin.feeds.action.openSite', null, 'Open website'), () => void openUrl(f.site_url || f.url)),
    toolButton('ui/trash', t('plugin.feeds.action.unsubscribe', null, 'Unsubscribe'), () => { dlg.close(); void unsubscribe(f); }, { danger: true }),
  );
  const dlg = modal({
    title: f.title,
    body: [
      status,
      field({ label: t('plugin.feeds.feedSettings.name', null, 'Name'), control: titleInput }),
      field({ label: t('plugin.feeds.feedSettings.url', null, 'Feed address'), control: urlInput }),
      field({ label: t('plugin.feeds.folder', null, 'Folder'), control: folderSel }),
      notifyRow,
      fullRow,
      field({ label: t('plugin.feeds.settings.keepDays', null, 'Keep read articles'), control: days }),
      field({ label: t('plugin.feeds.settings.keepItems', null, 'Articles per feed'), control: count }),
      actions,
    ],
    removeOnClose: true,
  });
  dlg.open();
}

function openSettings() {
  const s = overview.settings || {};
  const save = async (patch) => {
    try {
      overview.settings = await api('/api/feeds/settings', 'PUT', patch);
      if ('speed' in patch && mediaEl) mediaEl.playbackRate = overview.settings.speed;
      renderPlayer();
    } catch (e) {
      fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
    }
  };
  const minutesLabel = (n) => (n < 60
    ? tp('plugin.feeds.settings.minutes', n, null, `${n} minutes`)
    : tp('plugin.feeds.settings.hours', n / 60, null, `${n / 60} hours`));
  const refreshSel = select({ label: t('plugin.feeds.settings.refresh', null, 'Check for new articles every'), options: M.REFRESH_CHOICES.map((n) => ({ value: String(n), label: minutesLabel(n) })), value: String(s.refresh_minutes || 30) });
  refreshSel.select.addEventListener('change', () => void save({ refresh_minutes: Number(refreshSel.select.value) }));
  const days = select({ label: t('plugin.feeds.settings.keepDays', null, 'Keep read articles'), options: M.KEEP_DAY_CHOICES.map((n) => ({ value: String(n), label: daysLabel(n) })), value: String(s.keep_days || 30) });
  days.select.addEventListener('change', () => void save({ keep_days: Number(days.select.value) }));
  const count = select({ label: t('plugin.feeds.settings.keepItems', null, 'Articles per feed'), options: M.KEEP_ITEM_CHOICES.map((n) => ({ value: String(n), label: itemsLabel(n) })), value: String(s.keep_items || 300) });
  count.select.addEventListener('change', () => void save({ keep_items: Number(count.select.value) }));
  const speedSel = select({ label: t('plugin.feeds.settings.speed', null, 'Playback speed'), options: M.SPEEDS.map((n) => ({ value: String(n), label: M.speedLabel(n) })), value: String(s.speed || 1) });
  speedSel.select.addEventListener('change', () => void save({ speed: Number(speedSel.select.value) }));
  const scrollRow = toggleRow({ label: t('plugin.feeds.settings.markOnScroll', null, 'Mark as read while scrolling'), checked: s.mark_on_scroll !== false, onChange: (v) => { void save({ mark_on_scroll: v }); setupScrollObserver(v); } });
  const proxyRow = toggleRow({
    label: t('plugin.feeds.settings.proxyImages', null, 'Load images through LiteAura'),
    hint: t('plugin.feeds.settings.proxyImagesHint', null, 'Sites do not see you opening an article'),
    checked: s.proxy_images !== false,
    onChange: (v) => void save({ proxy_images: v }),
  });
  const opml = document.createElement('div');
  opml.className = 'feeds-settings-actions';
  opml.append(
    toolButton('ui/upload', t('plugin.feeds.action.importOpml', null, 'Import OPML'), () => void importOpml()),
    toolButton('ui/download', t('plugin.feeds.action.exportOpml', null, 'Export OPML'), () => void exportOpml()),
  );
  const dlg = modal({
    title: t('plugin.feeds.settings.title', null, 'Feeds settings'),
    body: [
      field({ label: t('plugin.feeds.settings.refresh', null, 'Check for new articles every'), control: refreshSel }),
      field({ label: t('plugin.feeds.settings.keepDays', null, 'Keep read articles'), control: days }),
      field({ label: t('plugin.feeds.settings.keepItems', null, 'Articles per feed'), control: count }),
      field({ label: t('plugin.feeds.settings.speed', null, 'Playback speed'), control: speedSel }),
      scrollRow,
      proxyRow,
      field({ label: t('plugin.feeds.settings.opml', null, 'Subscriptions (OPML)'), control: opml }),
    ],
    removeOnClose: true,
  });
  dlg.open();
}

async function importOpml() {
  let files;
  try {
    files = await pickFiles({ accept: '.opml,.xml,text/xml,text/x-opml,application/xml' });
  } catch (_) { return; }
  const file = files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = await api('/api/feeds/opml', 'POST', { opml: text });
    toast(tp('plugin.feeds.toast.imported', data?.added || 0, null, `Imported ${data?.added || 0} feeds`), { type: 'ok' });
    if (data?.overview) overview = data.overview;
    renderSidebar();
    void loadItems({ reset: true });
    // The new feeds are fetched in the background: look again shortly.
    window.setTimeout(() => { if (tileEl) void reloadAll(); }, 8000);
  } catch (e) {
    fail(e, 'plugin.feeds.toast.importFailed', 'Could not import the file');
  }
}

async function exportOpml() {
  try {
    const blob = await apiFetch('/api/feeds/opml', { responseType: 'blob' });
    await saveOrDownload(new Blob([blob], { type: 'text/x-opml' }), { name: 'feeds.opml', dir: 'Documents', app: t('plugin.feeds.app', null, 'Feeds') });
  } catch (e) {
    fail(e, 'plugin.feeds.toast.exportFailed', 'Could not export the subscriptions');
  }
}

async function refresh(feedId = null) {
  const btn = tileEl?.querySelector('.feeds-refresh');
  btn?.classList.add('is-spinning');
  try {
    const data = await api('/api/feeds/refresh', 'POST', feedId ? { feed_id: feedId } : {});
    if (data?.overview) overview = data.overview;
    renderSidebar();
    await loadItems({ reset: true });
    const n = data?.new_items || 0;
    toast(n ? tp('plugin.feeds.toast.newItems', n, null, `${n} new articles`) : t('plugin.feeds.toast.noNew', null, 'No new articles'), { type: 'info' });
    if (data?.errors?.length && feedId) toast(data.errors[0].error, { type: 'error' });
  } catch (e) {
    fail(e, 'plugin.feeds.toast.refreshFailed', 'Could not refresh the feeds');
  } finally {
    btn?.classList.remove('is-spinning');
  }
}

/* ── Podcasts: queue and downloads ──────────────────────────── */

async function queueOp(op, it) {
  try {
    await api('/api/feeds/queue', 'POST', { op, item_id: it?.item_id });
    if (op === 'add') toast(t('plugin.feeds.toast.queued', null, 'Added to Up next'), { type: 'ok' });
    await reloadAll();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

async function download(it) {
  try {
    await api(`/api/feeds/items/${enc(it.item_id)}/download`, 'POST', {});
    await reloadAll();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.downloadFailed', 'Could not download the episode');
  }
}

async function deleteDownload(it, ask) {
  if (ask && !(await confirmDialog(t('plugin.feeds.confirm.removeDownload', null, 'Remove the downloaded file?')))) return;
  try {
    await api(`/api/feeds/items/${enc(it.item_id)}/download`, 'DELETE');
    await reloadAll();
  } catch (e) {
    fail(e, 'plugin.feeds.toast.saveFailed', 'Could not save the change');
  }
}

/** While a download runs, refresh the rows every few seconds. */
function scheduleProgressPoll() {
  window.clearTimeout(progressTimer);
  const busy = items.some((i) => ['queued', 'downloading'].includes(i.media?.download_state))
    || ['queued', 'downloading'].includes(current?.media?.download_state);
  if (!busy || !tileEl) return;
  progressTimer = window.setTimeout(() => { if (tileEl) void reloadAll(); }, 2500);
}

/* ── Player ─────────────────────────────────────────────────── */

function buildPlayer() {
  playerEl = document.createElement('div');
  playerEl.className = 'feeds-player';
  playerEl.hidden = true;
  playerEl.setAttribute('role', 'region');
  playerEl.setAttribute('aria-label', t('plugin.feeds.player.label', null, 'Player'));

  mediaEl = document.createElement('video');
  mediaEl.className = 'feeds-player-video';
  mediaEl.preload = 'metadata';
  mediaEl.playsInline = true;
  mediaEl.addEventListener('play', renderPlayState);
  mediaEl.addEventListener('pause', () => { renderPlayState(); void savePosition(true); });
  mediaEl.addEventListener('timeupdate', onTimeUpdate);
  mediaEl.addEventListener('loadedmetadata', () => {
    mediaEl.playbackRate = overview.settings?.speed || 1;
    renderTime();
  });
  mediaEl.addEventListener('ended', () => void onEnded());
  mediaEl.addEventListener('error', () => {
    if (player.item) toast(t('plugin.feeds.toast.playFailed', null, 'Could not play the episode'), { type: 'error' });
  });

  const art = document.createElement('img');
  art.className = 'feeds-player-art';
  art.alt = '';
  art.referrerPolicy = 'no-referrer';
  art.addEventListener('error', () => { art.hidden = true; });
  const info = controlButton();
  info.className = 'feeds-player-info';
  const title = document.createElement('span');
  title.className = 'feeds-player-title';
  const sub = document.createElement('span');
  sub.className = 'feeds-player-sub';
  info.append(title, sub);
  info.addEventListener('click', () => { if (player.item) void openItem(player.item.item_id, { show: true }); });

  const back = toolButton('ui/rotate-left', t('plugin.feeds.player.back', null, 'Back 15 seconds'), () => skip(-15));
  const play = toolButton('ui/play', t('plugin.feeds.player.play', null, 'Play'), () => togglePlay());
  play.classList.add('feeds-player-play');
  play.dataset.keep = '';
  const fwd = toolButton('ui/rotate-right', t('plugin.feeds.player.forward', null, 'Forward 30 seconds'), () => skip(30));
  const seek = slider({ min: 0, max: 1000, step: 1, value: 0, onInput: (v) => {
    if (mediaEl.duration) mediaEl.currentTime = (v / 1000) * mediaEl.duration;
  } });
  seek.classList.add('feeds-player-seek');
  seek.setAttribute('aria-label', t('plugin.feeds.player.seek', null, 'Position'));
  const time = document.createElement('span');
  time.className = 'feeds-player-time';
  const speed = controlButton();
  speed.className = 'feeds-player-speed';
  speed.title = t('plugin.feeds.settings.speed', null, 'Playback speed');
  speed.setAttribute('aria-label', t('plugin.feeds.settings.speed', null, 'Playback speed'));
  speed.addEventListener('click', () => void setSpeed(M.nextSpeed(mediaEl.playbackRate || 1)));
  const queueBtn = toolButton('ui/list-ordered', t('plugin.feeds.view.queue', null, 'Up next'), () => selectScope({ kind: 'view', id: 'queue' }));
  const close = toolButton('ui/close', t('plugin.feeds.player.close', null, 'Close the player'), () => stopPlayer());

  const controls = document.createElement('div');
  controls.className = 'feeds-player-controls';
  controls.append(back, play, fwd);
  const line = document.createElement('div');
  line.className = 'feeds-player-line';
  line.append(seek, time);
  const extra = document.createElement('div');
  extra.className = 'feeds-player-extra';
  extra.append(speed, queueBtn, close);

  const row = document.createElement('div');
  row.className = 'feeds-player-row';
  row.append(art, info, controls, line, extra);
  playerEl.append(mediaEl, row);
  player.ui = { art, title, sub, play, seek, time, speed };
  return playerEl;
}

function renderPlayer() {
  if (!playerEl || !player.ui) return;
  const it = player.item;
  playerEl.hidden = !it;
  tileEl?.classList.toggle('has-player', !!it);
  if (!it) return;
  const ui = player.ui;
  ui.title.textContent = it.title || '';
  ui.sub.textContent = it.feed_title || '';
  ui.art.hidden = !it.image;
  if (it.image) ui.art.src = M.imageSrc(it.image, proxy());
  playerEl.classList.toggle('is-video', !!it.media?.video);
  ui.speed.textContent = M.speedLabel(mediaEl?.playbackRate || overview.settings?.speed || 1);
  renderPlayState();
  renderTime();
}

function renderPlayState() {
  const ui = player.ui;
  if (!ui) return;
  const playing = mediaEl && !mediaEl.paused;
  const fresh = toolButton(playing ? 'ui/pause' : 'ui/play', playing ? t('plugin.feeds.player.pause', null, 'Pause') : t('plugin.feeds.player.play', null, 'Play'), () => togglePlay());
  fresh.classList.add('feeds-player-play');
  fresh.dataset.keep = '';
  ui.play.replaceWith(fresh);
  ui.play = fresh;
  // Rows and the episode card show play or pause too.
  if (player.item) repaintRow(player.item.item_id);
  if (current?.item_id === player.item?.item_id) renderEpisodeCard();
}

function renderTime() {
  const ui = player.ui;
  if (!ui || !mediaEl) return;
  const d = Number.isFinite(mediaEl.duration) ? mediaEl.duration : player.item?.media?.duration || 0;
  const pos = mediaEl.currentTime || 0;
  ui.time.textContent = `${M.formatDuration(pos)} / ${M.formatDuration(d)}`;
  if (document.activeElement !== ui.seek) ui.seek.value = d ? String(Math.round((pos / d) * 1000)) : '0';
}

function onTimeUpdate() {
  renderTime();
  if (Date.now() - player.lastSave > POSITION_SAVE_MS) void savePosition(false);
}

async function savePosition(force) {
  const it = player.item;
  if (!it || !mediaEl) return;
  if (!force && Date.now() - player.lastSave < POSITION_SAVE_MS) return;
  player.lastSave = Date.now();
  const position = mediaEl.currentTime || 0;
  if (position < 1 && !force) return;
  const duration = Number.isFinite(mediaEl.duration) ? mediaEl.duration : undefined;
  try {
    const saved = await api(`/api/feeds/items/${enc(it.item_id)}/position`, 'PUT', { position, duration });
    if (saved?.media) {
      patchLocal(it.item_id, (x) => { x.media = { ...x.media, ...saved.media }; x.read = true; });
      if (player.item?.item_id === it.item_id) player.item.media = saved.media;
    }
  } catch (_) { /* next save retries */ }
}

async function playItem(it, startAt = null) {
  if (!it?.media) return;
  if (!mediaEl) return;
  if (player.item && player.item.item_id !== it.item_id) await savePosition(true);
  const same = player.item?.item_id === it.item_id;
  player.item = { ...it, media: { ...it.media } };
  if (!same) {
    mediaEl.src = it.media.play_url || it.media.url;
    const resume = startAt ?? (it.media.played ? 0 : it.media.position || 0);
    const seekTo = () => { if (resume > 0) mediaEl.currentTime = resume; };
    mediaEl.addEventListener('loadedmetadata', seekTo, { once: true });
  } else if (startAt !== null) {
    mediaEl.currentTime = startAt;
  }
  renderPlayer();
  try {
    await mediaEl.play();
  } catch (_) { /* autoplay refused: the play button is there */ }
}

function togglePlay() {
  if (!player.item || !mediaEl) return;
  if (mediaEl.paused) void mediaEl.play().catch(() => {});
  else mediaEl.pause();
}

function skip(seconds) {
  if (!mediaEl || !player.item) return;
  const d = Number.isFinite(mediaEl.duration) ? mediaEl.duration : Infinity;
  mediaEl.currentTime = Math.min(d, Math.max(0, (mediaEl.currentTime || 0) + seconds));
}

async function setSpeed(speed) {
  if (mediaEl) mediaEl.playbackRate = speed;
  overview.settings = { ...overview.settings, speed };
  renderPlayer();
  try { await api('/api/feeds/settings', 'PUT', { speed }); } catch (_) { /* local only */ }
}

function stopPlayer() {
  if (mediaEl) {
    void savePosition(true);
    mediaEl.pause();
    mediaEl.removeAttribute('src');
    mediaEl.load();
  }
  const was = player.item;
  player.item = null;
  renderPlayer();
  if (was) repaintRow(was.item_id);
  if (current?.item_id === was?.item_id) renderEpisodeCard();
}

async function onEnded() {
  const it = player.item;
  if (!it) return;
  try {
    await api('/api/feeds/items/mark', 'POST', { item_ids: [it.item_id], played: true });
  } catch (_) { /* keep going */ }
  let next = null;
  try {
    const data = await api('/api/feeds/queue');
    next = (data?.queue || []).find((q) => q.item_id !== it.item_id) || null;
  } catch (_) { /* no queue */ }
  if (next) void playItem(next);
  else stopPlayer();
  void reloadAll();
}

/* ── Scroll-to-read ─────────────────────────────────────────── */

function setupScrollObserver(on = overview.settings?.mark_on_scroll !== false) {
  scrollObserver?.disconnect();
  scrollObserver = null;
  if (!on || !itemsScroll || typeof IntersectionObserver !== 'function') return;
  scrollObserver = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) continue;
      if (!M.scrolledPast(e.boundingClientRect, e.rootBounds)) continue;
      const it = items.find((x) => x.item_id === e.target.dataset.id);
      if (it && !it.read) queueRead(it);
    }
  }, { root: itemsScroll, threshold: 0 });
  rowsEl?.querySelectorAll('.feeds-row').forEach((r) => scrollObserver.observe(r));
}

function onItemsScroll() {
  if (!itemsScroll || loading || !hasMore) return;
  if (itemsScroll.scrollTop + itemsScroll.clientHeight > itemsScroll.scrollHeight - 400) void loadItems();
}

/* ── Keyboard ───────────────────────────────────────────────── */

function onKeydown(e) {
  if (!tileEl) return;
  const active = document.activeElement;
  const inside = tileEl.contains(active) || active === document.body;
  if (!inside || e.ctrlKey || e.metaKey || e.altKey) return;
  if (active?.closest?.('input, textarea, select, [contenteditable="true"], .ui-modal')) return;
  if (document.querySelector('.ui-modal.is-open')) return;
  const key = e.key;
  const idx = items.findIndex((i) => i.item_id === current?.item_id);
  if (key === 'j' || key === 'k') {
    e.preventDefault();
    const next = M.stepIndex(idx, key === 'j' ? 1 : -1, items.length);
    if (next >= 0) {
      void openItem(items[next].item_id, { show: nav?.isStacked() && nav.isOpen('article') });
      rowsEl?.children[next]?.scrollIntoView?.({ block: 'nearest' });
      if (key === 'j' && next >= items.length - 3 && hasMore) void loadItems();
    }
  } else if (key === 's' && current) {
    e.preventDefault();
    void setStar(current, !current.starred);
  } else if (key === 'm' && current) {
    e.preventDefault();
    void setRead(current, !current.read);
  } else if ((key === 'o' || key === 'v') && current?.url) {
    e.preventDefault();
    void openUrl(current.url);
  } else if (key === 'r') {
    e.preventDefault();
    void refresh();
  } else if (key === 'A' && e.shiftKey) {
    e.preventDefault();
    void markAllRead();
  } else if (key === '/') {
    e.preventDefault();
    if (nav?.isStacked()) nav.show('items');
    searchEl?.input?.focus();
  } else if (key === ' ' && player.item && !active?.closest?.('button')) {
    e.preventDefault();
    togglePlay();
  }
}

/* ── Tile ───────────────────────────────────────────────────── */

function buildFeedsPane() {
  feedsPane = document.createElement('nav');
  feedsPane.className = 'feeds-side';
  feedsPane.setAttribute('aria-label', t('plugin.feeds.subscriptions', null, 'Subscriptions'));
  sideList = document.createElement('div');
  sideList.className = 'feeds-side-scroll';
  feedsPane.appendChild(sideList);
  return feedsPane;
}

function buildItemsPane() {
  itemsPane = document.createElement('div');
  itemsPane.className = 'feeds-items';
  const bar = document.createElement('div');
  bar.className = 'feeds-items-bar';
  bar.dataset.paneBar = '';
  itemsPane.appendChild(bar);
  itemsScroll = document.createElement('div');
  itemsScroll.className = 'feeds-items-scroll';
  itemsScroll.addEventListener('scroll', onItemsScroll, { passive: true });
  itemsPane.appendChild(itemsScroll);
  hero = largeTitle({ title: scopeTitle(), meta: [], scroller: itemsScroll });
  itemsScroll.appendChild(hero.el);
  const tools = document.createElement('div');
  tools.className = 'feeds-items-tools';
  searchEl = searchBar({
    placeholder: t('plugin.feeds.search', null, 'Search articles'),
    onInput: (value) => {
      query = value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => { void loadItems({ reset: true }); renderHero(); }, 250);
    },
    onClear: () => { query = ''; void loadItems({ reset: true }); renderHero(); },
    clearLabel: t('plugin.feeds.searchClear', null, 'Clear search'),
  });
  searchEl.classList.add('feeds-search');
  const markAll = toolButton('ui/check', t('plugin.feeds.action.markAllRead', null, 'Mark all as read'), () => void markAllRead());
  tools.append(searchEl, markAll);
  itemsScroll.appendChild(tools);
  rowsEl = document.createElement('div');
  rowsEl.className = 'feeds-rows';
  rowsEl.setAttribute('role', 'list');
  itemsScroll.appendChild(rowsEl);
  moreEl = document.createElement('div');
  moreEl.className = 'feeds-more';
  moreEl.hidden = true;
  itemsScroll.appendChild(moreEl);
  releasePull = pullRefresh(itemsScroll, () => refresh());
  return itemsPane;
}

function buildArticlePane() {
  articlePane = document.createElement('div');
  articlePane.className = 'feeds-article';
  articleBar = document.createElement('div');
  articleBar.className = 'feeds-article-bar';
  articleBar.dataset.paneBar = '';
  articleBar.setAttribute('role', 'toolbar');
  articleBar.setAttribute('aria-label', t('plugin.feeds.articleActions', null, 'Article actions'));
  articlePane.appendChild(articleBar);
  articleScroll = document.createElement('div');
  articleScroll.className = 'feeds-article-scroll';
  articlePane.appendChild(articleScroll);
  articleEmpty = emptyState({
    title: t('plugin.feeds.empty.noArticle', null, 'No article open'),
    body: t('plugin.feeds.empty.noArticleBody', null, 'Pick an article from the list.'),
  });
  articleEmpty.classList.add('feeds-article-empty');
  articleScroll.appendChild(articleEmpty);
  articleDoc = document.createElement('article');
  articleDoc.className = 'feeds-doc';
  articleDoc.hidden = true;
  articleDoc.addEventListener('click', onArticleClick);
  articleScroll.appendChild(articleDoc);
  return articlePane;
}

/** Create the Feeds window. */
export function mountFeedsTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  tileEl = document.createElement('section');
  tileEl.className = 'tile feeds-tile';
  tileEl.dataset.plugin = FEEDS_PLUGIN;

  const bar = document.createElement('div');
  bar.className = 'feeds-bar';
  bar.dataset.windowBar = '';
  const addLabel = t('plugin.feeds.action.add', null, 'Add a feed');
  const addBtn = button({ icon: 'ui/plus', label: addLabel, variant: 'primary', size: 'sm', onClick: openAddDialog });
  addBtn.dataset.keep = '';
  const refreshBtn = button({ icon: 'ui/refresh', label: t('plugin.feeds.action.refresh', null, 'Refresh'), variant: 'ghost', size: 'sm', onClick: () => void refresh() });
  refreshBtn.classList.add('feeds-refresh');
  const settingsBtn = button({ icon: 'ui/settings', label: t('plugin.feeds.action.settings', null, 'Settings'), variant: 'ghost', size: 'sm', onClick: openSettings });
  bar.append(addBtn, refreshBtn, settingsBtn);
  tileEl.appendChild(bar);

  bodyEl = document.createElement('div');
  bodyEl.className = 'feeds-body';
  bodyEl.append(buildFeedsPane(), buildItemsPane(), buildArticlePane());
  tileEl.appendChild(bodyEl);

  nav = paneStack(bodyEl, {
    panes: [
      { id: 'feeds', el: feedsPane },
      { id: 'items', el: itemsPane },
      { id: 'article', el: articlePane },
    ],
    compactWhen: ({ width, phone }) => phone || width <= 760,
    onChange: () => hero?.sync(),
  });

  tileEl.appendChild(buildPlayer());
  tileEl.appendChild(actionBar([
    toolButton('ui/plus', addLabel, openAddDialog),
    toolButton('ui/refresh', t('plugin.feeds.action.refresh', null, 'Refresh'), () => void refresh()),
    toolButton('ui/check', t('plugin.feeds.action.markAllRead', null, 'Mark all as read'), () => void markAllRead()),
    toolButton('ui/settings', t('plugin.feeds.action.settings', null, 'Settings'), openSettings),
  ], { label: t('plugin.feeds.actions', null, 'Feeds actions') }));

  current = null;
  renderArticle();
  document.addEventListener('keydown', onKeydown);
  void loadOverview().then(() => {
    setupScrollObserver();
    renderPlayer();
    return loadItems({ reset: true });
  }).then(() => {
    const play = window.__feedsPendingPlay;
    if (play) {
      window.__feedsPendingPlay = null;
      playFromAgent(play);
    }
    const pending = window.__feedsPendingOpen;
    if (pending) {
      window.__feedsPendingOpen = null;
      void openItem(pending, { show: true });
    }
  });
  return tileEl;
}

/** Deactivated: save the position, stop playback, drop the window. */
export function unmountFeedsTile() {
  if (player.item) void savePosition(true);
  mediaEl?.pause();
  void flushRead();
  document.removeEventListener('keydown', onKeydown);
  window.clearTimeout(searchTimer);
  window.clearTimeout(progressTimer);
  window.clearTimeout(readTimer);
  scrollObserver?.disconnect();
  scrollObserver = null;
  releasePull?.();
  releasePull = null;
  nav?.destroy();
  nav = null;
  hero?.dispose();
  hero = null;
  tileEl?.remove();
  tileEl = null;
  bodyEl = feedsPane = sideList = itemsPane = itemsScroll = searchEl = rowsEl = moreEl = null;
  articlePane = articleBar = articleScroll = articleEmpty = articleDoc = null;
  playerEl = mediaEl = null;
  player.item = null;
  player.ui = null;
  items = [];
  current = null;
  lastReveal = '';
}

export function getFeedsTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

/** Play what podcasts_play returned (`data` of the outcome). */
function playFromAgent(d) {
  const it = {
    item_id: d.item_id, title: d.title, feed_title: d.feed, image: d.image,
    media: { url: d.play_url, play_url: d.play_url, video: !!d.video, position: d.start_at || 0, duration: d.episode?.duration_s || 0, played: false },
  };
  void playItem(it, d.start_at || 0);
}

async function onAgentActions(e) {
  const actions = (e.detail || []).filter((a) => /^(feeds|podcasts)_/.test(a?.action || '') && a?.result !== 'error');
  if (!actions.length) return;
  if (!tileEl) {
    // The window opens after the reply (show_plugin): play once it is up.
    const play = [...actions].reverse().find((a) => a.action === 'podcasts_play' && a.data?.item_id);
    if (play) window.__feedsPendingPlay = play.data;
    return;
  }
  for (const a of actions) {
    const d = a.data || {};
    if (a.action === 'podcasts_play' && d.item_id) {
      playFromAgent(d);
    } else if (a.action === 'podcasts_control') {
      const op = d.op;
      if (op === 'pause') mediaEl?.pause();
      else if ((op === 'resume' || op === 'play') && player.item) void mediaEl?.play().catch(() => {});
      else if (op === 'stop') stopPlayer();
      else if (op === 'next') void onEnded();
      else if (op === 'seek' && mediaEl && Number.isFinite(d.value)) mediaEl.currentTime = Math.max(0, d.value);
      else if (op === 'skip' && Number.isFinite(d.value)) skip(d.value);
      else if (op === 'speed' && Number.isFinite(d.value)) void setSpeed(d.value);
    }
  }
  const last = actions[actions.length - 1];
  if (last.action === 'podcasts_control' || last.action === 'podcasts_play') return;
  await loadOverview();
  if (last.action === 'feeds_subscribe' && last.data?.feed_id) {
    selectScope({ kind: 'feed', id: last.data.feed_id }, { show: false });
    return;
  }
  await loadItems({ reset: true });
  if (last.action === 'feeds_read' && last.data?.item_id) void openItem(last.data.item_id, { show: true });
}

function onOpenItem(e) {
  const id = e.detail?.item_id;
  if (!id) return;
  if (!tileEl) {
    window.__feedsPendingOpen = id;
    return;
  }
  window.__feedsPendingOpen = null;
  void openItem(id, { show: true });
}

let wired = false;
export function wireFeedsEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', (e) => void onAgentActions(e));
  window.addEventListener('feeds:open-item', onOpenItem);
  window.addEventListener('beforeunload', () => { if (player.item) void savePosition(true); });
}

/** Entries core splices into this window's right-click menu. */
export function feedsContextMenu() {
  return [
    { type: 'item', label: t('plugin.feeds.action.add', null, 'Add a feed'), icon: 'ui/plus', onClick: openAddDialog },
    { type: 'item', label: t('plugin.feeds.action.refresh', null, 'Refresh'), icon: 'ui/refresh', onClick: () => void refresh() },
    { type: 'item', label: t('plugin.feeds.action.markAllRead', null, 'Mark all as read'), icon: 'ui/check', onClick: () => void markAllRead() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.feeds.action.importOpml', null, 'Import OPML'), icon: 'ui/upload', onClick: () => void importOpml() },
    { type: 'item', label: t('plugin.feeds.action.exportOpml', null, 'Export OPML'), icon: 'ui/download', onClick: () => void exportOpml() },
    { type: 'item', label: t('plugin.feeds.action.settings', null, 'Settings'), icon: 'ui/settings', onClick: openSettings },
  ];
}

export default {
  name: 'feeds',
  icon: 'ui/broadcast',
  mount: mountFeedsTile,
  unmount: unmountFeedsTile,
  getElement: getFeedsTileElement,
  wireEvents: wireFeedsEvents,
  contextMenu: feedsContextMenu,
};
