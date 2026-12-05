/**
 * screenshot/editor.js: the quick editor: a canvas over the shot and a row
 * of tools (crop, arrow, rectangle, highlighter, pen, text, pixelate), a
 * colour and line-width popover, undo and redo.
 *
 * The shot's original stays untouched; the editor keeps the annotation
 * list and the crop (the model in shapes.js / src/render.rs) and hands each
 * change to `onChange`, which the window saves. The canvas draws the same
 * items with the same numbers as the server, so Copy and Save export what is
 * on screen. A crop is shown as a dimmed frame while editing and applied on
 * export.
 *
 * Rendering: `committed` (an offscreen canvas) holds the picture with every
 * finished item; while a gesture runs only the live item is drawn over it.
 */

import { element as h, toolButton, toolbar, swatches, segmented, menuSurface, placePopover, input } from '../../ui/index.js';
import { t } from '../../js/i18n.js';
import {
  TOOLS, COLORS, HIGHLIGHT_COLOR, arrowGeometry, itemFromGesture, pixelate, EditHistory,
  strokeSizes, textSize, boxFrom, clampBox,
} from './shapes.js';

const tr = (key, params, fallback) => t(`plugin.screenshot.${key}`, params, fallback);

const TOOL_ICONS = {
  crop: ['ui/crop', 'tool.crop', 'Crop'],
  arrow: ['ui/arrow-up', 'tool.arrow', 'Arrow'],
  rect: ['ui/shape', 'tool.rect', 'Rectangle'],
  highlight: ['ui/highlight', 'tool.highlight', 'Highlighter'],
  pen: ['ui/pencil', 'tool.pen', 'Pen'],
  text: ['ui/type', 'tool.text', 'Text'],
  blur: ['ui/blur', 'tool.blur', 'Pixelate'],
};

/** Text metrics of the bold sans the server draws with (DejaVu Sans Bold). */
const ASCENT = 0.928;
const LINE = 1.164;
const FONT = '"DejaVu Sans", "Noto Sans", "Liberation Sans", Arial, sans-serif';

/** Draw one item on a 2D context sized to the picture. */
export function drawItem(ctx, it) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  switch (it.kind) {
    case 'arrow': {
      const g = arrowGeometry(it.x1, it.y1, it.x2, it.y2, it.size);
      ctx.strokeStyle = it.color;
      ctx.fillStyle = it.color;
      ctx.lineWidth = it.size;
      ctx.beginPath();
      ctx.moveTo(it.x1, it.y1);
      ctx.lineTo(g.shaftEnd[0], g.shaftEnd[1]);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(...g.head[0]);
      ctx.lineTo(...g.head[1]);
      ctx.lineTo(...g.head[2]);
      ctx.closePath();
      ctx.fill();
      break;
    }
    case 'rect':
      ctx.strokeStyle = it.color;
      ctx.lineWidth = it.size;
      ctx.strokeRect(it.x, it.y, it.w, it.h);
      break;
    case 'highlight':
      ctx.globalCompositeOperation = 'multiply';
      if (it.points) {
        strokePoints(ctx, it.points, it.color || HIGHLIGHT_COLOR, it.size);
      } else {
        ctx.fillStyle = it.color || HIGHLIGHT_COLOR;
        ctx.fillRect(it.x, it.y, it.w, it.h);
      }
      break;
    case 'pen':
      strokePoints(ctx, it.points, it.color, it.size);
      break;
    case 'text': {
      ctx.fillStyle = it.color;
      ctx.font = `bold ${it.size}px ${FONT}`;
      ctx.textBaseline = 'alphabetic';
      String(it.text || '').split('\n').forEach((line, i) => {
        ctx.fillText(line, it.x, it.y + it.size * ASCENT + it.size * LINE * i);
      });
      break;
    }
    case 'blur': {
      const W = ctx.canvas.width;
      const H = ctx.canvas.height;
      const sx = Math.max(0, Math.round(it.x));
      const sy = Math.max(0, Math.round(it.y));
      const ex = Math.min(W, Math.round(it.x + it.w));
      const ey = Math.min(H, Math.round(it.y + it.h));
      if (ex > sx && ey > sy) {
        const data = ctx.getImageData(sx, sy, ex - sx, ey - sy);
        pixelate(data.data, ex - sx, ey - sy, { x: it.x - sx, y: it.y - sy, w: it.w, h: it.h }, it.block);
        ctx.putImageData(data, sx, sy);
      }
      break;
    }
    default:
  }
  ctx.restore();
}

function strokePoints(ctx, pts, color, size) {
  if (!pts?.length) return;
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = size;
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], size / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.stroke();
}

/**
 * Build an editor. `onChange({ items, crop })` runs after every edit.
 * Returns `{ stage, tools, load(shot, image), clear(), undo(), redo(),
 * state(), destroy() }`.
 */
