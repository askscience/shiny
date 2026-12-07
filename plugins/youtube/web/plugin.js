import {
  mediaCard, controlButton, toolButton, segmented, chip, searchBar, emptyState, spinner, setTileGlow, glowUrl,
  glowFromImageUrl, metaLine, listReveal, cardEnter, decodeText, paneStack, promptDialog, confirmDialog, toast,
} from '../../ui/index.js';
/**
 * youtube.js — the YouTube plugin's window.
 *
 * Editorial surface: ambient thumbnail glow behind everything, a window bar
 * (the flat search pill — in-tile, works with the keyboard plugin — plus
 * Home and Refresh; the tile manager merges it with the title row), a hero
 * (the embedded player, a large display title and a mono "channel ·
 * duration" meta line, shown only while a video plays), category chips and
 * a 16:9 thumbnail grid captioned below in body + mono meta, under a mono
 * uppercase label.
 *
 * The body is a pane stack (ui paneStack): the browse pane (chips + grid)
 * is the floor and the hero is the player pane. Wide, the hero sits above
 * the grid as before; narrow or on a phone, playing a video slides the
 * player in over the grid, its info row is the pane bar (the shared Back
 * leads it) and the "Up next" grid moves in under the player so it stays
 * reachable. Back stops the video, as the old Back pill did.
 *
 * The grid has three sources, all rendered the same way:
 *   • the in-tile search      → GET  /api/youtube/search
 *   • AI search results       → `artifact:saved` cards
 *   • "Up next" suggestions   → GET  /api/youtube/suggest   (Rust ranker)
 *
 * Playing a video swaps the grid to its suggestions; the back button restores
 * whatever the grid showed before (`lastResults`).
 *
 * The library (`/api/youtube/history|queue|playlists`, src/library.rs) adds
 * three views to the same grid, opened from the bar: the watch history
 * (every play is recorded; clear or remove one), the play queue (videos that
 * play one after another: the embed reports the end of a video through the
 * IFrame API's postMessage, and the next one starts) and local playlists
 * (create, add, remove, play, which fills the queue). Every card has a menu
 * (its ⋯, or a right-click) with Play next, Add to queue, Add to playlist and,
 * in a library view, Remove.
 */
import { apiFetch } from '../../js/api.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { t } from '../../js/i18n.js';

export const YOUTUBE_PLUGIN = 'youtube';
const BG_KEY = 'youtube.background';

let tileEl = null;
let barEl = null;        // window bar: search + Home + Refresh (merged with the title row)
let sectionSwitch = null; // Home / History / Queue / Playlists in the window bar
let refreshBtn = null;
let shellEl = null;      // pane stack root (hero + browse)
let browseEl = null;     // the floor pane: chips + grid label + grid
let nav = null;          // paneStack() handle
let paneStacked = false; // the stack's layout in force (to tell a flip from a pop)
let heroEl = null;       // hero container (idle view or player + info)
let playerWrapEl = null; // embed player wrapper (16:9)
let frameEl = null;      // embed iframe
let infoEl = null;       // playing info row (title + channel + close) — the pane bar
let infoTitleEl = null;
let infoSubEl = null;
let gridEl = null;
let gridLabelEl = null;  // "Up next" / results caption above the grid
let gridLabelTextEl = null;
let gridLabelCountEl = null;
let categoriesEl = null; // idle-homepage category chips
let searchEl = null;

let current = null;      // { video_id, title, channel, thumbnail }
let aiResults = [];      // results pushed by the AI (artifact:saved)
let lastResults = [];    // last search/AI list, restored by the back button
let suggestSeq = 0;      // guards against out-of-order suggestion responses
let tileObserver = null; // keeps the player from overflowing the window
let bgCss = null;        // remembered, lightly-blurred window background
let bgToken = 0;         // guards against out-of-order background loads
let wired = false;

let queue = [];          // the play queue (server copy, src/library.rs)
let playlists = [];      // the user's playlists (for the Add to playlist menu)
let view = null;         // library view in the grid: { kind: 'history'|'queue'|'playlists'|'playlist', id? }
let viewSeq = 0;         // guards against out-of-order library loads
let gridLabelActionsEl = null; // the library view's actions beside the grid label
let nextBtn = null;      // player row: play the next queued video
let addToListBtn = null; // player row: add the playing video to a playlist

