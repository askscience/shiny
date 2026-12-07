import { cssVar, getThemeManifest, iconButton } from '../ui/index.js';
import { t } from './i18n.js';
import { ensureLeaflet } from './vendorLoader.js';

let map = null;
let mapInitializing = false;
let baseTileLayer = null;
let userMarker = null;

/* OpenStreetMap tiles through the server (src/api/map_tiles.rs), which
   identifies the app and caches them on disk as OSM's tile policy asks; the
   page itself sends no Referer, so OSM blocks direct loads. No API key.
   There is one style; the dark theme inverts its lightness in CSS
   (.map-tiles-dark in app.css). */
export const MAP_TILE_URL = '/api/map/tiles/{z}/{x}/{y}.png';

function createBaseTileLayer(mode) {
  return L.tileLayer(MAP_TILE_URL, {
    maxZoom: 19,
    crossOrigin: 'anonymous',
    className: mode === 'light' ? 'map-tiles-light' : 'map-tiles-dark',
  });
}

/**
 * Resolve a CSS colour expression (tokens, color-mix) to a concrete value.
 * Leaflet writes colours into SVG attributes, which cannot see custom
 * properties, so each token is computed through a probe element.
 */
function resolveColor(expr, fallback) {
  if (typeof document === 'undefined' || !document.body) return fallback;
  const probe = document.createElement('span');
  probe.style.display = 'none';
  probe.style.color = fallback;
  probe.style.color = expr;
  document.body.appendChild(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value || fallback;
}

/** Map surfaces follow the active theme + accent: every colour is a token. */
function mapColors() {
  const accent = cssVar('--accent') ? resolveColor('var(--accent)', 'currentColor') : 'currentColor';
  return {
    accent,
    // The dashed "preview" route: the theme's second accent, or a quiet grey.
    accent2: cssVar('--accent-2') ? resolveColor('var(--accent-2)', accent) : resolveColor('var(--muted)', accent),
    // Already-driven part of a route: a faint line in the text colour.
    traveled: resolveColor('color-mix(in srgb, var(--text) 40%, transparent)', accent),
    // The halo under the live route: the canvas colour, so it separates the
    // line from the tiles on a light and a dark map alike.
    casing: resolveColor('var(--bg)', accent),
    // Marker rings sit on an accent fill.
    ring: resolveColor('var(--accent-contrast)', accent),
  };
}

function tileMode() {
  return getThemeManifest()?.modes?.[0] === 'light' ? 'light' : 'dark';
}
let routeLayer = null;
let routeCasingLayer = null;
let routeTraveledLayer = null;
let destinationMarker = null;
let artifactMarker = null;
let navigationActive = false;
let navigatorFollow = false;
let routeDashed = false;
let lastMapPan = { lat: null, lon: null };
let displayBearing = 0;
let bearingInitialized = false;
let navRouteGeometry = null;
let currentHeading = 0;
let currentPos = { lat: 48.8566, lon: 2.3522 };
let gpsAccurate = false;

const NAV_ZOOM = 18;
const NAV_PUCK_FRAC = 0.62;
const NAV_ZOOM_MIN = 13;
const NAV_ZOOM_STOP = 17.5;
let displayNavZoom = NAV_ZOOM_STOP;

export async function initMap() {
  if (map || mapInitializing) return map;
  mapInitializing = true;
  try {
    await ensureLeaflet();
  } catch (err) {
    console.warn('Leaflet unavailable:', err);
    mapInitializing = false;
    return null;
  }
  map = window.L.map('map', {
    zoomControl: false,
    attributionControl: false,
    dragging: true,
    touchZoom: true,
    scrollWheelZoom: true,
    doubleClickZoom: true,
    boxZoom: false,
    keyboard: false,
  }).setView([currentPos.lat, currentPos.lon], 16);
  mapInitializing = false;

  bindMapZoomGuards();

  baseTileLayer = createBaseTileLayer(tileMode()).addTo(map);

  // Keep the window's ambient rim in sync with the map view.
  map.on('moveend zoomend', emitMapView);

  window.addEventListener('theme:change', () => {
    setMapTheme(tileMode());
  });

  userMarker = L.circleMarker([currentPos.lat, currentPos.lon], {
    radius: 7,
    fillColor: mapColors().accent,
    fillOpacity: 0.95,
    color: mapColors().ring,
    weight: 2.5,
    className: 'user-marker',
  }).addTo(map);

  window.addEventListener('appearance:change', applyMapColors);
  // A theme's stylesheet lands a moment after its `theme:change`.
  window.addEventListener('theme:change', () => {
    applyMapColors();
    setTimeout(applyMapColors, 300);
    setTimeout(applyMapColors, 1000);
  });

  ensureMapControls();

  window.addEventListener('gps:update', (e) => {
    updatePosition(e.detail);
  });

  window.addEventListener('artifact:pin', (e) => {
    showArtifactPin(e.detail);
  });

  window.addEventListener('artifact:clear', () => {
    if (artifactMarker) {
      map.removeLayer(artifactMarker);
      artifactMarker = null;
    }
  });

  window.addEventListener('artifact:route', (e) => {
    drawRouteGeometry(e.detail.geometry, { fit: e.detail.fit });
  });

  window.addEventListener('map:navigate', async (e) => {
    await navigateToDestination(e.detail);
  });

  window.addEventListener('map:resize', () => {
    if (!map) return;
    map.invalidateSize();
    ensureMapControls();
    if (navigatorFollow && lastMapPan.lat != null) {
      centerMapOnNavPuck(lastMapPan.lat, lastMapPan.lon);
      setMapBearing(displayBearing);
    } else if (navigationActive && routeLayer) {
      const bounds = routeLayer.getBounds();
      bounds.extend([currentPos.lat, currentPos.lon]);
      map.fitBounds(bounds, { ...getPanelFitPadding(), maxZoom: 13 });
    }
  });

  requestAnimationFrame(() => map.invalidateSize());
  setTimeout(() => map.invalidateSize(), 200);
  emitMapView();

  return map;
}

/** Re-colour the markers and route from the current tokens. */
function applyMapColors() {
  const c = mapColors();
  userMarker?.setStyle({ fillColor: c.accent, color: c.ring });
  destinationMarker?.setStyle({ fillColor: c.accent, color: c.ring });
  routeLayer?.setStyle({ color: routeDashed ? c.accent2 : c.accent });
  routeCasingLayer?.setStyle({ color: c.casing });
  routeTraveledLayer?.setStyle({ color: c.traveled });
}

/* ── On-map controls ─────────────────────────────────────────────
 * Leaflet's own controls are hidden (app.css), so the map window carries
 * its own: a mono meta line (where the view is, or the navigation state)
 * bottom-left and grey-pill zoom / locate buttons bottom-right. They live in
 * the map's stage (tiles.js builds it), above the Leaflet panes.
 */
let mapControlsEl = null;
let mapMetaEl = null;
let metaFrame = 0;

function ensureMapControls() {
  if (!map) return;
  const stage = map.getContainer()?.parentElement;
  if (!stage) return;
  if (mapControlsEl && mapControlsEl.parentElement === stage) return;

  const meta = document.createElement('div');
  meta.className = 'map-meta';
  meta.setAttribute('aria-live', 'off');

  const controls = document.createElement('div');
  controls.className = 'map-controls';
  const zoomIn = iconButton({
    icon: 'ui/plus',
    variant: 'ghost',
    label: t('map.zoomIn', null, 'Zoom in'),
    onClick: () => map?.zoomIn(),
  });
  const zoomOut = iconButton({
    icon: 'ui/minus',
    variant: 'ghost',
    label: t('map.zoomOut', null, 'Zoom out'),
    onClick: () => map?.zoomOut(),
  });
  const locate = iconButton({
    icon: 'ui/pin',
    variant: 'ghost',
    label: t('map.locate', null, 'Show my position'),
    onClick: () => void locateMe(),
  });
  controls.append(zoomIn, zoomOut, locate);

  // Pointer/wheel on the controls must not pan or zoom the map under them.
  for (const el of [controls, meta]) {
    el.addEventListener('pointerdown', (e) => e.stopPropagation());
    el.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
    el.addEventListener('dblclick', (e) => e.stopPropagation());
  }

  mapControlsEl?.remove();
  mapMetaEl?.remove();
  stage.append(meta, controls);
  mapControlsEl = controls;
  mapMetaEl = meta;
  map.off('move zoom', scheduleMapMeta);
  map.on('move zoom', scheduleMapMeta);
  window.removeEventListener('locale:change', updateMapMeta);
  window.addEventListener('locale:change', updateMapMeta);
  updateMapMeta();
}

async function locateMe() {
  if (!map) return;
  map.setView([currentPos.lat, currentPos.lon], Math.max(map.getZoom(), 15), { animate: true });
  const pos = await refreshGpsPosition();
  if (map && pos && !navigatorFollow) {
    map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 15), { animate: true });
  }
}

