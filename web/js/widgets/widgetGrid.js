/**
 * widgetGrid.js — pure layout rules for desktop widgets: sizes, the cell
 * grid, collisions, the first free spot, and the stored arrangement (one
 * shared layout or one per workspace number, plus the phone's own).
 *
 * Import-free on purpose: `web/js/tests/widgetGrid.test.mjs` loads it in Node.
 */

/** Widget sizes are "<columns>x<rows>" in grid cells. */
export function parseSize(text) {
  const m = /^(\d{1,2})\s*[x×]\s*(\d{1,2})$/.exec(String(text || '').trim());
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  return w >= 1 && h >= 1 && w <= 12 && h <= 12 ? { w, h } : null;
}

export function sizeText(size) {
  return `${size.w}×${size.h}`;
}

/** A widget's allowed sizes, smallest area first; never empty. */
export function allowedSizes(def) {
  const list = (Array.isArray(def?.sizes) ? def.sizes : []).map(parseSize).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const s of list) {
    const k = `${s.w}x${s.h}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push(s);
    }
  }
  if (!out.length) out.push({ w: 2, h: 2 });
  return out.sort((a, b) => a.w * a.h - b.w * b.h || a.w - b.w);
}

/** The size a new widget starts at: its `default` when allowed, else the smallest. */
export function defaultSize(def) {
  const sizes = allowedSizes(def);
  const want = parseSize(def?.default);
  return (want && sizes.find((s) => s.w === want.w && s.h === want.h)) || sizes[0];
}

/** The largest allowed size (by area): the widget's maximum. */
export function maxSize(def) {
  const sizes = allowedSizes(def);
  return sizes[sizes.length - 1];
}

/** The allowed size nearest to a dragged w×h (resize handles snap to it). */
export function nearestSize(def, w, h) {
  let best = null;
  let score = Infinity;
  for (const s of allowedSizes(def)) {
    // A tie goes to the larger size (sizes are sorted smallest first).
    const d = Math.abs(s.w - w) + Math.abs(s.h - h);
    if (d <= score) {
      score = d;
      best = s;
    }
  }
  return best;
}

export function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** Inside the grid and over no other widget (`ignoreId` is the one moving). */
export function fits(items, cand, cols, rows, ignoreId = null) {
  if (cand.x < 0 || cand.y < 0 || cand.x + cand.w > cols) return false;
  if (Number.isFinite(rows) && cand.y + cand.h > rows) return false;
  return !items.some((it) => it.id !== ignoreId && overlaps(it, cand));
}

/** First free top-left spot for w×h, row by row; null when the grid is full. */
export function firstFree(items, w, h, cols, rows) {
  const maxRows = Number.isFinite(rows) ? rows : 200;
  for (let y = 0; y + h <= maxRows; y += 1) {
    for (let x = 0; x + w <= cols; x += 1) {
      if (fits(items, { x, y, w, h }, cols, rows)) return { x, y };
    }
  }
  return null;
}

/**
 * Where each item shows on a grid smaller than the one it was placed on:
 * items keep their spot when it fits, the rest flow into the first free
 * one (or are left out when nothing is free). The stored layout is never
 * rewritten by this — it is a view, like the phone's single column.
 */
export function arrange(items, cols, rows) {
  const placed = [];
  const later = [];
  for (const it of items) {
    const w = Math.min(it.w, cols);
    const h = it.h;
    const cand = { ...it, w, h };
    if (fits(placed, cand, cols, rows)) placed.push(cand);
    else later.push(cand);
  }
  for (const it of later) {
    const spot = firstFree(placed, it.w, it.h, cols, rows);
    if (spot) placed.push({ ...it, ...spot });
  }
  return placed;
}

/** How many cells fit in a length, with `cell` px cells and `gap` px gaps. */
export function cellsIn(length, cell, gap) {
  return Math.max(1, Math.floor((length + gap) / (cell + gap)));
}

/* ── The stored arrangement ─────────────────────────────────── */

export const WIDGET_MODES = ['shared', 'workspace'];

function cleanItems(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const ids = new Set();
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const { id, plugin, widget } = it;
    if (typeof id !== 'string' || !id || ids.has(id)) continue;
    if (typeof plugin !== 'string' || !plugin || typeof widget !== 'string' || !widget) continue;
    const x = Math.max(0, Math.floor(Number(it.x) || 0));
    const y = Math.max(0, Math.floor(Number(it.y) || 0));
    const w = Math.min(12, Math.max(1, Math.floor(Number(it.w) || 1)));
    const h = Math.min(12, Math.max(1, Math.floor(Number(it.h) || 1)));
    const config = it.config && typeof it.config === 'object' && !Array.isArray(it.config) ? it.config : {};
    ids.add(id);
    out.push({ id, plugin, widget, x, y, w, h, config });
  }
  return out;
}

/** `{ mode, shared, ws: { "<n>": items }, phone }`, whatever was stored. */
export function normalizeStore(value) {
  const src = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const ws = {};
  if (src.ws && typeof src.ws === 'object') {
    for (const [k, list] of Object.entries(src.ws)) {
      if (/^\d{1,3}$/.test(k) && Number(k) >= 1) ws[k] = cleanItems(list);
    }
  }
  return {
    mode: WIDGET_MODES.includes(src.mode) ? src.mode : 'shared',
    shared: cleanItems(src.shared),
    ws,
    phone: cleanItems(src.phone),
  };
}

/** Which list a place reads: the phone's, the shared one, or workspace n (1-based). */
export function slotFor(store, { phone = false, workspace = 1 } = {}) {
  if (phone) return 'phone';
  if (store.mode === 'workspace') return `ws:${Math.max(1, Math.floor(workspace) || 1)}`;
  return 'shared';
}

export function itemsIn(store, slot) {
  if (slot === 'phone') return store.phone;
  if (slot === 'shared') return store.shared;
  const n = slot.slice(3);
  return store.ws[n] || [];
}

/** A new store with `slot`'s list replaced. */
export function withItems(store, slot, items) {
  const next = { ...store, ws: { ...store.ws } };
  const clean = cleanItems(items);
  if (slot === 'phone') next.phone = clean;
  else if (slot === 'shared') next.shared = clean;
  else next.ws[slot.slice(3)] = clean;
  return next;
}

/**
 * Switching the mode. Into "one per workspace": every workspace that has no
 * list yet starts from the shared one, so nothing disappears. Back to
 * "shared": the shared list is kept as it was (the per-workspace lists stay
 * stored, ready if the user switches back).
 */
export function withMode(store, mode, workspaceCount = 1) {
  if (!WIDGET_MODES.includes(mode) || mode === store.mode) return store;
  const next = { ...store, mode, ws: { ...store.ws } };
  if (mode === 'workspace') {
    for (let n = 1; n <= Math.max(1, workspaceCount); n += 1) {
      if (!next.ws[String(n)]) {
        next.ws[String(n)] = store.shared.map((it) => ({ ...it, id: `${it.id}-${n}` }));
      }
    }
  }
  return next;
}
