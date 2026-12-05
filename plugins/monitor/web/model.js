/**
 * model.js: the Monitor window's pure helpers (no DOM): number formatting,
 * sparkline geometry, process sorting, filtering and the process tree.
 * Tested by model.test.mjs.
 */

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** Bytes as "1.2 GB" in the user's locale. */
export function formatBytes(bytes, locale) {
  let v = Math.max(0, Number(bytes) || 0);
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) { v /= 1024; i += 1; }
  const digits = i === 0 || v >= 100 ? 0 : 1;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(v)} ${UNITS[i]}`;
}

/** Bytes per second as "3.4 MB/s". */
export function formatRate(bps, locale) {
  return `${formatBytes(bps, locale)}/s`;
}

/** A number with a fixed count of decimals in the user's locale. */
export function formatNumber(v, locale, digits = 0) {
  if (v == null || Number.isNaN(Number(v))) return '';
  return new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(Number(v));
}

export function formatPercent(v, locale) {
  return `${formatNumber(v, locale, v != null && v < 10 && v > 0 ? 1 : 0)}%`;
}

export function formatMhz(mhz, locale) {
  if (mhz == null) return '';
  return mhz >= 1000 ? `${formatNumber(mhz / 1000, locale, 2)} GHz` : `${formatNumber(mhz, locale)} MHz`;
}

export function formatTemp(c, locale) {
  return c == null ? '' : `${formatNumber(c, locale)} °C`;
}

/** Minutes as "1 h 05" / "42 min". */
export function formatMinutes(min) {
  if (min == null || !Number.isFinite(min)) return '';
  const m = Math.round(min);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

/** The top of a chart's scale: 100 for percentages, a little above the
 *  peak (never below `floor`) for rates and temperatures. */
export function scaleMax(values, { percent = false, floor = 1 } = {}) {
  if (percent) return 100;
  const peak = Math.max(floor, ...values.filter((v) => Number.isFinite(v)));
  return peak * 1.15;
}

/**
 * Sparkline geometry in a `width` x `height` box: the line's `d`, the area
 * under it, and each point's x (for the hover readout). The newest value is
 * at the right edge; a short history is drawn right-aligned against the
 * full window of `slots` samples, so time runs at the same speed from the
 * first second.
 */
export function sparkPath(values, { max = 100, width = 100, height = 32, slots = 90 } = {}) {
  const pts = (values || []).filter((v) => Number.isFinite(v));
  if (!pts.length) return { line: '', area: '', xs: [] };
  const step = width / Math.max(1, slots - 1);
  const start = width - step * (pts.length - 1);
  const top = max > 0 ? max : 1;
  const xs = [];
  const coords = pts.map((v, i) => {
    const x = start + step * i;
    const y = height - Math.min(1, Math.max(0, v / top)) * (height - 2) - 1;
    xs.push(x);
    return [x, y];
  });
  const f = (n) => Math.round(n * 100) / 100;
  const line = coords.map(([x, y], i) => `${i ? 'L' : 'M'}${f(x)} ${f(y)}`).join(' ');
  const area = `${line} L${f(coords[coords.length - 1][0])} ${height} L${f(coords[0][0])} ${height} Z`;
  return { line, area, xs };
}

/** Index of the point nearest to `x` (box units). */
export function nearestIndex(xs, x) {
  if (!xs.length) return -1;
  let best = 0;
  for (let i = 1; i < xs.length; i += 1) {
    if (Math.abs(xs[i] - x) < Math.abs(xs[best] - x)) best = i;
  }
  return best;
}

/* ── Processes ─────────────────────────────────────────────── */

export const SORT_KEYS = ['name', 'user', 'cpu', 'mem', 'pid'];

/** Numeric columns sort high to low first, text columns A to Z. */
export function defaultDir(key) {
  return key === 'name' || key === 'user' || key === 'pid' ? 1 : -1;
}

export function compareProcs(key, dir = defaultDir(key)) {
  return (a, b) => {
    let r;
    switch (key) {
      case 'name': r = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }); break;
      case 'user': r = a.user.localeCompare(b.user) || a.name.localeCompare(b.name); break;
      case 'mem': r = (a.mem - b.mem) || ((a.gpu_mem || 0) - (b.gpu_mem || 0)); break;
      case 'pid': r = a.pid - b.pid; break;
      default: r = (a.cpu - b.cpu) || (a.mem - b.mem);
    }
    return r * dir || a.pid - b.pid;
  };
}

/** Case-insensitive match on name, command, user or exact PID. */
export function filterProcs(procs, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return procs.slice();
  return procs.filter((p) => p.name.toLowerCase().includes(q)
    || (p.cmd || '').toLowerCase().includes(q)
    || p.user.toLowerCase() === q
    || String(p.pid) === q);
}

/**
 * The process tree, flattened for a list: each row `{ proc, depth }`,
 * children right under their parent, siblings in `compare` order. With a
 * filter, a match keeps its ancestors so it stays in context.
 */
export function buildTree(all, compare, query = '') {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  let keep = null;
  if (String(query || '').trim()) {
    keep = new Set();
    for (const p of filterProcs(all, query)) {
      let cur = p;
      for (let guard = 0; cur && !keep.has(cur.pid) && guard < 64; guard += 1) {
        keep.add(cur.pid);
        cur = byPid.get(cur.ppid);
      }
    }
  }
  const kids = new Map();
  const roots = [];
  for (const p of all) {
    if (keep && !keep.has(p.pid)) continue;
    if (p.ppid !== p.pid && byPid.has(p.ppid) && (!keep || keep.has(p.ppid))) {
      if (!kids.has(p.ppid)) kids.set(p.ppid, []);
      kids.get(p.ppid).push(p);
    } else {
      roots.push(p);
    }
  }
  const out = [];
  const seen = new Set();
  const walk = (list, depth) => {
    list.sort(compare);
    for (const p of list) {
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      out.push({ proc: p, depth });
      const c = kids.get(p.pid);
      if (c) walk(c, depth + 1);
    }
  };
  walk(roots, 0);
  // A parent loop (a reparenting race between two readings) has no root:
  // its members still get listed.
  const orphans = all.filter((p) => !seen.has(p.pid) && (!keep || keep.has(p.pid)));
  if (orphans.length) walk(orphans, 0);
  return out;
}

/** The flat list: filtered then sorted, rows `{ proc, depth: 0 }`. */
export function flatRows(all, compare, query = '') {
  return filterProcs(all, query).sort(compare).map((proc) => ({ proc, depth: 0 }));
}

/** Total of a history series' last value across several series. */
export function last(series) {
  return series?.length ? series[series.length - 1] : null;
}