function scheduleMapMeta() {
  if (metaFrame) return;
  metaFrame = requestAnimationFrame(() => {
    metaFrame = 0;
    updateMapMeta();
  });
}

function formatCoord(value, pos, neg) {
  const abs = Math.abs(value);
  return `${abs.toFixed(4)}° ${value >= 0 ? pos : neg}`;
}

/** COORDINATES · Z16, or the navigation state while a route is live. */
function updateMapMeta() {
  if (!map || !mapMetaEl) return;
  const c = map.getCenter();
  const zoom = `Z${Math.round(map.getZoom())}`;
  const parts = [];
  if (navigatorFollow) parts.push(t('map.meta.navigating', null, 'Navigating'));
  else if (navigationActive) parts.push(t('map.meta.route', null, 'Route'));
  parts.push(formatCoord(c.lat, 'N', 'S'), formatCoord(c.lng, 'E', 'W'), zoom);
  mapMetaEl.textContent = parts.join(' · ');
}

export function setMapTheme(theme) {
  if (!map) return;
  const key = theme === 'light' ? 'light' : 'dark';
  if (baseTileLayer) map.removeLayer(baseTileLayer);
  baseTileLayer = createBaseTileLayer(key).addTo(map);
  emitMapView();
}

/** Broadcast the current view so the map window's ambient rim can mirror the
 *  map's colours (tiles.js listens for `map:view`). */
