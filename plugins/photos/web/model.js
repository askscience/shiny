/**
 * model.js — the Photos window's pure logic, kept free of the DOM so it can
 * be tested in node (model.test.mjs): grouping a listing into days, months
 * or years, laying the groups out as rows of a virtualised grid, finding
 * the rows in view, clustering map points, and formatting EXIF values.
 *
 * A listing item is the server's compact row:
 * `[id, taken_ts, kind (0 photo, 1 video), favourite, seconds, version]`.
 * `taken_ts` is the wall-clock time the photo was taken, encoded as if it
 * were UTC, so the UTC getters give back what the camera's clock said.
 */

export const LEVELS = ['year', 'month', 'day'];

export const ID = 0;
export const TS = 1;
export const KIND = 2;
export const FAV = 3;
export const DUR = 4;
export const VER = 5;

/** The group key of a timestamp at a level (`2025`, `2025-07`, `2025-07-15`). */
export function groupKey(ts, level) {
  const d = new Date(ts * 1000);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  if (level === 'year') return y;
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  if (level === 'month') return `${y}-${m}`;
  return `${y}-${m}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Consecutive items with the same key form a group (the listing is sorted).
 * `level` null gives one group without a header.
 * Returns `[{ key, start, end }]` (end exclusive).
 */
export function groupItems(items, level) {
  if (!items.length) return [];
  if (!level) return [{ key: '', start: 0, end: items.length }];
  const out = [];
  let cur = null;
  items.forEach((it, i) => {
    const k = groupKey(it[TS], level);
    if (!cur || cur.key !== k) {
      if (cur) cur.end = i;
      cur = { key: k, start: i, end: items.length };
      out.push(cur);
    }
  });
  return out;
}

/** Columns for a width: cells near `target` px, at least `min`. */
export function columnsFor(width, target, min = 3) {
  if (!(width > 0)) return min;
  return Math.max(min, Math.round(width / target));
}

/**
 * Rows of the virtual grid: a header row per group (when headers are on),
 * then rows of `cols` cells. Each row: `{ type: 'header'|'cells', top,
 * height, group, start, end }` (item indexes, end exclusive).
 */
export function layoutRows(groups, { width, cols, gap = 3, header = 44 }) {
  const cell = Math.max(1, (width - gap * (cols - 1)) / cols);
  const rows = [];
  let top = 0;
  for (const g of groups) {
    if (g.key) {
      rows.push({ type: 'header', top, height: header, group: g, start: g.start, end: g.end });
      top += header;
    }
    for (let i = g.start; i < g.end; i += cols) {
      rows.push({ type: 'cells', top, height: cell + gap, group: g, start: i, end: Math.min(i + cols, g.end) });
      top += cell + gap;
    }
  }
  return { rows, height: top, cell, cols, gap };
}

/** Index of the first row whose bottom is below `y` (binary search). */
export function firstRowAt(rows, y) {
  let lo = 0;
  let hi = rows.length - 1;
  let ans = rows.length;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid].top + rows[mid].height > y) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

/** Rows overlapping [top - overscan, top + height + overscan]. */
export function visibleRows(rows, top, height, overscan = 400) {
  const from = firstRowAt(rows, Math.max(0, top - overscan));
  const out = [];
  const limit = top + height + overscan;
  for (let i = from; i < rows.length && rows[i].top < limit; i += 1) out.push(rows[i]);
  return out;
}

/** The row holding an item index (to scroll it into view). */
export function rowOfItem(rows, index) {
  for (const r of rows) if (r.type === 'cells' && index >= r.start && index < r.end) return r;
  return null;
}

/** Date parts of a wall-clock timestamp, for Intl formatting in UTC. */
export function wallDate(ts) {
  return new Date(ts * 1000);
}

/** `taken_at` text (`2025-07-15 10:20:30`) → timestamp in wall-clock UTC. */
export function parseWall(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(text || ''));
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
}

/** `h:mm:ss` or `m:ss`. */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Bytes as `2.4 MB`. */
export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let u = 0;
  while (x >= 1024 && u < units.length - 1) { x /= 1024; u += 1; }
  return `${x >= 10 ? Math.round(x) : x.toFixed(1)} ${units[u]}`;
}

/** The exposure line of an item: `f/1.8 · 1/250 s · ISO 100 · 26 mm`. */
export function exposureLine(it) {
  const parts = [];
  if (it?.f_number) parts.push(`f/${Number(it.f_number).toFixed(it.f_number < 10 ? 1 : 0).replace(/\.0$/, '')}`);
  if (it?.exposure) parts.push(`${it.exposure} s`);
  if (it?.iso) parts.push(`ISO ${it.iso}`);
  if (it?.focal_mm) parts.push(`${Math.round(it.focal_mm)} mm`);
  return parts.join(' · ');
}

/** `41.89021, 12.49231` with a hemisphere-free sign. */
export function formatCoords(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
}

/** Megapixels of a size (`12.2 MP`), empty when unknown. */
export function megapixels(w, h) {
  if (!(w > 0 && h > 0)) return '';
  const mp = (w * h) / 1e6;
  return `${mp >= 10 ? Math.round(mp) : mp.toFixed(1)} MP`;
}

/**
 * Cluster projected points into a pixel grid. `points` are
 * `{ id, x, y }` (pixels); returns `[{ ids, x, y }]` with x/y the mean.
 */
export function clusterPoints(points, cellPx = 72) {
  const buckets = new Map();
  for (const p of points) {
    const key = `${Math.floor(p.x / cellPx)}:${Math.floor(p.y / cellPx)}`;
    let b = buckets.get(key);
    if (!b) { b = { ids: [], sx: 0, sy: 0 }; buckets.set(key, b); }
    b.ids.push(p.id);
    b.sx += p.x;
    b.sy += p.y;
  }
  return [...buckets.values()].map((b) => ({ ids: b.ids, x: b.sx / b.ids.length, y: b.sy / b.ids.length }));
}

/** The next grouping level when zooming in (+1) or out (-1). */
export function stepLevel(level, dir) {
  const i = LEVELS.indexOf(level);
  const n = Math.min(LEVELS.length - 1, Math.max(0, (i < 0 ? 2 : i) + dir));
  return LEVELS[n];
}

/** Cell target size for a level and a phone. */
export function targetCell(level, phone) {
  if (level === 'year') return phone ? 56 : 72;
  if (level === 'month') return phone ? 84 : 112;
  return phone ? 110 : 156;
}

/** Item indexes between two (inclusive), for shift-click selection. */
export function rangeIds(items, a, b) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  return items.slice(lo, hi + 1).map((it) => it[ID]);
}