function thumbFor(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

/** Accept `{ data: { results: [...] } }`, `{ data: [...] }` and `[...]`.
 *  (The search route used to return a bare array while the UI read
 *  `data.results` — the cause of the "no videos found" bug.) */
function resultList(res) {
  const d = res?.data ?? res;
  if (Array.isArray(d)) return d;
  return Array.isArray(d?.results) ? d.results : [];
}

/* ── Hero ─────────────────────────────────────────────────────── */

function renderHero() {
  if (!tileEl) return;
  const playing = !!current;

  // The hero only exists while a video plays (player + info). With nothing
  // playing there is no hero at all — the chips and grid sit directly under
  // the window bar. Stacked, the hero is a pane the stack keeps off-screen
  // until shown, so it stays in flow and can slide in.
  const stacked = !!nav?.isStacked();
  heroEl?.classList.toggle('hidden', !playing && !stacked);
  playerWrapEl?.classList.toggle('hidden', !playing);
  infoEl?.classList.toggle('hidden', !playing);
  frameEl?.classList.toggle('hidden', !playing);
  placeGrid();

  if (playing) {
    if (infoTitleEl) {
      infoTitleEl.textContent = current.title || t('plugin.youtube.hero.nowPlaying', null, 'Now playing');
      infoTitleEl.title = current.title || '';
    }
    infoSubEl?.set([current.channel || 'YouTube', current.duration]);
  }

  // The window keeps the last video's lightly-blurred image as its ambient
  // background (remembered across playback and reloads); before any video it
  // falls back to the window's Tier 0 colour glow.
  applyBackground();

  renderGridCurrent();
}

/** Stacked and playing, the grid label and grid live in the player pane
 *  (under the player: "Up next"); otherwise in the browse pane. The same two
 *  nodes move, so a render never has to know where they are. */
function placeGrid() {
  if (!gridEl || !gridLabelEl || !browseEl || !heroEl) return;
  const host = nav?.isStacked() && current ? heroEl : browseEl;
  if (gridEl.parentElement !== host) host.append(gridLabelEl, gridEl);
}

/** The stack changed: Back (Escape, the edge swipe, the phone's Back)
 *  popped the player, which stops the video as the Back pill did; or the
 *  layout flipped while a video plays and the player slides in. */
function onPaneChange({ id, stacked }) {
  const flipped = stacked !== paneStacked;
  paneStacked = stacked;
  if (flipped) {
    renderHero();
    if (stacked && current) nav?.show('player');
    return;
  }
  if (stacked && current && id !== 'player') reset();
}

/** Paint the remembered background — null clears to the Tier 0 colour glow. */
function applyBackground() {
  setTileGlow(tileEl, bgCss);
}

/** Build and remember a lightly-blurred background from a video's thumbnail.
 *  The blur is baked once at thumbnail size (glowFromImageUrl), so painting
 *  the window costs nothing per frame and the picture stays recognisable. */
async function setBackground(v) {
  if (!v?.thumbnail) return;
  const token = ++bgToken;
  const css = await glowFromImageUrl(v.thumbnail, { size: 320, blur: 7 });
  if (token !== bgToken) return; // a newer video won
  bgCss = css || glowUrl(v.thumbnail); // fall back to the raw thumbnail
  try { localStorage.setItem(BG_KEY, bgCss); } catch (_) { /* full / blocked */ }
  applyBackground();
}

function playVideo(v) {
  if (!v?.video_id) return;
  // Focus FIRST: this also mounts the tile when it isn't up yet. The old
  // order bailed on `!tileEl` before focus, so an agent "play" with the
  // window closed silently did nothing.
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: YOUTUBE_PLUGIN } }));
  if (!tileEl || !frameEl) return; // focus mounts synchronously
  current = {
    video_id: v.video_id,
    title: v.title || t('plugin.youtube.hero.untitled', null, 'YouTube video'),
    channel: v.channel || '',
    duration: v.duration || '',
    thumbnail: v.thumbnail || thumbFor(v.video_id),
  };
  // `enablejsapi` lets the embed tell us when the video ends (the queue
  // plays the next one); nothing else of the IFrame API is used.
  frameEl.src = embedUrl(v.video_id);
  void recordWatch(current);
  setCategoriesVisible(false);
  renderHero();
  nav?.show('player');
  // Stacked, the pane's own slide is the entry; wide, the hero arrives.
  if (!nav?.isStacked()) void cardEnter(heroEl);
  void setBackground(current);
  void loadSuggestions(current);
}

/** Swap the grid to "Up next" suggestions for the video now playing.
 *  The Rust ranker keys off keywords + channel + watch history; asking also
 *  records the watch. Failures (older server, offline) leave the grid alone. */
async function loadSuggestions(v) {
  if (!v?.video_id) return;
  const seq = ++suggestSeq;
  const params = new URLSearchParams({
    video_id: v.video_id,
    title: v.title || '',
    channel: v.channel || '',
    limit: '12',
  });
  try {
    const res = await apiFetch(`/api/youtube/suggest?${params}`);
    if (seq !== suggestSeq || !gridEl) return; // a newer action won
    const list = resultList(res);
    if (!list.length) return;
    const based = res?.data?.based_on?.title;
    renderGrid(list, null, {
      label: based && based !== v.title
        ? t('plugin.youtube.grid.becauseYouWatched', { title: based }, `Up next · because you watched “${based}”`)
        : t('plugin.youtube.grid.upNext', null, 'Up next'),
    });
  } catch (_) { /* suggestions are optional — keep the current grid */ }
}

/** Stop the player and go back to the browse pane (grid left as it is). */
function stopPlayback() {
  current = null;
  suggestSeq++; // drop any in-flight suggestions render
  if (frameEl) frameEl.src = 'about:blank';
  nav?.reset();
  renderHero();
}

function reset() {
  stopPlayback();
  // Back to the library view, whatever the grid held before playback, or the homepage.
  if (view) void showView(view);
  else if (lastResults.length) renderGrid(lastResults, null);
  else void loadHomepage();
}

/* ── Library: history, queue, playlists ───────────────────────── */

function embedUrl(videoId) {
  const origin = encodeURIComponent(window.location?.origin || '');
  return `https://www.youtube.com/embed/${videoId}?autoplay=1&rel=0&enablejsapi=1&origin=${origin}`;
}

/** A video as the library stores it (src/library.rs `Video`). */
function libVideo(v) {
  return {
    video_id: v.video_id,
    title: v.title || '',
    channel: v.channel || '',
    duration: v.duration || '',
    thumbnail: v.thumbnail || thumbFor(v.video_id),
  };
}

async function libPost(path, body) {
  return apiFetch(path, { method: 'POST', body: JSON.stringify(body || {}) });
}

/** Every play goes into the watch history. */
async function recordWatch(v) {
  try {
    await libPost('/api/youtube/history', { video: libVideo(v) });
    if (view?.kind === 'history' && !current) void showView(view);
  } catch (_) { /* the history is optional */ }
}

function setQueue(list) {
  queue = Array.isArray(list) ? list : [];
  updatePlayerActions();
  // While a video plays the grid shows its suggestions, not the view.
  if (view?.kind === 'queue' && !current) renderLibraryGrid(queue, view);
}

async function loadQueue() {
  try {
    const res = await apiFetch('/api/youtube/queue');
    setQueue(res?.data?.queue);
  } catch (_) { /* no queue */ }
}