function emitMapView() {
  if (!map) return;
  const c = map.getCenter();
  window.dispatchEvent(new CustomEvent('map:view', {
    detail: { lat: c.lat, lon: c.lng, zoom: map.getZoom(), mode: tileMode() },
  }));
}

export function setNavigatorFollow(on, routeGeometry = null) {
  navigatorFollow = on;
  navRouteGeometry = routeGeometry;
  setNavigationMode(on);
  const puck = document.getElementById('nav-puck');
  if (puck) puck.classList.toggle('hidden', !on);
  if (userMarker) {
    const el = userMarker.getElement?.();
    if (el) el.style.opacity = on ? '0' : '1';
  }
  if (on && map) {
    lastMapPan = { lat: null, lon: null };
    bearingInitialized = false;
    displayBearing = currentHeading || 0;
    displayNavZoom = NAV_ZOOM_STOP;
    map.setZoom(displayNavZoom);
    updateNavigatorCamera({
      lat: currentPos.lat,
      lon: currentPos.lon,
      heading: currentHeading,
      routeGeometry: navRouteGeometry,
    });
    map.invalidateSize();
    requestAnimationFrame(() => map.invalidateSize());
  } else {
    lastMapPan = { lat: null, lon: null };
    displayBearing = 0;
    bearingInitialized = false;
    navRouteGeometry = null;
    clearMapBearing();
    if (userMarker) {
      const el = userMarker.getElement?.();
      if (el) el.style.opacity = '1';
    }
    map?.invalidateSize();
    requestAnimationFrame(() => map?.invalidateSize());
  }
}

export function setNavigatorRouteGeometry(geometry) {
  navRouteGeometry = geometry;
}

function bearingBetween(lat1, lon1, lat2, lon2) {
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2 * Math.PI / 180);
  const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180)
    - Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function bearingAlongRoute(lat, lon, geometry, fromIdx = 0) {
  if (!geometry?.length) return null;
  let idx = Math.max(0, fromIdx);
  let ahead = 0;
  const target = 35;
  while (idx < geometry.length - 1 && ahead < target) {
    const seg = metersBetween(geometry[idx][0], geometry[idx][1], geometry[idx + 1][0], geometry[idx + 1][1]);
    ahead += seg;
    idx++;
  }
  const tip = geometry[Math.min(idx, geometry.length - 1)];
  return bearingBetween(lat, lon, tip[0], tip[1]);
}