export function createEditor({ onChange } = {}) {
  let shot = null;
  let img = null;
  let hist = new EditHistory();
  let tool = 'arrow';
  let color = COLORS[0].value;
  let sizeKey = 'm';
  let gesture = null;
  let textBox = null;
  let popup = null;

  const stage = h('div', 'shot-stage');
  const canvas = h('canvas', 'shot-canvas');
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', tr('editor.canvas', null, 'Screenshot'));
  stage.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  const committed = document.createElement('canvas');
  const cctx = committed.getContext('2d', { willReadFrequently: true });

  /* ── Tools row ── */
  const toolBtns = {};
  for (const id of TOOLS) {
    const [icon, key, fallback] = TOOL_ICONS[id];
    const b = toolButton(icon, tr(key, null, fallback), () => setTool(id), { className: `shot-tool shot-tool--${id}` });
    b.setAttribute('aria-pressed', 'false');
    toolBtns[id] = b;
  }
  const styleBtn = toolButton('ui/palette', tr('tool.style', null, 'Colour and size'), () => toggleStyle(), { className: 'shot-tool shot-tool--style' });
  const swatchDot = h('span', 'shot-swatch-dot');
  styleBtn.appendChild(swatchDot);
  const undoBtn = toolButton('ui/undo', tr('action.undo', null, 'Undo'), () => undo());
  const redoBtn = toolButton('ui/redo', tr('action.redo', null, 'Redo'), () => redo());
  const tools = toolbar([...TOOLS.map((id) => toolBtns[id]), styleBtn, h('span', 'shot-tools-gap'), undoBtn, redoBtn], {
    className: 'shot-tools',
    label: tr('editor.tools', null, 'Drawing tools'),
  });

  function syncButtons() {
    for (const id of TOOLS) {
      const on = id === tool;
      toolBtns[id].setAttribute('aria-pressed', String(on));
      toolBtns[id].classList.toggle('is-active', on);
      toolBtns[id].disabled = !shot;
    }
    styleBtn.disabled = !shot;
    undoBtn.disabled = !shot || !hist.canUndo();
    redoBtn.disabled = !shot || !hist.canRedo();
    swatchDot.style.background = color;
    stage.dataset.tool = tool;
  }

  function setTool(id) {
    commitText();
    tool = id;
    syncButtons();
    paint();
  }

  /* ── Colour and size popover ── */
  function closeStyle() {
    if (!popup) return;
    popup.querySelectorAll('.ui-swatches, .ui-segmented').forEach((n) => n.destroy?.());
    popup.remove();
    popup = null;
    document.removeEventListener('pointerdown', onOutside, true);
  }
  function onOutside(e) {
    if (popup && !popup.contains(e.target) && !styleBtn.contains(e.target)) closeStyle();
  }
  function toggleStyle() {
    if (popup) { closeStyle(); return; }
    popup = menuSurface({ className: 'shot-style-menu', onEscape: closeStyle });
    const sw = swatches({
      label: tr('style.color', null, 'Colour'),
      options: COLORS.map((c) => ({ value: c.value, color: c.value, label: tr(`color.${c.key}`, null, c.key) })),
      value: color,
      onChange: (v) => { color = v; syncButtons(); },
    });
    const sz = segmented({
      label: tr('style.size', null, 'Line width'),
      value: sizeKey,
      options: [
        { value: 's', label: tr('style.thin', null, 'Thin') },
        { value: 'm', label: tr('style.medium', null, 'Medium') },
        { value: 'l', label: tr('style.thick', null, 'Thick') },
      ],
      onChange: (v) => { sizeKey = v; },
    });
    popup.append(sw, sz);
    document.body.appendChild(popup);
    popup.classList.remove('hidden');
    placePopover(popup, styleBtn);
    document.addEventListener('pointerdown', onOutside, true);
  }

  const strokeSize = () => (shot ? strokeSizes(shot.width, shot.height)[sizeKey] : 4);

  /* ── Rendering ── */
  function renderCommitted() {
    if (!shot || !img) return;
    committed.width = shot.width;
    committed.height = shot.height;
    cctx.drawImage(img, 0, 0, shot.width, shot.height);
    for (const it of hist.state.items) drawItem(cctx, it);
  }

  function paint() {
    if (!shot || !img) return;
    if (canvas.width !== shot.width || canvas.height !== shot.height) {
      canvas.width = shot.width;
      canvas.height = shot.height;
    }
    ctx.drawImage(committed, 0, 0);
    if (gesture?.item) drawItem(ctx, gesture.item);
    const crop = gesture?.crop !== undefined ? gesture.crop : hist.state.crop;
    if (crop) {
      ctx.save();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
      ctx.beginPath();
      ctx.rect(0, 0, canvas.width, canvas.height);
      ctx.rect(crop.x, crop.y, crop.w, crop.h);
      ctx.fill('evenodd');
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(1, Math.round(shot.width / 800));
      ctx.setLineDash([ctx.lineWidth * 6, ctx.lineWidth * 4]);
      ctx.strokeRect(crop.x, crop.y, crop.w, crop.h);
      ctx.restore();
    }
  }

  function apply(next) {
    hist.push(next);
    renderCommitted();
    paint();
    syncButtons();
    onChange?.(hist.state);
  }

  function undo() {
    commitText();
    if (!hist.undo()) return;
    renderCommitted(); paint(); syncButtons();
    onChange?.(hist.state);
  }

  function redo() {
    if (!hist.redo()) return;
    renderCommitted(); paint(); syncButtons();
    onChange?.(hist.state);
  }

  /* ── Pointer ── */
  function toImage(e) {
    const r = canvas.getBoundingClientRect();
    const k = shot.width / Math.max(1, r.width);
    return [
      Math.max(0, Math.min(shot.width, (e.clientX - r.left) * k)),
      Math.max(0, Math.min(shot.height, (e.clientY - r.top) * k)),
    ];
  }

  function onDown(e) {
    if (!shot || e.button > 0) return;
    if (textBox && e.target === textBox) return;
    commitText();
    const [x, y] = toImage(e);
    if (tool === 'text') {
      e.preventDefault();
      openText(x, y);
      return;
    }
    e.preventDefault();
    canvas.setPointerCapture?.(e.pointerId);
    gesture = { tool, x0: x, y0: y, x1: x, y1: y, points: [[x, y]], color, size: strokeSize() };
    if (tool === 'highlight') gesture.color = color === COLORS[0].value ? HIGHLIGHT_COLOR : color;
    move(e);
  }

  function move(e) {
    if (!gesture) return;
    const [x, y] = toImage(e);
    gesture.x1 = x;
    gesture.y1 = y;
    if (tool === 'pen' || tool === 'highlight') gesture.points.push([x, y]);
    if (tool === 'crop') {
      const b = boxFrom(gesture.x0, gesture.y0, x, y);
      gesture.crop = b.w >= 4 && b.h >= 4 ? clampBox(b, shot.width, shot.height) : hist.state.crop;
    } else {
      gesture.item = itemFromGesture(gesture);
    }
    paint();
  }

  function onUp(e) {
    if (!gesture) return;
    move(e);
    const g = gesture;
    gesture = null;
    if (g.tool === 'crop') {
      const b = boxFrom(g.x0, g.y0, g.x1, g.y1);
      // A click without a drag removes the crop.
      const crop = b.w >= 4 && b.h >= 4 ? clampBox(b, shot.width, shot.height) : null;
      if (JSON.stringify(crop) !== JSON.stringify(hist.state.crop)) apply({ items: hist.state.items, crop });
      else paint();
      return;
    }
    const item = itemFromGesture(g);
    if (item) apply({ items: [...hist.state.items, item], crop: hist.state.crop });
    else paint();
  }

  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', () => { gesture = null; paint(); });

  /* ── Text ── */
  function openText(x, y) {
    const r = canvas.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const k = r.width / shot.width;
    const size = textSize(strokeSize());
    textBox = input({ label: tr('tool.text', null, 'Text'), placeholder: tr('editor.typeHere', null, 'Type, then Enter'), className: 'shot-text-input' });
    textBox.dataset.x = String(x);
    textBox.dataset.y = String(y);
    textBox.dataset.size = String(size);
    Object.assign(textBox.style, {
      left: `${r.left - sr.left + x * k}px`,
      top: `${r.top - sr.top + y * k}px`,
      fontSize: `${Math.max(12, size * k)}px`,
      color,
    });
    textBox.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commitText(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dropText(); }
    });
    textBox.addEventListener('blur', () => setTimeout(commitText, 0));
    stage.appendChild(textBox);
    textBox.focus();
  }

  function dropText() {
    const box = textBox;
    textBox = null;
    box?.remove();
  }

  function commitText() {
    const box = textBox;
    if (!box) return;
    textBox = null;
    const text = box.value.trim();
    box.remove();
    if (!text || !shot) return;
    const it = { kind: 'text', x: Math.round(Number(box.dataset.x)), y: Math.round(Number(box.dataset.y)), text, color, size: Number(box.dataset.size) };
    apply({ items: [...hist.state.items, it], crop: hist.state.crop });
  }

  /* ── Keyboard ── */
  function onKey(e) {
    if (!shot || !stage.isConnected || !stage.getClientRects().length) return;
    const tile = stage.closest('section.tile');
    if (!tile || !(tile.contains(document.activeElement) || document.activeElement === document.body)) return;
    if (e.target?.closest?.('input, textarea, [contenteditable]')) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
  }
  document.addEventListener('keydown', onKey);

  /* ── Public ── */
  function load(next, image) {
    commitText();
    closeStyle();
    shot = next;
    img = image;
    hist = new EditHistory({ items: next?.items || [], crop: next?.crop || null });
    gesture = null;
    stage.classList.toggle('is-empty', !shot);
    if (shot && img) { renderCommitted(); paint(); }
    syncButtons();
  }

  function clear() {
    load(null, null);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  syncButtons();

  return {
    stage,
    tools,
    load,
    clear,
    undo,
    redo,
    flushText: commitText,
    state: () => hist.state,
    shotId: () => shot?.id || null,
    destroy() {
      closeStyle();
      dropText();
      document.removeEventListener('keydown', onKey);
    },
  };
}