async function loadPlaylists() {
  try {
    const res = await apiFetch('/api/youtube/playlists');
    playlists = Array.isArray(res?.data?.playlists) ? res.data.playlists : [];
  } catch (_) { /* keep what we had */ }
  return playlists;
}

async function addToQueue(v, { next = false } = {}) {
  try {
    const res = await libPost('/api/youtube/queue/add', { video: libVideo(v), next });
    setQueue(res?.data?.queue);
    toast(next
      ? t('plugin.youtube.queue.addedNext', null, 'Plays next')
      : t('plugin.youtube.queue.added', null, 'Added to the queue'), { type: 'info', duration: 1800 });
  } catch (e) {
    toast(e?.message || t('plugin.youtube.queue.addFailed', null, 'Could not add to the queue'), { type: 'error' });
  }
}

/** Play the next queued video (the end of a video, or the Next button). */
async function playNext() {
  try {
    const res = await libPost('/api/youtube/queue/next', {});
    setQueue(res?.data?.queue);
    const next = res?.data?.next;
    if (next?.video_id) playVideo(next);
  } catch (_) { /* nothing queued */ }
}

/** The embed reported its state (IFrame API messages): 0 is "ended". */
function onPlayerMessage(event) {
  if (!frameEl || event.source !== frameEl.contentWindow) return;
  if (!/^https:\/\/(www\.)?youtube(-nocookie)?\.com$/.test(event.origin || '')) return;
  let data = event.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch (_) { return; }
  }
  const ended = (data?.event === 'onStateChange' && data.info === 0)
    || (data?.event === 'infoDelivery' && data.info?.playerState === 0);
  if (ended && current && queue.length) void playNext();
}

/** Ask the embed to report its state once it has loaded. */
function onFrameLoad() {
  if (!frameEl?.contentWindow || !current) return;
  try {
    frameEl.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'yt-window', channel: 'widget' }), 'https://www.youtube.com');
  } catch (_) { /* not the player */ }
}

async function addToPlaylist(v, playlist) {
  try {
    const res = await libPost('/api/youtube/playlists/add', { id: playlist.id, video: libVideo(v) });
    toast(t('plugin.youtube.playlist.added', { name: playlist.name }, `Added to ${playlist.name}`), { type: 'info', duration: 1800 });
    void loadPlaylists();
    if (view?.kind === 'playlist' && view.id === playlist.id) renderLibraryGrid(res?.data?.items || [], view);
  } catch (e) {
    toast(e?.message || t('plugin.youtube.playlist.addFailed', null, 'Could not add to the playlist'), { type: 'error' });
  }
}

async function createPlaylist() {
  const name = await promptDialog(t('plugin.youtube.playlist.namePrompt', null, 'Playlist name'), '');
  if (!name || !name.trim()) return null;
  try {
    const res = await libPost('/api/youtube/playlists', { name: name.trim() });
    await loadPlaylists();
    return res?.data?.playlist || null;
  } catch (e) {
    toast(e?.message || t('plugin.youtube.playlist.createFailed', null, 'Could not create the playlist'), { type: 'error' });
    return null;
  }
}

async function playPlaylist(playlist) {
  try {
    const res = await libPost('/api/youtube/playlists/play', { id: playlist.id });
    setQueue(res?.data?.queue);
    const next = res?.data?.next;
    if (next?.video_id) playVideo(next);
    else toast(t('plugin.youtube.playlist.empty', null, 'This playlist is empty'), { type: 'info' });
  } catch (_) { /* nothing to play */ }
}

/** The menu of one card: play, queue, playlists, and the view's Remove. */
function cardMenuEntries(v, context = null) {
  const lists = playlists.map((p) => ({
    type: 'item',
    label: p.name,
    onClick: () => void addToPlaylist(v, p),
  }));
  lists.push({ type: 'separator' }, {
    type: 'item',
    label: t('plugin.youtube.playlist.new', null, 'New playlist…'),
    icon: 'ui/plus',
    onClick: async () => {
      const created = await createPlaylist();
      if (created) void addToPlaylist(v, created);
    },
  });
  const entries = [
    { type: 'item', label: t('plugin.youtube.menu.play', null, 'Play'), icon: 'ui/play', onClick: () => playVideo(v) },
    { type: 'item', label: t('plugin.youtube.queue.playNext', null, 'Play next'), icon: 'ui/chevron-right', onClick: () => void addToQueue(v, { next: true }) },
    { type: 'item', label: t('plugin.youtube.queue.add', null, 'Add to queue'), icon: 'ui/list', onClick: () => void addToQueue(v) },
    { type: 'submenu', label: t('plugin.youtube.playlist.addTo', null, 'Add to playlist'), icon: 'ui/list-ordered', items: lists },
  ];
  if (context?.kind === 'history' && context.rowId) {
    entries.push({ type: 'separator' }, {
      type: 'item', label: t('plugin.youtube.history.remove', null, 'Remove from history'), icon: 'ui/trash', danger: true,
      onClick: async () => {
        await libPost('/api/youtube/history/remove', { id: context.rowId }).catch(() => null);
        void showView(view);
      },
    });
  } else if (context?.kind === 'queue' && context.rowId) {
    entries.push({ type: 'separator' }, {
      type: 'item', label: t('plugin.youtube.queue.remove', null, 'Remove from queue'), icon: 'ui/trash', danger: true,
      onClick: async () => {
        const res = await libPost('/api/youtube/queue/remove', { id: context.rowId }).catch(() => null);
        if (res) setQueue(res?.data?.queue);
      },
    });
  } else if (context?.kind === 'playlist' && context.rowId) {
    entries.push({ type: 'separator' }, {
      type: 'item', label: t('plugin.youtube.playlist.removeFrom', null, 'Remove from playlist'), icon: 'ui/trash', danger: true,
      onClick: async () => {
        const res = await libPost('/api/youtube/playlists/remove', { id: context.playlistId, item_id: context.rowId }).catch(() => null);
        if (res && view?.kind === 'playlist') renderLibraryGrid(res?.data?.items || [], view);
        void loadPlaylists();
      },
    });
  }
  return entries;
}