function smoothBearing(target) {
  if (!bearingInitialized) {
    displayBearing = target;
    bearingInitialized = true;
    return displayBearing;
  }
  let diff = ((target - displayBearing + 540) % 360) - 180;
  if (Math.abs(diff) > 120) displayBearing = target;
  else displayBearing = (displayBearing + diff * 0.35 + 360) % 360;
  return displayBearing;
}

function puckOffsetPx() {
  const h = map?.getSize()?.y || window.innerHeight;
  return Math.round(h * (NAV_PUCK_FRAC - 0.5));
}

function getMapStage() {
  return document.getElementById('map-stage');
}

function navMapScale(bearing) {
  const rad = ((bearing % 90) + 90) % 90 * Math.PI / 180;
  const corner = Math.abs(Math.sin(rad)) + Math.abs(Math.cos(rad));
  return Math.max(1.4, corner * 1.08);
}

/** Google Maps–style: closer when slow, wider when fast. speed in m/s. */
function targetZoomForSpeed(speedMs) {
  const kmh = Math.max(0, (speedMs ?? 0) * 3.6);
  if (kmh < 4) return NAV_ZOOM_STOP;
  if (kmh < 20) return 17;
  if (kmh < 40) return 16;
  if (kmh < 65) return 15;
  if (kmh < 90) return 14;
  return NAV_ZOOM_MIN;
}

function smoothNavZoom(target) {
  if (!Number.isFinite(target)) return displayNavZoom;
  displayNavZoom += (target - displayNavZoom) * 0.1;
  return displayNavZoom;
}

function setMapBearing(bearing) {
  const stage = getMapStage();
  if (!stage) return;
  const origin = `50% ${NAV_PUCK_FRAC * 100}%`;
  const scale = navMapScale(bearing);
  stage.style.transformOrigin = origin;
  stage.style.transform = `rotate(${-bearing}deg) scale(${scale})`;
}

function clearMapBearing() {
  const stage = getMapStage();
  if (!stage) return;
  stage.style.transform = '';
  stage.style.transformOrigin = '';
}

function centerMapOnNavPuck(lat, lon, zoom) {
  const z = zoom ?? map.getZoom();
  map.setView([lat, lon], z, { animate: false });
  map.panBy([0, -puckOffsetPx()], { animate: false });
}

/** Heading-up camera: center GPS under puck, rotate map, zoom by speed. */
export function updateNavigatorCamera({
  lat,
  lon,
  heading,
  routeGeometry,
  routeIdx = 0,
  speed = null,
}) {
  if (!navigatorFollow || !map) return;

  const geom = routeGeometry || navRouteGeometry;
  let targetBearing = bearingAlongRoute(lat, lon, geom, routeIdx);
  if (targetBearing == null && heading != null && !isNaN(heading)) {
    targetBearing = heading;
  }
  if (targetBearing == null && lastMapPan.lat != null) {
    targetBearing = bearingBetween(lastMapPan.lat, lastMapPan.lon, lat, lon);
  }

  const zoom = smoothNavZoom(targetZoomForSpeed(speed ?? 0));

  const moved = lastMapPan.lat == null
    || metersBetween(lastMapPan.lat, lastMapPan.lon, lat, lon) >= 0.3;
  if (moved) {
    lastMapPan = { lat, lon };
    centerMapOnNavPuck(lat, lon, zoom);
  } else if (Math.abs(map.getZoom() - zoom) > 0.04) {
    map.setZoom(zoom, { animate: false });
    map.panBy([0, -puckOffsetPx()], { animate: false });
  }

  if (targetBearing != null) {
    smoothBearing(targetBearing);
  }
  setMapBearing(displayBearing);
}

