/**
 * screenshot/shapes.js: the annotation model's pure rules, shared by the
 * editor canvas (editor.js) and the tests. No DOM.
 *
 * The numbers match the server's rasteriser (src/render.rs) so the canvas
 * shows what Copy and Save export: arrow head proportions, the default
 * pixelate block, the highlighter blend. Coordinates are pixels of the
 * original shot, origin top-left.
 */

export const KINDS = ['arrow', 'rect', 'highlight', 'pen', 'text', 'blur'];
export const TOOLS = ['crop', 'arrow', 'rect', 'highlight', 'pen', 'text', 'blur'];
export const DELAYS = [0, 3, 5, 10];

export const COLORS = [
  { value: '#e5484d', key: 'red' },
  { value: '#f76b15', key: 'orange' },
  { value: '#ffd60a', key: 'yellow' },
  { value: '#30a46c', key: 'green' },
  { value: '#3e63dd', key: 'blue' },
  { value: '#8e4ec6', key: 'purple' },
  { value: '#111111', key: 'black' },
  { value: '#ffffff', key: 'white' },
];
export const HIGHLIGHT_COLOR = '#ffd60a';

/** Arrow head length and width for a line `size` wide (render.rs `arrow_head`). */
export function arrowHead(size) {
  const len = Math.max(size * 4, 14);
  return { len, width: len * 0.9 };
}

/** Where the shaft stops and the head's three corners (render.rs `arrow_geometry`). */
export function arrowGeometry(x1, y1, x2, y2, size) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.max(Math.hypot(dx, dy), 1e-9);
  const ux = dx / len;
  const uy = dy / len;
  const head = arrowHead(size);
  const hl = Math.min(head.len, len);
  const bx = x2 - ux * hl;
  const by = y2 - uy * hl;
  const nx = (-uy * head.width) / 2;
  const ny = (ux * head.width) / 2;
  return {
    shaftEnd: [x2 - ux * hl * 0.6, y2 - uy * hl * 0.6],
    head: [[x2, y2], [bx + nx, by + ny], [bx - nx, by - ny]],
  };
}

/** The default pixelate block for an area (render.rs `default_block`). */
export function defaultBlock(w, h) {
  return Math.min(24, Math.max(6, Math.round(Math.min(w, h) / 6)));
}

/** Line widths for the S / M / L choice, scaled to the shot's size. */
export function strokeSizes(width, height) {
  const base = Math.max(1, Math.round(Math.max(width, height) / 640));
  return { s: 2 * base, m: 4 * base, l: 8 * base };
}

/** Text height for the same choice. */
export function textSize(stroke) {
  return Math.max(14, Math.round(stroke * 7));
}

/** A box from two corners, any drag direction. */
export function boxFrom(x0, y0, x1, y1) {
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
}

/** Clamp a box to a `w × h` picture; null when nothing is left. */
export function clampBox(b, w, h) {
  if (!b) return null;
  const x0 = Math.max(0, Math.min(w, b.x));
  const y0 = Math.max(0, Math.min(h, b.y));
  const x1 = Math.max(0, Math.min(w, b.x + b.w));
  const y1 = Math.max(0, Math.min(h, b.y + b.h));
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0) };
}

const r1 = (v) => Math.round(v * 10) / 10;

/**
 * Build an item from a finished gesture. `g` holds the tool, the start and
 * end points (image pixels), the points of a freehand line, the colour and
 * the stroke width. Returns null for a gesture too small to mean anything.
 */
export function itemFromGesture(g) {
  const { tool, x0, y0, x1, y1, color, size } = g;
  const box = boxFrom(x0, y0, x1, y1);
  switch (tool) {
    case 'arrow':
      if (Math.hypot(x1 - x0, y1 - y0) < 4) return null;
      return { kind: 'arrow', x1: r1(x0), y1: r1(y0), x2: r1(x1), y2: r1(y1), color, size };
    case 'rect':
      if (box.w < 3 || box.h < 3) return null;
      return { kind: 'rect', x: r1(box.x), y: r1(box.y), w: r1(box.w), h: r1(box.h), color, size };
    case 'blur':
      if (box.w < 3 || box.h < 3) return null;
      return { kind: 'blur', x: r1(box.x), y: r1(box.y), w: r1(box.w), h: r1(box.h), block: defaultBlock(box.w, box.h) };
    case 'highlight': {
      const pts = simplify(g.points || [], 1.5);
      if (!pts.length) return null;
      return { kind: 'highlight', points: pts, color: color || HIGHLIGHT_COLOR, size: Math.max(size * 4, 12) };
    }
    case 'pen': {
      const pts = simplify(g.points || [], 1);
      if (!pts.length) return null;
      return { kind: 'pen', points: pts, color, size };
    }
    default:
      return null;
  }
}

