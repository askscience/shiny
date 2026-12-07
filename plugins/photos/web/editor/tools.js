/**
 * tools.js — the canvas tools of the Image window: crop, text and draw.
 *
 * The window shows the picture the Rust engine renders (text, strokes and
 * shapes included), so what you see is what the export and the assistant
 * get. This module only handles the gestures on top of it and draws their
 * transient feedback on an overlay canvas: the crop frame and its handles, a
 * stroke or shape while it is being drawn, the frame of the selected text
 * box. Releasing a gesture sends one operation; the engine's render then
 * replaces the feedback.
 *
 * Coordinates are picture pixels (top-left origin), the same space as the
 * engine's ops. Angles are degrees, positive clockwise.
 *
 * The geometry helpers are pure and exported for the smoke test.
 */

/* ── Geometry ───────────────────────────────────────────────────── */

export const CROP_RATIOS = ['free', 'original', '1:1', '4:3', '3:2', '16:9', '9:16'];

/** "16:9" → 1.777…; 'original' → w/h; 'free' → 0. */
export function ratioValue(ratio, w, h) {
  if (!ratio || ratio === 'free') return 0;
  if (ratio === 'original') return w / Math.max(1, h);
  const [a, b] = String(ratio).split(':').map(Number);
  return a > 0 && b > 0 ? a / b : 0;
}

/** Rotate (x, y) by `deg` about (cx, cy). */
export function rotatePoint(x, y, deg, cx, cy) {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  const dx = x - cx;
  const dy = y - cy;
  return [cx + c * dx - s * dy, cy + s * dx + c * dy];
}

/**
 * Whether a crop box (in the frame of the picture turned by `angle` about its
 * centre, same canvas) holds only picture: its corners turned back must fall
 * inside the `w`×`h` source.
 */
export function cropValid(rect, angle, w, h) {
  if (rect.w < 1 || rect.h < 1) return false;
  const eps = 0.01;
  const corners = [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x, rect.y + rect.h], [rect.x + rect.w, rect.y + rect.h]];
  return corners.every(([x, y]) => {
    const [sx, sy] = rotatePoint(x, y, -angle, w / 2, h / 2);
    return sx >= -eps && sy >= -eps && sx <= w + eps && sy <= h + eps;
  });
}

const lerpRect = (a, b, t) => ({
  x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t,
});

/** The furthest step from a valid `prev` towards `next` that stays valid. */
export function constrainCrop(prev, next, angle, w, h) {
  if (cropValid(next, angle, w, h)) return next;
  if (!cropValid(prev, angle, w, h)) return fitCrop(next, angle, w, h);
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    if (cropValid(lerpRect(prev, next, mid), angle, w, h)) lo = mid; else hi = mid;
  }
  return lerpRect(prev, next, lo);
}

/** Shrink a box about its centre (moving the centre in if needed) until valid. */
export function fitCrop(rect, angle, w, h) {
  if (cropValid(rect, angle, w, h)) return rect;
  let cx = rect.x + rect.w / 2;
  let cy = rect.y + rect.h / 2;
  const [sx, sy] = rotatePoint(cx, cy, -angle, w / 2, h / 2);
  if (sx < 0 || sy < 0 || sx > w || sy > h) { cx = w / 2; cy = h / 2; }
  let lo = 0;
  let hi = 1;
  const at = (k) => ({ x: cx - (rect.w * k) / 2, y: cy - (rect.h * k) / 2, w: rect.w * k, h: rect.h * k });
  for (let i = 0; i < 30; i += 1) {
    const mid = (lo + hi) / 2;
    if (cropValid(at(mid), angle, w, h)) lo = mid; else hi = mid;
  }
  return at(Math.max(lo, 1e-3));
}

/** The largest centred box of `ratio` (0 = the picture's own shape) that holds only picture. */
export function ratioCrop(ratio, angle, w, h) {
  const r = ratio > 0 ? ratio : w / h;
  let bw = w;
  let bh = w / r;
  if (bh > h) { bh = h; bw = h * r; }
  return fitCrop({ x: (w - bw) / 2, y: (h - bh) / 2, w: bw, h: bh }, angle, w, h);
}

/** Integer crop op for the engine. */
export function cropOp(rect, angle) {
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  return {
    op: 'crop', x, y,
    width: Math.max(1, Math.round(rect.x + rect.w) - x),
    height: Math.max(1, Math.round(rect.y + rect.h) - y),
    angle: Math.round(angle * 100) / 100,
  };
}

/** Drop points closer than `min` to the last kept one (keeps the ends). */
export function simplifyPoints(points, min = 1.5) {
  if (points.length < 3) return points.slice();
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i += 1) {
    const [x, y] = points[i];
    const [lx, ly] = out[out.length - 1];
    if (Math.hypot(x - lx, y - ly) >= min) out.push(points[i]);
  }
  out.push(points[points.length - 1]);
  return out;
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}