function metersBetween(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function updatePosition({ lat, lon, heading }) {
  currentPos = { lat, lon };
  gpsAccurate = true;
  if (heading != null && !isNaN(heading)) {
    currentHeading = heading;
  }
  // Chat-only mode (traveler plugin inactive): the map is never initialized,
  // so there is no marker/view to move — just track the fix for agent context.
  if (!map || !userMarker) return;
  userMarker.setLatLng([lat, lon]);

  if (!navigatorFollow && !navigationActive) {
    map.setView([lat, lon], map.getZoom(), { animate: true });
  }
}

function clearRouteLayers() {
  [routeLayer, routeCasingLayer, routeTraveledLayer].forEach((layer) => {
    if (layer) {
      map.removeLayer(layer);
    }
  });
  routeLayer = null;
  routeCasingLayer = null;
  routeTraveledLayer = null;
}

function getPanelFitPadding() {
  const panel = document.getElementById('travel-panel');
  const panelOpen = panel?.classList.contains('visible') && window.innerWidth >= 768;
  const panelW = panelOpen ? (panel.offsetWidth || 420) + 32 : 32;
  const hudTop =
    parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue('--hud-header-total')
    ) || 58;
  return {
    paddingTopLeft: [panelW, hudTop + 12],
    paddingBottomRight: [32, 140],
  };
}

function bindMapZoomGuards() {
  const stage = document.getElementById('map-stage');
  if (!stage) return;

  // Keep pinch / ctrl+wheel zoom on the map, not the whole page.
  const blockPageZoom = (e) => {
    if (e.target.closest('#map-stage')) e.preventDefault();
  };
  stage.addEventListener('gesturestart', blockPageZoom, { passive: false });
  stage.addEventListener('gesturechange', blockPageZoom, { passive: false });
  stage.addEventListener('wheel', (e) => {
    if (e.ctrlKey) e.preventDefault();
  }, { passive: false });
}

function setNavigationMode(active) {
  navigationActive = active;
  document.body.classList.toggle('nav-active', active && !navigatorFollow);
  // The follow camera owns zoom and centre while navigating.
  mapControlsEl?.classList.toggle('hidden', !!(active && navigatorFollow));
  updateMapMeta();
  if (!map) return;
  if (active && navigatorFollow) {
    map.dragging.disable();
    map.touchZoom.disable();
    map.scrollWheelZoom.disable();
    map.doubleClickZoom.disable();
  } else {
    map.dragging.enable();
    map.touchZoom.enable();
    map.scrollWheelZoom.enable();
    map.doubleClickZoom.enable();
  }
}

export function clearNavigation() {
  clearRouteLayers();
  if (destinationMarker) {
    map.removeLayer(destinationMarker);
    destinationMarker = null;
  }
  if (artifactMarker) {
    map.removeLayer(artifactMarker);
    artifactMarker = null;
  }
  if (!navigatorFollow) {
    setNavigationMode(false);
  }
}

function showDestinationMarker(coords) {
  if (!map) return;
  if (destinationMarker) map.removeLayer(destinationMarker);
  destinationMarker = L.circleMarker([coords.lat, coords.lon], {
    radius: 10,
    fillColor: mapColors().accent,
    fillOpacity: 1,
    color: mapColors().ring,
    weight: 2.5,
  }).addTo(map);
}

function showArtifactPin(coords) {
  showDestinationMarker(coords);
}

function fitRouteView(points, dest) {
  const bounds = L.latLngBounds(points);
  bounds.extend([currentPos.lat, currentPos.lon]);
  if (dest) bounds.extend([dest.lat, dest.lon]);
  const padding = navigatorFollow
    ? { paddingTopLeft: [40, 80], paddingBottomRight: [40, 200] }
    : getPanelFitPadding();
  map.fitBounds(bounds, { ...padding, maxZoom: navigatorFollow ? NAV_ZOOM : 13 });
}

function normalizeGeometry(geometry) {
  return (geometry || []).map((pt) => {
    if (Array.isArray(pt)) return [pt[0], pt[1]];
    if (pt.lat != null) return [pt.lat, pt.lon];
    return null;
  }).filter(Boolean);
}

