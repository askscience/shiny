import {
  mediaCard, icon, iconButton, toolButton, searchBar, segmented, slider, paneStack,
  emptyState, spinner, toast, notify, setTileGlowFromUrl, listReveal, decodeText,
  toggleRow, input, confirmDialog, promptDialog, chip, pushBack, sheet, modal,
  heroBanner, shelf, shelfCard,
} from '../../ui/index.js';
/**
 * The Music plugin's window: one player for the user's own music library, for
 * internet radio and for free, legal streaming (Discover: Audius, the
 * Internet Archive, and Jamendo once the user saved their own client ID).
 *
 * Layout: the window bar carries the Library | Radio | Discover switch, the search field
 * and the library tools (rescan, folders). Below it a paneStack holds the
 * library's navigation rail (Albums, Artists, Songs, Genres, Folders,
 * Playlists, Favourites, Recent) and the content pane (cover grids, track
 * lists, a detail page). Radio and Discover have no rail: their content pane
 * opens on a paged grid of cards that play on a tap, with filter chips above
 * it (country, popular, favourites, recent and genres; source, views, genres
 * and moods). The player bar at
 * the bottom drives one `<audio>` element for both tracks and stations, with
 * a second one preloading the next track so albums run on without a gap.
 * A queue panel slides over the content from the player bar.
 *
 * Everything comes from the plugin's own routes under /api/music: the
 * library index, the audio (served by id with HTTP ranges), covers, play
 * history, playlists, favourites, the radio directory (Radio Browser), ICY
 * titles and MusicBrainz artwork. The window reports what plays to
 * POST /api/music/state (for the assistant and the desktop) and as the
 * `music:nowplaying` window event, and to the OS through mediaSession. The
 * desktop widget (widget.js) gets a snapshot as `music:player` (latest on
 * `window.__musicPlayer`), sends its buttons as `music:command`, and with the
 * window closed drives this same player without it (`widgetControl`, the
 * default export's): play, pause, previous and next.
 *
 * AI wiring: the plugin's tools return what to play and the window acts on
 * the `agent:actions` event (`music_play`, `music_queue`, `music_control`,
 * `music_stop`, `music_radio_play`, and refreshes after the library tools).
 * Audio files double-clicked in Files arrive through `onOpenFromFiles`:
 * POST /api/music/open turns them into tracks, which play at once with the
 * queue carrying on after them.
 * Discover results become playable rows through POST
 * /api/music/discover/resolve, so they join the same queue, favourites and
 * playlists as files and play from the source's own URL.
 * Artifact cards (`music_selection`, `music_station`) replay through
 * `artifact:action`. Old Radio cards (`radio_play`, `radio_stop`) still work
 * here once the Radio plugin is gone.
 */

import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';

/** Something done, for a child's trophies (nothing on an adult's account or an older host). */
const familyEvent = (name, value) => { import('../../js/familyTrophies.js').then((m) => m.familyEvent(name, value)).catch(() => {}); };
import { openUrl } from '../../js/linkRouter.js';
import { openContextMenu } from '../../js/contextMenu.js';
import { isPluginActive } from '../../js/activePlugins.js';
import { onOpenFromFiles } from '../../js/files.js';

export const MUSIC_PLUGIN = 'music';

const STORE = {
  volume: 'music.volume',
  muted: 'music.muted',
  shuffle: 'music.shuffle',
  repeat: 'music.repeat',
  queue: 'music.queue',
  station: 'music.station',
  section: 'music.section',
  libView: 'music.libView',
  radio: 'music.radio',
  discover: 'music.discover',
  migrated: 'music.radioMigrated',
};
/** Where the Radio plugin kept the last station picked by hand. */
const LEGACY_STATION_KEY = 'radio.now_playing';

const ICY_POLL_MS = 20000;
const SCAN_POLL_MS = 1500;
const REPORT_MS = 15000;
const PRELOAD_S = 20;
const COUNT_AFTER_S = 30;
const IDS_PER_FETCH = 120;