/** Distance from (x, y) to an object's ink (0 inside a text box or a fill). */
export function objectDistance(obj, x, y) {
  if (obj.kind === 'text') {
    const [bx, by, bw, bh] = obj.bbox || [obj.x, obj.y, 0, 0];
    const dx = Math.max(bx - x, 0, x - (bx + bw));
    const dy = Math.max(by - y, 0, y - (by + bh));
    return Math.hypot(dx, dy);
  }
  const r = (obj.size || 1) / 2;
  if (obj.kind === 'stroke') {
    const pts = obj.points || [];
    if (pts.length === 1) return Math.max(0, Math.hypot(pts[0][0] - x, pts[0][1] - y) - r);
    let best = Infinity;
    for (let i = 1; i < pts.length; i += 1) {
      best = Math.min(best, segDist(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
    }
    return Math.max(0, best - r);
  }
  if (obj.kind === 'shape') {
    const { x1, y1, x2, y2 } = obj;
    if (obj.shape === 'line' || obj.shape === 'arrow') return Math.max(0, segDist(x, y, x1, y1, x2, y2) - r);
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const hx = Math.abs(x2 - x1) / 2;
    const hy = Math.abs(y2 - y1) / 2;
    if (obj.shape === 'rectangle') {
      const qx = Math.abs(x - cx) - hx;
      const qy = Math.abs(y - cy) - hy;
      const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const sd = outside + Math.min(Math.max(qx, qy), 0);
      return Math.max(0, (obj.fill ? sd : Math.abs(sd)) - r);
    }
    const a = Math.max(hx, 0.5);
    const b = Math.max(hy, 0.5);
    const k = Math.hypot((x - cx) / a, (y - cy) / b);
    const sd = (k - 1) * Math.min(a, b);
    return Math.max(0, (obj.fill ? sd : Math.abs(sd)) - r);
  }
  return Infinity;
}

/** The topmost object of `kinds` within `tol` picture pixels of (x, y). */
export function hitObject(objects, x, y, tol, kinds = null) {
  for (let i = (objects || []).length - 1; i >= 0; i -= 1) {
    const o = objects[i];
    if (kinds && !kinds.includes(o.kind)) continue;
    if (objectDistance(o, x, y) <= tol) return o;
  }
  return null;
}

/** Which crop handle (or 'move') sits under (x, y), in screen pixels. */
export function cropHandleAt(rect, x, y, grab) {
  const { x: rx, y: ry, w, h } = rect;
  const near = (a, b) => Math.abs(a - b) <= grab;
  const inX = x >= rx - grab && x <= rx + w + grab;
  const inY = y >= ry - grab && y <= ry + h + grab;
  const n = near(y, ry) && inX;
  const s = near(y, ry + h) && inX;
  const wv = near(x, rx) && inY;
  const e = near(x, rx + w) && inY;
  if (n && wv) return 'nw';
  if (n && e) return 'ne';
  if (s && wv) return 'sw';
  if (s && e) return 'se';
  if (n) return 'n';
  if (s) return 's';
  if (wv) return 'w';
  if (e) return 'e';
  if (x > rx && x < rx + w && y > ry && y < ry + h) return 'move';
  return null;
}

/**
 * Drag a crop handle by (dx, dy) picture pixels from `start`. With a ratio,
 * corners keep it and edges grow the other side about its centre.
 */
export function dragCrop(start, handle, dx, dy, ratio, min = 1) {
  let { x, y, w, h } = start;
  if (handle === 'move') return { x: x + dx, y: y + dy, w, h };
  if (handle.includes('w')) { const nw = Math.max(min, w - dx); x += w - nw; w = nw; }
  if (handle.includes('e')) w = Math.max(min, w + dx);
  if (handle.includes('n')) { const nh = Math.max(min, h - dy); y += h - nh; h = nh; }
  if (handle.includes('s')) h = Math.max(min, h + dy);
  if (ratio > 0) {
    if (handle.length === 2) {
      // Corner: follow the larger change, anchor the opposite corner.
      const byW = Math.abs(w - start.w) / start.w >= Math.abs(h - start.h) / start.h;
      if (byW) h = w / ratio; else w = h * ratio;
      if (handle.includes('w')) x = start.x + start.w - w;
      if (handle.includes('n')) y = start.y + start.h - h;
    } else if (handle === 'e' || handle === 'w') {
      const nh = w / ratio;
      y = start.y + (start.h - nh) / 2;
      h = nh;
    } else {
      const nw = h * ratio;
      x = start.x + (start.w - nw) / 2;
      w = nw;
    }
  }
  return { x, y, w, h };
}

/* ── Overlay drawing ────────────────────────────────────────────── */

const HANDLE = 7;

function strokeStyle(ctx, color, width, alpha = 1) {
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = width;
  ctx.globalAlpha = alpha;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
}

/** Draw a shape gesture (same geometry as the engine's, in screen pixels). */
export function traceShape(ctx, shape, x1, y1, x2, y2, size, fill) {
  ctx.beginPath();
  if (shape === 'line') {
    ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
  } else if (shape === 'arrow') {
    const len = Math.hypot(x2 - x1, y2 - y1);
    const headL = Math.min(Math.max(size * 4.5, 10), len || 1);
    const headW = Math.max(size * 4.5, 10) * 0.8;
    const ux = len ? (x2 - x1) / len : 1;
    const uy = len ? (y2 - y1) / len : 0;
    ctx.moveTo(x1, y1); ctx.lineTo(x2 - ux * headL * 0.6, y2 - uy * headL * 0.6); ctx.stroke();
    const bx = x2 - ux * headL;
    const by = y2 - uy * headL;
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(bx - uy * headW / 2, by + ux * headW / 2);
    ctx.lineTo(bx + uy * headW / 2, by - ux * headW / 2);
    ctx.closePath(); ctx.fill();
  } else if (shape === 'rectangle') {
    ctx.rect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    if (fill) { ctx.fill(); ctx.stroke(); } else ctx.stroke();
  } else if (shape === 'ellipse') {
    ctx.ellipse((x1 + x2) / 2, (y1 + y2) / 2, Math.max(0.5, Math.abs(x2 - x1) / 2), Math.max(0.5, Math.abs(y2 - y1) / 2), 0, 0, Math.PI * 2);
    if (fill) { ctx.fill(); ctx.stroke(); } else ctx.stroke();
  }
}

/**
 * Paint the overlay for the current mode and gesture. `s` = screen pixels per
 * picture pixel. `accent` colours the frames.
 */
export function drawOverlay(ctx, st, s, size, accent = '#4c8dff') {
  const [cw, ch] = size;
  ctx.save();
  ctx.clearRect(0, 0, cw, ch);
  if (st.mode === 'crop' && st.crop) {
    const r = st.crop.rect;
    const x = r.x * s;
    const y = r.y * s;
    const w = r.w * s;
    const h = r.h * s;
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, cw, ch);
    ctx.clearRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const f of [1 / 3, 2 / 3]) {
      ctx.moveTo(x + w * f, y); ctx.lineTo(x + w * f, y + h);
      ctx.moveTo(x, y + h * f); ctx.lineTo(x + w, y + h * f);
    }
    ctx.stroke();
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x, y, w, h);
    ctx.fillStyle = '#fff';
    for (const [hx, hy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h], [x + w / 2, y], [x + w / 2, y + h], [x, y + h / 2], [x + w, y + h / 2]]) {
      ctx.fillRect(hx - HANDLE / 2, hy - HANDLE / 2, HANDLE, HANDLE);
    }
  }
  const g = st.gesture;
  if (g && g.kind === 'stroke' && g.points.length) {
    strokeStyle(ctx, g.color, Math.max(1, g.size * s), g.tool === 'highlighter' ? 0.4 : 1);
    ctx.beginPath();
    ctx.moveTo(g.points[0][0] * s, g.points[0][1] * s);
    for (const [px, py] of g.points.slice(1)) ctx.lineTo(px * s, py * s);
    if (g.points.length === 1) ctx.lineTo(g.points[0][0] * s + 0.01, g.points[0][1] * s);
    ctx.stroke();
  } else if (g && g.kind === 'shape') {
    strokeStyle(ctx, g.color, Math.max(1, g.size * s));
    traceShape(ctx, g.shape, g.x1 * s, g.y1 * s, g.x2 * s, g.y2 * s, g.size * s, false);
  }
  ctx.globalAlpha = 1;
  // Frame the selected text box (moved while dragged) and erase targets.
  const frame = (b, dx = 0, dy = 0, color = accent) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash?.([5, 4]);
    ctx.strokeRect((b[0] + dx) * s - 3, (b[1] + dy) * s - 3, b[2] * s + 6, b[3] * s + 6);
    ctx.setLineDash?.([]);
  };
  if (st.mode === 'text' && st.selected) {
    const obj = (st.objects || []).find((o) => o.id === st.selected);
    if (obj?.bbox) {
      const moving = g && g.kind === 'move' && g.id === obj.id;
      frame(obj.bbox, moving ? g.dx : 0, moving ? g.dy : 0);
    }
  }
  if (g && g.kind === 'erase') {
    for (const id of g.ids) {
      const obj = (st.objects || []).find((o) => o.id === id);
      if (obj?.bbox) frame(obj.bbox, 0, 0, '#e53935');
    }
  }
  ctx.restore();
}
