/**
 * mapview.js: the map inside the Traveler window.
 *
 * `createMapView(container, opts)` draws OpenFreeMap's vector styles with
 * MapLibre GL (web/vendor/maplibre): Light (`positron`), Dark (`dark`) and
 * Colour (`liberty`). Every request goes through the server
 * (`/api/map/vector/...`, see src/api/map_vector.rs): the page may only talk
 * to its own origin, so `transformRequest` rewrites the URLs found in the
 * style. Without WebGL it falls back to Leaflet and the server's raster
 * OpenStreetMap tiles (`/api/map/tiles`), dimmed for the dark style.
 *
 * Both answer the same small interface, in `[lon, lat]` order:
 *   setStyle(name), setColors(c), setRoutes(routes, selected),
 *   setTrack(points), setPlace(place), setPois(list), setPosition(fix),
 *   fit(bounds, opts), flyTo(opts), follow(fix, opts), resetNorth(),
 *   center(), zoom(), bearing(), resize(), destroy().
 * Callbacks: onClick(lngLat), onContextMenu(lngLat), onLongPress(lngLat), onUserMove(),
 * onRoutePick(index), onPoiPick(poi), onRotate(bearing).
 */


const OFM = 'https://tiles.openfreemap.org/';
export const MAP_STYLES = { light: 'positron', dark: 'dark', color: 'liberty' };

export function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch (_) {
    return false;
  }
}

/** `rgb()` for any CSS colour (oklch, color-mix...), read back through a canvas. */
export function cssColor(value, fallback = '#3b82f6') {
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    const g = c.getContext('2d');
    g.fillStyle = fallback;
    g.fillStyle = value || fallback;
    g.fillRect(0, 0, 1, 1);
    const [r, gr, b, a] = g.getImageData(0, 0, 1, 1).data;
    return a === 255 ? `rgb(${r}, ${gr}, ${b})` : `rgba(${r}, ${gr}, ${b}, ${(a / 255).toFixed(3)})`;
  } catch (_) {
    return fallback;
  }
}

/** A polygon ring of `radius` metres around a point (the accuracy halo). */
function circleRing(lon, lat, radius, points = 40) {
  const ring = [];
  const dLat = radius / 110540;
  const dLon = radius / (111320 * Math.cos((lat * Math.PI) / 180) || 1);
  for (let i = 0; i <= points; i++) {
    const a = (i / points) * 2 * Math.PI;
    ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return ring;
}

function el(tag, className) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  return n;
}

/** The puck glides to each new position over the camera's follow time... */
const GLIDE_MS = 900;
/** ...unless it is this far (a new fix after a gap): then it jumps. */
const GLIDE_MAX_M = 150;
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function puckElement() {
  const n = el('div', 'traveler-puck');
  n.append(el('span', 'traveler-puck-cone'), el('span', 'traveler-puck-dot'));
  return n;
}

function pinElement() {
  const n = el('div', 'traveler-pin');
  n.append(el('span', 'traveler-pin-head'));
  return n;
}

function poiElement(poi, onPick) {
  const n = el('button', 'traveler-poi');
  n.type = 'button';
  n.title = poi.name || poi.display_name || '';
  n.setAttribute('aria-label', n.title);
  n.addEventListener('click', (e) => { e.stopPropagation(); onPick?.(poi); });
  return n;
}

function lineFeatures(routes, selected) {
  return {
    type: 'FeatureCollection',
    features: (routes || []).map((r, i) => ({
      type: 'Feature',
      properties: { idx: i, sel: i === selected ? 1 : 0 },
      geometry: { type: 'LineString', coordinates: r.geometry || [] },
    })),
  };
}

const EMPTY = { type: 'FeatureCollection', features: [] };

/* ── MapLibre ─────────────────────────────────────────────── */

