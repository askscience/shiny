/**
 * widget.js: Traveler's desktop widget (see docs/core/widgets.md for the
 * contract and widgets.json for its sizes).
 *
 *   trip  2x2  the place you are at, the distance covered today, the speed
 *              when moving (the trip's name in the head)
 *         4x2  the place on the left, today's distance and the speed (or
 *              when the position was last seen) on the right
 *         4x4  the same, with the last diary entry under it
 *
 * Data comes from the core travel routes (the traveler window is the core's
 * map): `GET /api/trips/active`, today's points from `GET
 * /api/locations?since=` (the newest is the position; with none today, the
 * last one ever), the place name from `GET /api/map/reverse` (cached per
 * ~100 m, so Nominatim is asked rarely) and `GET /api/diary?limit=1` at 4x4.
 * Points are stored by the map window's browser geolocation while a trip is
 * active; its live `gps:update` events move the position and the speed
 * between reloads. (The server's gpsd reader, with its mock walk round
 * Paris when no gpsd runs, is not exposed over HTTP, so it does not reach
 * the widget.) Reloads every minute while visible; a tap opens Traveler.
 */
import { widgetEmpty, widgetHead, widgetStylesheet } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';

const REFRESH_MS = 60000;
/** A position older than this is "last seen", not "here". */
const FRESH_MS = 10 * 60000;
/** Slower than this (m/s, about 3 km/h) is standing still. */
const MOVING_MS = 0.8;
const PLACE_CACHE_KEY = 'traveler.widget.places';
const PLACE_CACHE_MAX = 40;

