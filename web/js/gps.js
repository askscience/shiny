/**
 * gps.js — the desktop's one source of "where am I".
 *
 * Fixes come from, in the order the source preference allows:
 *   - `device`: the browser's geolocation. On a phone that is the phone's
 *     own GPS; in the kiosk it is whatever the system offers (GeoClue).
 *   - `host`: the machine LiteAura runs on, through gpsd on the server
 *     (`GET /api/gps`, polled; `available` only for a real, recent fix).
 *   - `manual`: a place the user set by hand ("I am here"), used only when
 *     no live source answers.
 * `auto` (the default) prefers the device on a phone and the host on a
 * computer, and falls back to the other. There is no invented position:
 * with no source `getCurrentPosition()` is null and the state says why.
 *
 * Events on `window`:
 *   - `gps:update` `{ lat, lon, heading, speed, altitude, accuracy, source, ts }`
 *   - `gps:state`  `{ state: 'off'|'searching'|'live'|'manual'|'denied'|'unavailable', source }`
 *
 * While a trip is active a point is posted every 30 s (`/api/locations`).
 */
import { apiFetch } from './api.js';

const SUBMIT_INTERVAL_MS = 30000;
const DEVICE_OPTS = { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 };
const DEVICE_OPTS_NAV = { enableHighAccuracy: true, maximumAge: 0, timeout: 8000 };
const HOST_POLL_MS = 5000;
const HOST_POLL_NAV_MS = 1000;
/** A source that has been quiet this long hands over to the next one. */
const STALE_MS = 20000;

const SOURCE_KEY = 'gps.source';
const MANUAL_KEY = 'gps.manual';
const LAST_KEY = 'gps.last';

let running = false;
let highFrequency = false;
let watchId = null;
let hostTimer = null;
let hostAvailable = null; // null = not asked yet
let deviceDenied = false;
let lastFix = null;
let lastFixAt = 0;
let state = 'off';
let activeTripId = null;
let lastSubmit = 0;

const isPhone = () => typeof document !== 'undefined' && document.documentElement.dataset.phone === '1';

/** The user's preference: auto | device | host | manual. */
export function getGpsSource() {
  try {
    const v = localStorage.getItem(SOURCE_KEY);
    return ['auto', 'device', 'host', 'manual'].includes(v) ? v : 'auto';
  } catch (_) {
    return 'auto';
  }
}

export function setGpsSource(source) {
  try { localStorage.setItem(SOURCE_KEY, source); } catch (_) { /* not kept */ }
  if (running) {
    stopGpsTracking();
    startGpsTracking();
  }
}

/** A place set by hand, or null. */
export function getManualPosition() {
  try {
    const v = JSON.parse(localStorage.getItem(MANUAL_KEY) || 'null');
    return Number.isFinite(v?.lat) && Number.isFinite(v?.lon) ? v : null;
  } catch (_) {
    return null;
  }
}

/** Set (or clear, with null) the hand-set place. */
export function setManualPosition(place) {
  try {
    if (place) localStorage.setItem(MANUAL_KEY, JSON.stringify({ lat: place.lat, lon: place.lon, name: place.name || '' }));
    else localStorage.removeItem(MANUAL_KEY);
  } catch (_) { /* not kept */ }
  if (place && (getGpsSource() === 'manual' || state !== 'live')) emitManual();
}

/** The latest fix (live or hand-set), or null when nothing is known. */
export function getCurrentPosition() {
  return lastFix ? { ...lastFix } : null;
}

/** The last live fix of an earlier session, to open a map near it. */
export function getLastKnownPosition() {
  if (lastFix) return { ...lastFix };
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) || 'null');
    return Number.isFinite(v?.lat) && Number.isFinite(v?.lon) ? v : null;
  } catch (_) {
    return null;
  }
}

export function getGpsState() {
  return { state, source: lastFix?.source || null };
}

function setState(next, source = lastFix?.source || null) {
  if (next === state) return;
  state = next;
  window.dispatchEvent(new CustomEvent('gps:state', { detail: { state, source } }));
}

export function metersBetween(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function bearingBetween(lat1, lon1, lat2, lon2) {
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2 * Math.PI / 180);
  const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180)
    - Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}

let headingFrom = null;
let derivedHeading = null;

/** A heading from movement when the source gives none. */
function headingFor(lat, lon, given) {
  if (Number.isFinite(given)) return given;
  if (!headingFrom) {
    headingFrom = { lat, lon };
    return derivedHeading;
  }
  if (metersBetween(headingFrom.lat, headingFrom.lon, lat, lon) < 3) return derivedHeading;
  derivedHeading = bearingBetween(headingFrom.lat, headingFrom.lon, lat, lon);
  headingFrom = { lat, lon };
  return derivedHeading;
}

function emit(fix) {
  lastFix = fix;
  lastFixAt = Date.now();
  if (fix.source !== 'manual') {
    try { localStorage.setItem(LAST_KEY, JSON.stringify({ lat: fix.lat, lon: fix.lon, ts: fix.ts })); } catch (_) { /* not kept */ }
  }
  setState(fix.source === 'manual' ? 'manual' : 'live', fix.source);
  window.dispatchEvent(new CustomEvent('gps:update', { detail: { ...fix } }));
  if (fix.source !== 'manual') void submitLocation(fix);
}

function emitManual() {
  const place = getManualPosition();
  if (!place) return false;
  emit({ lat: place.lat, lon: place.lon, heading: null, speed: null, altitude: null, accuracy: null, source: 'manual', name: place.name, ts: Date.now() });
  return true;
}