async function openCardMenu(v, context, x, y) {
  if (!playlists.length) await loadPlaylists();
  openContextMenu(cardMenuEntries(v, context), x, y);
}

/** The player row's queue and playlist buttons follow the state. */
function updatePlayerActions() {
  if (nextBtn) {
    nextBtn.classList.toggle('hidden', !queue.length);
    const label = t('plugin.youtube.queue.next', { count: queue.length }, `Next in queue (${queue.length})`);
    nextBtn.title = label;
    nextBtn.setAttribute('aria-label', label);
  }
}

/** Open a library view in the grid (from the bar, a menu or the assistant). */
async function showView(next) {
  if (!tileEl || !next) return;
  view = next;
  const seq = ++viewSeq;
  if (searchEl?.input) searchEl.input.value = '';
  setCategoriesVisible(false);
  syncSection();
  if (current) stopPlayback();
  // The section is named by the bar's switch; only an open playlist has a title.
  renderGrid(null, null, { label: next.kind === 'playlist' ? viewLabel(next) : '' });
  let items = [];
  try {
    if (next.kind === 'history') {
      items = (await apiFetch('/api/youtube/history?limit=200'))?.data?.history || [];
    } else if (next.kind === 'queue') {
      items = (await apiFetch('/api/youtube/queue'))?.data?.queue || [];
      queue = items;
      updatePlayerActions();
    } else if (next.kind === 'playlists') {
      items = await loadPlaylists();
    } else if (next.kind === 'playlist') {
      const res = await apiFetch(`/api/youtube/playlists/items?${new URLSearchParams({ id: next.id })}`);
      items = res?.data?.items || [];
      if (res?.data?.playlist) next.name = res.data.playlist.name;
    }
  } catch (_) {
    items = [];
  }
  if (seq !== viewSeq || !tileEl) return;
  renderLibraryGrid(items, next);
}

/** Show the current view in the bar's section switch. */
function syncSection() {
  const section = !view ? 'home' : view.kind === 'playlist' ? 'playlists' : view.kind;
  sectionSwitch?.setValue?.(section, { silent: true });
}

function viewLabel(v) {
  if (v.kind === 'history') return t('plugin.youtube.history.title', null, 'History');
  if (v.kind === 'queue') return t('plugin.youtube.queue.title', null, 'Queue');
  if (v.kind === 'playlists') return t('plugin.youtube.playlist.title', null, 'Playlists');
  return v.name || t('plugin.youtube.playlist.title', null, 'Playlists');
}

/** The view's actions beside the grid label (clear, new, play, delete). */
function libraryActions(v, items) {
  const actions = [];
  if (v.kind === 'history' && items.length) {
    actions.push(toolButton('ui/trash', t('plugin.youtube.history.clear', null, 'Clear history'), async () => {
      if (!await confirmDialog(t('plugin.youtube.history.clearConfirm', null, 'Clear the whole watch history?'))) return;
      await libPost('/api/youtube/history/clear', {}).catch(() => null);
      void showView(v);
    }));
  } else if (v.kind === 'queue' && items.length) {
    actions.push(
      toolButton('ui/play', t('plugin.youtube.queue.start', null, 'Play the queue'), () => void playNext()),
      toolButton('ui/trash', t('plugin.youtube.queue.clear', null, 'Clear queue'), async () => {
        const res = await libPost('/api/youtube/queue/clear', {}).catch(() => null);
        if (res) setQueue([]);
      }),
    );
  } else if (v.kind === 'playlists') {
    actions.push(toolButton('ui/plus', t('plugin.youtube.playlist.new', null, 'New playlist…'), async () => {
      if (await createPlaylist()) void showView(v);
    }));
  } else if (v.kind === 'playlist') {
    if (items.length) {
      actions.push(toolButton('ui/play', t('plugin.youtube.playlist.play', null, 'Play playlist'),
        () => void playPlaylist({ id: v.id, name: v.name })));
    }
    actions.push(
      toolButton('ui/pencil', t('plugin.youtube.playlist.rename', null, 'Rename playlist'), async () => {
        const name = await promptDialog(t('plugin.youtube.playlist.namePrompt', null, 'Playlist name'), v.name || '');
        if (!name || !name.trim()) return;
        await libPost('/api/youtube/playlists/rename', { id: v.id, name: name.trim() }).catch(() => null);
        void loadPlaylists();
        void showView({ kind: 'playlist', id: v.id });
      }),
      toolButton('ui/trash', t('plugin.youtube.playlist.delete', null, 'Delete playlist'), async () => {
        if (!await confirmDialog(t('plugin.youtube.playlist.deleteConfirm', { name: v.name || '' }, `Delete ${v.name || 'this playlist'}?`))) return;
        await libPost('/api/youtube/playlists/delete', { id: v.id }).catch(() => null);
        void loadPlaylists();
        void showView({ kind: 'playlists' });
      }),
      toolButton('ui/arrow-left', t('plugin.youtube.playlist.back', null, 'All playlists'), () => void showView({ kind: 'playlists' })),
    );
  }
  return actions;
}

