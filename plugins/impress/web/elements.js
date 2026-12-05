/**
 * elements.js — the objects placed freely on a slide (pictures, tables, text
 * boxes, shapes) and the geometry the slide shares with the file writers.
 *
 * Mirrors `src/model.rs`: the same defaults, colour tokens, picture-side
 * layout (`sideBox`), placement presets and table colours, so the stage, the
 * thumbnails, the show, the PDF and the .odp/.pptx files agree. Everything
 * here is on the 640 × 360 logical slide.
 *
 * The pure helpers (no DOM) are tested by `elements.test.mjs`; `renderElement`
 * builds the node the stage and the thumbnails draw.
 */

import SPEC from './slide-spec.js';

export const PAGE_W = 640;
export const PAGE_H = 360;
/** Line height of text boxes, shape labels and table cells (as the writers). */
export const TEXT_LINE = 1.25;
export const KINDS = ['image', 'text', 'table', 'shape'];
export const SHAPES = ['rect', 'ellipse', 'line', 'arrow'];
export const COLOR_TOKENS = ['auto', 'none', 'accent', 'ink', 'body', 'light', 'onDark', 'darkA', 'darkB'];
export const MAX_ELEMENTS = 60;
export const MAX_TABLE_ROWS = 30;
export const MAX_TABLE_COLS = 12;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v !== null ? Number(v) : d);
const choice = (v, allowed, d) => {
  const s = String(v ?? '').trim().toLowerCase();
  return allowed.find((a) => a.toLowerCase() === s) || d;
};

export const isLine = (e) => e?.kind === 'shape' && (e.shape === 'line' || e.shape === 'arrow');

export function newElementId() {
  const r = (globalThis.crypto?.randomUUID?.() || `${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`).replace(/-/g, '');
  return `e${r.slice(0, 10)}`;
}

/** A stored colour: a token or `#rrggbb` (`#rgb` expanded), else `d`. */
export function cleanColor(v, d) {
  const t = String(v ?? '').trim();
  if (!t) return d;
  const tok = COLOR_TOKENS.find((k) => k.toLowerCase() === t.toLowerCase());
  if (tok) return tok;
  const hex = t.replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(hex)) return `#${hex.toLowerCase()}`;
  if (/^[0-9a-f]{3}$/i.test(hex)) return `#${hex.toLowerCase().split('').map((c) => c + c).join('')}`;
  return d;
}

/** The canonical element (same rules as `model::canonical_element`), or
 *  null for an unknown kind. */
export function normalizeElement(src) {
  const e = src || {};
  const kind = choice(e.kind, KINDS, '');
  if (!kind) return null;
  const out = { id: /^[A-Za-z0-9_-]{1,40}$/.test(String(e.id || '')) ? String(e.id) : newElementId(), kind };
  if (e.behind) out.behind = true;
  const shape = kind === 'shape' ? choice(e.shape, SHAPES, 'rect') : '';
  const line = shape === 'line' || shape === 'arrow';
  out.x = clamp(num(e.x, 0), -PAGE_W, PAGE_W * 2);
  out.y = clamp(num(e.y, 0), -PAGE_H, PAGE_H * 2);
  if (line) {
    out.w = clamp(num(e.w, 120), -PAGE_W * 2, PAGE_W * 2);
    out.h = clamp(num(e.h, 0), -PAGE_H * 2, PAGE_H * 2);
    if (Math.abs(out.w) < 1 && Math.abs(out.h) < 1) out.w = 120;
  } else {
    const [dw, dh] = kind === 'table' ? [360, 160] : kind === 'text' ? [280, 60] : [200, 140];
    out.w = clamp(num(e.w || dw, dw), 4, PAGE_W * 2);
    out.h = clamp(num(e.h || dh, dh), 4, PAGE_H * 2);
  }
  if (kind === 'image') {
    out.src = /^media:[A-Za-z0-9-]{1,64}$/.test(String(e.src || '').trim()) ? String(e.src).trim() : '';
    out.fit = choice(e.fit, ['contain', 'cover'], 'contain');
    out.alt = String(e.alt || '').slice(0, 500);
  } else if (kind === 'text') {
    out.text = String(e.text ?? '');
    out.size = clamp(num(e.size || 20, 20), 6, 160);
    out.color = cleanColor(e.color, 'auto');
    out.bold = !!e.bold;
    out.italic = !!e.italic;
    out.align = choice(e.align, ['left', 'center', 'right'], 'left');
    out.valign = choice(e.valign, ['top', 'middle', 'bottom'], 'top');
    out.fill = cleanColor(e.fill, 'none');
  } else if (kind === 'table') {
    let rows = (Array.isArray(e.rows) ? e.rows : []).slice(0, MAX_TABLE_ROWS)
      .map((r) => (Array.isArray(r) ? r : [r]).slice(0, MAX_TABLE_COLS).map((c) => String(c ?? '')));
    const cols = Math.max(1, ...rows.map((r) => r.length));
    rows = rows.map((r) => [...r, ...Array(cols - r.length).fill('')]);
    if (!rows.length) rows = [['', ''], ['', '']];
    out.rows = rows;
    out.header = e.header !== false;
    out.size = clamp(num(e.size || 14, 14), 6, 60);
  } else {
    out.shape = shape;
    out.fill = cleanColor(e.fill, line ? 'none' : 'accent');
    out.stroke = cleanColor(e.stroke, line ? 'accent' : 'none');
    out.stroke_width = clamp(num(e.stroke_width || 2, 2), 0.5, 24);
    if (!line && String(e.text || '') !== '') {
      out.text = String(e.text);
      out.size = clamp(num(e.size || 18, 18), 6, 160);
      out.color = cleanColor(e.color, 'light');
      out.bold = !!e.bold;
      out.align = choice(e.align, ['left', 'center', 'right'], 'center');
    }
  }
  return out;
}