/** Which live sources to use, best first. */
function order() {
  const pref = getGpsSource();
  if (pref === 'device') return ['device'];
  if (pref === 'host') return ['host'];
  if (pref === 'manual') return [];
  return isPhone() ? ['device', 'host'] : ['host', 'device'];
}

/** Is `source` the one that should speak now? A lower one only fills in
 *  while every better one is quiet. */
function allowed(source) {
  const sources = order();
  const rank = sources.indexOf(source);
  if (rank < 0) return false;
  if (!lastFix || lastFix.source === 'manual' || lastFix.source === source) return true;
  const current = sources.indexOf(lastFix.source);
  return current < 0 || rank < current || Date.now() - lastFixAt > STALE_MS;
}

function startDevice() {
  if (watchId != null || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      deviceDenied = false;
      if (!allowed('device')) return;
      const { latitude: lat, longitude: lon, heading, speed, altitude, accuracy } = pos.coords;
      emit({ lat, lon, heading: headingFor(lat, lon, heading), speed, altitude, accuracy, source: 'device', ts: pos.timestamp || Date.now() });
    },
    (err) => {
      if (err?.code === 1) deviceDenied = true;
      settleState();
    },
    highFrequency ? DEVICE_OPTS_NAV : DEVICE_OPTS,
  );
}

function stopDevice() {
  if (watchId != null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

async function pollHost() {
  try {
    const res = await apiFetch('/api/gps', { authRedirect: false });
    const d = res?.data || res;
    hostAvailable = !!d?.available;
    const f = d?.fix;
    if (hostAvailable && f && Number.isFinite(f.lat) && Number.isFinite(f.lon) && allowed('host')) {
      emit({
        lat: f.lat, lon: f.lon,
        heading: headingFor(f.lat, f.lon, f.heading),
        speed: f.speed ?? null, altitude: f.alt ?? null, accuracy: f.accuracy ?? null,
        source: 'host', ts: Date.now(),
      });
    }
  } catch (_) {
    hostAvailable = false;
  }
  settleState();
}

function startHost() {
  if (hostTimer) return;
  void pollHost();
  hostTimer = setInterval(() => void pollHost(), highFrequency ? HOST_POLL_NAV_MS : HOST_POLL_MS);
}

function stopHost() {
  clearInterval(hostTimer);
  hostTimer = null;
}

/** With no live fix: fall back to the hand-set place, or say why not. */
function settleState() {
  if (!running) return;
  if (lastFix && lastFix.source !== 'manual' && Date.now() - lastFixAt < STALE_MS) return;
  if (emitManual()) return;
  const sources = order();
  const deviceOut = !sources.includes('device') || deviceDenied || !navigator.geolocation;
  const hostOut = !sources.includes('host') || hostAvailable === false;
  if (deviceOut && hostOut) setState(deviceDenied ? 'denied' : 'unavailable', null);
  else setState('searching', null);
}

export function startGpsTracking() {
  if (running) return;
  running = true;
  const sources = order();
  if (sources.includes('device')) startDevice();
  if (sources.includes('host')) startHost();
  if (!sources.length) {
    if (!emitManual()) setState('unavailable', null);
    return;
  }
  setState(lastFix ? state : 'searching');
  settleState();
}

export function stopGpsTracking() {
  running = false;
  stopDevice();
  stopHost();
  setState('off', null);
}

/** Navigation wants fresh fixes as fast as the sources give them. */
export function setHighFrequencyGps(on) {
  if (highFrequency === on) return;
  highFrequency = on;
  if (running) {
    stopDevice();
    stopHost();
    const sources = order();
    if (sources.includes('device')) startDevice();
    if (sources.includes('host')) startHost();
  }
}

/** Ask every source for a fix now (the locate button). Resolves with it, or null. */
export function requestFix({ timeoutMs = 12000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (fix) => {
      if (done) return;
      done = true;
      window.removeEventListener('gps:update', onUpdate);
      clearTimeout(timer);
      resolve(fix);
    };
    const onUpdate = (e) => finish(e.detail);
    const timer = setTimeout(() => finish(lastFix ? { ...lastFix } : null), timeoutMs);
    window.addEventListener('gps:update', onUpdate);
    if (!running) startGpsTracking();
    const sources = order();
    if (sources.includes('host')) void pollHost();
    if (sources.includes('device') && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const { latitude: lat, longitude: lon, heading, speed, altitude, accuracy } = pos.coords;
          if (allowed('device')) emit({ lat, lon, heading: headingFor(lat, lon, heading), speed, altitude, accuracy, source: 'device', ts: Date.now() });
        },
        (err) => { if (err?.code === 1) deviceDenied = true; settleState(); },
        DEVICE_OPTS_NAV,
      );
    }
    if (!sources.length && emitManual()) finish({ ...lastFix });
  });
}

async function submitLocation(fix) {
  const now = Date.now();
  if (now - lastSubmit < SUBMIT_INTERVAL_MS || !activeTripId) return;
  lastSubmit = now;
  try {
    await apiFetch('/api/locations', {
      method: 'POST',
      body: JSON.stringify({
        latitude: fix.lat,
        longitude: fix.lon,
        heading: fix.heading ?? undefined,
        speed: fix.speed ?? undefined,
        altitude: fix.altitude ?? undefined,
        trip_id: activeTripId,
      }),
    });
  } catch (_) { /* the next point retries */ }
}

export async function refreshActiveTrip() {
  try {
    const res = await apiFetch('/api/trips/active');
    activeTripId = res.data?.id || null;
    return res.data;
  } catch (_) {
    return null;
  }
}

export function resetActiveTrip() {
  activeTripId = null;
  lastSubmit = 0;
}