/** Render a library view: video cards (history, queue, a playlist) or playlist cards. */
function renderLibraryGrid(items, v) {
  if (!gridEl) return;
  const list = Array.isArray(items) ? items : [];
  setGridLabel(v.kind === 'playlist' ? viewLabel(v) : '', null, libraryActions(v, list));
  gridEl.classList.remove('yt-grid--shelves');
  gridEl.innerHTML = '';
  if (!list.length) {
    const wrap = document.createElement('div');
    wrap.className = 'yt-grid-status';
    const empty = {
      history: [t('plugin.youtube.history.emptyTitle', null, 'No history yet'), t('plugin.youtube.history.emptyBody', null, 'Videos you watch show up here.')],
      queue: [t('plugin.youtube.queue.emptyTitle', null, 'The queue is empty'), t('plugin.youtube.queue.emptyBody', null, 'Add videos from their menu to play them one after another.')],
      playlists: [t('plugin.youtube.playlist.noneTitle', null, 'No playlists yet'), t('plugin.youtube.playlist.noneBody', null, 'Create one, then add videos from their menu.')],
      playlist: [t('plugin.youtube.playlist.emptyTitle', null, 'This playlist is empty'), t('plugin.youtube.playlist.emptyBody', null, 'Add videos from their menu.')],
    }[v.kind];
    wrap.appendChild(emptyState({ icon: v.kind === 'history' ? 'ui/history' : 'ui/list', title: empty[0], body: empty[1] }));
    gridEl.appendChild(wrap);
    return;
  }
  let cells;
  if (v.kind === 'playlists') {
    cells = list.map((p, i) => {
      const cell = mediaCard({
        title: p.name,
        subtitle: t('plugin.youtube.playlist.count', { count: p.count }, `${p.count} videos`),
        src: p.thumbnail || '',
        position: i + 1,
        className: 'yt-cell yt-cell--playlist',
        prefix: 'yt-cell',
        onClick: () => void showView({ kind: 'playlist', id: p.id }),
      });
      return cell;
    });
  } else {
    cells = list.map((item, i) => videoCell(item, i, {
      kind: v.kind,
      rowId: item.id,
      playlistId: v.kind === 'playlist' ? v.id : null,
    }));
  }
  gridEl.append(...cells);
  void listReveal(cells);
}

/* ── Result grid ──────────────────────────────────────────────── */

function renderGridCurrent() {
  if (!gridEl) return;
  gridEl.querySelectorAll('.yt-cell').forEach((cell) => {
    cell.classList.toggle('yt-cell--current', !!current && cell.dataset.videoId === current.video_id);
  });
}

function videoCell(v, idx, context = null) {
  const cell = mediaCard({ title: v.title || t('plugin.youtube.grid.untitled', null, 'Video'),
    subtitle: v.channel, src: v.thumbnail || thumbFor(v.video_id), position: idx + 1, duration: v.duration,
    className: 'yt-cell', prefix: 'yt-cell', onClick: () => playVideo(v) });
  cell.dataset.videoId = v.video_id || '';
  // The card's menu: its ⋯ (touch and keyboard) or a right-click.
  const more = toolButton('ui/more', t('plugin.youtube.card.menu', null, 'Video options'), (e) => {
    e?.stopPropagation?.();
    const r = more.getBoundingClientRect?.() || { left: 0, bottom: 0 };
    void openCardMenu(v, context, r.left, r.bottom);
  }, { className: 'yt-cell-more' });
  more.addEventListener('keydown', (e) => e.stopPropagation());
  cell.appendChild(more);
  cell.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void openCardMenu(v, context, e.clientX, e.clientY);
  });
  cell.classList.toggle('yt-cell--current', current?.video_id === v.video_id);
  return cell;
}

/** Caption above the grid ("Up next", …) with a mono count; hidden when
 *  empty. A changed label decodes in. */
function setGridLabel(label, count = null, actions = []) {
  if (!gridLabelEl) return;
  gridLabelActionsEl?.replaceChildren(...actions);
  gridLabelActionsEl?.classList.toggle('hidden', !actions.length);
  const text = label || '';
  if (gridLabelTextEl.dataset.value !== text) {
    gridLabelTextEl.dataset.value = text;
    if (text) decodeText(gridLabelTextEl, text);
    else gridLabelTextEl.textContent = '';
  }
  gridLabelCountEl.textContent = count ? String(count).padStart(2, '0') : '';
  gridLabelEl.title = text;
  gridLabelEl.classList.toggle('hidden', !text && !actions.length);
}

function renderGrid(results, term, { label = '' } = {}) {
  if (!gridEl) return;
  setGridLabel(label, results?.length || null);
  gridEl.classList.remove('yt-grid--shelves');
  gridEl.innerHTML = '';
  if (!results) {
    const wrap = document.createElement('div');
    wrap.className = 'yt-grid-status';
    wrap.appendChild(spinner());
    gridEl.appendChild(wrap);
    return;
  }
  if (!results.length) {
    const wrap = document.createElement('div');
    wrap.className = 'yt-grid-status';
    wrap.appendChild(term
      ? emptyState({
        icon: 'ui/search',
        title: t('plugin.youtube.empty.noResults', null, 'No videos found'),
        body: t('plugin.youtube.empty.noMatch', { term }, `Nothing matched “${term}”.`),
      })
      : emptyState({
        icon: 'ui/youtube',
        title: t('plugin.youtube.empty.searchTitle', null, 'Search YouTube'),
        body: t('plugin.youtube.empty.searchBody', null, 'Type above, or ask the AI to find a video.'),
      }));
    gridEl.appendChild(wrap);
    return;
  }
  const cells = results.map((v, i) => videoCell(v, i));
  gridEl.append(...cells);
  void listReveal(cells);
}

async function runSearch(text) {
  view = null;
  syncSection();
  const term = (text || '').trim();
  if (!term) {
    lastResults = [];
    void loadHomepage(); // back to categories + "For you"
    return;
  }
  setCategoriesVisible(false);
  renderGrid(null, null);
  try {
    const res = await apiFetch(`/api/youtube/search?q=${encodeURIComponent(term)}`);
    const list = resultList(res);
    lastResults = list;
    renderGrid(list, term);
  } catch (e) {
    if (!gridEl) return;
    gridEl.innerHTML = '';
    const wrap = document.createElement('div');
    wrap.className = 'yt-grid-status';
    wrap.appendChild(emptyState({
      icon: 'ui/warning',
      title: t('plugin.youtube.empty.unavailableTitle', null, 'Search unavailable'),
      body: e.message || t('plugin.youtube.empty.retry', null, 'Try again in a moment'),
    }));
    gridEl.appendChild(wrap);
  }
}