const w = (key, params, fallback) => t(`plugin.traveler.widget.${key}`, params, fallback);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** SQLite's `YYYY-MM-DD HH:MM:SS` (UTC) as a Date, and back. */
function sqlDate(text) {
  if (!text) return null;
  const d = new Date(`${String(text).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}
function sqlStamp(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function metersBetween(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Metres along points (any order), leaving out GPS jitter and jumps. */
function distance(points) {
  const list = points
    .map((p) => ({ lat: Number(p.latitude), lon: Number(p.longitude), at: sqlDate(p.timestamp)?.getTime() || 0 }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
    .sort((a, b) => a.at - b.at);
  let total = 0;
  for (let i = 1; i < list.length; i += 1) {
    const d = metersBetween(list[i - 1].lat, list[i - 1].lon, list[i].lat, list[i].lon);
    if (d >= 3 && d <= 30000) total += d;
  }
  return total;
}

function unit(value, name, digits = 0) {
  try {
    return new Intl.NumberFormat(getLocale(), { style: 'unit', unit: name, maximumFractionDigits: digits }).format(value);
  } catch (_) {
    const short = { kilometer: 'km', meter: 'm', 'kilometer-per-hour': 'km/h' }[name] || '';
    return `${Number(value).toFixed(digits)} ${short}`;
  }
}

function formatDistance(m) {
  return m < 1000 ? unit(Math.round(m / 10) * 10, 'meter') : unit(m / 1000, 'kilometer', m < 100000 ? 1 : 0);
}

function ago(date, now = Date.now()) {
  if (!date) return '';
  const secs = Math.round((date.getTime() - now) / 1000);
  const abs = Math.abs(secs);
  let rtf;
  try { rtf = new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' }); } catch (_) { return ''; }
  if (abs < 60) return rtf.format(0, 'second');
  if (abs < 3600) return rtf.format(Math.round(secs / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(secs / 3600), 'hour');
  return rtf.format(Math.round(secs / 86400), 'day');
}

function diaryDate(text) {
  const d = new Date(`${text}T12:00:00`);
  if (Number.isNaN(d.getTime())) return String(text || '');
  try { return d.toLocaleDateString(getLocale(), { weekday: 'short', day: 'numeric', month: 'short' }); } catch (_) { return String(text); }
}

/** The entry as plain text: no markdown marks. */
function plainText(md) {
  return String(md || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ── Place names, cached per ~100 m ─────────────────────────── */

const places = new Map();
let placesLoaded = false;

function placeKey(lat, lon) {
  return `${lat.toFixed(3)},${lon.toFixed(3)}`;
}

function loadPlaces() {
  if (placesLoaded) return;
  placesLoaded = true;
  try {
    const raw = JSON.parse(window.localStorage.getItem(PLACE_CACHE_KEY) || '[]');
    if (Array.isArray(raw)) for (const [k, v] of raw) if (typeof k === 'string' && v) places.set(k, v);
  } catch (_) { /* none */ }
}

function keepPlace(key, value) {
  places.delete(key);
  places.set(key, value);
  while (places.size > PLACE_CACHE_MAX) places.delete(places.keys().next().value);
  try { window.localStorage.setItem(PLACE_CACHE_KEY, JSON.stringify([...places])); } catch (_) { /* storage blocked */ }
}

/** `{ name, area }` from a reverse-geocoded place. */
function placeLines(geo) {
  const parts = String(geo?.display_name || '').split(',').map((s) => s.trim()).filter((s) => s && !/^\d[\d\s-]*$/.test(s));
  const name = String(geo?.name || '').trim() || parts[0] || '';
  const rest = parts.filter((s) => s !== name);
  return { name, area: rest.slice(0, 2).join(', ') };
}

const inflight = new Map();
async function lookupPlace(lat, lon) {
  loadPlaces();
  const key = placeKey(lat, lon);
  if (places.has(key)) return places.get(key);
  if (inflight.has(key)) return inflight.get(key);
  const job = (async () => {
    const res = await apiFetch(`/api/map/reverse?lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}`, { authRedirect: false });
    const lines = placeLines(res?.data);
    if (lines.name && lines.name !== 'Unknown') keepPlace(key, lines);
    return lines;
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

/* ── The widget ─────────────────────────────────────────────── */

const trip = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'traveler-widget-css');
    root.classList.add('traveler-w');
    let size = ctx.size;
    let active = null;
    let here = null; // { lat, lon, speed, at }
    let today = 0;
    let diary = null;
    let place = null;
    let loaded = false;
    let failed = false;
    let timer = 0;
    let gen = 0;
    let dead = false;

    async function resolvePlace() {
      if (!here) return;
      const key = placeKey(here.lat, here.lon);
      loadPlaces();
      if (places.has(key)) { place = places.get(key); return; }
      try {
        const lines = await lookupPlace(here.lat, here.lon);
        if (dead || !here || placeKey(here.lat, here.lon) !== key) return;
        place = lines;
        draw();
      } catch (_) { /* coordinates stay */ }
    }

    async function load() {
      const my = ++gen;
      const midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      try {
        const [tripRes, todayRes, diaryRes] = await Promise.all([
          apiFetch('/api/trips/active', { authRedirect: false }),
          apiFetch(`/api/locations?since=${encodeURIComponent(sqlStamp(midnight))}&limit=2000`, { authRedirect: false }),
          size.h >= 4 ? apiFetch('/api/diary?limit=1', { authRedirect: false }).catch(() => null) : Promise.resolve(null),
        ]);
        let points = todayRes?.data || [];
        let latest = points[0] || null;
        if (!latest) {
          const lastRes = await apiFetch('/api/locations?limit=1', { authRedirect: false });
          latest = lastRes?.data?.[0] || null;
          points = [];
        }
        if (my !== gen) return;
        active = tripRes?.data || null;
        today = distance(points);
        if (diaryRes) diary = diaryRes?.data?.[0] || null;
        const at = sqlDate(latest?.timestamp)?.getTime() || 0;
        // A live fix from the browser wins over an older stored point.
        if (latest && (!here || here.at <= at)) {
          here = { lat: Number(latest.latitude), lon: Number(latest.longitude), speed: latest.speed ?? null, at };
        }
        failed = false;
      } catch (_) {
        if (my !== gen) return;
        failed = !loaded;
      }
      loaded = true;
      if (here) {
        const key = placeKey(here.lat, here.lon);
        loadPlaces();
        if (places.has(key)) place = places.get(key);
      }
      draw();
      void resolvePlace();
    }

    function moving() {
      return !!here && Date.now() - here.at < 3 * 60000 && Number(here.speed) > MOVING_MS;
    }

    function speedBox() {
      if (moving()) {
        const box = el('div', 'traveler-w-speed');
        box.append(el('span', 'traveler-w-speed-value', unit(Number(here.speed) * 3.6, 'kilometer-per-hour')));
        return box;
      }
      return null;
    }

    function placeBlock() {
      const box = el('div', 'traveler-w-place');
      const name = place?.name || (here ? `${here.lat.toFixed(4)}, ${here.lon.toFixed(4)}` : '');
      box.append(el('span', 'traveler-w-place-name', name));
      const stale = here && Date.now() - here.at > FRESH_MS;
      const sub = stale
        ? w('lastSeen', { when: ago(new Date(here.at)) }, `Last seen ${ago(new Date(here.at))}`)
        : (place?.area || '');
      if (sub) box.append(el('span', 'traveler-w-place-area', sub));
      return box;
    }

    function todayBlock() {
      const box = el('div', 'traveler-w-today');
      box.append(el('span', 'traveler-w-today-value', formatDistance(today)));
      box.append(el('span', 'traveler-w-today-label', w('today', null, 'Today')));
      return box;
    }

    function diaryBlock() {
      const box = el('div', 'traveler-w-diary');
      const head = el('div', 'traveler-w-diary-head');
      head.append(el('span', '', w('diary', null, 'Diary')));
      if (diary?.date) head.append(el('span', 'traveler-w-diary-date', diaryDate(diary.date)));
      box.append(head);
      if (!diary) {
        box.append(el('p', 'traveler-w-diary-empty', w('noDiary', null, 'No diary entries yet')));
        return box;
      }
      if (diary.title) box.append(el('span', 'traveler-w-diary-title', plainText(diary.title)));
      box.append(el('p', 'traveler-w-diary-text', plainText(diary.summary || diary.content_markdown)));
      return box;
    }

    function draw() {
      if (dead) return;
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const label = active?.name || w('title', null, 'Traveler');
      const speed = speedBox();
      root.append(widgetHead({ icon: active ? 'ui/navigator' : 'apps/traveler', label, trailing: size.w < 4 ? speed : null }));
      if (!loaded) return;
      if (failed || !here) {
        if (size.h >= 4 && !failed) {
          const empty = el('div', 'traveler-w-top');
          empty.append(widgetEmpty({
            icon: 'ui/pin',
            text: w('noPosition', null, 'No position yet'),
            action: { label: w('open', null, 'Open Traveler'), onClick: () => ctx.open() },
          }));
          root.append(empty, diaryBlock());
          return;
        }
        root.append(widgetEmpty({
          icon: 'ui/pin',
          text: failed ? w('unavailable', null, 'Traveler not available') : w('noPosition', null, 'No position yet'),
          action: failed ? null : { label: w('open', null, 'Open Traveler'), onClick: () => ctx.open() },
        }));
        return;
      }
      const top = el('div', 'traveler-w-top');
      top.append(placeBlock());
      const stats = el('div', 'traveler-w-stats');
      stats.append(todayBlock());
      if (size.w >= 4 && speed) stats.append(speed);
      top.append(stats);
      root.append(top);
      if (size.h >= 4) root.append(diaryBlock());
    }

    function tick() {
      clearTimeout(timer);
      void load();
      timer = setTimeout(tick, REFRESH_MS);
    }

    // The map window's browser geolocation, live.
    const onGps = (e) => {
      const d = e.detail || {};
      const lat = Number(d.lat);
      const lon = Number(d.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      const moved = !here || metersBetween(here.lat, here.lon, lat, lon) > 25;
      const before = here ? placeKey(here.lat, here.lon) : '';
      here = { lat, lon, speed: d.speed ?? null, at: Date.now() };
      const key = placeKey(lat, lon);
      if (key !== before) {
        loadPlaces();
        place = places.get(key) || null;
      }
      if (!ctx.visible()) return;
      loaded = true;
      draw();
      if (moved) void resolvePlace();
    };
    const onClick = () => ctx.open();
    window.addEventListener('gps:update', onGps);
    root.addEventListener('click', onClick);
    const off = ctx.onVisible((on) => { if (on) tick(); else clearTimeout(timer); });
    draw();
    if (ctx.visible()) tick(); else void load();

    return {
      resize(next) {
        const needDiary = next.h >= 4 && size.h < 4;
        size = next;
        draw();
        if (needDiary) void load();
      },
      unmount() {
        dead = true;
        gen += 1;
        clearTimeout(timer);
        timer = 0;
        off();
        window.removeEventListener('gps:update', onGps);
        root.removeEventListener?.('click', onClick);
      },
    };
  },
};

export default { trip };