async function vectorView(container, opts) {
  const maplibre = await import('../../vendor/maplibre/maplibre-gl.mjs');
  const origin = location.origin;
  let styleName = opts.style || 'light';
  let colors = opts.colors || {};
  const data = { routes: [], selected: 0, track: [], fix: null, travelled: null };
  let positionMarker = null;
  let glide = 0;
  let placeMarker = null;
  let poiMarkers = [];

  const styleUrl = (name) => `${origin}/api/map/vector/styles/${MAP_STYLES[name] || 'positron'}`;
  const map = new maplibre.Map({
    container,
    style: styleUrl(styleName),
    center: opts.center || [12.5, 42.5],
    zoom: opts.zoom ?? 5,
    attributionControl: false,
    dragRotate: true,
    pitchWithRotate: true,
    maxPitch: 60,
    fadeDuration: 150,
    transformRequest: (url) => {
      if (url.startsWith(OFM)) return { url: `${origin}/api/map/vector/${url.slice(OFM.length)}`, credentials: 'same-origin' };
      return { url };
    },
  });
  map.addControl(new maplibre.AttributionControl({ compact: true }), 'bottom-right');
  // Folded to its (i) until asked: open, it would sit over the window's own cards.
  map.once('load', () => container.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'));

  function addOverlay() {
    if (!map.getSource('tv-routes')) {
      map.addSource('tv-routes', { type: 'geojson', data: lineFeatures(data.routes, data.selected) });
      map.addSource('tv-track', { type: 'geojson', data: trackData() });
      map.addSource('tv-accuracy', { type: 'geojson', data: accuracyData() });
    }
    const before = undefined;
    const add = (layer) => { if (!map.getLayer(layer.id)) map.addLayer(layer, before); };
    add({ id: 'tv-accuracy', type: 'fill', source: 'tv-accuracy', paint: { 'fill-color': colors.accent || '#3b82f6', 'fill-opacity': 0.12 } });
    add({ id: 'tv-track', type: 'line', source: 'tv-track', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': colors.accent2 || '#a855f7', 'line-width': 4, 'line-opacity': 0.85 } });
    add({ id: 'tv-alt-casing', type: 'line', source: 'tv-routes', filter: ['==', ['get', 'sel'], 0], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': colors.casing || '#ffffff', 'line-width': 9 } });
    add({ id: 'tv-alt', type: 'line', source: 'tv-routes', filter: ['==', ['get', 'sel'], 0], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': colors.alt || '#9aa4b2', 'line-width': 6 } });
    add({ id: 'tv-route-casing', type: 'line', source: 'tv-routes', filter: ['==', ['get', 'sel'], 1], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': colors.casing || '#ffffff', 'line-width': 11 } });
    add({ id: 'tv-route', type: 'line', source: 'tv-routes', filter: ['==', ['get', 'sel'], 1], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': colors.accent || '#3b82f6', 'line-width': 7 } });
  }

  function trackData() {
    return data.track.length > 1
      ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: data.track } }
      : EMPTY;
  }

  function accuracyData() {
    const f = data.fix;
    if (!f || !(f.accuracy > 5)) return EMPTY;
    return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [circleRing(f.lon, f.lat, Math.min(f.accuracy, 2000))] } };
  }

  function paintColors() {
    if (!map.getLayer('tv-route')) return;
    map.setPaintProperty('tv-route', 'line-color', colors.accent);
    map.setPaintProperty('tv-route-casing', 'line-color', colors.casing);
    map.setPaintProperty('tv-alt', 'line-color', colors.alt);
    map.setPaintProperty('tv-alt-casing', 'line-color', colors.casing);
    map.setPaintProperty('tv-track', 'line-color', colors.accent2);
    map.setPaintProperty('tv-accuracy', 'fill-color', colors.accent);
  }

  map.on('style.load', () => { addOverlay(); paintColors(); });

  for (const layer of ['tv-alt', 'tv-alt-casing']) {
    map.on('click', layer, (e) => {
      const idx = e.features?.[0]?.properties?.idx;
      if (Number.isInteger(idx)) { e.preventDefault(); opts.onRoutePick?.(idx); }
    });
    map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
  }
  map.on('click', (e) => {
    if (e.defaultPrevented) return;
    opts.onClick?.({ lon: e.lngLat.lng, lat: e.lngLat.lat });
  });
  map.on('contextmenu', (e) => opts.onContextMenu?.({ lon: e.lngLat.lng, lat: e.lngLat.lat }));
  // A long press on a touch screen is the right-click.
  let press = null;
  map.on('touchstart', (e) => {
    clearTimeout(press);
    press = null;
    if (e.originalEvent?.touches?.length !== 1) return;
    const at = e.lngLat;
    press = setTimeout(() => { press = null; opts.onLongPress?.({ lon: at.lng, lat: at.lat }); }, 550);
  });
  for (const ev of ['touchmove', 'touchend', 'touchcancel', 'dragstart', 'zoomstart']) {
    map.on(ev, () => { clearTimeout(press); press = null; });
  }
  for (const ev of ['dragstart', 'rotatestart', 'pitchstart']) {
    map.on(ev, (e) => { if (e.originalEvent) opts.onUserMove?.(); });
  }
  map.on('wheel', () => opts.onUserMove?.());
  map.on('zoomend', () => opts.onZoomEnd?.(map.getZoom()));
  map.on('rotate', () => opts.onRotate?.(map.getBearing()));

  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    map.once('load', finish);
    map.once('error', finish);
    setTimeout(finish, 8000);
  });

  return {
    kind: 'vector',
    map,
    setStyle(name) {
      if (name === styleName) return;
      styleName = name;
      map.setStyle(styleUrl(name), { diff: false });
    },
    setColors(c) { colors = { ...colors, ...c }; paintColors(); },
    setRoutes(routes, selected = 0) {
      data.routes = routes || [];
      data.selected = selected;
      map.getSource('tv-routes')?.setData(lineFeatures(data.routes, selected));
    },
    setTrack(points) {
      data.track = points || [];
      map.getSource('tv-track')?.setData(trackData());
    },
    setPlace(place) {
      if (!place) { placeMarker?.remove(); placeMarker = null; return; }
      if (!placeMarker) placeMarker = new maplibre.Marker({ element: pinElement(), anchor: 'bottom' });
      placeMarker.setLngLat([place.lon, place.lat]).addTo(map);
    },
    setPois(list, onPick) {
      for (const m of poiMarkers) m.remove();
      poiMarkers = (list || []).map((p) => new maplibre.Marker({ element: poiElement(p, onPick) }).setLngLat([p.lon, p.lat]).addTo(map));
    },
    setPosition(fix) {
      data.fix = fix;
      cancelAnimationFrame(glide);
      glide = 0;
      if (!fix) {
        map.getSource('tv-accuracy')?.setData(accuracyData());
        positionMarker?.remove();
        positionMarker = null;
        return;
      }
      const heading = Number.isFinite(fix.heading) ? fix.heading : null;
      const fresh = !positionMarker;
      if (fresh) {
        positionMarker = new maplibre.Marker({ element: puckElement(), rotationAlignment: 'map', pitchAlignment: 'viewport' });
      }
      positionMarker.getElement().classList.toggle('has-heading', heading != null);
      const to = [fix.lon, fix.lat];
      const from = fresh ? null : positionMarker.getLngLat();
      const turnFrom = fresh ? null : positionMarker.getRotation();
      const far = !from || Math.hypot((to[0] - from.lng) * Math.cos((fix.lat * Math.PI) / 180), to[1] - from.lat) * 111320 > GLIDE_MAX_M;
      if (far || reducedMotion()) {
        positionMarker.setRotation(heading ?? 0).setLngLat(to).addTo(map);
        map.getSource('tv-accuracy')?.setData(accuracyData());
        return;
      }
      // Glide over the time the camera takes, instead of a jump per report.
      const turn = heading == null ? 0 : ((heading - turnFrom + 540) % 360) - 180;
      const start = performance.now();
      const step = (now) => {
        const k = Math.min(1, (now - start) / GLIDE_MS);
        positionMarker?.setLngLat([from.lng + (to[0] - from.lng) * k, from.lat + (to[1] - from.lat) * k]);
        if (heading != null) positionMarker?.setRotation(turnFrom + turn * k);
        if (k < 1 && positionMarker) { glide = requestAnimationFrame(step); return; }
        glide = 0;
        map.getSource('tv-accuracy')?.setData(accuracyData());
      };
      glide = requestAnimationFrame(step);
    },
    fit(bounds, { padding = 60, maxZoom = 16, duration = 600 } = {}) {
      if (!bounds) return;
      map.fitBounds(bounds, { padding, maxZoom, duration, bearing: 0, pitch: 0 });
    },
    flyTo({ center, zoom, bearing, pitch, duration = 800 } = {}) {
      map.easeTo({ center, zoom: zoom ?? map.getZoom(), bearing: bearing ?? map.getBearing(), pitch: pitch ?? map.getPitch(), duration });
    },
    follow(fix, { bearing = 0, zoom = 17, pitch = 50, offsetY = 0 } = {}) {
      map.easeTo({ center: [fix.lon, fix.lat], bearing, zoom, pitch, duration: 900, easing: (t) => t, offset: [0, offsetY] });
    },
    resetNorth() { map.easeTo({ bearing: 0, pitch: 0, duration: 400 }); },
    zoomBy(delta) { map.easeTo({ zoom: map.getZoom() + delta, duration: 250 }); },
    center() { const c = map.getCenter(); return { lon: c.lng, lat: c.lat }; },
    zoom() { return map.getZoom(); },
    bearing() { return map.getBearing(); },
    resize() { map.resize(); },
    destroy() { cancelAnimationFrame(glide); map.remove(); },
  };
}

/* ── Leaflet fallback (no WebGL) ──────────────────────────── */

async function rasterView(container, opts) {
  const { ensureLeaflet } = await import('../../js/vendorLoader.js');
  await ensureLeaflet();
  const L = globalThis.L;
  let colors = opts.colors || {};
  const map = L.map(container, { zoomControl: false, attributionControl: true }).setView(
    opts.center ? [opts.center[1], opts.center[0]] : [42.5, 12.5],
    opts.zoom ?? 5,
  );
  map.attributionControl.setPrefix('');
  L.tileLayer(`${location.origin}/api/map/tiles/{z}/{x}/{y}`, {
    maxZoom: 19,
    attribution: '© OpenStreetMap',
  }).addTo(map);
  const setStyleClass = (name) => {
    container.classList.toggle('traveler-raster--dark', name === 'dark');
    container.classList.toggle('traveler-raster--light', name === 'light');
  };
  setStyleClass(opts.style || 'light');
  let routeLayers = [];
  let track = null;
  let place = null;
  let position = null;
  let accuracy = null;
  let pois = [];
  map.on('click', (e) => opts.onClick?.({ lon: e.latlng.lng, lat: e.latlng.lat }));
  map.on('contextmenu', (e) => opts.onContextMenu?.({ lon: e.latlng.lng, lat: e.latlng.lat }));
  map.on('dragstart', () => opts.onUserMove?.());
  map.on('zoomend', () => opts.onZoomEnd?.(map.getZoom()));
  const ll = (p) => [p[1], p[0]];
  return {
    kind: 'raster',
    map,
    setStyle: setStyleClass,
    setColors(c) { colors = { ...colors, ...c }; },
    setRoutes(routes, selected = 0) {
      for (const l of routeLayers) l.remove();
      routeLayers = [];
      (routes || []).forEach((r, i) => {
        if (i === selected) return;
        const line = L.polyline((r.geometry || []).map(ll), { color: colors.alt, weight: 6, opacity: 0.9 }).addTo(map);
        line.on('click', (e) => { L.DomEvent.stop(e); opts.onRoutePick?.(i); });
        routeLayers.push(line);
      });
      const sel = routes?.[selected];
      if (sel) {
        routeLayers.push(L.polyline(sel.geometry.map(ll), { color: colors.casing, weight: 11 }).addTo(map));
        routeLayers.push(L.polyline(sel.geometry.map(ll), { color: colors.accent, weight: 7 }).addTo(map));
      }
    },
    setTrack(points) {
      track?.remove();
      track = points?.length > 1 ? L.polyline(points.map(ll), { color: colors.accent2, weight: 4 }).addTo(map) : null;
    },
    setPlace(p) {
      place?.remove();
      place = p ? L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: pinElement().outerHTML, iconSize: [28, 36], iconAnchor: [14, 36] }) }).addTo(map) : null;
    },
    setPois(list, onPick) {
      for (const m of pois) m.remove();
      pois = (list || []).map((p) => {
        const m = L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: '<span class="traveler-poi"></span>', iconSize: [16, 16] }) }).addTo(map);
        m.on('click', () => onPick?.(p));
        return m;
      });
    },
    setPosition(fix) {
      position?.remove();
      accuracy?.remove();
      position = accuracy = null;
      if (!fix) return;
      if (fix.accuracy > 5) accuracy = L.circle([fix.lat, fix.lon], { radius: fix.accuracy, stroke: false, fillColor: colors.accent, fillOpacity: 0.12 }).addTo(map);
      const puck = puckElement();
      puck.classList.toggle('has-heading', Number.isFinite(fix.heading));
      puck.style.transform = `rotate(${fix.heading || 0}deg)`;
      position = L.marker([fix.lat, fix.lon], { icon: L.divIcon({ className: '', html: puck.outerHTML, iconSize: [44, 44] }), interactive: false }).addTo(map);
    },
    fit(bounds, { padding = 60, maxZoom = 16 } = {}) {
      if (bounds) map.fitBounds([[bounds[0][1], bounds[0][0]], [bounds[1][1], bounds[1][0]]], { padding: [padding, padding], maxZoom });
    },
    flyTo({ center, zoom } = {}) { map.setView([center[1], center[0]], zoom ?? map.getZoom()); },
    follow(fix, { zoom = 17 } = {}) { map.setView([fix.lat, fix.lon], zoom); },
    resetNorth() {},
    zoomBy(delta) { map.setZoom(map.getZoom() + delta); },
    center() { const c = map.getCenter(); return { lon: c.lng, lat: c.lat }; },
    zoom() { return map.getZoom(); },
    bearing() { return 0; },
    resize() { map.invalidateSize(); },
    destroy() { map.remove(); },
  };
}

export async function createMapView(container, opts = {}) {
  if (hasWebGL()) {
    try {
      return await vectorView(container, opts);
    } catch (err) {
      console.warn('[traveler] vector map failed, using raster tiles', err);
      container.textContent = '';
    }
  }
  return rasterView(container, opts);
}