const LIB_VIEWS = [
  { id: 'albums', icon: 'ui/grid', key: 'albums', fb: 'Albums' },
  { id: 'artists', icon: 'ui/user', key: 'artists', fb: 'Artists' },
  { id: 'songs', icon: 'ui/music', key: 'songs', fb: 'Songs' },
  { id: 'genres', icon: 'ui/list', key: 'genres', fb: 'Genres' },
  { id: 'folders', icon: 'ui/folder', key: 'folders', fb: 'Folders' },
  { id: 'playlists', icon: 'ui/list-ordered', key: 'playlists', fb: 'Playlists' },
  { id: 'favorites', icon: 'ui/star', key: 'favorites', fb: 'Favourites' },
  { id: 'recent', icon: 'ui/history', key: 'recent', fb: 'Recently played' },
];
/** Radio's genre chips (Radio Browser tags; a few names differ there). */
const RADIO_TAGS = ['pop', 'rock', 'jazz', 'classical', 'news', 'talk', 'dance', 'electronic', 'ambient', 'oldies', 'hiphop', 'metal', 'reggae', 'folk', 'blues', 'world'];
const RADIO_TAG_QUERY = { hiphop: 'hip hop', world: 'world music' };
const RADIO_TAG_FB = { news: 'News', talk: 'Talk', dance: 'Dance', oldies: 'Oldies' };
/** Countries the country chip offers (ISO 3166-1 codes, named by Intl). */
const RADIO_COUNTRIES = ['AR', 'AT', 'AU', 'BE', 'BG', 'BR', 'CA', 'CH', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GB', 'GR', 'HR', 'HU', 'IE', 'IN', 'IT', 'JP', 'LT', 'LV', 'MT', 'MX', 'NL', 'NO', 'PL', 'PT', 'RO', 'RU', 'SE', 'SI', 'SK', 'TR', 'UA', 'US'];
/** The desktop language's country, when the browser does not say. */
const LOCALE_COUNTRY = {
  bg: 'BG', cs: 'CZ', da: 'DK', de: 'DE', el: 'GR', en: 'GB', es: 'ES', et: 'EE', fi: 'FI', fr: 'FR', ga: 'IE', hr: 'HR', hu: 'HU',
  it: 'IT', lt: 'LT', lv: 'LV', mt: 'MT', nl: 'NL', pl: 'PL', pt: 'PT', ro: 'RO', ru: 'RU', sk: 'SK', sl: 'SI', sv: 'SE', uk: 'UA',
};
const RADIO_PAGE = 36;
const DISCOVER_PAGE = 30;
/** The Archive answers at most 24 items a page. */
const ARCHIVE_PAGE = 24;
/** A grid kept for coming back to it (scroll position included). */
const BROWSE_KEEP_MS = 10 * 60 * 1000;

/** Discover's view chips, per source. */
const DISCOVER_VIEWS = {
  audius: [
    { id: 'trending', key: 'discover.trending', fb: 'Trending' },
    { id: 'playlists', key: 'view.playlists', fb: 'Playlists' },
  ],
  archive: [
    { id: 'live', key: 'discover.live', fb: 'Live concerts' },
    { id: '78rpm', key: 'discover.records', fb: '78 rpm records' },
    { id: 'netlabels', key: 'discover.netlabels', fb: 'Netlabels' },
    { id: 'audio', key: 'discover.community', fb: 'Community audio' },
  ],
  jamendo: [
    { id: 'trending', key: 'discover.popular', fb: 'Popular' },
    { id: 'featured', key: 'discover.featured', fb: 'Featured' },
  ],
};
/** Which filter chips a source's view takes. */
function discoverFilters(source, view) {
  if (source === 'archive') return { genres: true, moods: false };
  if (source === 'audius' && view === 'playlists') return { genres: false, moods: false };
  return { genres: true, moods: true };
}
const DISCOVER_SOURCES = [
  { id: 'audius', name: 'Audius', icon: 'ui/music' },
  { id: 'archive', name: 'Internet Archive', icon: 'ui/archive' },
  { id: 'jamendo', name: 'Jamendo', icon: 'ui/star' },
];
const GENRES = ['ambient', 'blues', 'classical', 'electronic', 'folk', 'hiphop', 'jazz', 'lofi', 'metal', 'pop', 'reggae', 'rock', 'soundtrack', 'world'];
const MOODS = ['relaxed', 'happy', 'sad', 'energetic', 'romantic', 'dark', 'epic'];
const GENRE_FB = {
  ambient: 'Ambient', blues: 'Blues', classical: 'Classical', electronic: 'Electronic', folk: 'Folk', hiphop: 'Hip hop',
  jazz: 'Jazz', lofi: 'Lo-fi', metal: 'Metal', pop: 'Pop', reggae: 'Reggae', rock: 'Rock', soundtrack: 'Soundtrack', world: 'World',
};
const MOOD_FB = { relaxed: 'Relaxed', happy: 'Happy', sad: 'Sad', energetic: 'Energetic', romantic: 'Romantic', dark: 'Dark', epic: 'Epic' };
const SECTIONS = ['home', 'library', 'radio', 'discover'];
/** Details that belong to a section: opening one switches to it. */
const LIBRARY_DETAILS = new Set(['album', 'artist', 'genre', 'playlist', 'folder']);
const DISCOVER_DETAILS = new Set(['dcollection', 'dtrack']);

const m = (key, params, fallback) => t(`plugin.music.${key}`, params, fallback);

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

/** Tracks by id, in the given order (the route takes a bounded id list). */
async function fetchTracks(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += IDS_PER_FETCH) {
    const chunk = ids.slice(i, i + IDS_PER_FETCH);
    const data = await get(`/api/music/tracks?${qs({ ids: chunk.join(','), limit: chunk.length })}`);
    const byId = new Map((data?.tracks || []).map((tr) => [tr.id, tr]));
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

function longDuration(ms) {
  const minutes = Math.round((Number(ms) || 0) / 60000);
  if (minutes < 60) return m('meta.minutes', { n: minutes }, `${minutes} min`);
  const hours = Math.floor(minutes / 60);
  return m('meta.hours', { h: hours, n: minutes % 60 }, `${hours} h ${minutes % 60} min`);
}

const trackCount = (n) => tp('plugin.music.meta.tracks', n, { n }, `${n} tracks`);
const albumCount = (n) => tp('plugin.music.meta.albums', n, { n }, `${n} albums`);
const unknownArtist = () => m('unknown.artist', null, 'Unknown artist');
const unknownAlbum = () => m('unknown.album', null, 'Unknown album');

function trackSub(tr) {
  return [tr.artist || unknownArtist(), tr.album].filter(Boolean).join(' · ');
}

function stationFrom(raw = {}) {
  return {
    stationuuid: raw.stationuuid || '',
    name: raw.name || raw.station || m('fallback.station', null, 'Station'),
    streamUrl: raw.streamUrl || raw.stream_url || raw.url_resolved || raw.url || '',
    favicon: raw.favicon || '',
    tags: raw.tags || '',
    country: raw.country || '',
    countrycode: raw.countrycode || '',
    codec: raw.codec || '',
    bitrate: Number(raw.bitrate) || 0,
    favorite: !!raw.favorite,
  };
}

function stationInfo(s) {
  return {
    stationuuid: s.stationuuid, name: s.name, stream_url: s.streamUrl, favicon: s.favicon,
    tags: s.tags, country: s.country, countrycode: s.countrycode, codec: s.codec, bitrate: s.bitrate,
  };
}

/* ── Player state ───────────────────────────────────────────── */

const player = {
  kind: 'none',            // 'track' | 'station' | 'none'
  queue: [],               // tracks
  original: null,          // the queue's order before shuffling
  index: -1,
  station: null,
  playing: false,
  shuffle: !!load(STORE.shuffle, false),
  repeat: ['off', 'all', 'one'].includes(load(STORE.repeat, 'off')) ? load(STORE.repeat, 'off') : 'off',
  volume: Math.min(1, Math.max(0, Number(load(STORE.volume, 0.8)) || 0)),
  muted: !!load(STORE.muted, false),
  counted: false,          // this play went into the history
  resumeAt: 0,             // position to seek to on the next start
  icy: null,               // { raw, title, artist } from the station
  icyArt: null,
  errors: 0,
};

let audio = null;
let spare = null;
let icyTimer = null;
let reportTimer = null;
let reportPending = 0;
let queueSaveTimer = 0;
let restoring = Promise.resolve();
const icyArtCache = new Map();
/** Agent action records already acted on (they can be delivered twice). */
const handledActions = new WeakSet();

function makeAudio() {
  const a = new Audio();
  a.preload = 'auto';
  a.addEventListener('timeupdate', () => { if (a === audio) onTimeUpdate(); });
  a.addEventListener('loadedmetadata', () => {
    if (a !== audio) return;
    if (player.resumeAt > 0) {
      try { a.currentTime = player.resumeAt; } catch (_) { /* not seekable yet */ }
      player.resumeAt = 0;
    }
    renderProgress();
  });
  a.addEventListener('ended', () => { if (a === audio) onEnded(); });
  a.addEventListener('play', () => { if (a === audio) setPlaying(true); });
  a.addEventListener('pause', () => { if (a === audio) setPlaying(false); });
  a.addEventListener('error', () => { if (a === audio && a.getAttribute?.('src')) onAudioError(); });
  return a;
}

function ensureAudio() {
  if (!audio) { audio = makeAudio(); spare = makeAudio(); spare.preload = 'auto'; }
  applyVolume();
}

function applyVolume() {
  for (const a of [audio, spare]) {
    if (!a) continue;
    a.volume = player.volume;
    a.muted = player.muted;
  }
}

function currentTrack() {
  return player.kind === 'track' ? player.queue[player.index] || null : null;
}

function setPlaying(on) {
  if (player.playing === on) return;
  player.playing = on;
  if (on) player.errors = 0;
  // The periodic now-playing report runs only while something plays (it used
  // to be started once at wiring and was lost after the window reopened).
  if (on && !reportTimer) reportTimer = window.setInterval(scheduleReport, REPORT_MS);
  else if (!on && reportTimer) { window.clearInterval(reportTimer); reportTimer = null; }
  renderPlayer();
  scheduleReport();
  if (player.kind === 'station') {
    if (on) startIcy(); else stopIcy();
  }
}

function startAudio(a) {
  return Promise.resolve(a.play()).catch((e) => {
    if (e?.name === 'AbortError') return;
    setPlaying(false);
    if (player.kind === 'station') {
      toast(m('toast.streamRefused', null, 'This station did not start. Try another one.'), { type: 'error' });
    }
  });
}

function playIndex(i, { position = 0 } = {}) {
  const tr = player.queue[i];
  if (!tr) return;
  ensureAudio();
  stopIcy();
  player.kind = 'track';
  player.station = null;
  player.icy = null;
  player.index = i;
  player.counted = false;
  player.resumeAt = position;
  if (spare.dataset.trackId === tr.id && spare.getAttribute('src')) {
    const used = audio;
    audio = spare;
    spare = used;
    if (position > 0) { try { audio.currentTime = position; } catch (_) { /* seeks on metadata */ } }
  } else {
    audio.setAttribute('src', tr.stream_url || `/api/music/stream/${encodeURIComponent(tr.id)}`);
    audio.dataset.trackId = tr.id;
  }
  clearSpare();
  void startAudio(audio);
  saveQueueSoon();
  renderPlayer();
  renderQueue();
  markCurrent();
  scheduleReport();
}

function clearSpare() {
  if (!spare) return;
  spare.pause();
  spare.removeAttribute('src');
  spare.dataset.trackId = '';
  try { spare.load(); } catch (_) { /* nothing loaded */ }
}

function nextIndex(manual) {
  if (!player.queue.length) return -1;
  if (player.repeat === 'one' && !manual) return player.index;
  const i = player.index + 1;
  if (i < player.queue.length) return i;
  return player.repeat === 'all' || (manual && player.repeat === 'one') ? 0 : -1;
}

function next(manual = true) {
  if (player.kind !== 'track') return;
  const i = nextIndex(manual);
  if (i < 0) {
    audio?.pause();
    if (audio) audio.currentTime = 0;
    setPlaying(false);
    return;
  }
  if (i === player.index) {
    audio.currentTime = 0;
    player.counted = false;
    void startAudio(audio);
    return;
  }
  playIndex(i);
}

function previous() {
  if (player.kind !== 'track') return;
  if (audio && audio.currentTime > 4) { audio.currentTime = 0; return; }
  let i = player.index - 1;
  if (i < 0) i = player.repeat === 'all' ? player.queue.length - 1 : 0;
  playIndex(i);
}

function onEnded() {
  if (player.kind === 'track') next(false);
}

function onAudioError() {
  if (player.kind === 'station') {
    setPlaying(false);
    toast(m('toast.streamRefused', null, 'This station did not start. Try another one.'), { type: 'error' });
    return;
  }
  player.errors += 1;
  toast(m('toast.trackFailed', null, 'This track could not be played'), { type: 'error' });
  if (player.errors < 3 && player.queue.length > 1) next(true);
  else setPlaying(false);
}

function onTimeUpdate() {
  renderProgress();
  const tr = currentTrack();
  if (!tr || !audio) return;
  const pos = audio.currentTime || 0;
  const dur = audio.duration || tr.duration_ms / 1000 || 0;
  if (!player.counted && (pos >= COUNT_AFTER_S || (dur > 0 && pos >= dur / 2))) {
    player.counted = true;
    tr.play_count = (tr.play_count || 0) + 1;
    void send('/api/music/played', { track_id: tr.id }).catch(() => {});
  }
  if (dur > 0 && dur - pos < PRELOAD_S) preloadNext();
  if (Math.floor(pos) % 5 === 0) saveQueueSoon();
}

function preloadNext() {
  const i = nextIndex(false);
  if (i < 0 || i === player.index || !spare) return;
  const tr = player.queue[i];
  if (!tr || spare.dataset.trackId === tr.id) return;
  spare.setAttribute('src', tr.stream_url || `/api/music/stream/${encodeURIComponent(tr.id)}`);
  spare.dataset.trackId = tr.id;
  try { spare.load(); } catch (_) { /* the browser loads on play */ }
}

function togglePlay() {
  ensureAudio();
  if (player.kind === 'station' && player.station) {
    if (player.playing) audio.pause();
    else if (audio.getAttribute('src')) void startAudio(audio);
    else playStation(player.station, { announce: false });
    return;
  }
  if (player.kind === 'track' && currentTrack()) {
    if (player.playing) audio.pause();
    else if (audio.getAttribute('src') && audio.dataset.trackId === currentTrack().id) void startAudio(audio);
    else playIndex(player.index, { position: player.resumeAt });
    return;
  }
  if (player.queue.length) playIndex(0);
}

function pause() { if (player.playing) audio?.pause(); }
function resume() { if (!player.playing) togglePlay(); }

function stop() {
  stopIcy();
  if (audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.dataset.trackId = '';
    try { audio.load(); } catch (_) { /* nothing loaded */ }
  }
  clearSpare();
  player.playing = false;
  if (player.kind === 'station') {
    player.station = null;
    player.icy = null;
    save(STORE.station, null);
    player.kind = player.queue.length ? 'track' : 'none';
    if (player.index < 0 && player.queue.length) player.index = 0;
  }
  player.resumeAt = 0;
  renderPlayer();
  markCurrent();
  scheduleReport();
}

/** The window closes: silence, but keep the queue and the station for the
 *  next time it opens. */
function halt() {
  stopIcy();
  if (player.kind === 'track' && audio) {
    player.resumeAt = Math.floor(audio.currentTime || 0);
    saveQueueSoon();
  }
  if (audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.dataset.trackId = '';
    try { audio.load(); } catch (_) { /* nothing loaded */ }
  }
  clearSpare();
  player.playing = false;
}

function seekTo(seconds) {
  if (!audio || player.kind !== 'track') return;
  const dur = audio.duration || (currentTrack()?.duration_ms || 0) / 1000;
  const target = Math.max(0, dur ? Math.min(dur - 0.25, seconds) : seconds);
  try { audio.currentTime = target; } catch (_) { player.resumeAt = target; }
  renderProgress();
  scheduleReport();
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

function shuffled(list) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function setShuffle(on) {
  on = !!on;
  if (on === player.shuffle) return;
  player.shuffle = on;
  save(STORE.shuffle, on);
  const cur = player.queue[player.index];
  if (on) {
    player.original = player.queue.slice();
    const rest = player.queue.filter((_, i) => i !== player.index);
    player.queue = cur ? [cur, ...shuffled(rest)] : shuffled(rest);
    player.index = cur ? 0 : -1;
  } else if (player.original) {
    const present = new Set(player.queue.map((tr) => tr.id));
    player.queue = player.original.filter((tr) => present.has(tr.id));
    player.index = cur ? player.queue.findIndex((tr) => tr.id === cur.id) : -1;
    player.original = null;
  }
  clearSpare();
  saveQueueSoon();
  renderPlayer();
  renderQueue();
  scheduleReport();
}

function setRepeat(mode) {
  player.repeat = ['off', 'all', 'one'].includes(mode) ? mode : 'off';
  save(STORE.repeat, player.repeat);
  clearSpare();
  renderPlayer();
  scheduleReport();
}

function cycleRepeat() {
  setRepeat({ off: 'all', all: 'one', one: 'off' }[player.repeat]);
}

/** Replace the queue and start playing. */
function playTracks(tracks, { start = 0, shuffle = null } = {}) {
  if (!tracks?.length) return;
  const list = tracks.slice();
  const wantShuffle = shuffle === null ? player.shuffle : !!shuffle;
  player.shuffle = wantShuffle;
  save(STORE.shuffle, wantShuffle);
  if (wantShuffle) {
    // A chosen start track plays first; the rest follow in random order.
    const pick = shuffle === true && start === 0 ? Math.floor(Math.random() * list.length) : start;
    const first = list[Math.min(pick, list.length - 1)];
    player.original = list;
    player.queue = [first, ...shuffled(list.filter((tr) => tr !== first))];
    playIndex(0);
  } else {
    player.original = null;
    player.queue = list;
    playIndex(Math.min(Math.max(0, start), list.length - 1));
  }
}

/**
 * Play these tracks now and keep the queue: they go in after the track that
 * plays (or before the one waiting, when nothing plays), so the queue carries
 * on once they end. A station that plays gives way to them.
 */
function playNow(tracks) {
  if (!tracks?.length) return;
  const at = player.kind === 'track' && player.playing && player.index >= 0
    ? player.index + 1
    : Math.min(Math.max(0, player.index), player.queue.length);
  player.queue.splice(at, 0, ...tracks);
  if (player.original) player.original.push(...tracks);
  playIndex(at);
}

/** Add tracks after the current one (`next`) or at the end. */
function enqueue(tracks, position = 'end') {
  if (!tracks?.length) return;
  if (player.kind !== 'track' || !player.queue.length) {
    const wasEmpty = !player.queue.length;
    player.queue = player.queue.concat(tracks);
    player.original = player.original ? player.original.concat(tracks) : null;
    if (wasEmpty && player.kind !== 'station') {
      player.kind = 'track';
      playIndex(0);
      return;
    }
  } else if (position === 'next') {
    player.queue.splice(player.index + 1, 0, ...tracks);
    if (player.original) player.original.push(...tracks);
  } else {
    player.queue.push(...tracks);
    if (player.original) player.original.push(...tracks);
  }
  clearSpare();
  saveQueueSoon();
  renderQueue();
  renderPlayer();
  scheduleReport();
  toast(position === 'next'
    ? m('toast.playNext', null, 'Plays next')
    : m('toast.queued', { n: tracks.length }, `Added to the queue: ${tracks.length}`));
}

function removeFromQueue(i) {
  if (i < 0 || i >= player.queue.length) return;
  const [gone] = player.queue.splice(i, 1);
  if (player.original) player.original = player.original.filter((tr) => tr !== gone);
  if (i < player.index) player.index -= 1;
  else if (i === player.index) {
    if (!player.queue.length) { player.index = -1; stop(); player.kind = 'none'; }
    else if (player.playing) playIndex(Math.min(i, player.queue.length - 1));
    else player.index = Math.min(i, player.queue.length - 1);
  }
  clearSpare();
  saveQueueSoon();
  renderQueue();
  renderPlayer();
}

function moveInQueue(from, to) {
  if (from === to || from < 0 || to < 0 || from >= player.queue.length || to >= player.queue.length) return;
  const cur = player.queue[player.index];
  const [item] = player.queue.splice(from, 1);
  player.queue.splice(to, 0, item);
  player.index = cur ? player.queue.indexOf(cur) : -1;
  clearSpare();
  saveQueueSoon();
  renderQueue();
}

function clearQueue() {
  const cur = currentTrack();
  if (cur && player.playing) {
    player.queue = [cur];
    player.original = null;
    player.index = 0;
  } else {
    if (player.kind === 'track') stop();
    player.queue = [];
    player.original = null;
    player.index = -1;
    if (player.kind === 'track') player.kind = 'none';
  }
  clearSpare();
  saveQueueSoon();
  renderQueue();
  renderPlayer();
}

function saveQueueSoon() {
  window.clearTimeout(queueSaveTimer);
  queueSaveTimer = window.setTimeout(() => {
    save(STORE.queue, {
      ids: player.queue.slice(0, 1000).map((tr) => tr.id),
      index: player.index,
      position: player.kind === 'track' && audio && audio.dataset.trackId && audio.dataset.trackId === currentTrack()?.id
        ? Math.floor(audio.currentTime || 0) : Math.floor(player.resumeAt || 0),
    });
  }, 400);
}

async function restoreQueue() {
  const saved = load(STORE.queue, null);
  if (!saved?.ids?.length || player.queue.length) return;
  try {
    const tracks = await fetchTracks(saved.ids);
    if (!tracks.length || player.queue.length) return;
    player.queue = tracks;
    player.index = Math.min(Math.max(0, saved.index || 0), tracks.length - 1);
    player.resumeAt = Number(saved.position) || 0;
    if (player.kind === 'none') player.kind = 'track';
    renderPlayer();
    renderQueue();
  } catch (_) { /* the library may be gone: start empty */ }
}

/* ── Radio playback ─────────────────────────────────────────── */

function playStation(station, { announce = true } = {}) {
  if (!station?.streamUrl) return;
  ensureAudio();
  if (player.kind === 'track' && audio) saveQueueSoon();
  clearSpare();
  player.kind = 'station';
  player.station = station;
  player.icy = null;
  player.icyArt = null;
  player.resumeAt = 0;
  save(STORE.station, station);
  if (station.countrycode) familyEvent('radio_country', station.countrycode);
  audio.setAttribute('src', station.streamUrl);
  audio.dataset.trackId = '';
  renderPlayer();
  markCurrent();
  scheduleReport();
  void send('/api/music/radio/played', stationInfo(station)).catch(() => {});
  void startAudio(audio).then(() => {
    if (announce && player.playing) {
      notify({
        app: m('title', null, 'Music'),
        title: m('notify.nowPlaying', null, 'Now playing'),
        body: station.name,
        icon: 'ui/broadcast',
        plugin: MUSIC_PLUGIN,
        urgency: 'low',
      });
    }
  });
}

function startIcy() {
  stopIcy();
  void pollIcy();
  icyTimer = window.setInterval(() => void pollIcy(), ICY_POLL_MS);
}

function stopIcy() {
  if (icyTimer) window.clearInterval(icyTimer);
  icyTimer = null;
}

async function pollIcy() {
  const station = player.station;
  if (document.hidden || !player.playing || !station?.streamUrl) return;
  try {
    const data = await get(`/api/music/radio/nowplaying?url=${encodeURIComponent(station.streamUrl)}`);
    const raw = data?.title?.trim();
    if (!raw || raw === player.icy?.raw || player.station !== station) return;
    player.icy = { raw, title: raw, artist: null };
    player.icyArt = null;
    renderPlayer();
    scheduleReport();
    const key = raw.toLowerCase();
    let hit = icyArtCache.get(key);
    if (!hit) {
      const art = await get(`/api/music/radio/artwork?title=${encodeURIComponent(raw)}`);
      hit = { artist: art?.artist || null, title: art?.title || raw, artwork: art?.artwork || null };
      icyArtCache.set(key, hit);
    }
    if (player.icy?.raw !== raw) return;
    player.icy = { raw, title: hit.title, artist: hit.artist };
    player.icyArt = hit.artwork;
    renderPlayer();
    scheduleReport();
  } catch (_) { /* the next poll tries again */ }
}

/* ── Favourites ─────────────────────────────────────────────── */

async function setTrackFavorite(tracks, on) {
  const ids = tracks.map((tr) => tr.id);
  try {
    await send('/api/music/favorites', { track_ids: ids, on });
    for (const tr of [...tracks, ...player.queue]) if (ids.includes(tr.id)) tr.favorite = on;
    renderPlayer();
    if (ui.section === 'library' && ui.libView === 'favorites' && !ui.detail) void renderContent();
    else markFavorites(ids, on);
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function setStationFavorite(station, on) {
  try {
    await send('/api/music/radio/favorite', { station: stationInfo(station), on });
    station.favorite = on;
    if (player.station?.stationuuid === station.stationuuid) player.station.favorite = on;
    save(STORE.station, player.station);
    renderPlayer();
    ui.radioMine = null;
    contentEl?.querySelectorAll('.music-cell').forEach((cell) => {
      if (cell.dataset.stationuuid === station.stationuuid) cell.classList.toggle('is-favorite', on);
    });
    // The favourites chip and strip follow; the favourites grid reloads.
    delete ui.browse.radio;
    if (ui.section === 'radio' && !ui.detail) {
      if (ui.radio.filter === 'favorites' || (ui.radio.filter === 'popular' && !ui.radio.tag && !ui.query)) void renderContent({ fresh: true });
      else { await loadMine(); renderFilters(); }
    }
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

/* ── Now-playing report (assistant, desktop, OS) ────────────── */

function nowPlayingState() {
  const tr = currentTrack();
  const st = player.kind === 'station' ? player.station : null;
  return {
    kind: tr ? 'track' : st ? 'station' : 'none',
    playing: player.playing,
    track_id: tr?.id || null,
    title: tr ? tr.title : st ? (player.icy?.title || null) : null,
    artist: tr ? tr.artist : st ? (player.icy?.artist || null) : null,
    album: tr ? tr.album : null,
    station: st?.name || null,
    stationuuid: st?.stationuuid || null,
    cover_url: tr ? tr.cover_url || null : (player.icyArt || st?.favicon || null),
    position_s: tr && audio ? Math.floor(audio.currentTime || player.resumeAt || 0) : null,
    duration_s: tr ? Math.round((audio?.duration || tr.duration_ms / 1000) || 0) : null,
    volume: Math.round(player.volume * 100),
    muted: player.muted,
    shuffle: player.shuffle,
    repeat: player.repeat,
    queue_length: player.queue.length,
    queue_index: player.index,
  };
}

function scheduleReport() {
  if (reportPending) return;
  reportPending = window.setTimeout(() => {
    reportPending = 0;
    const state = nowPlayingState();
    window.dispatchEvent(new CustomEvent('music:nowplaying', { detail: state }));
    void send('/api/music/state', state).catch(() => {});
    updateMediaSession(state);
    publishPlayer();
  }, 600);
}

/* ── Desktop widget (widget.js) ─────────────────────────────── */

let publishTimer = 0;

/** What the Now playing widget draws: the report plus whether this window
 *  is open (`live`), the favourite, the next tracks and when it was taken. */
function playerSnapshot() {
  const tr = currentTrack();
  const st = player.kind === 'station' ? player.station : null;
  const state = nowPlayingState();
  return {
    ...state,
    // Open, or playing for the widget with the window closed: either way the
    // widget's buttons go to this player.
    live: !!tileEl || playingHeadless(),
    favorite: tr ? !!tr.favorite : st ? !!st.favorite : false,
    position_s: tr && audio && audio.dataset.trackId === tr.id ? (audio.currentTime || 0) : (tr ? player.resumeAt || 0 : null),
    duration_s: tr ? trackDuration() : null,
    upcoming: tr ? player.queue.slice(player.index + 1, player.index + 4).map((x) => ({
      id: x.id, title: x.title, artist: x.artist || '', cover_url: x.cover_url || null,
    })) : [],
    at: Date.now(),
  };
}

/** Tell the widget (`music:player`, latest on `window.__musicPlayer`), at
 *  most once per tick however many renders asked. */
function publishPlayer() {
  if (publishTimer) return;
  publishTimer = window.setTimeout(() => {
    publishTimer = 0;
    const snap = playerSnapshot();
    window.__musicPlayer = snap;
    window.dispatchEvent(new CustomEvent('music:player', { detail: snap }));
  }, 50);
}

/** True while this module plays without its window (the widget started it). */
function playingHeadless() {
  return !tileEl && !!audio?.getAttribute('src');
}

/**
 * The widget's buttons with the window closed: the same player, only without
 * the window. The first press brings back what played last (`kind` and
 * `track` from the widget's snapshot: the station, or the saved queue at the
 * track it shows); opening Music afterwards finds it playing. Closing the
 * window still stops the sound, as before.
 */
async function widgetControl(command, { kind = '', track = '' } = {}) {
  if (!tileEl && !audio?.getAttribute('src')) {
    if (kind === 'station') {
      const station = load(STORE.station, null);
      if (station?.streamUrl && player.kind !== 'station') {
        player.kind = 'station';
        player.station = stationFrom(station);
      }
    } else if (!player.queue.length) {
      restoring = restoreQueue();
      await restoring.catch(() => {});
      if (!player.queue.length && track) {
        const tracks = await fetchTracks([track]).catch(() => []);
        if (tracks.length) { player.queue = tracks; player.index = 0; player.kind = 'track'; }
      }
    }
    if (kind !== 'station' && player.queue.length) {
      player.kind = 'track';
      player.station = null;
      const at = track ? player.queue.findIndex((tr) => tr.id === track) : -1;
      if (at >= 0 && at !== player.index) { player.index = at; player.resumeAt = 0; }
    }
  }
  if (command === 'favorite') { onWidgetCommand({ detail: { command }, force: true }); return; }
  if (['toggle', 'next', 'previous'].includes(command)) control(command);
}

/** The widget's buttons (`music:command` with `{ command }`). */
function onWidgetCommand(e) {
  if (!tileEl && !playingHeadless() && !e?.force) return;
  const command = e?.detail?.command;
  if (command === 'favorite') {
    const tr = currentTrack();
    if (tr) void setTrackFavorite([tr], !tr.favorite);
    else if (player.kind === 'station' && player.station) void setStationFavorite(player.station, !player.station.favorite);
    return;
  }
  if (['toggle', 'next', 'previous'].includes(command)) control(command);
}

function updateMediaSession(state) {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : null;
  if (!ms) return;
  try {
    if (state.kind === 'none') {
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }
    const art = state.cover_url ? [{ src: state.cover_url, sizes: '512x512' }] : [];
    if (typeof MediaMetadata !== 'undefined') {
      ms.metadata = new MediaMetadata({
        title: state.title || state.station || m('title', null, 'Music'),
        artist: state.artist || (state.kind === 'station' ? state.station || '' : ''),
        album: state.album || '',
        artwork: art,
      });
    }
    ms.playbackState = state.playing ? 'playing' : 'paused';
    if (state.kind === 'track' && state.duration_s && ms.setPositionState) {
      ms.setPositionState({
        duration: state.duration_s,
        position: Math.min(state.position_s || 0, state.duration_s),
        playbackRate: 1,
      });
    }
  } catch (_) { /* partial mediaSession support */ }
}

function wireMediaSession() {
  const ms = typeof navigator !== 'undefined' ? navigator.mediaSession : null;
  if (!ms?.setActionHandler) return;
  const handlers = {
    play: () => resume(),
    pause: () => pause(),
    stop: () => stop(),
    previoustrack: () => previous(),
    nexttrack: () => next(true),
    seekto: (d) => { if (typeof d?.seekTime === 'number') seekTo(d.seekTime); },
    seekbackward: (d) => seekTo((audio?.currentTime || 0) - (d?.seekOffset || 10)),
    seekforward: (d) => seekTo((audio?.currentTime || 0) + (d?.seekOffset || 10)),
  };
  for (const [name, fn] of Object.entries(handlers)) {
    try { ms.setActionHandler(name, fn); } catch (_) { /* action not supported */ }
  }
}

/* ── Window state ───────────────────────────────────────────── */

/** Discover's last source, view and filters (older saves had genre and mood views). */
function loadDiscover() {
  const d = load(STORE.discover, null) || {};
  const source = DISCOVER_SOURCES.some((x) => x.id === d.source) ? d.source : 'audius';
  const views = DISCOVER_VIEWS[source];
  const legacy = d.view === 'genres' || d.view === 'moods';
  return {
    source,
    view: views.some((v) => v.id === d.view) ? d.view : views[0].id,
    genre: GENRES.includes(d.genre) && (!legacy || d.view === 'genres') ? d.genre : null,
    mood: MOODS.includes(d.mood) && (!legacy || d.view === 'moods') ? d.mood : null,
  };
}

/** Radio's filter: popular (optionally one genre), favourites or recent, and the country. */
function loadRadio() {
  const r = load(STORE.radio, null) || {};
  return {
    filter: ['popular', 'favorites', 'recent'].includes(r.filter) ? r.filter : 'popular',
    tag: RADIO_TAGS.includes(r.tag) ? r.tag : null,
    // null follows the desktop locale; '' is worldwide.
    country: typeof r.country === 'string' && /^([A-Z]{2})?$/.test(r.country) ? r.country : null,
  };
}

const ui = {
  // The window always opens on the home (the showcase); the saved section is
  // where "Your music" and the other chips lead.
  section: 'home',
  discover: loadDiscover(),
  sources: null,           // the Discover sources this user can use (Jamendo needs a key)
  libView: LIB_VIEWS.some((v) => v.id === load(STORE.libView, '')) ? load(STORE.libView, 'albums') : 'albums',
  radio: loadRadio(),
  radioMine: null,         // { favorites, recent } stations, for the chips and the strip
  browse: {},              // per section: the last grid, kept to come back to
  detail: null,            // { kind: 'album'|'artist'|'genre'|'playlist'|'folder'|'settings', ... }
  trail: [],               // details to go back to
  query: '',
  renderToken: 0,
  summary: null,
  scan: null,
  playlists: [],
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
let feed = null;           // the grid that loads more on scroll
let shownBrowse = null;    // the kept grid now on screen
let sectionSwitch = null;
let search = null;
let rescanBtn = null;
let settingsBtn = null;
let discoverSettingsBtn = null;
let queueEl = null;
let queueListEl = null;
let scanTimer = null;
let searchTimer = 0;
let titleFrame = 0;

const P = {};              // player bar parts
let lastTitle = null;
let glowSrc = undefined;
let seeking = false;

/* ── Player bar ─────────────────────────────────────────────── */

function buildPlayer() {
  const bar = document.createElement('div');
  bar.className = 'music-player';

  P.art = document.createElement('div');
  P.art.className = 'music-player-art is-empty';
  P.art.addEventListener('click', () => {
    if (isMiniPlayer()) { setPlayerOpen(true); return; }
    const tr = currentTrack();
    if (tr?.source) openDetail({ kind: 'dtrack', track: tr });
    else if (tr?.album) openDetail({ kind: 'album', name: tr.album, artist: tr.album_artist || tr.artist || '' });
  });

  const text = document.createElement('div');
  text.className = 'music-player-text';
  P.title = document.createElement('div');
  P.title.className = 'music-player-title';
  P.sub = document.createElement('div');
  P.sub.className = 'music-player-sub';
  text.append(P.title, P.sub);
  // In the compact player (narrow window, phone) the text opens the full controls.
  text.addEventListener('click', () => {
    if (P.bar?.classList.contains('is-open')) setPlayerOpen(false);
    else if (isMiniPlayer()) setPlayerOpen(true);
  });

  P.fav = toolButton('ui/star', m('action.favorite', null, 'Favourite'), () => {
    const tr = currentTrack();
    if (tr) void setTrackFavorite([tr], !tr.favorite);
    else if (player.kind === 'station' && player.station) void setStationFavorite(player.station, !player.station.favorite);
  });
  P.fav.classList.add('music-fav');

  const now = document.createElement('div');
  now.className = 'music-player-now';
  P.miniPlay = toolButton('ui/play', m('action.play', null, 'Play'), () => togglePlay());
  P.miniPlay.classList.add('music-mini-play');
  P.miniNext = toolButton('ui/skip-next', m('action.next', null, 'Next'), () => next(true));
  P.miniNext.classList.add('music-mini-next');
  const mini = document.createElement('div');
  mini.className = 'music-player-mini';
  mini.append(P.miniPlay, P.miniNext);
  now.append(P.art, text, P.fav, mini);

  P.shuffle = toolButton('ui/shuffle', m('action.shuffle', null, 'Shuffle'), () => setShuffle(!player.shuffle));
  P.prev = toolButton('ui/skip-previous', m('action.previous', null, 'Previous'), () => previous());
  P.play = iconButton({ icon: 'ui/play', label: m('action.play', null, 'Play'), variant: 'primary', className: 'music-play', onClick: () => togglePlay() });
  P.next = toolButton('ui/skip-next', m('action.next', null, 'Next'), () => next(true));
  P.repeat = toolButton('ui/loop', m('action.repeat', null, 'Repeat'), () => cycleRepeat());
  P.stop = toolButton('ui/stop', m('action.stop', null, 'Stop'), () => stop());
  const transport = document.createElement('div');
  transport.className = 'music-transport';
  transport.append(P.shuffle, P.prev, P.play, P.next, P.repeat, P.stop);

  P.pos = document.createElement('span');
  P.pos.className = 'music-time';
  P.dur = document.createElement('span');
  P.dur.className = 'music-time';
  P.seek = slider({ min: 0, max: 1000, step: 1, value: 0 });
  P.seek.classList.add('music-seek');
  P.seek.setAttribute('aria-label', m('action.seek', null, 'Position'));
  P.seek.addEventListener('input', () => {
    seeking = true;
    const dur = trackDuration();
    P.pos.textContent = clock((Number(P.seek.value) / 1000) * dur);
  });
  P.seek.addEventListener('change', () => {
    seeking = false;
    seekTo((Number(P.seek.value) / 1000) * trackDuration());
  });
  P.live = document.createElement('span');
  P.live.className = 'music-live';
  P.live.textContent = m('status.live', null, 'Live');
  const progress = document.createElement('div');
  progress.className = 'music-progress';
  progress.append(P.pos, P.seek, P.dur, P.live);

  const centre = document.createElement('div');
  centre.className = 'music-player-centre';
  centre.append(transport, progress);

  P.mute = toolButton('hud/volume-2', m('action.mute', null, 'Mute'), () => setMuted(!player.muted));
  P.volume = slider({ min: 0, max: 100, step: 1, value: Math.round(player.volume * 100), onInput: (v) => setVolume(v / 100) });
  P.volume.classList.add('music-volume');
  P.volume.setAttribute('aria-label', m('action.volume', null, 'Volume'));
  P.queue = toolButton('ui/list-ordered', m('action.queue', null, 'Queue'), () => toggleQueue());
  const side = document.createElement('div');
  side.className = 'music-player-side';
  P.collapse = toolButton('ui/chevron-down', m('player.collapse', null, 'Hide the controls'), () => setPlayerOpen(false));
  P.collapse.classList.add('music-collapse');
  side.append(P.mute, P.volume, P.queue, P.collapse);

  P.line = document.createElement('div');
  P.line.className = 'music-mini-line';
  P.lineFill = document.createElement('span');
  P.line.appendChild(P.lineFill);

  P.bar = bar;
  bar.append(now, centre, side, P.line);
  return bar;
}

/* The compact player shows only its mini row; CSS decides when (narrow window). */
function isMiniPlayer() {
  if (!P.miniPlay || P.bar?.classList.contains('is-open')) return false;
  return getComputedStyle(P.miniPlay.parentNode).display !== 'none';
}

function setPlayerOpen(on) {
  P.bar?.classList.toggle('is-open', !!on);
}

function trackDuration() {
  const tr = currentTrack();
  const d = audio?.duration;
  return Number.isFinite(d) && d > 0 ? d : (tr?.duration_ms || 0) / 1000;
}

function renderProgress() {
  if (!P.seek) return;
  const isTrack = player.kind === 'track' && !!currentTrack();
  const dur = trackDuration();
  const pos = audio && audio.dataset.trackId === currentTrack()?.id ? (audio.currentTime || 0) : player.resumeAt;
  if (!seeking) {
    P.seek.value = String(dur > 0 ? Math.round((pos / dur) * 1000) : 0);
    P.pos.textContent = isTrack ? clock(pos) : '';
  }
  P.dur.textContent = isTrack ? clock(dur) : '';
  if (P.lineFill) P.lineFill.style.width = `${isTrack && dur > 0 ? Math.min(100, (pos / dur) * 100) : 0}%`;
  P.seek.disabled = !isTrack;
}

function renderVolume() {
  if (!P.mute) return;
  const v = player.muted ? 0 : player.volume;
  const name = player.muted ? 'hud/volume-muted' : v === 0 ? 'hud/volume-0' : v < 0.34 ? 'hud/volume-1' : v < 0.67 ? 'hud/volume-2' : 'hud/volume-3';
  setButtonIcon(P.mute, name);
  const label = player.muted ? m('action.unmute', null, 'Unmute') : m('action.mute', null, 'Mute');
  P.mute.title = label;
  P.mute.setAttribute('aria-label', label);
  P.volume.value = String(Math.round(player.volume * 100));
}

function setButtonIcon(btn, name) {
  const current = btn.querySelector('.ui-icon');
  if (current?.dataset?.iconName === name) return;
  btn.querySelectorAll('.ui-icon').forEach((el) => el.remove());
  btn.insertBefore?.(icon(name, { size: 16 }), btn.firstChild) ?? btn.appendChild(icon(name, { size: 16 }));
}

function playerTitle() {
  const tr = currentTrack();
  if (tr) return tr.title;
  if (player.kind === 'station' && player.station) return player.icy?.title || player.station.name;
  return m('status.idle', null, 'Nothing playing');
}

function playerSub() {
  const tr = currentTrack();
  if (tr) return trackSub(tr);
  const st = player.kind === 'station' ? player.station : null;
  if (!st) return '';
  if (player.icy?.artist) return [player.icy.artist, st.name].filter(Boolean).join(' · ');
  if (player.icy?.title) return st.name;
  const tag = (st.tags || '').split(',').map((x) => x.trim()).filter(Boolean)[0];
  const rate = st.bitrate ? m('status.kbps', { n: st.bitrate }, `${st.bitrate} kbps`) : '';
  return [tag, st.country, rate].filter(Boolean).join(' · ');
}

function playerArt() {
  const tr = currentTrack();
  if (tr) return tr.cover_url || null;
  if (player.kind === 'station' && player.station) return player.icyArt || player.station.favicon || null;
  return null;
}

function renderPlayer() {
  if (!tileEl || !P.title) return;
  const tr = currentTrack();
  const isStation = player.kind === 'station' && !!player.station;
  const active = !!tr || isStation;
  tileEl.classList.toggle('music-tile--active', active);
  tileEl.classList.toggle('music-tile--live', isStation && player.playing);
  tileEl.classList.toggle('music-tile--station', isStation);
  tileEl.classList.toggle('music-tile--idle', !active && !player.queue.length);

  const title = playerTitle();
  if (title !== lastTitle) {
    if (lastTitle !== null && active) decodeText(P.title, title);
    else P.title.textContent = title;
    lastTitle = title;
  }
  P.title.title = title;
  cancelAnimationFrame(titleFrame);
  const node = P.title;
  titleFrame = requestAnimationFrame(() => {
    titleFrame = 0;
    if (!node.isConnected) return;
    node.textContent = title;
    const over = node.scrollWidth - node.clientWidth;
    // The marquee is an infinite animation under a mask: it only runs while
    // something plays, a paused player keeps the truncated title still.
    node.classList.toggle('is-scrolling', over > 8 && !!player.playing);
    if (over > 8) node.style.setProperty('--scroll-dist', `${-(over + 28)}px`);
  });
  P.sub.textContent = playerSub();

  const art = playerArt();
  P.art.textContent = '';
  P.art.classList.toggle('is-empty', !art);
  if (art) {
    const img = document.createElement('img');
    img.src = art;
    img.alt = '';
    img.onerror = () => { P.art.classList.add('is-empty'); img.remove(); };
    P.art.appendChild(img);
  } else {
    P.art.appendChild(icon(isStation ? 'ui/broadcast' : 'ui/music', { size: 18 }));
  }
  if (art !== glowSrc) {
    glowSrc = art;
    void setTileGlowFromUrl(tileEl, art, { size: 320, blur: 7 });
  }

  setButtonIcon(P.play, player.playing ? 'ui/pause' : 'ui/play');
  const playLabel = player.playing ? m('action.pause', null, 'Pause') : m('action.play', null, 'Play');
  P.play.title = playLabel;
  P.play.setAttribute('aria-label', playLabel);
  P.play.disabled = !active && !player.queue.length;
  setButtonIcon(P.miniPlay, player.playing ? 'ui/pause' : 'ui/play');
  P.miniPlay.title = playLabel;
  P.miniPlay.setAttribute('aria-label', playLabel);
  P.miniPlay.disabled = P.play.disabled;
  P.miniNext.disabled = !tr;

  const fav = tr ? !!tr.favorite : isStation ? !!player.station.favorite : false;
  P.fav.disabled = !active;
  P.fav.classList.toggle('is-on', fav);
  P.fav.setAttribute('aria-pressed', String(fav));
  const favLabel = fav ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite');
  P.fav.title = favLabel;
  P.fav.setAttribute('aria-label', favLabel);

  P.prev.disabled = !tr;
  P.next.disabled = !tr;
  P.shuffle.disabled = isStation;
  P.repeat.disabled = isStation;
  P.stop.disabled = !active;
  P.shuffle.classList.toggle('is-on', player.shuffle);
  P.shuffle.setAttribute('aria-pressed', String(player.shuffle));
  P.repeat.classList.toggle('is-on', player.repeat !== 'off');
  setButtonIcon(P.repeat, player.repeat === 'one' ? 'ui/repeat-one' : 'ui/loop');
  const repeatLabel = {
    off: m('action.repeat', null, 'Repeat'),
    all: m('action.repeatAll', null, 'Repeat all'),
    one: m('action.repeatOne', null, 'Repeat this track'),
  }[player.repeat];
  P.repeat.title = repeatLabel;
  P.repeat.setAttribute('aria-label', repeatLabel);
  P.queue.classList.toggle('is-on', !!queueEl && !queueEl.hidden);
  renderProgress();
  renderVolume();
  publishPlayer();
}

/* ── Queue panel ────────────────────────────────────────────── */

function buildQueue() {
  queueEl = document.createElement('aside');
  queueEl.className = 'music-queue';
  queueEl.hidden = true;
  const head = document.createElement('div');
  head.className = 'music-queue-head';
  const title = document.createElement('div');
  title.className = 'music-queue-title';
  title.textContent = m('queue.title', null, 'Queue');
  head.append(
    title,
    toolButton('ui/trash', m('queue.clear', null, 'Clear the queue'), () => clearQueue()),
    toolButton('ui/close', m('action.close', null, 'Close'), () => toggleQueue(false)),
  );
  queueListEl = document.createElement('div');
  queueListEl.className = 'music-queue-list';
  queueEl.append(head, queueListEl);
  return queueEl;
}

function toggleQueue(on) {
  if (!queueEl) return;
  queueEl.hidden = on === undefined ? !queueEl.hidden : !on;
  if (!queueEl.hidden) renderQueue();
  renderPlayer();
}

let dragFrom = -1;

function renderQueue() {
  if (!queueListEl || queueEl.hidden) return;
  queueListEl.textContent = '';
  if (!player.queue.length) {
    queueListEl.appendChild(emptyState({ icon: 'ui/list-ordered', title: m('queue.empty', null, 'The queue is empty') }));
    return;
  }
  player.queue.forEach((tr, i) => {
    const row = document.createElement('div');
    row.className = 'music-queue-row';
    row.classList.toggle('is-current', i === player.index && player.kind === 'track');
    row.draggable = true;
    row.dataset.index = String(i);
    const grip = icon('ui/grip', { size: 14 });
    grip.classList.add('music-grip');
    const main = document.createElement('div');
    main.className = 'music-row-main';
    const name = document.createElement('div');
    name.className = 'music-row-title';
    name.textContent = tr.title;
    const sub = document.createElement('div');
    sub.className = 'music-row-sub';
    sub.textContent = tr.artist || unknownArtist();
    main.append(name, sub);
    const remove = toolButton('ui/close', m('queue.remove', null, 'Remove from the queue'), (e) => {
      e?.stopPropagation?.();
      removeFromQueue(i);
    });
    row.append(grip, main, remove);
    row.addEventListener('click', () => playIndex(i));
    row.addEventListener('dragstart', (e) => { dragFrom = i; e.dataTransfer?.setData?.('text/plain', String(i)); });
    row.addEventListener('dragover', (e) => { e.preventDefault(); row.classList.add('is-drop'); });
    row.addEventListener('dragleave', () => row.classList.remove('is-drop'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('is-drop');
      if (dragFrom >= 0) moveInQueue(dragFrom, i);
      dragFrom = -1;
    });
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu([
        { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => playIndex(i) },
        { type: 'item', label: m('queue.moveUp', null, 'Move up'), icon: 'ui/arrow-up', disabled: i === 0, onClick: () => moveInQueue(i, i - 1) },
        { type: 'item', label: m('queue.moveDown', null, 'Move down'), icon: 'ui/chevron-down', disabled: i === player.queue.length - 1, onClick: () => moveInQueue(i, i + 1) },
        { type: 'separator' },
        { type: 'item', label: m('queue.remove', null, 'Remove from the queue'), icon: 'ui/close', onClick: () => removeFromQueue(i) },
      ], e.clientX, e.clientY);
    });
    queueListEl.appendChild(row);
  });
}

/* ── Content: shared pieces ─────────────────────────────────── */

function setHead(title, sub = '', actions = []) {
  headTitleEl.textContent = title;
  headSubEl.textContent = sub;
  headSubEl.hidden = !sub;
  headActionsEl.textContent = '';
  headActionsEl.append(...actions.filter(Boolean));
  syncBack();
}

function statusBox(node) {
  const wrap = document.createElement('div');
  wrap.className = 'music-status';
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

function grid(items, cell) {
  const el = document.createElement('div');
  el.className = 'music-grid';
  const cells = items.map(cell);
  el.append(...cells);
  void listReveal(cells);
  return el;
}

function coverCell({ title, subtitle, src, position, duration, onClick, onMenu, current = false }) {
  const cell = mediaCard({ title, subtitle, src, position, duration, className: 'music-cell', prefix: 'music-cell', onClick });
  cell.classList.toggle('is-current', current);
  if (onMenu) cell.addEventListener('contextmenu', (e) => { e.preventDefault(); onMenu(e); });
  return cell;
}

function playButtons(getTracks) {
  const play = toolButton('ui/play', m('action.playAll', null, 'Play all'), async () => {
    const tracks = await getTracks();
    if (tracks.length) playTracks(tracks, { shuffle: false });
  });
  const mix = toolButton('ui/shuffle', m('action.shuffleAll', null, 'Shuffle all'), async () => {
    const tracks = await getTracks();
    if (tracks.length) playTracks(tracks, { shuffle: true });
  });
  return [play, mix];
}

/** A track list. `opts.playlist` adds reordering and removal. */
function trackList(tracks, opts = {}) {
  const el = document.createElement('div');
  el.className = 'music-tracks';
  el.setAttribute('role', 'list');
  tracks.forEach((tr, i) => {
    const row = document.createElement('div');
    row.className = 'music-track';
    row.setAttribute('role', 'listitem');
    row.tabIndex = 0;
    row.dataset.trackId = tr.id;
    row.classList.toggle('is-current', currentTrack()?.id === tr.id);
    const num = document.createElement('span');
    num.className = 'music-track-num';
    num.textContent = opts.albumOrder && tr.track_no ? String(tr.track_no) : String(i + 1);
    const main = document.createElement('div');
    main.className = 'music-row-main';
    const name = document.createElement('div');
    name.className = 'music-row-title';
    name.textContent = tr.title;
    const sub = document.createElement('div');
    sub.className = 'music-row-sub';
    sub.textContent = opts.albumOrder ? (tr.artist || unknownArtist()) : trackSub(tr);
    main.append(name, sub);
    const dur = document.createElement('span');
    dur.className = 'music-track-dur';
    dur.textContent = tr.duration_ms ? clock(tr.duration_ms / 1000) : '';
    const fav = toolButton('ui/star', tr.favorite ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite'), (e) => {
      e?.stopPropagation?.();
      void setTrackFavorite([tr], !tr.favorite);
    });
    fav.classList.add('music-fav');
    fav.classList.toggle('is-on', !!tr.favorite);
    const more = toolButton('ui/more', m('action.more', null, 'More'), (e) => {
      e?.stopPropagation?.();
      const r = more.getBoundingClientRect();
      trackMenu(tr, tracks, i, opts, r.left, r.bottom);
    });
    row.append(num, main, dur, fav, more);
    const play = () => playTracks(tracks, { start: i, shuffle: false });
    row.addEventListener('click', play);
    row.addEventListener('keydown', (e) => {
      if (e.target !== row) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); }
    });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); trackMenu(tr, tracks, i, opts, e.clientX, e.clientY); });
    el.appendChild(row);
  });
  return el;
}

function markCurrent() {
  if (!contentEl) return;
  const id = currentTrack()?.id;
  const did = currentTrack()?.discover_id;
  contentEl.querySelectorAll('.music-track').forEach((row) => row.classList.toggle(
    'is-current',
    row.dataset.discoverId !== undefined ? !!did && row.dataset.discoverId === did : !!id && row.dataset.trackId === id,
  ));
  const uuid = player.kind === 'station' ? player.station?.stationuuid : null;
  contentEl.querySelectorAll('.music-cell').forEach((cell) => {
    if (cell.dataset.stationuuid !== undefined) cell.classList.toggle('is-current', !!uuid && cell.dataset.stationuuid === uuid);
    else if (cell.dataset.discoverId !== undefined) cell.classList.toggle('is-current', !!did && cell.dataset.discoverId === did);
  });
}

function markFavorites(ids, on) {
  if (!contentEl) return;
  contentEl.querySelectorAll('.music-track').forEach((row) => {
    if (!ids.includes(row.dataset.trackId)) return;
    row.querySelector('.music-fav')?.classList.toggle('is-on', on);
  });
}

/** `tracks` is a list or an async getter (Discover results are stored as
 *  rows only when they are used). */
async function playlistMenuItems(tracks) {
  let lists = ui.playlists;
  try { lists = (await get('/api/music/playlists'))?.playlists || []; ui.playlists = lists; } catch (_) { /* keep the last list */ }
  const items = lists.map((p) => ({
    type: 'item', label: p.name, icon: 'ui/list-ordered',
    onClick: () => void addToPlaylist(p, tracks),
  }));
  if (items.length) items.push({ type: 'separator' });
  items.push({ type: 'item', label: m('playlist.new', null, 'New playlist'), icon: 'ui/plus', onClick: () => void createPlaylist(tracks) });
  return items;
}

async function addToPlaylist(p, tracks) {
  try {
    if (typeof tracks === 'function') tracks = await tracks();
    await send(`/api/music/playlists/${encodeURIComponent(p.id)}/tracks`, { track_ids: tracks.map((tr) => tr.id) });
    toast(m('toast.addedTo', { name: p.name }, `Added to ${p.name}`));
    if (ui.detail?.kind === 'playlist' && ui.detail.id === p.id) void renderContent();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function createPlaylist(tracks = []) {
  const name = (await promptDialog(m('playlist.namePrompt', null, 'Playlist name'), ''))?.trim();
  if (!name) return null;
  try {
    if (typeof tracks === 'function') tracks = await tracks();
    const res = await send('/api/music/playlists', { name, track_ids: tracks.map((tr) => tr.id) });
    toast(m('toast.playlistCreated', { name }, `Playlist ${name} created`));
    if (ui.section === 'library' && ui.libView === 'playlists') void renderContent();
    return res?.id || null;
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
    return null;
  }
}

async function trackMenu(tr, tracks, i, opts, x, y) {
  const entries = [
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => playTracks(tracks, { start: i, shuffle: false }) },
    { type: 'item', label: m('action.playNext', null, 'Play next'), icon: 'ui/forward', onClick: () => enqueue([tr], 'next') },
    { type: 'item', label: m('action.addToQueue', null, 'Add to queue'), icon: 'ui/list-ordered', onClick: () => enqueue([tr], 'end') },
    { type: 'submenu', label: m('action.addToPlaylist', null, 'Add to playlist'), icon: 'ui/plus', items: await playlistMenuItems([tr]) },
    {
      type: 'item',
      label: tr.favorite ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite'),
      icon: 'ui/star',
      onClick: () => void setTrackFavorite([tr], !tr.favorite),
    },
    { type: 'separator' },
  ];
  if (tr.source) {
    // A streamed track: no album or artist page in the library, no lookup.
    entries.push(...streamEntries(dItem(tr)));
  } else {
    if (tr.album) entries.push({ type: 'item', label: m('action.goToAlbum', null, 'Go to album'), icon: 'ui/grid', onClick: () => openDetail({ kind: 'album', name: tr.album, artist: tr.album_artist || tr.artist || '' }) });
    if (tr.artist) entries.push({ type: 'item', label: m('action.goToArtist', null, 'Go to artist'), icon: 'ui/user', onClick: () => openDetail({ kind: 'artist', name: tr.album_artist || tr.artist }) });
    entries.push({ type: 'item', label: m('action.lookup', null, 'Look up online'), icon: 'ui/search', onClick: () => void lookup({ track_ids: [tr.id] }) });
  }
  if (tr.found && !tr.source) {
    entries.push({ type: 'item', label: m('action.saveTags', null, 'Save found tags to the file'), icon: 'ui/check', onClick: () => void saveFoundTags(tr) });
  }
  if (opts.playlist) {
    entries.push(
      { type: 'separator' },
      { type: 'item', label: m('queue.moveUp', null, 'Move up'), icon: 'ui/arrow-up', disabled: i === 0, onClick: () => void movePlaylistItem(opts.playlist, tracks, i, i - 1) },
      { type: 'item', label: m('queue.moveDown', null, 'Move down'), icon: 'ui/chevron-down', disabled: i === tracks.length - 1, onClick: () => void movePlaylistItem(opts.playlist, tracks, i, i + 1) },
      { type: 'item', label: m('playlist.removeTrack', null, 'Remove from playlist'), icon: 'ui/close', onClick: () => void removePlaylistItem(opts.playlist, i) },
    );
  }
  openContextMenu(entries, x, y);
}

async function lookup(body) {
  toast(m('toast.lookingUp', null, 'Looking it up on MusicBrainz'));
  try {
    const res = await send('/api/music/lookup', body);
    const rep = res?.report || {};
    if (rep.busy) toast(m('toast.lookupBusy', null, 'A lookup is already running'));
    else if (rep.found) toast(m('toast.found', { n: rep.found }, `Details found: ${rep.found}`));
    else toast(m('toast.notFound', null, 'Nothing found'));
    void renderContent();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function saveFoundTags(tr) {
  const ok = await confirmDialog(m('tags.confirm', { title: tr.title }, `Write the found tags into the file of ${tr.title}?`));
  if (!ok) return;
  try {
    await send('/api/music/tags', { track_id: tr.id, apply_found: true });
    toast(m('toast.tagsSaved', null, 'Tags saved'));
    void renderContent();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function movePlaylistItem(p, tracks, from, to) {
  const ids = tracks.map((tr) => tr.id);
  const [id] = ids.splice(from, 1);
  ids.splice(to, 0, id);
  try {
    await send(`/api/music/playlists/${encodeURIComponent(p.id)}`, { track_ids: ids }, 'PUT');
    void renderContent();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function removePlaylistItem(p, position) {
  try {
    await send(`/api/music/playlists/${encodeURIComponent(p.id)}/remove`, { positions: [position] });
    void renderContent();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

/* ── Navigation ─────────────────────────────────────────────── */

function viewLabel(v) {
  return m(v.key.includes('.') ? v.key : `view.${v.key}`, null, v.fb);
}

/** The library's rail (Radio and Discover have none: their grid opens at once). */
function renderNav() {
  if (!navEl) return;
  navEl.textContent = '';
  if (ui.section !== 'library') return;
  for (const v of LIB_VIEWS) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'music-nav-item';
    item.classList.toggle('is-active', v.id === ui.libView && !ui.detail && !ui.query);
    item.setAttribute('aria-current', String(v.id === ui.libView));
    item.append(icon(v.icon, { size: 16 }));
    const label = document.createElement('span');
    label.textContent = viewLabel(v);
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
  if (ui.query && search) {
    ui.query = '';
    search.input.value = '';
  }
  renderNav();
  panes?.show('content');
  void renderContent();
  syncBack();
}

/**
 * The library is a rail and a content pane (stacked on a phone, the rail is
 * the floor); Radio and Discover are their content pane alone, so a phone
 * lands on the grid. The stack is rebuilt when the shape changes.
 */
function buildPanes() {
  if (!bodyEl) return;
  const want = ui.section === 'library' ? 'library' : 'browse';
  if (panes && panesKind === want) return;
  panes?.destroy?.();
  panesKind = want;
  if (navEl) navEl.hidden = want !== 'library';
  panes = paneStack(bodyEl, {
    panes: want === 'library'
      // One Back on a phone: the head's own button (see syncBack), not a second one from the stack.
      ? [{ id: 'nav', el: navEl }, { id: 'content', el: contentEl, back: false }]
      : [{ id: 'content', el: contentEl }],
  });
}

/**
 * The head's Back is the only one: it leaves a detail page, or on a stacked
 * library goes from the content back to the rail. A detail page also answers
 * the system Back (Android, Escape) before the stack does.
 */
function syncBack() {
  if (!backBtn) return;
  const toRail = ui.section === 'library' && !!panes?.isStacked?.() && !!panes?.isOpen?.('content');
  backBtn.hidden = !(ui.detail || toRail);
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

/** The window bar and classes for the section, without a redraw. */
function applySection(section) {
  ui.section = SECTIONS.includes(section) ? section : 'home';
  save(STORE.section, ui.section);
  if (search) {
    search.input.placeholder = {
      radio: m('search.radio', null, 'Stations or genres'),
      discover: m('search.discover', null, 'Search free music'),
      library: m('search.library', null, 'Songs, albums, artists'),
      home: m('search.library', null, 'Songs, albums, artists'),
    }[ui.section];
  }
  sectionSwitch?.setValue(ui.section, { silent: true });
  if (rescanBtn) rescanBtn.hidden = ui.section !== 'library';
  if (settingsBtn) settingsBtn.hidden = ui.section !== 'library';
  if (discoverSettingsBtn) discoverSettingsBtn.hidden = ui.section !== 'discover';
  tileEl?.classList.toggle('music-tile--radio', ui.section === 'radio');
  tileEl?.classList.toggle('music-tile--discover', ui.section === 'discover');
  tileEl?.classList.toggle('music-tile--home', ui.section === 'home');
  buildPanes();
}

function setSection(section) {
  ui.backHome = false;
  applySection(section);
  ui.detail = null;
  ui.trail = [];
  ui.query = '';
  if (search) search.input.value = '';
  renderNav();
  void renderContent();
  syncBack();
}

function openDetail(detail) {
  const want = LIBRARY_DETAILS.has(detail.kind) ? 'library' : DISCOVER_DETAILS.has(detail.kind) ? 'discover' : ui.section;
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
  // The content pane first, so a detail's Back is the newest on the back stack.
  if (ui.section === 'library') panes?.show('content');
  void renderContent();
  syncBack();
}

function goBack() {
  if (!ui.trail.length && ui.backHome) {
    ui.backHome = false;
    setSection('home');
    return;
  }
  ui.detail = ui.trail.pop() || null;
  renderNav();
  void renderContent();
  syncBack();
}

/* ── Content rendering ──────────────────────────────────────── */

const isBrowsing = () => (ui.section === 'radio' || ui.section === 'discover') && !ui.detail;

/** What the grid shows: a kept grid comes back only for the same key. */
function browseKey() {
  return JSON.stringify([ui.section, ui.section === 'radio' ? { ...ui.radio, c: radioCountry() } : ui.discover, ui.query, ui.sources]);
}

/** Remember where the shown grid was scrolled before it leaves the screen. */
function stashBrowse() {
  if (shownBrowse && scrollEl && scrollEl.firstChild === shownBrowse.node) shownBrowse.scrollTop = scrollEl.scrollTop;
  shownBrowse = null;
}

/** Bring a kept grid back (same filters, not too old): no reload, same scroll. */
function restoreBrowse() {
  const kept = ui.browse[ui.section];
  if (!kept || kept.key !== browseKey() || Date.now() - kept.at > BROWSE_KEEP_MS) return false;
  ui.renderToken += 1;
  feed = kept.feed;
  browseHead();
  renderFilters();
  scrollEl.textContent = '';
  scrollEl.appendChild(kept.node);
  scrollEl.scrollTop = kept.scrollTop || 0;
  shownBrowse = kept;
  markCurrent();
  return true;
}

async function renderContent({ fresh = false } = {}) {
  if (!scrollEl) return;
  stashBrowse();
  if (isBrowsing() && !fresh && restoreBrowse()) return;
  const token = ++ui.renderToken;
  const stale = () => token !== ui.renderToken || !scrollEl;
  renderFilters();
  scrollEl.textContent = '';
  if (!isBrowsing()) scrollEl.appendChild(statusBox(spinner()));
  try {
    let node;
    if (ui.detail?.kind === 'settings') node = await renderSettings(stale);
    else if (ui.section === 'radio') node = await renderRadio(stale);
    else if (ui.section === 'discover') node = await renderDiscover(stale);
    else if (ui.section === 'home' && !ui.detail && !ui.query) node = await renderHome(stale);
    else if (ui.detail) node = await renderDetail(ui.detail, stale);
    else if (ui.query) node = await renderSearch(stale);
    else node = await renderLibraryView(stale);
    if (stale()) return;
    scrollEl.textContent = '';
    if (node) scrollEl.appendChild(node);
    scrollEl.scrollTop = 0;
    if (isBrowsing() && node && feed?.node === node) {
      shownBrowse = { key: browseKey(), node, feed, at: Date.now(), scrollTop: 0 };
      ui.browse[ui.section] = shownBrowse;
    }
  } catch (e) {
    if (stale()) return;
    scrollEl.textContent = '';
    scrollEl.appendChild(failBox(e));
  }
}

/** The chips above a grid: Radio's and Discover's filters, in place. */
function renderFilters() {
  if (!filtersEl) return;
  filtersEl.textContent = '';
  const show = isBrowsing() && ui.detail?.kind !== 'settings';
  filtersEl.hidden = !show;
  tileEl?.classList.toggle('music-tile--browsing', isBrowsing());
  if (!show) return;
  if (ui.section === 'radio') filtersEl.append(...radioFilterRows());
  else filtersEl.append(...discoverFilterRows());
}

function libraryMeta() {
  const s = ui.scan;
  if (s?.running) {
    return s.total
      ? m('scan.progress', { done: s.done, total: s.total }, `Scanning ${s.done} of ${s.total}`)
      : m('scan.running', null, 'Scanning');
  }
  const sum = ui.summary;
  if (!sum) return '';
  return [trackCount(sum.tracks || 0), albumCount(sum.albums || 0), sum.duration_ms ? longDuration(sum.duration_ms) : '']
    .filter(Boolean).join(' · ');
}

function emptyLibrary() {
  const wrap = document.createElement('div');
  wrap.className = 'music-status';
  const scanning = ui.scan?.running;
  wrap.appendChild(emptyState({
    icon: scanning ? 'ui/refresh' : 'ui/music',
    title: scanning ? m('scan.running', null, 'Scanning') : m('empty.library', null, 'No music yet'),
    body: scanning ? libraryMeta() : m('empty.libraryHint', null, 'Put music in your Music folder or add a folder, then rescan.'),
  }));
  if (!scanning) {
    const actions = document.createElement('div');
    actions.className = 'music-status-actions';
    actions.append(
      toolButton('ui/refresh', m('action.rescan', null, 'Rescan'), () => void startScan(false)),
      toolButton('ui/folder', m('settings.title', null, 'Music folders'), () => openDetail({ kind: 'settings' })),
    );
    wrap.appendChild(actions);
  }
  return wrap;
}

async function renderLibraryView(stale) {
  const v = LIB_VIEWS.find((x) => x.id === ui.libView) || LIB_VIEWS[0];
  setHead(viewLabel(v), libraryMeta());
  if (ui.summary && !ui.summary.tracks && v.id !== 'playlists') return emptyLibrary();
  switch (v.id) {
    case 'albums': {
      const data = await get('/api/music/albums');
      if (stale()) return null;
      const albums = data?.albums || [];
      if (!albums.length) return emptyLibrary();
      return grid(albums, (a, i) => coverCell({
        title: a.name, subtitle: a.artist || unknownArtist(), src: a.cover_url, position: i + 1,
        onClick: () => openDetail({ kind: 'album', name: a.name, artist: a.artist }),
        onMenu: (e) => albumMenu(a, e.clientX, e.clientY),
      }));
    }
    case 'artists': {
      const data = await get('/api/music/artists');
      if (stale()) return null;
      const artists = data?.artists || [];
      if (!artists.length) return emptyLibrary();
      return grid(artists, (a, i) => coverCell({
        title: a.name || unknownArtist(), subtitle: albumCount(a.albums || 0), src: a.cover_url, position: i + 1,
        onClick: () => openDetail({ kind: 'artist', name: a.name }),
      }));
    }
    case 'songs': {
      const data = await get('/api/music/tracks?sort=title&limit=5000');
      if (stale()) return null;
      const tracks = data?.tracks || [];
      setHead(viewLabel(v), libraryMeta(), playButtons(async () => tracks));
      return tracks.length ? trackList(tracks) : emptyLibrary();
    }
    case 'genres': {
      const data = await get('/api/music/genres');
      if (stale()) return null;
      const genres = data?.genres || [];
      if (!genres.length) return statusBox(emptyState({ icon: 'ui/list', title: m('empty.genres', null, 'No genres in the tags') }));
      return grid(genres, (g, i) => coverCell({
        title: g.name, subtitle: trackCount(g.tracks || 0), src: g.cover_url, position: i + 1,
        onClick: () => openDetail({ kind: 'genre', name: g.name }),
      }));
    }
    case 'folders':
      return renderFolder(null, stale);
    case 'playlists': {
      const data = await get('/api/music/playlists');
      if (stale()) return null;
      const lists = data?.playlists || [];
      ui.playlists = lists;
      setHead(viewLabel(v), tp('plugin.music.meta.playlists', lists.length, { n: lists.length }, `${lists.length} playlists`), [
        toolButton('ui/plus', m('playlist.new', null, 'New playlist'), async () => {
          const id = await createPlaylist([]);
          if (id) openDetail({ kind: 'playlist', id });
        }),
      ]);
      if (!lists.length) return statusBox(emptyState({ icon: 'ui/list-ordered', title: m('empty.playlists', null, 'No playlists yet'), body: m('empty.playlistsHint', null, 'Create one here, or add songs from their menu.') }));
      return grid(lists, (p, i) => coverCell({
        title: p.name, subtitle: trackCount(p.tracks || 0), src: p.cover_url, position: i + 1,
        onClick: () => openDetail({ kind: 'playlist', id: p.id }),
        onMenu: (e) => playlistMenu(p, e.clientX, e.clientY),
      }));
    }
    case 'favorites': {
      const data = await get('/api/music/tracks?favorites=true&sort=title&limit=5000');
      if (stale()) return null;
      const tracks = data?.tracks || [];
      setHead(viewLabel(v), trackCount(tracks.length), playButtons(async () => tracks));
      if (!tracks.length) return statusBox(emptyState({ icon: 'ui/star', title: m('empty.favorites', null, 'No favourites yet'), body: m('empty.favoritesHint', null, 'Tap the star next to a song.') }));
      return trackList(tracks);
    }
    case 'recent': {
      const data = await get('/api/music/recent');
      if (stale()) return null;
      const tracks = data?.tracks || [];
      setHead(viewLabel(v), trackCount(tracks.length), playButtons(async () => tracks));
      if (!tracks.length) return statusBox(emptyState({ icon: 'ui/history', title: m('empty.recent', null, 'Nothing played yet') }));
      return trackList(tracks);
    }
    default:
      return null;
  }
}

function albumMenu(a, x, y) {
  const tracks = () => get(`/api/music/album?${qs({ name: a.name, artist: a.artist })}`).then((d) => d?.tracks || []);
  openContextMenu([
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: async () => playTracks(await tracks(), { shuffle: false }) },
    { type: 'item', label: m('action.shuffle', null, 'Shuffle'), icon: 'ui/shuffle', onClick: async () => playTracks(await tracks(), { shuffle: true }) },
    { type: 'item', label: m('action.playNext', null, 'Play next'), icon: 'ui/forward', onClick: async () => enqueue(await tracks(), 'next') },
    { type: 'item', label: m('action.addToQueue', null, 'Add to queue'), icon: 'ui/list-ordered', onClick: async () => enqueue(await tracks(), 'end') },
    { type: 'separator' },
    { type: 'item', label: m('action.lookup', null, 'Look up online'), icon: 'ui/search', onClick: () => void lookup({ album: a.name, artist: a.artist }) },
  ], x, y);
}

function playlistMenu(p, x, y) {
  openContextMenu([
    { type: 'item', label: m('playlist.rename', null, 'Rename'), icon: 'ui/pencil', onClick: () => void renamePlaylist(p) },
    { type: 'item', label: m('playlist.delete', null, 'Delete playlist'), icon: 'ui/trash', onClick: () => void deletePlaylist(p) },
  ], x, y);
}

async function renamePlaylist(p) {
  const name = (await promptDialog(m('playlist.namePrompt', null, 'Playlist name'), p.name))?.trim();
  if (!name || name === p.name) return;
  try {
    await send(`/api/music/playlists/${encodeURIComponent(p.id)}`, { name }, 'PUT');
    void renderContent();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function deletePlaylist(p) {
  const ok = await confirmDialog(m('playlist.deleteConfirm', { name: p.name }, `Delete the playlist ${p.name}? The songs stay in your library.`));
  if (!ok) return;
  try {
    await apiFetch(`/api/music/playlists/${encodeURIComponent(p.id)}`, { method: 'DELETE' });
    if (ui.detail?.kind === 'playlist' && ui.detail.id === p.id) { ui.detail = ui.trail.pop() || null; renderNav(); }
    void renderContent();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

function detailHero({ src, title, meta }) {
  const hero = document.createElement('div');
  hero.className = 'music-hero';
  const art = document.createElement('div');
  art.className = 'music-hero-art';
  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.onerror = () => img.remove();
    art.appendChild(img);
  } else {
    art.appendChild(icon('ui/music', { size: 28 }));
  }
  const text = document.createElement('div');
  text.className = 'music-hero-text';
  const h = document.createElement('div');
  h.className = 'music-hero-title';
  h.textContent = title;
  const sub = document.createElement('div');
  sub.className = 'music-hero-meta';
  sub.textContent = meta;
  text.append(h, sub);
  hero.append(art, text);
  return hero;
}

async function renderDetail(d, stale) {
  switch (d.kind) {
    case 'album': {
      const data = await get(`/api/music/album?${qs({ name: d.name, artist: d.artist })}`);
      if (stale()) return null;
      const tracks = data?.tracks || [];
      const total = tracks.reduce((s, tr) => s + (tr.duration_ms || 0), 0);
      const year = tracks.find((tr) => tr.year)?.year;
      setHead(d.name || unknownAlbum(), d.artist || '', [
        ...playButtons(async () => tracks),
        toolButton('ui/more', m('action.more', null, 'More'), (e) => {
          const r = e?.currentTarget?.getBoundingClientRect?.() || { left: 0, bottom: 0 };
          albumMenu({ name: d.name, artist: d.artist }, r.left, r.bottom);
        }),
      ]);
      const wrap = document.createElement('div');
      wrap.append(
        detailHero({
          src: tracks.find((tr) => tr.cover_url)?.cover_url,
          title: d.name || unknownAlbum(),
          meta: [d.artist, year || '', trackCount(tracks.length), longDuration(total)].filter(Boolean).join(' · '),
        }),
        trackList(tracks, { albumOrder: true }),
      );
      return wrap;
    }
    case 'artist': {
      const [albums, songs] = await Promise.all([
        get(`/api/music/albums?${qs({ artist: d.name, sort: 'year' })}`),
        get(`/api/music/tracks?${qs({ artist: d.name, sort: 'album', limit: 5000 })}`),
      ]);
      if (stale()) return null;
      const tracks = songs?.tracks || [];
      setHead(d.name || unknownArtist(), [albumCount((albums?.albums || []).length), trackCount(tracks.length)].join(' · '), playButtons(async () => tracks));
      const wrap = document.createElement('div');
      if (albums?.albums?.length) {
        wrap.append(sectionTitle(m('view.albums', null, 'Albums')), grid(albums.albums, (a, i) => coverCell({
          title: a.name, subtitle: a.year ? String(a.year) : '', src: a.cover_url, position: i + 1,
          onClick: () => openDetail({ kind: 'album', name: a.name, artist: a.artist }),
          onMenu: (e) => albumMenu(a, e.clientX, e.clientY),
        })));
      }
      if (tracks.length) wrap.append(sectionTitle(m('view.songs', null, 'Songs')), trackList(tracks));
      return wrap;
    }
    case 'genre': {
      const [albums, songs] = await Promise.all([
        get(`/api/music/albums?${qs({ genre: d.name })}`),
        get(`/api/music/tracks?${qs({ genre: d.name, sort: 'artist', limit: 5000 })}`),
      ]);
      if (stale()) return null;
      const tracks = songs?.tracks || [];
      setHead(d.name, trackCount(tracks.length), playButtons(async () => tracks));
      const wrap = document.createElement('div');
      if (albums?.albums?.length) {
        wrap.append(sectionTitle(m('view.albums', null, 'Albums')), grid(albums.albums, (a, i) => coverCell({
          title: a.name, subtitle: a.artist || unknownArtist(), src: a.cover_url, position: i + 1,
          onClick: () => openDetail({ kind: 'album', name: a.name, artist: a.artist }),
        })));
      }
      if (tracks.length) wrap.append(sectionTitle(m('view.songs', null, 'Songs')), trackList(tracks));
      return wrap;
    }
    case 'playlist': {
      const data = await get(`/api/music/playlists/${encodeURIComponent(d.id)}`);
      if (stale()) return null;
      const tracks = data?.tracks || [];
      const p = { id: d.id, name: data?.name || '' };
      const total = tracks.reduce((s, tr) => s + (tr.duration_ms || 0), 0);
      setHead(p.name, [trackCount(tracks.length), total ? longDuration(total) : ''].filter(Boolean).join(' · '), [
        ...playButtons(async () => tracks),
        toolButton('ui/pencil', m('playlist.rename', null, 'Rename'), () => void renamePlaylist(p)),
        toolButton('ui/trash', m('playlist.delete', null, 'Delete playlist'), () => void deletePlaylist(p), { danger: true }),
      ]);
      if (!tracks.length) return statusBox(emptyState({ icon: 'ui/list-ordered', title: m('empty.playlist', null, 'This playlist is empty'), body: m('empty.playlistsHint', null, 'Create one here, or add songs from their menu.') }));
      return trackList(tracks, { playlist: p });
    }
    case 'folder':
      return renderFolder(d.path, stale);
    case 'settings':
      return renderSettings(stale);
    default:
      return null;
  }
}

function sectionTitle(text) {
  const el = document.createElement('div');
  el.className = 'music-section-title';
  el.textContent = text;
  return el;
}

async function renderFolder(path, stale) {
  const data = await get(`/api/music/folders${path ? `?${qs({ path })}` : ''}`);
  if (stale()) return null;
  const tracks = data?.tracks || [];
  const title = path ? (data?.name || data?.display || path) : m('view.folders', null, 'Folders');
  setHead(title, path ? (data?.display || '') : libraryMeta(), path ? [
    toolButton('ui/play', m('action.playAll', null, 'Play all'), () => void playFolder(path, false)),
    toolButton('ui/shuffle', m('action.shuffleAll', null, 'Shuffle all'), () => void playFolder(path, true)),
  ] : []);
  const wrap = document.createElement('div');
  const folders = data?.folders || [];
  if (folders.length) {
    const listEl = document.createElement('div');
    listEl.className = 'music-folders';
    for (const f of folders) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'music-folder';
      const name = document.createElement('span');
      name.className = 'music-row-title';
      name.textContent = f.name;
      const count = document.createElement('span');
      count.className = 'music-row-sub';
      count.textContent = f.tracks ? trackCount(f.tracks) : '';
      row.append(icon('ui/folder', { size: 16 }), name, count);
      row.addEventListener('click', () => openDetail({ kind: 'folder', path: f.path }));
      listEl.appendChild(row);
    }
    wrap.appendChild(listEl);
  }
  if (tracks.length) wrap.appendChild(trackList(tracks, { albumOrder: false }));
  if (!folders.length && !tracks.length) return statusBox(emptyState({ icon: 'ui/folder', title: m('empty.folder', null, 'No music in this folder') }));
  return wrap;
}

async function playFolder(path, shuffle) {
  // The folder and everything below it, as the assistant's `folder` does.
  const res = await apiFetch(`/api/music/folders?${qs({ path })}`);
  const own = res?.data?.tracks || [];
  const subs = res?.data?.folders || [];
  let tracks = own.slice();
  for (const f of subs) {
    const inner = await get(`/api/music/tracks?${qs({ folder: f.path, limit: 5000 })}`).catch(() => null);
    tracks = tracks.concat(inner?.tracks || []);
  }
  if (tracks.length) playTracks(tracks, { shuffle });
}

async function renderSettings(stale) {
  const [data, dset] = await Promise.all([
    get('/api/music/library/folders'),
    get('/api/music/discover/settings').catch(() => null),
  ]);
  if (stale()) return null;
  setHead(m('settings.page', null, 'Settings'), libraryMeta(), [
    toolButton('ui/refresh', m('action.rescan', null, 'Rescan'), () => void startScan(false)),
    toolButton('ui/history', m('action.fullRescan', null, 'Read every file again'), () => void startScan(true)),
  ]);
  const wrap = document.createElement('div');
  wrap.className = 'music-settings';
  const folders = data?.folders || [];
  const listEl = document.createElement('div');
  listEl.className = 'music-folders';
  const paths = folders.map((f) => f.display || f.path);
  const saveFolders = async (next) => {
    try {
      await send('/api/music/library/folders', { folders: next }, 'PUT');
      pollScan();
      void renderContent();
    } catch (e) {
      toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
    }
  };
  for (const f of folders) {
    const row = document.createElement('div');
    row.className = 'music-folder';
    const name = document.createElement('span');
    name.className = 'music-row-title';
    name.textContent = f.display || f.path;
    const note = document.createElement('span');
    note.className = 'music-row-sub';
    note.textContent = f.exists ? '' : m('settings.missing', null, 'Not found');
    const remove = toolButton('ui/close', m('settings.remove', null, 'Remove folder'), () => {
      void saveFolders(paths.filter((p) => p !== (f.display || f.path)));
    });
    remove.disabled = folders.length <= 1 && !data?.custom;
    row.append(icon('ui/folder', { size: 16 }), name, note, remove);
    listEl.appendChild(row);
  }
  const add = document.createElement('div');
  add.className = 'music-folder-add';
  const field = input({ placeholder: m('settings.addPlaceholder', null, '~/Music or /media/disk/Music'), label: m('settings.add', null, 'Add folder') });
  const addIt = async () => {
    let value = field.value.trim();
    if (!value) {
      // Nothing typed: choose the folder in the shell's folder picker (a
      // shell without it keeps the typed path as the only way).
      const picker = await import('../../js/filePicker.js').catch(() => null);
      const path = await picker?.pickFolder?.();
      if (path == null) { field.focus(); return; }
      value = path ? `~/${path}` : '~';
    }
    field.value = '';
    if (!paths.includes(value)) void saveFolders([...paths, value]);
  };
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter') void addIt(); });
  add.append(field, toolButton('ui/plus', m('settings.add', null, 'Add folder'), () => void addIt()));
  const online = toggleRow({
    label: m('settings.online', null, 'Fill in missing details online'),
    hint: m('settings.onlineHint', null, 'Titles, albums and covers from MusicBrainz. Your files stay untouched.'),
    checked: data?.online_lookup !== false,
    onChange: (on) => void send('/api/music/library/folders', { online_lookup: on }, 'PUT').catch(() => {}),
  });
  wrap.append(sectionTitle(m('settings.title', null, 'Music folders')), listEl, add, online, jamendoSettings(dset?.jamendo || {}));
  return wrap;
}

/** The user's own Jamendo client ID: entered once, kept on the server,
 *  shown masked, tested against Jamendo. Without one Jamendo is simply not
 *  among the Discover sources. */
function jamendoSettings(j) {
  const box = document.createElement('div');
  box.className = 'music-key';
  const row = document.createElement('div');
  row.className = 'music-folder-add';
  const field = input({
    type: 'password',
    placeholder: j.masked || m('settings.jamendoPlaceholder', null, 'Jamendo client ID'),
    label: m('settings.jamendoPlaceholder', null, 'Jamendo client ID'),
    autocomplete: 'off',
    maxlength: 64,
  });
  const saveKey = async (value) => {
    try {
      await send('/api/music/discover/settings', { jamendo_client_id: value }, 'PUT');
      ui.sources = null;
      toast(value
        ? m('settings.jamendoSaved', null, 'Jamendo is ready in Discover')
        : m('settings.jamendoRemoved', null, 'Jamendo client ID removed'));
      void renderContent();
    } catch (e) {
      toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
    }
  };
  const saveIt = () => {
    const value = field.value.trim();
    if (value) void saveKey(value);
  };
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveIt(); });
  const test = async () => {
    try {
      const value = field.value.trim();
      const res = await send('/api/music/discover/jamendo/test', value ? { client_id: value } : {});
      if (res?.ok) toast(m('settings.jamendoOk', null, 'Jamendo accepts this client ID'));
      else toast(m('settings.jamendoBad', null, 'Jamendo refused this client ID'), { type: 'error' });
    } catch (e) {
      toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
    }
  };
  const testBtn = toolButton('ui/check', m('settings.jamendoTest', null, 'Test the client ID'), () => void test());
  testBtn.disabled = !j.configured && !field.value;
  field.addEventListener('input', () => { testBtn.disabled = !j.configured && !field.value.trim(); });
  row.append(
    field,
    toolButton('ui/save', m('settings.jamendoSave', null, 'Save the client ID'), saveIt),
    testBtn,
    toolButton('ui/link', m('settings.jamendoGet', null, 'Get a client ID'), () => openLink(j.developer_url || 'https://devportal.jamendo.com/')),
  );
  if (j.configured) {
    row.appendChild(toolButton('ui/trash', m('settings.jamendoRemove', null, 'Remove the client ID'), () => void saveKey(''), { danger: true }));
  }
  const hint = document.createElement('div');
  hint.className = 'music-row-sub music-key-hint';
  hint.textContent = m('settings.jamendoHint', null, 'Optional: your own Jamendo client ID adds Creative Commons music to Discover. It stays on this server and goes only to Jamendo.');
  box.append(sectionTitle('Jamendo'), row, hint);
  return box;
}

async function renderSearch(stale) {
  const q = ui.query;
  const data = await get(`/api/music/search?${qs({ q, limit: 60 })}`);
  if (stale()) return null;
  setHead(m('search.results', { q }, `Results for ${q}`), '');
  const wrap = document.createElement('div');
  const artists = data?.artists || [];
  const albums = data?.albums || [];
  const tracks = data?.tracks || [];
  if (!artists.length && !albums.length && !tracks.length) {
    return statusBox(emptyState({ icon: 'ui/search', title: m('empty.noMatch', { q }, `Nothing matched ${q}`) }));
  }
  if (artists.length) {
    wrap.append(sectionTitle(m('view.artists', null, 'Artists')), grid(artists, (a, i) => coverCell({
      title: a.name || unknownArtist(), subtitle: albumCount(a.albums || 0), src: a.cover_url, position: i + 1,
      onClick: () => openDetail({ kind: 'artist', name: a.name }),
    })));
  }
  if (albums.length) {
    wrap.append(sectionTitle(m('view.albums', null, 'Albums')), grid(albums, (a, i) => coverCell({
      title: a.name, subtitle: a.artist || unknownArtist(), src: a.cover_url, position: i + 1,
      onClick: () => openDetail({ kind: 'album', name: a.name, artist: a.artist }),
      onMenu: (e) => albumMenu(a, e.clientX, e.clientY),
    })));
  }
  if (tracks.length) wrap.append(sectionTitle(m('view.songs', null, 'Songs')), trackList(tracks));
  return wrap;
}

/* ── Grids: cards, skeletons, load more ────────────────────── */

/** Press and hold on a touch screen opens the card's menu (iOS has no contextmenu). */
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
  // The tap that ends a long press does not also play; Android's own contextmenu does not open the menu twice.
  el.addEventListener('click', (e) => { if (Date.now() - fired < 700) { e.stopImmediatePropagation?.(); e.preventDefault(); } }, true);
  return () => Date.now() - fired < 900;
}

/**
 * A card that plays on a tap: artwork (or an icon), title and a mono line,
 * a small menu button for the rest (also right-click and press and hold).
 */
function playCard({ title, subtitle, src, fallbackIcon = 'ui/music', duration, position, onPlay, onMenu, current = false }) {
  let justHeld = () => false;
  const cell = coverCell({
    title, subtitle, src, position, duration, current,
    onClick: (e) => { if (!e?.target?.closest?.('.music-card-more')) onPlay(); },
    onMenu: (e) => { if (!justHeld()) onMenu(e.clientX, e.clientY); },
  });
  cell.classList.add('music-card');
  const art = cell.querySelector?.('.music-cell-art');
  if (art) {
    const fallback = () => { if (!art.querySelector('.music-card-icon')) art.appendChild(icon(fallbackIcon, { size: 26, className: 'music-card-icon' })); };
    const img = art.querySelector('img');
    if (img) img.addEventListener('error', fallback);
    else fallback();
  }
  const more = toolButton('ui/more', m('action.more', null, 'More'), (e) => {
    e?.stopPropagation?.();
    const r = more.getBoundingClientRect();
    onMenu(r.left, r.bottom);
  }, { iconSize: 14, className: 'music-card-more' });
  more.addEventListener('keydown', (e) => e.stopPropagation());
  cell.appendChild(more);
  justHeld = longPress(cell, (x, y) => onMenu(x, y));
  return cell;
}

function skeletonCards(n) {
  return Array.from({ length: n }, () => {
    const c = document.createElement('div');
    c.className = 'music-skel';
    c.setAttribute('aria-hidden', 'true');
    for (const cls of ['music-skel-art', 'music-skel-line', 'music-skel-line is-short']) {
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
function startFeed({ section, pageSize, fetchPage, idOf, cell, empty, error, onPage }) {
  const node = document.createElement('div');
  node.className = 'music-browse';
  const gridEl = document.createElement('div');
  gridEl.className = 'music-grid music-grid--cards';
  gridEl.setAttribute('aria-busy', 'true');
  gridEl.append(...skeletonCards(pageSize > 24 ? 12 : 8));
  node.appendChild(gridEl);
  const f = { section, node, grid: gridEl, pageSize, fetchPage, idOf, cell, empty, error, onPage, items: [], seen: new Set(), offset: 0, done: false, loading: false };
  feed = f;
  void loadFeed(f, true);
  return f;
}

function gridStatus(f, node) {
  f.grid.classList.add('is-status');
  f.grid.appendChild(node);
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
    if (first && !f.items.length) gridStatus(f, f.empty());
    f.onPage?.(f);
  } catch (e) {
    skel.forEach((x) => x.remove());
    if (first) {
      f.grid.textContent = '';
      gridStatus(f, f.error(e));
    }
    f.done = true;
  } finally {
    f.loading = false;
    f.grid.removeAttribute('aria-busy');
  }
  requestAnimationFrame(() => maybeMore());
}

/** Near the end of the scroll (or a screen not yet full): the next page. */
function maybeMore() {
  if (!feed || !scrollEl || feed.done || feed.loading || feed.section !== ui.section || !isBrowsing()) return;
  if (scrollEl.firstChild !== feed.node) return;
  const left = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
  if (left < 600) void loadFeed(feed);
}

/* ── Radio: a grid of stations at once ──────────────────────── */

/** The country popular stations come from: the user's pick, else the desktop's. */
function defaultCountry() {
  const lang = String(getLocale?.() || 'en').toLowerCase().split(/[-_]/)[0];
  try {
    const [l, r] = String(navigator?.language || '').split(/[-_]/);
    if (l?.toLowerCase() === lang && /^[A-Za-z]{2}$/.test(r || '')) return r.toUpperCase();
  } catch (_) { /* no navigator */ }
  return LOCALE_COUNTRY[lang] || '';
}

const radioCountry = () => ui.radio.country ?? defaultCountry();

function countryName(code) {
  if (!code) return m('radio.worldwide', null, 'Worldwide');
  try {
    return new Intl.DisplayNames([getLocale?.() || 'en'], { type: 'region' }).of(code) || code;
  } catch (_) { return code; }
}

const radioTagLabel = (tag) => (RADIO_TAG_FB[tag]
  ? m(`radio.tag.${tag}`, null, RADIO_TAG_FB[tag])
  : m(`discover.genre.${tag}`, null, GENRE_FB[tag] || tag));

/** The user's favourite and recent stations (for the chips and the strip). */
async function loadMine() {
  const list = async (name) => {
    try {
      const data = await get(`/api/music/radio/stations?${qs({ list: name })}`);
      return (data?.stations || []).map(stationFrom);
    } catch (_) { return []; }
  };
  const [favorites, recent] = await Promise.all([list('favorites'), list('recent')]);
  ui.radioMine = { favorites, recent };
  return ui.radioMine;
}

function setRadio(patch) {
  Object.assign(ui.radio, patch);
  save(STORE.radio, ui.radio);
  if (ui.query && search) {
    ui.query = '';
    search.input.value = '';
  }
  void renderContent();
}

function chipRow(values, active, label, onPick, extra = '') {
  const row = document.createElement('div');
  row.className = `music-chips ${extra}`.trim();
  row.setAttribute('role', 'group');
  for (const v of values) {
    const c = chip({ label: label(v), active: v === active, onClick: () => onPick(v) });
    c.dataset.value = v;
    row.appendChild(c);
  }
  return row;
}

function countryMenu(anchor) {
  const current = radioCountry();
  const own = defaultCountry();
  const codes = [...new Set([own, ...RADIO_COUNTRIES].filter(Boolean))];
  const named = codes.map((c) => ({ c, name: countryName(c) })).sort((x, y) => (x.c === own ? -1 : y.c === own ? 1 : x.name.localeCompare(y.name)));
  const pick = (c) => setRadio({ country: c, filter: 'popular' });
  const r = anchor.getBoundingClientRect();
  openContextMenu([
    { type: 'item', label: countryName(''), icon: 'ui/network', checked: current === '', onClick: () => pick('') },
    { type: 'separator' },
    ...named.map(({ c, name }) => ({ type: 'item', label: name, checked: current === c, onClick: () => pick(c) })),
  ], r.left, r.bottom);
}

/** Radio's chips: country, popular, favourites, recent; then genres. */
function radioFilterRows() {
  const r = ui.radio;
  const mine = ui.radioMine || { favorites: [], recent: [] };
  const row = filterStrip();
  const country = chip({ icon: 'ui/pin', label: countryName(radioCountry()), onClick: () => countryMenu(country) });
  country.classList.add('music-country');
  country.dataset.filter = 'country';
  country.setAttribute('aria-haspopup', 'menu');
  const pick = (filter) => {
    const c = chip({
      label: { popular: m('radio.popular', null, 'Popular'), favorites: m('view.favorites', null, 'Favourites'), recent: m('view.recent', null, 'Recently played') }[filter],
      icon: { favorites: 'ui/star', recent: 'ui/history' }[filter],
      active: !ui.query && r.filter === filter && !(filter === 'popular' && r.tag),
      onClick: () => setRadio({ filter, tag: null }),
    });
    c.dataset.filter = filter;
    return c;
  };
  row.append(filterChip(() => [{
    title: m('view.genres', null, 'Genres'),
    values: RADIO_TAGS,
    active: r.filter === 'popular' ? r.tag : null,
    label: radioTagLabel,
    pick: (tag) => setRadio({ filter: 'popular', tag: r.tag === tag && r.filter === 'popular' ? null : tag }),
  }]));
  if (r.tag && r.filter === 'popular' && !ui.query) row.appendChild(pickedChip(radioTagLabel(r.tag), () => setRadio({ tag: null }), r.tag));
  row.append(country, pick('popular'));
  if (mine.favorites.length || r.filter === 'favorites') row.appendChild(pick('favorites'));
  if (mine.recent.length || r.filter === 'recent') row.appendChild(pick('recent'));
  return [row];
}

/** The one chip row over a grid: it never wraps, it scrolls sideways. */
function filterStrip() {
  const row = document.createElement('div');
  row.className = 'music-chips music-chips--scroll music-strip-row';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', m('filters', null, 'Filters'));
  // Inline too: a stale cached stylesheet must not make the strip wrap.
  row.style.flexWrap = 'nowrap';
  return row;
}

/** A genre or mood in use: one chip that removes it. */
function pickedChip(label, onRemove, value) {
  const c = chip({ label, active: true, onClick: onRemove });
  c.appendChild(icon('ui/close', { size: 13 }));
  c.classList.add('music-picked');
  c.dataset.picked = value;
  c.setAttribute('aria-label', `${label}: ${m('filter.remove', null, 'Remove filter')}`);
  return c;
}

/** The filter chip: genres (and moods) in a sheet on a phone, a dialog on a desktop. */
function filterChip(groups) {
  const c = chip({ icon: 'ui/filter', label: '', onClick: () => openFilters(groups()) });
  c.classList.add('music-filter-chip');
  c.dataset.filter = 'more';
  c.setAttribute('aria-label', m('filters', null, 'Filters'));
  c.setAttribute('aria-haspopup', 'dialog');
  c.title = m('filters', null, 'Filters');
  return c;
}

let filterSurface = null;
function openFilters(groups) {
  filterSurface?.destroy?.();
  const body = document.createElement('div');
  body.className = 'music-filter-sheet';
  let surface = null;
  for (const g of groups) {
    const box = document.createElement('div');
    box.className = 'music-filter-group';
    const row = chipRow(g.values, g.active, g.label, (v) => { surface?.close?.(); g.pick(v); }, 'music-chips--wrap');
    box.append(sectionTitle(g.title), row);
    body.appendChild(box);
  }
  const phone = document.documentElement?.dataset?.phone === '1';
  surface = phone
    ? sheet({ label: m('filters', null, 'Filters'), body })
    : modal({ title: m('filters', null, 'Filters'), body });
  surface.el?.classList?.add('music-filter-surface');
  filterSurface = surface;
  ui.filterGroups = groups;
  surface.open?.();
}

function radioTitle() {
  const r = ui.radio;
  if (ui.query) return m('search.results', { q: ui.query }, `Results for ${ui.query}`);
  if (r.filter === 'favorites') return m('view.favorites', null, 'Favourites');
  if (r.filter === 'recent') return m('view.recent', null, 'Recently played');
  if (r.tag) return radioTagLabel(r.tag);
  return m('radio.popular', null, 'Popular');
}

/** The head over a grid (its count follows the pages that came in). */
function browseHead() {
  fillStripActions();
  if (ui.section === 'radio') {
    const n = feed?.section === 'radio' ? feed.items.length : 0;
    const where = ui.query || ui.radio.filter !== 'popular' ? '' : countryName(radioCountry());
    setHead(radioTitle(), [where, n ? tp('plugin.music.meta.stations', n, { n }, `${n} stations`) : ''].filter(Boolean).join(' · '));
    return;
  }
  const d = ui.discover;
  const tracks = feed?.section === 'discover' ? feed.items.filter((x) => x.type === 'track') : [];
  const f = discoverFilters(d.source, d.view);
  const title = ui.query ? m('search.results', { q: ui.query }, `Results for ${ui.query}`) : viewLabel(discoverView());
  const sub = [sourceName(d.source), f.genres && d.genre ? genreLabel(d.genre) : '', f.moods && d.mood ? moodLabel(d.mood) : '', tracks.length ? trackCount(tracks.length) : ''];
  setHead(title, sub.filter(Boolean).join(' · '));
}

/** Play all and shuffle all sit at the end of Discover's chip strip (the grid has no head). */
function fillStripActions() {
  const slot = filtersEl?.querySelector?.('.music-strip-actions');
  if (!slot) return;
  slot.textContent = '';
  const tracks = ui.section === 'discover' && feed?.section === 'discover' ? feed.items.filter((x) => x.type === 'track') : [];
  if (!tracks.length) return;
  slot.append(
    toolButton('ui/play', m('action.playAll', null, 'Play all'), () => void playDiscover(tracks)),
    toolButton('ui/shuffle', m('action.shuffleAll', null, 'Shuffle all'), () => void playDiscover(tracks, { shuffle: true })),
  );
}

function stationMenu(s, x, y) {
  openContextMenu([
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => playStation(s) },
    {
      type: 'item',
      label: s.favorite ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite'),
      icon: 'ui/star',
      onClick: () => void setStationFavorite(s, !s.favorite),
    },
  ], x, y);
}

function stationCell(s, i) {
  const tag = String(s.tags || '').split(',').map((x) => x.trim()).filter(Boolean)[0] || '';
  const where = s.countrycode ? countryName(s.countrycode) : s.country;
  const cell = playCard({
    title: s.name,
    subtitle: [where, tag].filter(Boolean).join(' · '),
    src: s.favicon,
    fallbackIcon: 'ui/broadcast',
    position: i + 1,
    current: player.kind === 'station' && player.station?.stationuuid === s.stationuuid,
    onPlay: () => playStation(s),
    onMenu: (x, y) => stationMenu(s, x, y),
  });
  cell.dataset.stationuuid = s.stationuuid || '';
  cell.classList.toggle('is-favorite', !!s.favorite);
  return cell;
}

async function renderRadio(stale) {
  const mine = ui.radioMine || await loadMine();
  if (stale()) return null;
  renderFilters();
  const r = ui.radio;
  const listed = !ui.query && (r.filter === 'favorites' || r.filter === 'recent');
  const f = startFeed({
    section: 'radio',
    pageSize: RADIO_PAGE,
    idOf: (s) => s.stationuuid || s.streamUrl,
    cell: (s, i) => stationCell(s, i),
    fetchPage: async (offset) => {
      if (listed) return { items: r.filter === 'favorites' ? mine.favorites : mine.recent, more: false };
      const params = ui.query
        ? { q: ui.query.trim(), limit: RADIO_PAGE, offset: offset || undefined }
        : { country: radioCountry(), tag: r.tag ? (RADIO_TAG_QUERY[r.tag] || r.tag) : '', limit: RADIO_PAGE, offset: offset || undefined };
      const data = await get(`/api/music/radio/search?${qs(params)}`);
      return { items: (data?.stations || []).map(stationFrom) };
    },
    empty: () => {
      if (r.filter === 'favorites' && !ui.query) {
        return statusBox(emptyState({ icon: 'ui/star', title: m('empty.stationFavorites', null, 'No favourite stations yet'), body: m('empty.stationFavoritesHint', null, 'Tap the star in the player while a station plays.') }));
      }
      if (r.filter === 'recent' && !ui.query) return statusBox(emptyState({ icon: 'ui/history', title: m('empty.recentStations', null, 'No stations played yet') }));
      return statusBox(emptyState({
        icon: 'ui/search',
        title: m('empty.noStations', null, 'No stations found'),
        body: ui.query ? m('empty.noMatch', { q: ui.query }, `Nothing matched ${ui.query}`) : '',
      }));
    },
    error: (e) => statusBox(emptyState({
      icon: 'ui/warning',
      title: m('error.radio', null, 'The radio directory is out of reach'),
      body: e?.message || m('error.tryAgain', null, 'Try again in a moment'),
    })),
    onPage: () => { if (feed === f) browseHead(); },
  });
  browseHead();
  return f.node;
}

/* ── Home: the showcase that opens with the window ─────────── */

/** Topic chips on the home: each one opens the section or the Discover filter it names. */
const HOME_CHIPS = [
  { key: 'home.forYou', fb: 'For you' },
  { key: 'home.yourMusic', fb: 'Your music', go: () => setSection('library') },
  { key: 'section.radio', fb: 'Radio', go: () => setSection('radio') },
  { key: 'discover.trending', fb: 'Trending', go: () => openDiscoverHome({ source: 'audius', view: 'trending', genre: null, mood: null }) },
  { key: 'discover.mood.relaxed', fb: 'Relaxed', go: () => openDiscoverHome({ source: 'audius', view: 'trending', genre: null, mood: 'relaxed' }) },
  { key: 'discover.mood.energetic', fb: 'Energetic', go: () => openDiscoverHome({ source: 'audius', view: 'trending', genre: null, mood: 'energetic' }) },
  { key: 'discover.genre.jazz', fb: 'Jazz', go: () => openDiscoverHome({ source: 'audius', view: 'trending', genre: 'jazz', mood: null }) },
  { key: 'discover.genre.electronic', fb: 'Electronic', go: () => openDiscoverHome({ source: 'audius', view: 'trending', genre: 'electronic', mood: null }) },
  { key: 'discover.genre.lofi', fb: 'Lo-fi', go: () => openDiscoverHome({ source: 'audius', view: 'trending', genre: 'lofi', mood: null }) },
  { key: 'discover.genre.classical', fb: 'Classical', go: () => openDiscoverHome({ source: 'audius', view: 'trending', genre: 'classical', mood: null }) },
];

function openDiscoverHome(patch) {
  Object.assign(ui.discover, patch);
  save(STORE.discover, ui.discover);
  setSection('discover');
}

/** Albums of the recently played tracks, newest first, one card each. */
function recentAlbums(tracks) {
  const seen = new Set();
  const out = [];
  for (const tr of tracks) {
    if (tr.source || !tr.album) continue;
    const artist = tr.album_artist || tr.artist || '';
    const key = `${tr.album}\u0001${artist}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: tr.album, artist, cover_url: tr.cover_url });
  }
  return out;
}

const settled = (r) => (r.status === 'fulfilled' ? r.value : null);

/**
 * The home: topic chips, a banner (the top trending tracks on Audius, or the
 * music played last when the sources are out of reach), then shelves: albums
 * played lately (or added lately), the popular stations of the country, the
 * trending tracks and the library's albums. Every shelf loads on its own and
 * an empty one is left out.
 */
async function renderHome(stale) {
  setHead('', '');
  const [recentR, albumsR, trendR, radioR] = await Promise.allSettled([
    get('/api/music/recent'),
    get('/api/music/albums?sort=added&limit=40'),
    get(`/api/music/discover/browse?${qs({ source: 'audius', lang: getLocale?.() || '', limit: 24 })}`),
    get(`/api/music/radio/search?${qs({ country: radioCountry(), limit: 16 })}`),
  ]);
  if (stale()) return null;
  const recent = settled(recentR)?.tracks || [];
  const albums = settled(albumsR)?.albums || [];
  const trending = (settled(trendR)?.tracks || []).map((x) => ({ type: 'track', ...dItem(x) }));
  const stations = (settled(radioR)?.stations || []).map(stationFrom);

  const root = document.createElement('div');
  root.className = 'music-home';

  const chips = document.createElement('div');
  chips.className = 'music-home-chips';
  HOME_CHIPS.forEach((c, i) => chips.appendChild(chip({
    label: m(c.key, null, c.fb),
    active: i === 0,
    onClick: () => c.go?.(),
  })));
  root.appendChild(chips);

  const heroItems = trending.slice(0, 5).map((it, i) => ({
    cover: it.art,
    kicker: m('home.trendingNo', { n: i + 1, source: sourceName(it.source || 'audius') }, `No. ${i + 1} trending · ${sourceName(it.source || 'audius')}`),
    kickerIcon: 'ui/music',
    title: it.title,
    meta: [it.artist, it.raw?.genre].filter(Boolean).join(' · '),
    actions: [
      { label: m('action.listen', null, 'Listen'), icon: 'ui/play', primary: true, onClick: () => void playDiscover(trending, { start: i }) },
      { label: m('home.mix', null, 'Mix'), icon: 'ui/shuffle', onClick: () => void playDiscover(trending, { start: i, shuffle: true }) },
    ],
  }));
  if (!heroItems.length && recent.length) {
    const tr = recent[0];
    heroItems.push({
      cover: tr.cover_url,
      kicker: m('home.lastPlayed', null, 'Played last'),
      kickerIcon: 'ui/history',
      title: tr.title,
      meta: trackSub(tr),
      actions: [{ label: m('action.listen', null, 'Listen'), icon: 'ui/play', primary: true, onClick: () => playTracks(recent, { start: 0 }) }],
    });
  }
  if (heroItems.length) root.appendChild(heroBanner({ items: heroItems, className: 'music-home-hero' }));

  const shelves = [];
  const recentAl = recentAlbums(recent);
  const albumCard = (a) => shelfCard({
    title: a.name || unknownAlbum(),
    subtitle: a.artist || unknownArtist(),
    src: a.cover_url,
    fallbackIcon: 'ui/music',
    onClick: () => openDetail({ kind: 'album', name: a.name, artist: a.artist }),
    onMenu: (x, y) => albumMenu(a, x, y),
  });
  if (recentAl.length) shelves.push(shelf({ title: m('view.recent', null, 'Recently played'), size: 'square', items: recentAl.slice(0, 20).map(albumCard) }));
  else if (albums.length) shelves.push(shelf({ title: m('home.added', null, 'Added lately'), size: 'square', items: albums.slice(0, 20).map(albumCard) }));
  if (stations.length) {
    shelves.push(shelf({
      title: m('home.stations', { country: countryName(radioCountry()) }, `Radio · ${countryName(radioCountry())}`),
      size: 'round',
      items: stations.map((st) => {
        const card = shelfCard({
          title: st.name,
          src: st.favicon,
          fallbackIcon: 'ui/broadcast',
          current: player.kind === 'station' && player.station?.stationuuid === st.stationuuid,
          onClick: () => playStation(st),
          onMenu: (x, y) => stationMenu(st, x, y),
        });
        card.dataset.stationuuid = st.stationuuid || '';
        return card;
      }),
    }));
  }
  if (trending.length > 5) {
    shelves.push(shelf({
      title: m('discover.trending', null, 'Trending'),
      size: 'square',
      items: trending.slice(5).map((it, k) => {
        const card = shelfCard({
          title: it.title,
          subtitle: it.artist || unknownArtist(),
          src: it.art,
          fallbackIcon: 'ui/music',
          current: currentTrack()?.discover_id === it.did,
          onClick: () => void playDiscover(trending, { start: k + 5 }),
          onMenu: (x, y) => void discoverMenu(it, trending, k + 5, x, y),
        });
        card.dataset.discoverId = it.did;
        return card;
      }),
    }));
  }
  if (recentAl.length && albums.length) shelves.push(shelf({ title: m('home.added', null, 'Added lately'), size: 'square', items: albums.slice(0, 20).map(albumCard) }));
  root.append(...shelves);

  if (!heroItems.length && !shelves.length) {
    root.appendChild(ui.summary && !ui.summary.tracks ? emptyLibrary() : statusBox(emptyState({
      icon: 'ui/music',
      title: m('home.empty', null, 'Nothing to show yet'),
      body: m('error.tryAgain', null, 'Try again in a moment'),
    })));
  }
  return root;
}

/* ── Discover: free, legal streaming ────────────────────────── */

const sourceName = (id) => DISCOVER_SOURCES.find((x) => x.id === id)?.name || id;
const genreLabel = (g) => m(`discover.genre.${g}`, null, GENRE_FB[g] || g);
const moodLabel = (x) => m(`discover.mood.${x}`, null, MOOD_FB[x] || x);

/** Open a link in the desktop's browser (a new tab outside the desktop). */
function openLink(url) {
  if (!url) return;
  void Promise.resolve(openUrl(url)).then((ok) => {
    if (!ok) { try { window.open?.(url, '_blank', 'noopener'); } catch (_) { /* no browser */ } }
  }).catch(() => {});
}

/** A Discover result or a stored stream row, in one shape. */
function dItem(x) {
  return {
    did: x.discover_id || x.id,
    source: x.source || '',
    title: x.title || '',
    artist: x.artist || '',
    artistId: x.artist_id || '',
    album: x.album || '',
    art: x.artwork || x.cover_url || '',
    duration: x.duration_s ?? Math.round((x.duration_ms || 0) / 1000),
    license: x.license || '',
    licenseUrl: x.license_url || '',
    pageUrl: x.page_url || '',
    downloadable: !!x.downloadable,
    favorite: !!x.favorite,
    raw: x,
  };
}

/** The sources this user can browse (Jamendo only with a saved key). */
async function discoverSources() {
  if (ui.sources) return ui.sources;
  try {
    const data = await get('/api/music/discover/sources');
    ui.sources = (data?.sources || []).map((x) => x.id).filter((id) => DISCOVER_VIEWS[id]);
  } catch (_) { ui.sources = ['audius', 'archive']; }
  if (!ui.sources.length) ui.sources = ['audius', 'archive'];
  return ui.sources;
}

function saveDiscover(patch) {
  Object.assign(ui.discover, patch);
  save(STORE.discover, ui.discover);
  if (ui.query && search && !('source' in patch)) {
    ui.query = '';
    search.input.value = '';
  }
  void renderContent();
}

/** The last source picked is the one Discover opens on next time. */
function setDiscoverSource(id) {
  if (!DISCOVER_VIEWS[id] || id === ui.discover.source) return;
  ui.detail = null;
  ui.trail = [];
  saveDiscover({ source: id, view: DISCOVER_VIEWS[id][0].id });
}

/** Discover ids → playable rows (stored on the way), in order. */
async function resolveDiscover(ids) {
  if (!ids?.length) return [];
  const data = await send('/api/music/discover/resolve', { ids });
  return data?.tracks || [];
}

async function playDiscover(items, { start = 0, shuffle = false } = {}) {
  try {
    const rows = await resolveDiscover(items.map((x) => x.did));
    if (!rows.length) { toast(m('toast.trackFailed', null, 'This track could not be played'), { type: 'error' }); return; }
    const want = items[start]?.did;
    const at = Math.max(0, rows.findIndex((r) => r.discover_id === want));
    playTracks(rows, { start: at, shuffle });
  } catch (e) {
    toast(e.message || m('toast.trackFailed', null, 'This track could not be played'), { type: 'error' });
  }
}

async function queueDiscover(items, position) {
  try {
    enqueue(await resolveDiscover(items.map((x) => x.did)), position);
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function favoriteDiscover(item, on, star) {
  try {
    const rows = await resolveDiscover([item.did]);
    await setTrackFavorite(rows, on);
    item.favorite = on;
    star?.classList.toggle('is-on', on);
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

async function downloadDiscover(item) {
  toast(m('discover.downloading', null, 'Downloading'));
  try {
    const res = await send('/api/music/discover/download', { id: item.did });
    toast(m('discover.saved', { path: res?.path || '' }, `Saved to ${res?.path || ''}`));
    void refreshStatus();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

/** Menu entries every streamed track has (results and stored rows). */
/**
 * A streamed track's artist: their page on the source (Audius and Jamendo
 * have one: their tracks, most played first), or, where the source has no
 * artist pages (the Internet Archive), a Discover search for the name.
 */
function openDiscoverArtist(item) {
  if (item.artistId) {
    if (ui.detail?.id === item.artistId) return;
    openDetail({ kind: 'dcollection', id: item.artistId, title: item.artist });
    return;
  }
  if (!item.artist || !search) return;
  ui.detail = null;
  ui.trail = [];
  search.input.value = item.artist;
  ui.query = item.artist;
  renderNav();
  void renderContent();
  syncBack();
}

function streamEntries(item) {
  const out = [
    { type: 'item', label: m('discover.about', null, 'About this track'), icon: 'ui/info', onClick: () => openDetail({ kind: 'dtrack', track: item.raw }) },
  ];
  if (item.downloadable) out.push({ type: 'item', label: m('discover.download', null, 'Download'), icon: 'ui/download', onClick: () => void downloadDiscover(item) });
  if (item.pageUrl) out.push({ type: 'item', label: m('discover.sourcePage', null, 'Open the source page'), icon: 'ui/link', onClick: () => openLink(item.pageUrl) });
  return out;
}

async function discoverMenu(item, items, i, x, y) {
  const rows = () => resolveDiscover([item.did]);
  openContextMenu([
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => void playDiscover(items, { start: i }) },
    { type: 'item', label: m('action.playNext', null, 'Play next'), icon: 'ui/forward', onClick: () => void queueDiscover([item], 'next') },
    { type: 'item', label: m('action.addToQueue', null, 'Add to queue'), icon: 'ui/list-ordered', onClick: () => void queueDiscover([item], 'end') },
    { type: 'submenu', label: m('action.addToPlaylist', null, 'Add to playlist'), icon: 'ui/plus', items: await playlistMenuItems(rows) },
    {
      type: 'item',
      label: item.favorite ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite'),
      icon: 'ui/star',
      onClick: () => void favoriteDiscover(item, !item.favorite),
    },
    ...(item.artist && ui.detail?.id !== item.artistId
      ? [{ type: 'item', label: m('action.goToArtist', null, 'Go to artist'), icon: 'ui/user', onClick: () => openDiscoverArtist(item) }]
      : []),
    { type: 'separator' },
    ...streamEntries(item),
  ], x, y);
}

function thumb(src, iconName = 'ui/music') {
  const art = document.createElement('span');
  art.className = 'music-track-art';
  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.loading = 'lazy';
    img.onerror = () => { img.remove(); art.appendChild(icon(iconName, { size: 14 })); };
    art.appendChild(img);
  } else {
    art.appendChild(icon(iconName, { size: 14 }));
  }
  return art;
}

/** Discover tracks: artwork, title, artist and licence, duration, star, menu. */
function discoverList(raw) {
  const items = raw.map(dItem);
  const el = document.createElement('div');
  el.className = 'music-tracks';
  el.setAttribute('role', 'list');
  items.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'music-track music-track--art';
    row.setAttribute('role', 'listitem');
    row.tabIndex = 0;
    row.dataset.discoverId = item.did;
    row.classList.toggle('is-current', currentTrack()?.discover_id === item.did);
    const main = document.createElement('div');
    main.className = 'music-row-main';
    const name = document.createElement('div');
    name.className = 'music-row-title';
    name.textContent = item.title;
    const sub = document.createElement('div');
    sub.className = 'music-row-sub';
    // The artist opens their tracks (not on their own page, where it would
    // open itself again).
    if (item.artist && ui.detail?.id !== item.artistId) {
      const who = document.createElement('button');
      who.type = 'button';
      who.className = 'music-row-link';
      who.textContent = item.artist;
      who.title = m('action.goToArtist', null, 'Go to artist');
      who.addEventListener('click', (e) => { e.stopPropagation(); openDiscoverArtist(item); });
      who.addEventListener('keydown', (e) => e.stopPropagation());
      sub.append(who);
      if (item.license) {
        const lic = document.createElement('span');
        lic.textContent = ` · ${item.license}`;
        sub.append(lic);
      }
    } else {
      sub.textContent = [item.artist || unknownArtist(), item.license].filter(Boolean).join(' · ');
    }
    main.append(name, sub);
    const dur = document.createElement('span');
    dur.className = 'music-track-dur';
    dur.textContent = item.duration ? clock(item.duration) : '';
    const fav = toolButton('ui/star', item.favorite ? m('action.unfavorite', null, 'Remove from favourites') : m('action.favorite', null, 'Favourite'), (e) => {
      e?.stopPropagation?.();
      void favoriteDiscover(item, !item.favorite, fav);
    });
    fav.classList.add('music-fav');
    fav.classList.toggle('is-on', item.favorite);
    const more = toolButton('ui/more', m('action.more', null, 'More'), (e) => {
      e?.stopPropagation?.();
      const r = more.getBoundingClientRect();
      void discoverMenu(item, items, i, r.left, r.bottom);
    });
    row.append(thumb(item.art), main, dur, fav, more);
    const play = () => void playDiscover(items, { start: i });
    row.addEventListener('click', play);
    row.addEventListener('keydown', (e) => {
      if (e.target !== row) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); }
    });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); void discoverMenu(item, items, i, e.clientX, e.clientY); });
    el.appendChild(row);
  });
  return el;
}

/** One line: the licence (a link to it) or "free to stream" from the source. */
function licenceLine(item) {
  const line = document.createElement('div');
  line.className = 'music-licence';
  line.appendChild(icon('ui/info', { size: 14 }));
  const text = item.license
    ? m('discover.licence', { name: item.license }, `Licence: ${item.license}`)
    : m('discover.streamOnly', { source: sourceName(item.source) }, `Free to stream from ${sourceName(item.source)}`);
  const url = item.licenseUrl || item.pageUrl;
  if (url) {
    const a = document.createElement('a');
    a.className = 'music-licence-link';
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

function discoverView() {
  const list = DISCOVER_VIEWS[ui.discover.source];
  return list.find((v) => v.id === ui.discover.view) || list[0];
}

/** Discover's chips: the source and its views; then genres and moods (tap again to clear). */
function discoverFilterRows() {
  const d = ui.discover;
  const row = filterStrip();
  const f = discoverFilters(d.source, d.view);
  if (f.genres || f.moods) {
    row.appendChild(filterChip(() => [
      f.genres && { title: m('view.genres', null, 'Genres'), values: GENRES, active: d.genre, label: genreLabel, pick: (g) => saveDiscover({ genre: d.genre === g ? null : g }) },
      f.moods && { title: m('discover.moods', null, 'Moods'), values: MOODS, active: d.mood, label: moodLabel, pick: (x) => saveDiscover({ mood: d.mood === x ? null : x }) },
    ].filter(Boolean)));
  }
  if (f.genres && d.genre) row.appendChild(pickedChip(genreLabel(d.genre), () => saveDiscover({ genre: null }), d.genre));
  if (f.moods && d.mood) row.appendChild(pickedChip(moodLabel(d.mood), () => saveDiscover({ mood: null }), d.mood));
  const src = DISCOVER_SOURCES.find((x) => x.id === d.source) || DISCOVER_SOURCES[0];
  const source = chip({ icon: src.icon, label: src.name, onClick: () => sourceMenu(source) });
  source.classList.add('music-source-chip');
  source.dataset.filter = 'source';
  source.setAttribute('aria-haspopup', 'menu');
  source.setAttribute('aria-label', `${m('discover.source', null, 'Source')}: ${src.name}`);
  row.appendChild(source);
  for (const v of DISCOVER_VIEWS[d.source]) {
    const c = chip({ label: viewLabel(v), active: v.id === discoverView().id && !ui.query, onClick: () => saveDiscover({ view: v.id }) });
    c.dataset.view = v.id;
    row.appendChild(c);
  }
  const actions = document.createElement('span');
  actions.className = 'music-strip-actions';
  row.appendChild(actions);
  return [row];
}

function sourceMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  const list = (ui.sources || ['audius', 'archive']).map((id) => DISCOVER_SOURCES.find((x) => x.id === id)).filter(Boolean);
  openContextMenu(list.map((x) => ({
    type: 'item', label: x.name, icon: x.icon, checked: x.id === ui.discover.source, onClick: () => setDiscoverSource(x.id),
  })), r.left, r.bottom);
}

/** The browse query for the current source, view, filters and search. */
function discoverParams(offset, limit) {
  const d = ui.discover;
  const f = discoverFilters(d.source, d.view);
  const p = { source: d.source, lang: getLocale?.() || '', limit, offset: offset || undefined };
  if (ui.query) p.q = ui.query;
  if (d.source === 'archive') p.collection = discoverView().id;
  else if (d.view === 'playlists' || d.view === 'featured') p.view = d.view;
  if (f.genres && d.genre) p.genre = d.genre;
  if (f.moods && d.mood) p.mood = d.mood;
  return p;
}

function collectionMenu(c, x, y) {
  const one = [{ did: c.id }];
  openContextMenu([
    { type: 'item', label: m('action.open', null, 'Open'), icon: 'ui/list', onClick: () => openDetail({ kind: 'dcollection', id: c.id, title: c.title }) },
    { type: 'item', label: m('action.play', null, 'Play'), icon: 'ui/play', onClick: () => void playDiscover(one) },
    { type: 'item', label: m('action.shuffle', null, 'Shuffle'), icon: 'ui/shuffle', onClick: () => void playDiscover(one, { shuffle: true }) },
    { type: 'item', label: m('action.addToQueue', null, 'Add to queue'), icon: 'ui/list-ordered', onClick: () => void queueDiscover(one, 'end') },
    ...(c.page_url ? [{ type: 'separator' }, { type: 'item', label: m('discover.sourcePage', null, 'Open the source page'), icon: 'ui/link', onClick: () => openLink(c.page_url) }] : []),
  ], x, y);
}

/** An album, concert or playlist: a card that opens its track list. */
function collectionCell(c, i) {
  const cell = playCard({
    title: c.title || unknownAlbum(),
    subtitle: [c.artist, c.year].filter(Boolean).join(' · '),
    src: c.artwork,
    fallbackIcon: 'ui/archive',
    position: i + 1,
    onPlay: () => openDetail({ kind: 'dcollection', id: c.id, title: c.title }),
    onMenu: (x, y) => collectionMenu(c, x, y),
  });
  cell.classList.add('music-card--collection');
  cell.dataset.collectionId = c.id;
  return cell;
}

/** A streamed track: a card that plays the grid from there on a tap. */
function discoverCell(item, i, f) {
  const tracks = f.items.filter((x) => x.type === 'track');
  const at = tracks.indexOf(item);
  const cell = playCard({
    title: item.title,
    subtitle: item.artist || unknownArtist(),
    src: item.art,
    duration: item.duration ? clock(item.duration) : '',
    position: i + 1,
    current: currentTrack()?.discover_id === item.did,
    onPlay: () => {
      // A long grid plays a window around the tap (the resolve route stores what it gets).
      const from = tracks.length > 60 ? Math.max(0, at - 10) : 0;
      const list = tracks.slice(from, from + 60);
      void playDiscover(list, { start: at - from });
    },
    onMenu: (x, y) => void discoverMenu(item, tracks, at, x, y),
  });
  cell.dataset.discoverId = item.did;
  return cell;
}

async function renderDiscover(stale) {
  const sources = await discoverSources();
  if (stale()) return null;
  if (!sources.includes(ui.discover.source)) {
    ui.discover.source = 'audius';
    ui.discover.view = DISCOVER_VIEWS.audius[0].id;
    save(STORE.discover, ui.discover);
  }
  if (ui.detail?.kind === 'dcollection') return renderDCollection(ui.detail, stale);
  if (ui.detail?.kind === 'dtrack') return renderDTrack(ui.detail);
  renderFilters();
  const pageSize = ui.discover.source === 'archive' ? ARCHIVE_PAGE : DISCOVER_PAGE;
  const f = startFeed({
    section: 'discover',
    pageSize,
    idOf: (x) => (x.type === 'track' ? x.did : x.c.id),
    cell: (x, i, fd) => (x.type === 'track' ? discoverCell(x, i, fd) : collectionCell(x.c, i)),
    fetchPage: async (offset) => {
      const page = await get(`/api/music/discover/browse?${qs(discoverParams(offset, pageSize))}`);
      const items = [
        ...(page?.tracks || []).map((t) => ({ type: 'track', ...dItem(t) })),
        ...(page?.collections || []).map((c) => ({ type: 'collection', c })),
      ];
      return { items };
    },
    empty: () => statusBox(emptyState({
      icon: 'ui/search',
      title: ui.query ? m('empty.noMatch', { q: ui.query }, `Nothing matched ${ui.query}`) : m('discover.empty', null, 'Nothing found here'),
    })),
    error: (e) => statusBox(emptyState({
      icon: 'ui/warning',
      title: m('error.discover', null, 'The free music sources are out of reach'),
      body: e?.message || m('error.tryAgain', null, 'Try again in a moment'),
    })),
    onPage: () => { if (feed === f) browseHead(); },
  });
  browseHead();
  return f.node;
}

async function renderDCollection(d, stale) {
  const data = await get(`/api/music/discover/collection?${qs({ id: d.id })}`);
  if (stale()) return null;
  const c = data?.collection || {};
  const tracks = data?.tracks || [];
  const items = tracks.map(dItem);
  const total = items.reduce((sum, x) => sum + (x.duration || 0), 0);
  setHead(c.title || d.title || unknownAlbum(), sourceName(c.source), [
    toolButton('ui/play', m('action.playAll', null, 'Play all'), () => void playDiscover(items)),
    toolButton('ui/shuffle', m('action.shuffleAll', null, 'Shuffle all'), () => void playDiscover(items, { shuffle: true })),
    toolButton('ui/list-ordered', m('action.addToQueue', null, 'Add to queue'), () => void queueDiscover(items, 'end')),
  ]);
  const wrap = document.createElement('div');
  wrap.append(
    detailHero({
      src: c.artwork,
      title: c.title || unknownAlbum(),
      meta: [c.artist, c.year, trackCount(tracks.length), total ? longDuration(total * 1000) : ''].filter(Boolean).join(' · '),
    }),
    licenceLine(dItem({ ...c, id: c.id })),
  );
  if (tracks.length) wrap.appendChild(discoverList(tracks));
  else wrap.appendChild(statusBox(emptyState({ icon: 'ui/music', title: m('discover.empty', null, 'Nothing found here') })));
  return wrap;
}

function renderDTrack(d) {
  const item = dItem(d.track || {});
  const actions = [
    toolButton('ui/play', m('action.play', null, 'Play'), () => void playDiscover([item])),
    toolButton('ui/list-ordered', m('action.addToQueue', null, 'Add to queue'), () => void queueDiscover([item], 'end')),
  ];
  if (item.artist) actions.push(toolButton('ui/user', m('action.goToArtist', null, 'Go to artist'), () => openDiscoverArtist(item)));
  if (item.downloadable) actions.push(toolButton('ui/download', m('discover.download', null, 'Download'), () => void downloadDiscover(item)));
  if (item.pageUrl) actions.push(toolButton('ui/link', m('discover.sourcePage', null, 'Open the source page'), () => openLink(item.pageUrl)));
  setHead(item.title, sourceName(item.source), actions);
  const wrap = document.createElement('div');
  wrap.append(
    detailHero({
      src: item.art,
      title: item.title,
      meta: [item.artist || unknownArtist(), item.album, item.duration ? clock(item.duration) : ''].filter(Boolean).join(' · '),
    }),
    licenceLine(item),
  );
  return wrap;
}

/* ── Library status and scans ───────────────────────────────── */

async function refreshStatus() {
  try {
    const data = await get('/api/music/library');
    ui.summary = data?.summary || null;
    const was = ui.scan?.running;
    ui.scan = data?.scan || null;
    if (ui.section === 'library' && headSubEl && !ui.detail && !ui.query) headSubEl.textContent = libraryMeta();
    if (headSubEl) headSubEl.hidden = !headSubEl.textContent;
    if (rescanBtn) rescanBtn.classList.toggle('is-busy', !!ui.scan?.running);
    if (ui.scan?.running) return true;
    if (was) void renderContent();
    return false;
  } catch (_) { return false; }
}

function pollScan() {
  window.clearTimeout(scanTimer);
  scanTimer = window.setTimeout(async () => {
    scanTimer = null;
    if (!tileEl) return;
    if (await refreshStatus()) pollScan();
  }, SCAN_POLL_MS);
}

async function startScan(full) {
  try {
    await send('/api/music/library/scan', { full });
    toast(m('toast.scanStarted', null, 'Looking for new music'));
    await refreshStatus();
    pollScan();
  } catch (e) {
    toast(e.message || m('toast.failed', null, 'That did not work'), { type: 'error' });
  }
}

/* ── AI actions ─────────────────────────────────────────────── */

function numberArg(value, current) {
  if (typeof value === 'number') return value;
  const s = String(value ?? '').trim();
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return current;
  return /^[+-]/.test(s) ? current + n : n;
}

function control(command, value) {
  switch (command) {
    case 'pause': pause(); break;
    case 'resume': resume(); break;
    case 'toggle': togglePlay(); break;
    case 'next': next(true); break;
    case 'previous': previous(); break;
    case 'seek': seekTo(numberArg(value, audio?.currentTime || 0)); break;
    case 'volume': setVolume(numberArg(value, player.volume * 100) / 100); break;
    case 'mute': setMuted(true); break;
    case 'unmute': setMuted(false); break;
    case 'shuffle': setShuffle(value !== false && value !== 'false' && value !== 'off'); break;
    case 'repeat': setRepeat(typeof value === 'string' ? value : value ? 'all' : 'off'); break;
    default: break;
  }
}

async function playIds(ids, { start = 0, shuffle = false } = {}) {
  if (!ids?.length) return;
  const tracks = await fetchTracks(ids);
  if (tracks.length) playTracks(tracks, { start, shuffle: !!shuffle });
}

function refreshAfterTool() {
  void refreshStatus().then((running) => { if (running) pollScan(); });
  void renderContent();
}

async function onAgentAction(a) {
  const d = a.data || {};
  switch (a.action) {
    case 'music_play':
      await playIds(d.track_ids, { start: d.start || 0, shuffle: d.shuffle });
      break;
    case 'music_queue': {
      const tracks = await fetchTracks(d.track_ids || []);
      enqueue(tracks, d.position === 'next' ? 'next' : 'end');
      break;
    }
    case 'music_control':
      control(d.command, d.value);
      break;
    case 'music_stop':
      stop();
      break;
    case 'music_radio_play':
      playStation(stationFrom({ ...d, name: d.station || d.name }), { announce: false });
      break;
    case 'music_favorite':
      for (const tr of player.queue) if ((d.track_ids || []).includes(tr.id)) tr.favorite = !!d.favorite;
      renderPlayer();
      refreshAfterTool();
      break;
    case 'music_radio_favorite':
      if (player.station && d.stationuuid === player.station.stationuuid) player.station.favorite = !!d.favorite;
      renderPlayer();
      if (ui.section === 'radio') void renderContent();
      break;
    case 'music_download':
      toast(m('discover.saved', { path: d.path || '' }, `Saved to ${d.path || ''}`));
      refreshAfterTool();
      break;
    case 'music_playlist_create':
    case 'music_playlist_edit':
    case 'music_library':
    case 'music_lookup':
    case 'music_write_tags':
      refreshAfterTool();
      break;
    default:
      break;
  }
}

function onAgentActions(e) {
  for (const a of e.detail || []) {
    if (!a || typeof a !== 'object' || handledActions.has(a)) continue;
    handledActions.add(a);
    if (a.result !== 'ok' || !String(a.action || '').startsWith('music_')) continue;
    void onAgentAction(a).catch(() => {});
  }
}

/** Old Radio cards still play here once the Radio plugin itself is gone. */
function legacyRadioHandled() {
  try { return !isPluginActive('radio'); } catch (_) { return true; }
}

function stationFromArtifact(artifact, params) {
  const p = params || {};
  if (!p.stream_url) return null;
  return stationFrom({
    stationuuid: p.stationuuid,
    name: p.name || artifact?.title,
    stream_url: p.stream_url,
    favicon: p.favicon || '',
  });
}

function onArtifactAction(e) {
  const { action, artifact } = e.detail || {};
  const tool = action?.tool;
  const legacy = (tool === 'radio_play' || tool === 'radio_stop') && legacyRadioHandled();
  if (tool === 'music_stop' || (legacy && tool === 'radio_stop')) {
    stop();
  } else if (tool === 'music_radio_play' || (legacy && tool === 'radio_play')) {
    const station = stationFromArtifact(artifact, action.params);
    if (station) playStation(station);
  } else if (tool === 'music_play') {
    void playIds(action.params?.track_ids || [], { shuffle: !!action.params?.shuffle });
  }
}

/* ── Migration from the Radio plugin ────────────────────────── */

/** The station last picked in the Radio window becomes the Music window's
 *  station, once. The old key stays while Radio is still installed. */
export function migrateRadioState() {
  if (load(STORE.migrated, false)) return null;
  let station = null;
  try {
    const raw = JSON.parse(localStorage.getItem(LEGACY_STATION_KEY) || 'null');
    if (raw?.streamUrl && !load(STORE.station, null)) {
      station = stationFrom(raw);
      save(STORE.station, station);
    }
  } catch (_) { /* nothing usable */ }
  save(STORE.migrated, true);
  if (legacyRadioHandled()) {
    try { localStorage.removeItem(LEGACY_STATION_KEY); } catch (_) { /* fine */ }
  }
  return station;
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

/** The stylesheet carries the module's version query, so an update never meets a cached old one. */
function stylesheetUrl() {
  try {
    const here = new URL(import.meta.url);
    const url = new URL('./plugin.css', here);
    url.search = here.search;
    return url.pathname.endsWith('/plugin.css') ? url.href : '/plugins/music/plugin.css';
  } catch (_) {
    return '/plugins/music/plugin.css';
  }
}

function ensureStylesheet() {
  const id = 'music-plugin-css';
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

/** Create the Music window. */
export function mountMusicTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  migrateRadioState();

  tileEl = document.createElement('section');
  tileEl.className = 'tile music-tile';
  tileEl.dataset.plugin = MUSIC_PLUGIN;

  /* Window bar */
  const bar = document.createElement('div');
  bar.className = 'music-bar';
  bar.dataset.windowBar = '';
  sectionSwitch = segmented({
    label: m('title', null, 'Music'),
    options: [
      { value: 'home', label: m('section.home', null, 'Home'), icon: 'ui/home' },
      { value: 'library', label: m('section.library', null, 'Library'), icon: 'ui/music' },
      { value: 'radio', label: m('section.radio', null, 'Radio'), icon: 'ui/broadcast' },
      { value: 'discover', label: m('section.discover', null, 'Discover'), icon: 'ui/network' },
    ],
    value: ui.section,
    onChange: (v) => setSection(v),
  });
  sectionSwitch.classList.add('music-sections');
  search = searchBar({
    placeholder: m('search.library', null, 'Songs, albums, artists'),
    onClear: () => { ui.query = ''; renderNav(); void renderContent(); },
  });
  search.classList.add('music-search');
  search.input.addEventListener('input', (e) => {
    window.clearTimeout(searchTimer);
    const value = e.target.value;
    searchTimer = window.setTimeout(() => {
      ui.query = value.trim();
      ui.detail = null;
      ui.trail = [];
      if (ui.query && ui.section === 'home') applySection('library');
      renderNav();
      if (ui.query && ui.section === 'library') panes?.show('content');
      void renderContent();
      syncBack();
    }, 300);
  });
  rescanBtn = toolButton('ui/refresh', m('action.rescan', null, 'Rescan'), () => void startScan(false));
  settingsBtn = toolButton('ui/folder', m('settings.title', null, 'Music folders'), () => openDetail({ kind: 'settings' }));
  discoverSettingsBtn = toolButton('ui/settings', m('settings.page', null, 'Settings'), () => openDetail({ kind: 'settings' }));
  bar.append(sectionSwitch, search, rescanBtn, settingsBtn, discoverSettingsBtn);

  /* Body: navigation rail and content */
  const body = document.createElement('div');
  body.className = 'music-body';
  navEl = document.createElement('nav');
  navEl.className = 'music-nav';
  navEl.setAttribute('aria-label', m('title', null, 'Music'));
  contentEl = document.createElement('div');
  contentEl.className = 'music-content';
  const head = document.createElement('div');
  head.className = 'music-head';
  head.dataset.paneBar = '';
  backBtn = toolButton('ui/arrow-left', m('action.back', null, 'Back'), () => onBack());
  backBtn.classList.add('music-back');
  const headText = document.createElement('div');
  headText.className = 'music-head-text';
  headTitleEl = document.createElement('div');
  headTitleEl.className = 'music-head-title';
  headSubEl = document.createElement('div');
  headSubEl.className = 'music-head-sub';
  headText.append(headTitleEl, headSubEl);
  headActionsEl = document.createElement('div');
  headActionsEl.className = 'music-head-actions';
  head.append(backBtn, headText, headActionsEl);
  filtersEl = document.createElement('div');
  filtersEl.className = 'music-filters';
  filtersEl.hidden = true;
  scrollEl = document.createElement('div');
  scrollEl.className = 'music-scroll';
  scrollEl.addEventListener('scroll', () => maybeMore(), { passive: true });
  contentEl.append(head, filtersEl, scrollEl);
  body.append(navEl, contentEl, buildQueue());
  bodyEl = body;
  body.addEventListener('pane:change', () => syncBack());

  tileEl.append(bar, body, buildPlayer());

  // Restore: the last station (from the Radio window too) or the last queue.
  const station = load(STORE.station, null);
  if (station?.streamUrl && player.kind === 'none') {
    player.kind = 'station';
    player.station = stationFrom(station);
  }
  setSection(ui.section);
  renderPlayer();
  restoring = restoreQueue();
  void refreshStatus().then((running) => {
    if (running) pollScan();
    if (ui.section === 'library' && !ui.detail && !ui.query) void renderContent();
  });
  wireMediaSession();
  catchUpAgentActions();
  const hit = takeHandOff();
  if (hit) void showSearchHit(hit);
  return tileEl;
}

/** Actions from the same answer that opened this window (it was wired late). */
function catchUpAgentActions() {
  const last = window.__lastAgentActions;
  if (Array.isArray(last) && last.length) onAgentActions({ detail: last });
}

/**
 * Drop the window. Closing it while something plays keeps the sound on
 * (`reason: 'close'`, from the shell's close button): the player carries on
 * without the window and the desktop widget drives it. Turning the plugin
 * off, or a new version replacing this module, stops it.
 */
export function unmountMusicTile({ reason } = {}) {
  const keepPlaying = reason === 'close' && player.playing;
  if (!keepPlaying) {
    halt();
    window.clearInterval(reportTimer);
    reportTimer = null;
  }
  window.clearTimeout(scanTimer);
  window.clearTimeout(searchTimer);
  cancelAnimationFrame(titleFrame);
  titleFrame = 0;
  lastTitle = null;
  glowSrc = undefined;
  panes?.destroy?.();
  releaseDetailBack?.();
  releaseDetailBack = null;
  panesKind = '';
  feed = null;
  shownBrowse = null;
  ui.browse = {};
  tileEl?.remove();
  tileEl = null;
  navEl = null;
  contentEl = null;
  scrollEl = null;
  filtersEl = null;
  bodyEl = null;
  panes = null;
  queueEl = null;
  queueListEl = null;
  sectionSwitch = null;
  search = null;
  rescanBtn = null;
  settingsBtn = null;
  discoverSettingsBtn = null;
  for (const k of Object.keys(P)) delete P[k];
  scheduleReport();
  publishPlayer();
}

export function getMusicTileElement() {
  return tileEl;
}

/** Wait (briefly) for the window to mount after a hand-off woke it. */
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
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: MUSIC_PLUGIN } }));
  let tracks = [];
  try {
    const data = await send('/api/music/open', { paths });
    tracks = data?.tracks || [];
  } catch (_) { /* answered below */ }
  if (!tracks.length) {
    toast(m('toast.trackFailed', null, 'This track could not be played'), { type: 'error' });
    return;
  }
  await whenMounted();
  // The saved queue comes back first, so it is kept after the file.
  await restoring.catch(() => {});
  playNow(tracks);
}

/* ── Opening a playlist or a station from outside (the launcher's search) ── */

/** The search hit's args (`{ playlist }` or `{ station }`), if any. */
function searchHitOf(d) {
  if (!d || d.name !== MUSIC_PLUGIN) return null;
  if (typeof d.playlist === 'string' && d.playlist) return { playlist: d.playlist };
  if (typeof d.station === 'string' && d.station) return { station: d.station };
  if (d.resume === 'track' || d.resume === 'station') {
    return { resume: d.resume, track: typeof d.track === 'string' && d.track ? d.track : null };
  }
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

/** Open a playlist, or play a saved station on the Radio favourites. */
async function showSearchHit(hit) {
  if (!tileEl) return;
  if (hit.resume) { await resumeFromWidget(hit); return; }
  if (hit.playlist) {
    if (ui.detail?.kind === 'playlist' && ui.detail.id === hit.playlist) panes?.show('content');
    else openDetail({ kind: 'playlist', id: hit.playlist });
    return;
  }
  const mine = await loadMine();
  const station = [...mine.favorites, ...mine.recent].find((s) => s.stationuuid === hit.station);
  if (!tileEl) return;
  ui.radio.filter = 'favorites';
  ui.radio.tag = null;
  save(STORE.radio, ui.radio);
  setSection('radio');
  if (!station) return;
  // The saved queue comes back first, so the station is not replaced by it.
  await restoring.catch(() => {});
  if (tileEl) playStation(station);
}

let lastResume = 0;

/** The widget's play while the window was closed (`{ resume, track }`):
 *  carry on with what played last, once (mount and focus both deliver it). */
async function resumeFromWidget(hit) {
  if (Date.now() - lastResume < 3000) return;
  lastResume = Date.now();
  await restoring.catch(() => {});
  if (!tileEl || player.playing) return;
  if (hit.resume === 'track' && player.queue.length) {
    const at = hit.track ? player.queue.findIndex((tr) => tr.id === hit.track) : player.index;
    if (at >= 0) {
      playIndex(at, { position: at === player.index ? player.resumeAt : 0 });
      return;
    }
  }
  if (hit.resume === 'station' && player.kind !== 'station') {
    const saved = load(STORE.station, null);
    if (saved?.streamUrl) { playStation(stationFrom(saved), { announce: false }); return; }
  }
  if (hit.resume === 'track' && hit.track) {
    const tracks = await fetchTracks([hit.track]).catch(() => []);
    if (tracks.length && tileEl) playNow(tracks);
    return;
  }
  togglePlay();
}

let wired = false;
export function wireMusicEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('artifact:action', onArtifactAction);
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('music:command', onWidgetCommand);
  window.addEventListener('plugin:focus', (e) => {
    const hit = searchHitOf(e.detail);
    if (!hit || !tileEl) return;
    if (window.__pendingPluginFocus?.name === MUSIC_PLUGIN) window.__pendingPluginFocus = null;
    void showSearchHit(hit);
  });
  onOpenFromFiles(MUSIC_PLUGIN, (d) => openFromFiles(d));
}

/** Entries core splices into this window's right-click menu. */
export function musicContextMenu() {
  const active = !!currentTrack() || (player.kind === 'station' && !!player.station);
  return [
    {
      type: 'item',
      label: player.playing ? m('action.pause', null, 'Pause') : m('action.play', null, 'Play'),
      icon: player.playing ? 'ui/pause' : 'ui/play',
      disabled: !active && !player.queue.length,
      onClick: () => togglePlay(),
    },
    { type: 'item', label: m('action.next', null, 'Next'), icon: 'ui/skip-next', disabled: !currentTrack(), onClick: () => next(true) },
    { type: 'item', label: m('action.previous', null, 'Previous'), icon: 'ui/skip-previous', disabled: !currentTrack(), onClick: () => previous() },
    { type: 'item', label: m('action.stop', null, 'Stop'), icon: 'ui/stop', disabled: !active, onClick: () => stop() },
    { type: 'separator' },
    { type: 'item', label: m('action.queue', null, 'Queue'), icon: 'ui/list-ordered', onClick: () => toggleQueue(true) },
    { type: 'item', label: m('action.rescan', null, 'Rescan'), icon: 'ui/refresh', onClick: () => void startScan(false) },
  ];
}

/** For tests: the player's state, read only. */
export function _playerState() {
  return { ...player, queue: player.queue.map((tr) => tr.id) };
}

export default {
  name: MUSIC_PLUGIN,
  icon: 'ui/music',
  mount: mountMusicTile,
  unmount: unmountMusicTile,
  getElement: getMusicTileElement,
  wireEvents: wireMusicEvents,
  contextMenu: musicContextMenu,
  widgetControl,
};