/** Drop points closer than `tol` to the last kept one (keeps the ends). */
export function simplify(points, tol = 1) {
  const out = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) >= tol) out.push([r1(p[0]), r1(p[1])]);
  }
  const end = points[points.length - 1];
  if (end && out.length > 1) {
    const last = out[out.length - 1];
    if (last[0] !== r1(end[0]) || last[1] !== r1(end[1])) out.push([r1(end[0]), r1(end[1])]);
  }
  return out.slice(0, 4000);
}

/**
 * Pixelate `box` of an RGBA buffer in place, `block` squares aligned on the
 * box's corner, each its average colour (render.rs `draw_blur`).
 */
export function pixelate(data, width, height, box, block) {
  const b = Math.max(2, Math.round(block));
  const x0 = Math.round(box.x);
  const y0 = Math.round(box.y);
  const x1 = Math.round(box.x + box.w);
  const y1 = Math.round(box.y + box.h);
  for (let by = y0; by < y1; by += b) {
    for (let bx = x0; bx < x1; bx += b) {
      const sx = Math.max(bx, 0);
      const sy = Math.max(by, 0);
      const ex = Math.min(bx + b, x1, width);
      const ey = Math.min(by + b, y1, height);
      if (ex <= sx || ey <= sy) continue;
      let r = 0; let g = 0; let bl = 0;
      const n = (ex - sx) * (ey - sy);
      for (let y = sy; y < ey; y++) {
        for (let x = sx; x < ex; x++) {
          const i = (y * width + x) * 4;
          r += data[i]; g += data[i + 1]; bl += data[i + 2];
        }
      }
      r = Math.floor(r / n); g = Math.floor(g / n); bl = Math.floor(bl / n);
      for (let y = sy; y < ey; y++) {
        for (let x = sx; x < ex; x++) {
          const i = (y * width + x) * 4;
          data[i] = r; data[i + 1] = g; data[i + 2] = bl; data[i + 3] = 255;
        }
      }
    }
  }
}

/** Undo / redo over snapshots of `{ items, crop }`. */
export class EditHistory {
  constructor(state = { items: [], crop: null }, cap = 200) {
    this.cap = cap;
    this.past = [];
    this.future = [];
    this.state = clone(state);
  }

  /** Record a new state (clears redo). */
  push(next) {
    this.past.push(this.state);
    if (this.past.length > this.cap) this.past.shift();
    this.state = clone(next);
    this.future = [];
    return this.state;
  }

  undo() {
    if (!this.past.length) return null;
    this.future.push(this.state);
    this.state = this.past.pop();
    return this.state;
  }

  redo() {
    if (!this.future.length) return null;
    this.past.push(this.state);
    this.state = this.future.pop();
    return this.state;
  }

  canUndo() { return this.past.length > 0; }
  canRedo() { return this.future.length > 0; }
}

function clone(s) {
  return { items: JSON.parse(JSON.stringify(s?.items || [])), crop: s?.crop ? { ...s.crop } : null };
}

/**
 * A client rect (CSS pixels of this page) in screen pixels, the space the
 * X server grabs in. The kiosk window sits at `screenX/screenY`.
 */
export function toScreenRect(r, win = { devicePixelRatio: 1, screenX: 0, screenY: 0 }) {
  const dpr = win.devicePixelRatio || 1;
  const ox = win.screenX || 0;
  const oy = win.screenY || 0;
  return {
    x: Math.round((r.left + ox) * dpr),
    y: Math.round((r.top + oy) * dpr),
    w: Math.round(r.width * dpr),
    h: Math.round(r.height * dpr),
  };
}

/** Which capture a key press asks for: Print, Shift+Print, Alt+Print. */
export function shortcutMode(e) {
  if (!e) return null;
  const isPrint = e.key === 'PrintScreen' || e.code === 'PrintScreen' || e.key === 'Print';
  if (!isPrint || e.ctrlKey || e.metaKey) return null;
  if (e.altKey) return 'window';
  if (e.shiftKey) return 'region';
  return 'full';
}

/** Find the window a request names: its title or its plugin name. */
export function matchWindow(windows, wanted) {
  const w = String(wanted || '').trim().toLowerCase();
  if (!w) return null;
  return windows.find((x) => x.name.toLowerCase() === w)
    || windows.find((x) => x.title.toLowerCase() === w)
    || windows.find((x) => x.title.toLowerCase().includes(w) || x.name.toLowerCase().includes(w))
    || null;
}