function drawRouteLines(points, { dashed = false, progressIdx = null, anchor = null } = {}) {
  routeDashed = dashed;
  const colors = mapColors();
  const lineOpts = {
    lineCap: 'round',
    lineJoin: 'round',
    ...(dashed ? { dashArray: '10 14', opacity: 0.75 } : {}),
  };

  let traveled = [];
  let remaining = points;

  if (progressIdx != null && progressIdx >= 0 && points.length >= 2) {
    const idx = Math.min(Math.max(0, progressIdx), points.length - 1);
    if (idx > 0) {
      traveled = points.slice(0, idx + 1);
    }

    remaining = points.slice(idx);
    if (anchor?.lat != null && anchor?.lon != null) {
      // Tie the visible route to live GPS so it cannot vanish as progress advances.
      const tail = remaining.length > 1 ? remaining.slice(1) : [points[points.length - 1]];
      remaining = [[anchor.lat, anchor.lon], ...tail];
    }
    if (remaining.length < 2) {
      const end = points[points.length - 1];
      const start = anchor?.lat != null
        ? [anchor.lat, anchor.lon]
        : points[Math.max(0, points.length - 2)];
      remaining = [start, end];
    }
  }

  if (traveled.length > 1) {
    routeTraveledLayer = L.polyline(traveled, {
      color: colors.traveled,
      weight: 6,
      opacity: 0.6,
      ...lineOpts,
    }).addTo(map);
  }

  if (!dashed) {
    routeCasingLayer = L.polyline(remaining, {
      color: colors.casing,
      weight: 11,
      opacity: 0.55,
      ...lineOpts,
    }).addTo(map);
  }

  routeLayer = L.polyline(remaining, {
    color: dashed ? colors.accent2 : colors.accent,
    weight: dashed ? 4 : 6,
    opacity: dashed ? 0.85 : 0.95,
    ...lineOpts,
  }).addTo(map);
}

export function drawRouteGeometry(geometry, { fit = false, navigate = false, dest = null, dashed = false } = {}) {
  if (!geometry?.length || !map) return false;
  clearRouteLayers();

  const points = normalizeGeometry(geometry);
  if (points.length < 2) return false;

  drawRouteLines(points, { dashed });

  if (navigate) {
    setNavigationMode(true);
    fitRouteView(points, dest);
  } else if (fit) {
    fitRouteView(points, dest);
  }
  map.invalidateSize();
  return true;
}

/** Navigator: draw route with traveled/remaining split. */
export function drawNavigatorRoute(geometry, { dest = null, fit = false, progressIdx = null, anchor = null } = {}) {
  if (!geometry?.length || !map) return false;
  clearRouteLayers();

  const points = normalizeGeometry(geometry);
  if (points.length < 2) return false;

  drawRouteLines(points, { progressIdx: progressIdx ?? null, anchor });

  if (dest) showDestinationMarker(dest);
  if (fit) fitRouteView(points, dest);
  map.invalidateSize();
  return true;
}

async function fetchOsrmRouteFull(fromLat, fromLon, toLat, toLon, profile = 'car') {
  const url = `https://router.project-osrm.org/route/v1/${profile}/${fromLon},${fromLat};${toLon},${toLat}?steps=true&geometries=geojson&overview=full`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const data = await res.json();
  if (data.code !== 'Ok' || !data.routes?.[0]) return null;
  const route = data.routes[0];
  const geometry = route.geometry?.coordinates?.map(([lon, lat]) => [lat, lon]) || [];
  const leg = route.legs?.[0];
  const steps = (leg?.steps || []).map((s) => ({
    distance: s.distance,
    duration: s.duration,
    instruction: s.maneuver?.instruction || '',
  }));
  return {
    geometry,
    steps,
    distance_km: (route.distance || 0) / 1000,
    duration_min: (route.duration || 0) / 60,
  };
}

export async function fetchRouteData(fromLat, fromLon, toLat, toLon, profile = 'car') {
  const { apiFetch } = await import('./api.js');
  try {
    const res = await apiFetch(
      `/api/map/route?from_lat=${fromLat}&from_lon=${fromLon}&to_lat=${toLat}&to_lon=${toLon}&profile=${profile}`
    );
    const d = res.data;
    if (d?.geometry?.length > 1) {
      return {
        geometry: d.geometry,
        steps: d.steps || [],
        distance_km: (d.total_distance_meters || 0) / 1000,
        duration_min: (d.total_duration_seconds || 0) / 60,
      };
    }
  } catch (e) {
    console.warn('Backend route failed:', e);
  }
  return fetchOsrmRouteFull(fromLat, fromLon, toLat, toLon, profile);
}