/* ── Idle homepage: category chips + "For you" ──────────────── */

const SMALL_WORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'in', 'on', 'for', 'to', 'vs', 'or',
  'e', 'y', 'de', 'la', 'el', 'di', 'da',
]);
const ACRONYMS = new Set(['ai', 'vr', 'ar', '3d', '2d', '4k', '8k', 'os', 'tv', 'uk', 'us', 'diy', 'rpg', 'pc', 'gpu', 'cpu', 'api', 'ml']);

function titleCase(s) {
  const words = String(s || '').trim().split(/\s+/).filter(Boolean);
  return words
    .map((w, i) => {
      const lower = w.toLowerCase();
      if (ACRONYMS.has(lower)) return lower.toUpperCase();
      if (i > 0 && i < words.length - 1 && SMALL_WORDS.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ');
}

function setCategoriesVisible(on) {
  categoriesEl?.classList.toggle('hidden', !on);
}

/** Chips for the categories the user watches most, most-watched first. */
function renderCategories(cats) {
  if (!categoriesEl) return;
  categoriesEl.innerHTML = '';
  const list = Array.isArray(cats) ? cats.slice(0, 20) : [];
  setCategoriesVisible(list.length > 0 && !current && !searchEl?.input?.value?.trim());
  for (const c of list) {
    const name = typeof c === 'string' ? c : c?.name;
    if (!name) continue;
    const el = chip({ label: titleCase(name), onClick: () => void openCategory(name) });
    el.classList.add('yt-category');
    el.title = c?.count
      ? t('plugin.youtube.category.watched', { count: c.count }, `Watched ${c.count}×`)
      : t('plugin.youtube.category.generic', null, 'Category');
    categoriesEl.appendChild(el);
  }
}

/** The idle homepage: a shelf of videos per category, most-watched first. */
async function loadHomepage() {
  if (!tileEl || current) return;
  view = null;
  syncSection();
  renderGrid(null, null); // spinner while shelves load
  const [cats, home] = await Promise.all([
    apiFetch('/api/youtube/categories?limit=20').catch(() => null),
    apiFetch('/api/youtube/home?per_category=12&max_categories=20').catch(() => null),
  ]);
  if (!tileEl || current) return;
  renderCategories(cats?.data?.categories || []);
  const sections = home?.data?.sections || [];
  if (sections.length) {
    renderHome(sections);
  } else {
    const list = resultList(home);
    renderGrid(list, null);
  }
}

/** Category shelves — a clickable label plus one row of videos per category. */
function renderHome(sections) {
  if (!gridEl) return;
  setGridLabel('');
  gridEl.classList.add('yt-grid--shelves');
  gridEl.innerHTML = '';
  const shelves = [];
  for (const section of sections) {
    const videos = Array.isArray(section?.videos) ? section.videos : [];
    if (!videos.length) continue;
    const sec = document.createElement('section');
    sec.className = 'yt-section';

    const head = controlButton();
    head.type = 'button';
    head.className = 'yt-section-title';
    const headName = document.createElement('span');
    headName.className = 'yt-section-name';
    headName.textContent = titleCase(section.category);
    const headCount = document.createElement('span');
    headCount.className = 'yt-section-count';
    headCount.textContent = String(videos.length).padStart(2, '0');
    head.append(headName, headCount);
    head.title = t('plugin.youtube.grid.showAll', { category: titleCase(section.category) },
      `Show all ${titleCase(section.category)}`);
    head.addEventListener('click', () => void openCategory(section.category));

    const row = document.createElement('div');
    row.className = 'yt-shelf';
    videos.forEach((v, i) => row.appendChild(videoCell(v, i)));

    sec.append(head, row);
    gridEl.appendChild(sec);
    shelves.push(sec);
  }
  void listReveal(shelves);
}

/** A category chip: rank videos for that topic and show them in the grid. */
async function openCategory(name) {
  if (!name) return;
  view = null;
  syncSection();
  if (searchEl?.input) searchEl.input.value = name;
  setCategoriesVisible(false);
  renderGrid(null, null);
  try {
    const res = await apiFetch(
      `/api/youtube/suggest?${new URLSearchParams({ query: name, limit: '16' })}`,
    );
    const list = resultList(res);
    lastResults = list;
    renderGrid(list, null, { label: titleCase(name) });
  } catch (_) {
    void runSearch(name); // older server: fall back to a plain search
  }
}

/* ── AI wiring ────────────────────────────────────────────────── */

function onAgentActions(e) {
  for (const action of e.detail || []) {
    if (action?.result === 'ok' && /^youtube_(queue|playlists|history)$/.test(action?.action || '')) {
      onLibraryAction(action);
      continue;
    }
    if (action?.action === 'youtube_play' && action?.result === 'ok') {
      const id = action?.data?.video_id;
      if (id) {
        playVideo({
          video_id: id,
          title: action?.data?.title,
          channel: action?.data?.channel,
          thumbnail: action?.data?.thumbnail,
        });
      }
    }
  }
}

/** The assistant changed the library (src/tools/mod.rs): follow it. */
function onLibraryAction(action) {
  const data = action.data || {};
  if (Array.isArray(data.queue)) setQueue(data.queue);
  else if (action.action === 'youtube_queue' || data.action === 'play') void loadQueue();
  if (data.play?.video_id) playVideo(data.play);
  if (action.action === 'youtube_playlists') void loadPlaylists();
  if (!tileEl || current || !view) return;
  if (action.action === 'youtube_history' && view.kind === 'history' && data.action !== 'list') void showView(view);
  if (action.action === 'youtube_playlists' && (view.kind === 'playlists' || view.kind === 'playlist')) {
    if (data.action === 'delete' && view.kind === 'playlist' && view.id === data.playlist?.id) void showView({ kind: 'playlists' });
    else void showView(view);
  }
}

function onArtifactAction(e) {
  const { action } = e.detail || {};
  if (action?.tool !== 'youtube_play') return;
  const id = action?.params?.video_id;
  if (id) playVideo({ video_id: id, title: action?.params?.title });
}

/** AI searches land here — results become the window's own grid (radio-style). */
function onArtifactSaved(e) {
  const art = e.detail;
  if (art?.type !== 'youtube_video' && art?.plugin !== 'youtube') return;
  const play = art?.actions?.find((a) => a.tool === 'youtube_play');
  const id = play?.params?.video_id;
  if (!id) return;
  const video = {
    video_id: id,
    title: play?.params?.title || art.title || t('plugin.youtube.grid.untitled', null, 'Video'),
    channel: art.subtitle?.split('·')[0]?.trim() || '',
    duration: art.subtitle?.split('·')[1]?.trim() || '',
    thumbnail: play?.params?.thumbnail || thumbFor(id),
  };
  // Merge, newest first, deduped — then re-render the grid.
  aiResults = [video, ...aiResults.filter((v) => v.video_id !== id)].slice(0, 24);
  lastResults = aiResults;
  setCategoriesVisible(false);
  renderGrid(aiResults, null);
}

export function wireYoutubeEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('artifact:action', onArtifactAction);
  window.addEventListener('artifact:saved', onArtifactSaved);
  // The embed's state reports (the end of a video plays the next queued one).
  window.addEventListener('message', onPlayerMessage);
}

/** The window's own layout sheet (library additions): see plugin.css. */
function ensureStylesheet() {
  const id = 'youtube-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = `/plugins/${YOUTUBE_PLUGIN}/plugin.css`;
  document.head.appendChild(link);
}

/* ── Tile lifecycle ───────────────────────────────────────────── */

/** Create the YouTube tile element (the plugin's window container). */
export function mountYoutubeTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = document.createElement('section');
  tileEl.className = 'tile yt-tile';
  tileEl.dataset.plugin = YOUTUBE_PLUGIN;

  /* Window bar (merged with the window controls): the search pill, Home
     and Refresh. Narrow, the tile manager folds the actions (compactToolbar). */
  barEl = document.createElement('div');
  barEl.className = 'yt-bar';
  barEl.dataset.windowBar = '';
  searchEl = searchBar({ placeholder: t('plugin.youtube.search.placeholder', null, 'Search YouTube…') });
  let searchTimer = null;
  searchEl.input.addEventListener('input', (e) => {
    window.clearTimeout(searchTimer);
    const v = e.target.value;
    setCategoriesVisible(v.trim() === '' && !current);
    searchTimer = window.setTimeout(() => void runSearch(v), 350);
  });
  // The sections, as in every window: the homepage and the three library views.
  sectionSwitch = segmented({
    label: t('plugin.youtube.sections', null, 'YouTube'),
    options: [
      { value: 'home', label: t('plugin.youtube.menu.home', null, 'Home'), icon: 'ui/home' },
      { value: 'history', label: t('plugin.youtube.history.title', null, 'History'), icon: 'ui/history' },
      { value: 'queue', label: t('plugin.youtube.queue.title', null, 'Queue'), icon: 'ui/list' },
      { value: 'playlists', label: t('plugin.youtube.playlist.title', null, 'Playlists'), icon: 'ui/list-ordered' },
    ],
    value: 'home',
    onChange: (v) => {
      if (v === 'home') {
        if (current) stopPlayback();
        if (searchEl?.input) searchEl.input.value = '';
        lastResults = [];
        void loadHomepage();
      } else {
        void showView({ kind: v });
      }
    },
  });
  sectionSwitch.classList.add('yt-sections');
  sectionSwitch.dataset.keep = '';
  refreshBtn = toolButton('ui/refresh', t('plugin.youtube.menu.refresh', null, 'Refresh results'),
    () => void (view ? showView(view) : runSearch(searchEl?.input?.value || '')));
  barEl.append(sectionSwitch, searchEl, refreshBtn);
  tileEl.appendChild(barEl);

  /* Pane stack: the hero (player) over the browse floor. */
  shellEl = document.createElement('div');
  shellEl.className = 'yt-shell';
  tileEl.appendChild(shellEl);

  /* Hero */
  heroEl = document.createElement('div');
  heroEl.className = 'yt-hero hidden';

  // Player + info row.
  playerWrapEl = document.createElement('div');
  playerWrapEl.className = 'yt-player hidden';
  frameEl = document.createElement('iframe');
  frameEl.className = 'yt-frame hidden';
  frameEl.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; picture-in-picture');
  frameEl.setAttribute('allowfullscreen', 'true');
  frameEl.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
  frameEl.setAttribute('title', t('plugin.youtube.player.title', null, 'YouTube player'));
  frameEl.addEventListener('load', onFrameLoad);
  playerWrapEl.appendChild(frameEl);

  // The info row is the player pane's bar: stacked, the stack leads it with
  // the shared Back; wide, its own arrow returns to the grid (tiles.css
  // hides that one while the panes are stacked).
  infoEl = document.createElement('div');
  infoEl.className = 'yt-hero-info hidden';
  infoEl.dataset.paneBar = '';
  const infoText = document.createElement('div');
  infoText.className = 'yt-hero-text';
  infoTitleEl = document.createElement('div');
  infoTitleEl.className = 'yt-hero-info-title';
  infoSubEl = metaLine([], 'yt-hero-sub');
  infoText.append(infoTitleEl, infoSubEl);
  const backBtn = toolButton('ui/arrow-left',
    t('plugin.youtube.hero.backLabel', null, 'Back to YouTube search'), reset, { className: 'yt-hero-back' });
  addToListBtn = toolButton('ui/plus', t('plugin.youtube.playlist.addTo', null, 'Add to playlist'), (e) => {
    if (!current) return;
    const r = addToListBtn.getBoundingClientRect?.() || { left: 0, bottom: 0 };
    void openCardMenu(current, null, r.left, r.bottom);
    e?.stopPropagation?.();
  }, { className: 'yt-hero-add' });
  nextBtn = toolButton('ui/chevron-right', t('plugin.youtube.queue.next', { count: 0 }, 'Next in queue'),
    () => void playNext(), { className: 'yt-hero-next hidden' });
  infoEl.append(infoText, addToListBtn, nextBtn, backBtn);

  heroEl.append(playerWrapEl, infoEl);
  shellEl.appendChild(heroEl);

  /* Browse pane (the floor): category chips, grid label, grid */
  browseEl = document.createElement('div');
  browseEl.className = 'yt-browse';
  shellEl.appendChild(browseEl);

  /* Category chips (idle homepage) */
  categoriesEl = document.createElement('div');
  categoriesEl.className = 'yt-categories hidden';
  browseEl.appendChild(categoriesEl);

  /* Grid */
  gridLabelEl = document.createElement('div');
  gridLabelEl.className = 'yt-grid-label hidden';
  gridLabelTextEl = document.createElement('span');
  gridLabelTextEl.className = 'yt-grid-label-text';
  gridLabelCountEl = document.createElement('span');
  gridLabelCountEl.className = 'yt-grid-label-count';
  gridLabelActionsEl = document.createElement('span');
  gridLabelActionsEl.className = 'yt-grid-label-actions hidden';
  gridLabelEl.append(gridLabelTextEl, gridLabelCountEl, gridLabelActionsEl);
  browseEl.appendChild(gridLabelEl);
  gridEl = document.createElement('div');
  gridEl.className = 'yt-grid';
  browseEl.appendChild(gridEl);

  // Cap the 16:9 player at ~half the window height, otherwise a wide window
  // makes it taller than the tile and pushes the results / "Up next" grid
  // out of view. Recomputed whenever the window resizes.
  const fitPlayer = () => {
    const h = tileEl?.clientHeight || 0;
    if (h) {
      tileEl.style.setProperty('--yt-player-max', `${Math.max(160, Math.round(h * 0.6))}px`);
    }
  };
  tileObserver = new ResizeObserver(fitPlayer);
  tileObserver.observe(tileEl);
  fitPlayer();

  // Restore the remembered background from the last session.
  try {
    const saved = localStorage.getItem(BG_KEY);
    if (saved) bgCss = saved;
  } catch (_) { /* ignore */ }

  paneStacked = false;
  nav = paneStack(shellEl, {
    panes: [
      { id: 'browse', el: browseEl },
      { id: 'player', el: heroEl },
    ],
    onChange: onPaneChange,
  });

  renderHero();
  renderGrid([], null);
  void loadHomepage();
  void loadQueue();
  void loadPlaylists();
  return tileEl;
}

/** Deactivated mid-playback: stop the video, drop the window. */
export function unmountYoutubeTile() {
  reset();
  nav?.destroy();
  nav = null;
  paneStacked = false;
  tileObserver?.disconnect();
  tileObserver = null;
  tileEl?.remove();
  tileEl = null;
  barEl = null;
  sectionSwitch?.destroy?.();
  sectionSwitch = null;
  refreshBtn = null;
  shellEl = null;
  browseEl = null;
  heroEl = null;
  playerWrapEl = null;
  frameEl = null;
  infoEl = null;
  infoTitleEl = null;
  infoSubEl = null;
  gridEl = null;
  gridLabelEl = null;
  gridLabelTextEl = null;
  gridLabelCountEl = null;
  categoriesEl = null;
  searchEl = null;
  gridLabelActionsEl = null;
  nextBtn = null;
  addToListBtn = null;
  view = null;
}

/** The tile element (or null when the YouTube window is not mounted). */
export function getYoutubeTileElement() {
  return tileEl;
}

/** Entries core splices into this window's right-click menu (PLUGINS.md §19).
 *  Core supplies the surrounding separators + window management. */
export function youtubeContextMenu() {
  const playing = !!current;
  return [
    { type: 'item', label: t('plugin.youtube.menu.search', null, 'Search'), icon: 'ui/search', disabled: !searchEl, onClick: () => searchEl?.input?.focus() },
    { type: 'item', label: t('plugin.youtube.menu.home', null, 'Home'), icon: 'ui/youtube', disabled: !tileEl || playing, onClick: () => void loadHomepage() },
    { type: 'item', label: t('plugin.youtube.menu.refresh', null, 'Refresh results'), icon: 'ui/refresh', disabled: !tileEl, onClick: () => void runSearch(searchEl?.input?.value || '') },
    { type: 'item', label: t('plugin.youtube.history.title', null, 'History'), icon: 'ui/history', disabled: !tileEl, onClick: () => void showView({ kind: 'history' }) },
    { type: 'item', label: t('plugin.youtube.queue.title', null, 'Queue'), icon: 'ui/list', disabled: !tileEl, onClick: () => void showView({ kind: 'queue' }) },
    { type: 'item', label: t('plugin.youtube.playlist.title', null, 'Playlists'), icon: 'ui/list-ordered', disabled: !tileEl, onClick: () => void showView({ kind: 'playlists' }) },
    { type: 'separator' },
    { type: 'item', label: t('plugin.youtube.queue.next', { count: queue.length }, `Next in queue (${queue.length})`), icon: 'ui/chevron-right', disabled: !queue.length, onClick: () => void playNext() },
    { type: 'item', label: t('plugin.youtube.menu.back', null, 'Back'), icon: 'ui/arrow-left', disabled: !playing, onClick: () => reset() },
  ];
}

export default {
  name: 'youtube',
  icon: 'ui/youtube',
  mount: mountYoutubeTile,
  unmount: unmountYoutubeTile,
  getElement: getYoutubeTileElement,
  wireEvents: wireYoutubeEvents,
  contextMenu: youtubeContextMenu,
};