/** A new element of a kind, where the window drops it. */
export function makeElement(kind, opts = {}) {
  const base = {
    text: { kind: 'text', x: 180, y: 150, w: 280, h: 60, text: '' },
    table: { kind: 'table', x: 52, y: 120, w: 536, h: 120, rows: [['', '', ''], ['', '', ''], ['', '', ''], ['', '', '']] },
    rect: { kind: 'shape', shape: 'rect', x: 220, y: 110, w: 200, h: 140 },
    ellipse: { kind: 'shape', shape: 'ellipse', x: 250, y: 110, w: 140, h: 140 },
    line: { kind: 'shape', shape: 'line', x: 220, y: 180, w: 200, h: 0 },
    arrow: { kind: 'shape', shape: 'arrow', x: 220, y: 180, w: 200, h: 0 },
    image: { kind: 'image', x: 120, y: 50, w: 400, h: 260 },
  }[kind] || { kind };
  return normalizeElement({ ...base, ...opts });
}

/** The free half a picture slide leaves the layout's text (`model::side_box`). */
export function sideBox(side, x, w, keepWidth = false) {
  let off;
  if (side === 'left') off = PAGE_W / 2;
  else if (side === 'right') off = 0;
  else return { x, w };
  const s = (PAGE_W / 2 - 56) / 536;
  return { x: off + 28 + (x - 52) * s, w: keepWidth ? w : w * s };
}

/** A picture placement preset (`model::placement_box`). */
export function placementBox(name) {
  switch (name) {
    case 'full': return { x: 0, y: 0, w: PAGE_W, h: PAGE_H, behind: true, fit: 'cover', side: 'none' };
    case 'left': return { x: 0, y: 0, w: PAGE_W / 2, h: PAGE_H, behind: false, fit: 'cover', side: 'left' };
    case 'right': return { x: PAGE_W / 2, y: 0, w: PAGE_W / 2, h: PAGE_H, behind: false, fit: 'cover', side: 'right' };
    case 'center': return { x: 120, y: 50, w: 400, h: 260, behind: false, fit: 'contain', side: 'none' };
    default: return null;
  }
}

/** Which preset an image currently matches (for the inspector), or ''. */
export function placementOf(e) {
  for (const name of ['full', 'left', 'right']) {
    const b = placementBox(name);
    if (Math.abs(e.x - b.x) < 1 && Math.abs(e.y - b.y) < 1 && Math.abs(e.w - b.w) < 1 && Math.abs(e.h - b.h) < 1) return name;
  }
  return '';
}

/** The box a `pw × ph` picture fills inside a box when shown whole. */
export function containBox(x, y, w, h, pw, ph) {
  if (!pw || !ph || w <= 0 || h <= 0) return { x, y, w, h };
  const s = Math.min(w / pw, h / ph);
  const cw = pw * s;
  const ch = ph * s;
  return { x: x + (w - cw) / 2, y: y + (h - ch) / 2, w: cw, h: ch };
}

function parseHex(c) {
  const hx = String(c || '').replace('#', '');
  return [0, 2, 4].map((i) => parseInt(hx.slice(i, i + 2), 16) || 0);
}