export function refreshGpsPosition() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve({ ...currentPos, accurate: gpsAccurate });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        // Boot depends on this promise settling — never let a UI error
        // inside updatePosition leave it pending.
        try {
          updatePosition({
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            heading: pos.coords.heading ?? currentHeading,
          });
        } catch (_) {}
        resolve({ ...currentPos, accurate: true });
      },
      () => resolve({ ...currentPos, accurate: gpsAccurate }),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 12000 }
    );
  });
}

export async function drawRoute(toLat, toLon, { navigate = false, artifactRef = null } = {}) {
  const dest = { lat: toLat, lon: toLon };
  const route = await fetchRouteData(currentPos.lat, currentPos.lon, toLat, toLon, 'car');
  if (route?.geometry?.length > 1) {
    return drawRouteGeometry(route.geometry, { navigate, fit: true, dest });
  }

  if (artifactRef) {
    artifactRef._routeError = 'Driving directions could not be loaded';
  }
  return false;
}

export function previewDestination(artifact) {
  if (!map) return;
  const dest = resolveDestination(artifact);
  if (dest) showDestinationMarker(dest);
}

function resolveDestination(artifact) {
  if (artifact?.coordinates?.lat != null && artifact?.coordinates?.lon != null) {
    return artifact.coordinates;
  }
  const action = artifact?.actions?.find((a) => a.tool === 'map_route');
  const p = action?.params;
  if (p?.to_lat != null && p?.to_lon != null) {
    return { lat: Number(p.to_lat), lon: Number(p.to_lon) };
  }
  return null;
}

function drawDirectPath(dest) {
  const points = [
    [currentPos.lat, currentPos.lon],
    [dest.lat, dest.lon],
  ];
  return drawRouteGeometry(points, { fit: true, dest, dashed: true });
}

export async function navigateToDestination(artifact) {
  if (!map) return { ok: false, mode: null };

  map.invalidateSize();
  delete artifact._routeError;
  delete artifact._routeFallback;

  const dest = resolveDestination(artifact);
  if (!dest) return { ok: false, mode: null };

  await refreshGpsPosition();
  showDestinationMarker(dest);

  const live = await drawRoute(dest.lat, dest.lon, { artifactRef: artifact });
  if (live) return { ok: true, mode: 'driving' };

  const direct = drawDirectPath(dest);
  if (direct) {
    artifact._routeFallback = true;
    return { ok: true, mode: 'direct' };
  }

  if (!artifact._routeError) {
    artifact._routeError = 'Could not draw a path to this destination';
  }
  return { ok: false, mode: null };
}

export function getCurrentPosition() {
  return { ...currentPos, heading: currentHeading };
}

export async function loadActiveRoute(tripId, { fit = false } = {}) {
  if (!tripId) {
    clearNavigation();
    return;
  }
  // The map is created lazily (traveler mode only) — this can run in
  // chat-only mode where `map` is null.
  if (!map) return;
  const { isNavigatorActive } = await import('./navigator.js');
  if (isNavigatorActive()) return;

  const { apiFetch } = await import('./api.js');
  try {
    const res = await apiFetch(`/api/trips/${tripId}/route`);
    clearRouteLayers();
    setNavigationMode(false);
    const points = res.data.map((p) => [p.lat, p.lon]);
    if (points.length > 1) {
      routeLayer = L.polyline(points, { color: mapColors().accent, weight: 3, opacity: 0.5 }).addTo(map);
      if (fit) map.fitBounds(routeLayer.getBounds(), { ...getPanelFitPadding(), maxZoom: 15 });
    }
  } catch (_) {}
}

/**
 * A trip picked in the launcher's search (`openPluginWith('traveler',
 * { trip })`): draw its route and fit the map to it. The map is created
 * when the traveler window mounts, so wait for it a few seconds.
 */
async function showTrip(tripId) {
  for (let i = 0; !map && i < 60; i++) await new Promise((r) => setTimeout(r, 100));
  if (!map) return;
  const pending = window.__pendingPluginFocus;
  if (pending?.name === 'traveler' && pending.trip === tripId) window.__pendingPluginFocus = null;
  await loadActiveRoute(tripId, { fit: true });
}

window.addEventListener('plugin:focus', (e) => {
  if (e.detail?.name === 'traveler' && e.detail.trip) void showTrip(e.detail.trip);
});