/** `a` mixed into `b` by `t` (0 = b, 1 = a). */
export function mix(a, b, t) {
  const pa = parseHex(a);
  const pb = parseHex(b);
  return `#${pa.map((v, i) => clamp(Math.round(v * t + pb[i] * (1 - t)), 0, 255).toString(16).padStart(2, '0')).join('')}`;
}

/** A stored colour against a theme palette; null for `none`. */
export function resolveColor(token, pal, dark) {
  switch (token) {
    case 'none': case '': case undefined: case null: return null;
    case 'auto': return dark ? pal.onDark : pal.ink;
    case 'accent': case 'ink': case 'body': case 'light': case 'onDark': case 'darkA': case 'darkB': return pal[token];
    default: return /^#[0-9a-f]{6}$/i.test(token) ? token : pal.accent;
  }
}

/** The colours a table takes from its slide (`model::table_colors`). */
export function tableColors(pal, dark) {
  const base = dark ? pal.darkA : pal.light;
  const text = dark ? pal.onDark : pal.ink;
  return {
    headFill: pal.accent,
    headText: '#ffffff',
    fill: base,
    band: mix(pal.accent, base, dark ? 0.18 : 0.07),
    line: mix(text, base, 0.18),
    text,
  };
}

/** The element's box with positive size (a line's bounding box). */
export function bounds(e) {
  if (!isLine(e)) return { x: e.x, y: e.y, w: e.w, h: e.h };
  return { x: Math.min(e.x, e.x + e.w), y: Math.min(e.y, e.y + e.h), w: Math.abs(e.w), h: Math.abs(e.h) };
}

/**
 * Resize by dragging a handle (`n`, `ne`, `e`, … for boxes; `p1`/`p2` for a
 * line's ends) by (dx, dy). `ratio` keeps the aspect (pictures, Shift).
 * Returns the new geometry; never smaller than 8 px.
 */
export function resizeGeometry(start, handle, dx, dy, { ratio = false } = {}) {
  if (handle === 'p1') return { x: start.x + dx, y: start.y + dy, w: start.w - dx, h: start.h - dy };
  if (handle === 'p2') return { x: start.x, y: start.y, w: start.w + dx, h: start.h + dy };
  let { x, y, w, h } = start;
  const min = 8;
  if (handle.includes('e')) w = Math.max(min, start.w + dx);
  if (handle.includes('s')) h = Math.max(min, start.h + dy);
  if (handle.includes('w')) { w = Math.max(min, start.w - dx); x = start.x + start.w - w; }
  if (handle.includes('n')) { h = Math.max(min, start.h - dy); y = start.y + start.h - h; }
  if (ratio && start.w > 0 && start.h > 0) {
    const r = start.w / start.h;
    if (handle === 'n' || handle === 's') w = h * r;
    else if (handle === 'e' || handle === 'w') h = w / r;
    else if (w / h > r) h = w / r; else w = h * r;
    if (handle.includes('w')) x = start.x + start.w - w;
    if (handle.includes('n')) y = start.y + start.h - h;
  }
  return { x, y, w, h };
}

/** Snap a value to the page's edges and centre (of `extent`) within `tol` px. */
export function snap(v, size, extent = PAGE_W, tol = 4) {
  for (const target of [0, extent / 2, extent]) {
    if (Math.abs(v - target) <= tol) return target;
    if (Math.abs(v + size / 2 - target) <= tol) return target - size / 2;
    if (Math.abs(v + size - target) <= tol) return target - size;
  }
  return v;
}

export const mediaId = (src) => String(src || '').replace(/^media:/, '');
export const mediaUrl = (src) => `/api/presentation-media/${encodeURIComponent(mediaId(src))}`;

/* ── drawing ─────────────────────────────────────────────────── */

const SVG_NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
};

function textStyle(node, { size, color, bold, italic, align }) {
  node.style.fontFamily = `'${SPEC.fonts.text}', '${SPEC.fonts.fallback}', sans-serif`;
  node.style.fontSize = `${size}px`;
  node.style.lineHeight = `${size * TEXT_LINE}px`;
  node.style.fontWeight = bold ? '700' : '400';
  node.style.fontStyle = italic ? 'italic' : 'normal';
  node.style.textAlign = align || 'left';
  if (color) node.style.color = color;
}

/**
 * The node an element draws. `pal` is the theme palette, `dark` whether the
 * slide's layout is dark; `mediaSrc(src)` maps `media:<id>` to a URL (data
 * URLs for the PDF). Nodes carry `data-el` (the id) for the stage.
 */
export function renderElement(e, { pal, dark, mediaSrc = mediaUrl, doc = document, editable = false } = {}) {
  const b = bounds(e);
  const node = doc.createElement('div');
  node.className = `impress-el impress-el--${e.kind}${e.shape ? ` impress-el--${e.shape}` : ''}`;
  node.dataset.el = e.id;
  node.style.left = `${b.x}px`;
  node.style.top = `${b.y}px`;
  node.style.width = `${Math.max(b.w, 1)}px`;
  node.style.height = `${Math.max(b.h, 1)}px`;

  if (e.kind === 'image') {
    if (e.src) {
      const img = doc.createElement('img');
      img.className = 'impress-el-img';
      img.src = mediaSrc(e.src);
      img.alt = e.alt || '';
      img.draggable = false;
      img.style.objectFit = e.fit === 'cover' ? 'cover' : 'contain';
      node.appendChild(img);
    } else {
      node.classList.add('is-empty');
    }
  } else if (e.kind === 'text') {
    const fill = resolveColor(e.fill, pal, dark);
    if (fill) { node.style.background = fill; node.style.padding = '8px'; }
    node.dataset.valign = e.valign;
    const t = doc.createElement('div');
    t.className = 'impress-el-text';
    textStyle(t, { ...e, color: resolveColor(e.color, pal, dark) || pal.ink });
    t.textContent = e.text;
    node.appendChild(t);
  } else if (e.kind === 'table') {
    const c = tableColors(pal, dark);
    const table = doc.createElement('table');
    table.className = 'impress-el-table';
    const rowH = e.h / Math.max(1, e.rows.length);
    e.rows.forEach((row, ri) => {
      const tr = doc.createElement('tr');
      tr.style.height = `${rowH}px`;
      const head = e.header && ri === 0;
      const dataIndex = e.header ? ri - 1 : ri;
      const bg = head ? c.headFill : (dataIndex % 2 === 1 ? c.band : c.fill);
      row.forEach((cell, ci) => {
        const td = doc.createElement(head ? 'th' : 'td');
        td.dataset.row = String(ri);
        td.dataset.col = String(ci);
        td.style.background = bg;
        td.style.borderColor = c.line;
        textStyle(td, { size: e.size, bold: head, color: head ? c.headText : c.text });
        td.textContent = cell;
        tr.appendChild(td);
      });
      table.appendChild(tr);
    });
    node.appendChild(table);
  } else if (e.kind === 'shape') {
    const fill = resolveColor(e.fill, pal, dark);
    const stroke = resolveColor(e.stroke, pal, dark);
    const sw = e.stroke_width;
    const svg = svgEl('svg', { class: 'impress-el-svg', width: Math.max(b.w, 1), height: Math.max(b.h, 1), overflow: 'visible' });
    if (isLine(e)) {
      const x1 = e.x - b.x;
      const y1 = e.y - b.y;
      let x2 = x1 + e.w;
      let y2 = y1 + e.h;
      const len = Math.hypot(e.w, e.h) || 1;
      if (e.shape === 'arrow' && stroke) {
        const hw = Math.max(8, sw * 4);
        const hl = hw * 1.5;
        const ux = e.w / len;
        const uy = e.h / len;
        const bx = x2 - ux * hl;
        const by = y2 - uy * hl;
        svg.appendChild(svgEl('polygon', {
          points: `${x2},${y2} ${bx - uy * hw / 2},${by + ux * hw / 2} ${bx + uy * hw / 2},${by - ux * hw / 2}`,
          fill: stroke,
        }));
        x2 = x2 - ux * hl * 0.9;
        y2 = y2 - uy * hl * 0.9;
      }
      if (stroke) svg.insertBefore(svgEl('line', { x1, y1, x2, y2, stroke, 'stroke-width': sw, 'stroke-linecap': 'butt' }), svg.firstChild);
    } else {
      const attrs = { fill: fill || 'none', stroke: stroke || 'none', 'stroke-width': stroke ? sw : 0 };
      svg.appendChild(e.shape === 'ellipse'
        ? svgEl('ellipse', { cx: e.w / 2, cy: e.h / 2, rx: e.w / 2, ry: e.h / 2, ...attrs })
        : svgEl('rect', { x: 0, y: 0, width: e.w, height: e.h, ...attrs }));
    }
    node.appendChild(svg);
    if (!isLine(e) && (e.text || editable)) {
      const label = doc.createElement('div');
      label.className = 'impress-el-label';
      textStyle(label, { size: 18, align: 'center', ...e, color: resolveColor(e.color || 'light', pal, dark) || pal.light });
      label.textContent = e.text;
      node.appendChild(label);
    }
  }
  return node;
}
