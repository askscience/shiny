import {
  confirmDialog, dial, toolbar, element as el, toolButton, button, toast,
  emptyState, eyebrow, metaLine, listReveal, cardEnter, sheet, segmented,
  swatches, select, input, textarea, modal, field, slider, iconButton as uiIconButton,
} from '../../../ui/index.js';

/**
 * editor.js — the Photos editor (formerly the Image window): a minimal photo
 * editor that opens as a layer over the Photos window (`web/plugin.js`
 * `openEditor`), the way the viewer does.
 *
 * Layout: one bar (back, menu, a display-type title over a mono meta line —
 * "4032×3024 · 63% · LOOK: NOIR" — and a fit / 1:1 toggle), a borderless
 * canvas that fills the window, and a flat bottom dock on a hairline with the
 * looks (grey square previews of every effect applied to the open image, the
 * name in mono below) and the adjustments, each under a mono eyebrow.
 * Every pixel change goes through the plugin's Rust engine; this module only
 * builds DOM, tracks state and paints returned RGBA.
 *
 * Above the dock body a mode switch picks the tool: Adjust (looks + dials),
 * Crop (frame, ratio, straighten, rotate, flip, resize), Text (editable text
 * boxes) and Draw (brush, marker, highlighter, eraser, arrows and shapes).
 * The canvas gestures live in `tools.js`. Every action is one step of the
 * document's history: Undo / Redo sit in the window bar (Ctrl+Z, Ctrl+Shift+Z,
 * Ctrl+Y). Save a Copy exports PNG, JPEG or WebP to the home.
 *
 * On a phone (`html[data-phone]`) the canvas keeps the whole screen: the dock
 * body moves into a bottom sheet opened from two icons in the window bar
 * (Looks, Adjust — one sheet, a segmented switch between the two sections)
 * and comes back to the inline dock when the screen is a desktop again.
 *
 * Window styling lives in the core stylesheet (`web/css/tiles.css`, the
 * `image-*` block); the tool panel and canvas overlay layout added with the
 * tools is in this plugin's `plugin.css` (layout only, loaded at mount).
 *
 * The layer is not a window of its own: its bar sits inside the Photos window
 * (not merged into the window header) and its Back returns to the photos.
 * Photos hands it files and assistant actions (`openFromHome`, `onAgent`).
 *
 * NOTE: `../` paths point at the app root (served at /plugins/photos/editor/).
 */

import { openContextMenu } from '../../../js/contextMenu.js';
import { saveOrDownload, pickFiles } from '../../../js/files.js';
import { t } from '../../../js/i18n.js';
import { PHONE_QUERY } from '../../../js/viewport.js';
import * as api from './api.js';
import {
  CROP_RATIOS, ratioValue, constrainCrop, fitCrop, ratioCrop, cropOp, cropHandleAt, dragCrop,
  simplifyPoints, hitObject, drawOverlay,
} from './tools.js';

/** The plugin that owns the editor (its window, its routes and tools). */
export const PLUGIN_NAME = 'photos';

/* ── Static tables ──────────────────────────────────────────────── */

/**
 * The dock dials. Values are stored per document (`images.adjust`) and the
 * picture renders as look(settings(bytes)) — dials stay where you put them.
 * Units mirror `DIAL_ORDER`/`dial_op` in `src/doc.rs`.
 */
const ADJUST_DIALS = [
  { key: 'brightness', label: 'Brightness', labelKey: 'plugin.image.dial.brightness', min: -100, max: 100, step: 1 },
  { key: 'contrast', label: 'Contrast', labelKey: 'plugin.image.dial.contrast', min: -100, max: 100, step: 1 },
  { key: 'exposure', label: 'Exposure', labelKey: 'plugin.image.dial.exposure', min: -2, max: 2, step: 0.05 },
  { key: 'vibrance', label: 'Vibrance', labelKey: 'plugin.image.dial.vibrance', min: -100, max: 100, step: 1 },
  { key: 'saturation', label: 'Saturation', labelKey: 'plugin.image.dial.saturation', min: -100, max: 100, step: 1 },
  { key: 'blur', label: 'Blur', labelKey: 'plugin.image.dial.blur', min: 0, max: 20, step: 1 },
  { key: 'sharpen', label: 'Sharpen', labelKey: 'plugin.image.dial.sharpen', min: 0, max: 200, step: 5 },
  { key: 'vignette', label: 'Vignette', labelKey: 'plugin.image.dial.vignette', min: 0, max: 100, step: 1 },
];

const ONE_CLICKS = [
  ['auto_tone', 'plugin.image.oneClick.autoTone', 'Auto tone', 'ui/magic-wand'],
  ['auto_contrast', 'plugin.image.oneClick.autoContrast', 'Auto contrast', 'ui/contrast'],
  ['invert', 'plugin.image.oneClick.invert', 'Invert', 'ui/invert'],
  ['grayscale', 'plugin.image.oneClick.grayscale', 'B&W', 'ui/grayscale'],
  ['sepia', 'plugin.image.oneClick.sepia', 'Sepia', 'ui/sepia'],
];

/** Colours offered for text and drawing (labels are catalogue keys). */
const COLORS = [
  ['#ffffff', 'white', 'White'], ['#000000', 'black', 'Black'], ['#e53935', 'red', 'Red'],
  ['#fb8c00', 'orange', 'Orange'], ['#fdd835', 'yellow', 'Yellow'], ['#43a047', 'green', 'Green'],
  ['#1e88e5', 'blue', 'Blue'], ['#8e24aa', 'purple', 'Purple'],
];

/** The draw tools: strokes, the eraser, then shapes. */
const DRAW_TOOLS = [
  ['brush', 'ui/brush', 'Brush'], ['marker', 'ui/pencil', 'Marker'], ['highlighter', 'ui/highlight', 'Highlighter'],
  ['eraser', 'ui/eraser', 'Eraser'], ['arrow', 'ui/forward', 'Arrow'], ['rectangle', 'ui/marquee-rect', 'Rectangle'],
  ['ellipse', 'ui/marquee-ellipse', 'Ellipse'], ['line', 'ui/minus', 'Line'],
];
const STROKE_TOOLS = ['brush', 'marker', 'highlighter'];

const MODES = [
  ['adjust', 'ui/brightness', 'plugin.image.dock.adjust', 'Adjust'],
  ['crop', 'ui/crop', 'plugin.image.mode.crop', 'Crop'],
  ['text', 'ui/type', 'plugin.image.mode.text', 'Text'],
  ['draw', 'ui/brush', 'plugin.image.mode.draw', 'Draw'],
];

/** Pointer slop, in screen pixels, for hitting handles and objects. */
const GRAB = 14;

/** The zoom range of the chip, the wheel, the keys and a pinch. */
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 8;

/* ── State ──────────────────────────────────────────────────────── */

export const S = {
  tile: null,
  onBack: null, // Photos' Back: close the layer
  onShow: null, // Photos: show the layer (an assistant edit, a file to open)
  els: {},
  docs: [],
  doc: null,
  zoom: 1,
  fit: true,
  render: null, // { w, h, data: Uint8ClampedArray }
  pending: null,
  applying: false,
  drag: null,
  pointers: null, // active pointers on the canvas (a pinch needs two)
  pinch: null,    // { dist, zoom } at the start of a two-finger gesture
  lastTap: null,  // { at, x, y } of the last touch tap (double-tap = fit ↔ 1:1)
  touchToggledAt: 0,
  phone: false,   // the dock body lives in the sheet
  sheet: null,
  looksUrl: '',
  looksRevealed: false, // the filmstrip cascades in once per document
  enterPending: false,  // the next paint is a new image's first
  wired: false,
  resizeObs: null,
  mode: 'adjust',  // adjust | crop | text | draw
  crop: null,      // { rect: {x,y,w,h}, angle, ratio } while cropping
  selected: null,  // id of the selected text box
  gesture: null,   // the pointer gesture in progress on the canvas
  fonts: null,     // installed font names, loaded on first use of Text
  draw: { tool: 'brush', color: '#e53935', size: 0 },
  textStyle: { font: '', size: 0, color: '#ffffff', align: 'left', shadow: true, outline: false },
  history: { can_undo: false, can_redo: false },
};

/* ── Small helpers ──────────────────────────────────────────────── */

export const iconButton = toolButton;

/* ── Workspace skeleton ─────────────────────────────────────────── */

export function buildWorkspace() {
  ensureStylesheet();
  // A layer inside the Photos window, not a `.tile`: the shell's window
  // menus and layout must keep seeing Photos.
  const tile = el('section', 'image-tile photos-editor');
  tile.hidden = true;
  S.tile = tile;

  /* The editor's bar: back + menu + document title + undo/redo + zoom. It
     reads as a window bar for the top bar's window menu. */
  const appbar = toolbar([], { className: 'image-appbar' });
  appbar.dataset.windowMenuSource = '';
  const backBtn = toolButton('ui/arrow-left', t('plugin.photos.editor.back', null, 'Back to the photos'), () => S.onBack?.(), { className: 'image-back' });
  const menuBtn = toolButton('ui/list', t('plugin.image.toolbar.menu', null, 'Menu'), (e) => openMainMenu(e.currentTarget));
  const appHead = el('div', 'image-appbar-head');
  const appTitle = el('span', 'image-appbar-title');
  S.els.appTitle = appTitle;
  const appMeta = metaLine([], 'image-appbar-meta');
  S.els.appMeta = appMeta;
  appHead.append(appTitle, appMeta);
  const appRight = el('div', 'image-appbar-right');
  // Its buttons may fold into the bar's More menu (the zoom chip stays).
  appRight.dataset.fold = '';
  const undoBtn = toolButton('ui/undo', t('plugin.image.toolbar.undo', null, 'Undo'), () => void historyStep('undo'), { className: 'image-undo' });
  const redoBtn = toolButton('ui/redo', t('plugin.image.toolbar.redo', null, 'Redo'), () => void historyStep('redo'), { className: 'image-redo' });
  S.els.historyButtons = [undoBtn, redoBtn];
  // Fit ↔ actual size; the zoom itself reads in the meta line.
  const zoomChip = el('button', 'image-zoom-chip');
  zoomChip.type = 'button';
  zoomChip.title = t('plugin.image.toolbar.fitToggle', null, 'Toggle fit / actual size');
  zoomChip.addEventListener('click', () => (S.fit ? setZoom(1) : zoomToFit()));
  S.els.zoomChip = zoomChip;
  // Phone only: the dock is a sheet, opened on its Looks or Adjust section.
  const looksBtn = toolButton('ui/palette', t('plugin.image.dock.looks', null, 'Looks'), () => openToolSheet('looks'), { className: 'image-tools-btn image-tools-looks' });
  const adjustBtn = toolButton('ui/brightness', t('plugin.image.dock.adjust', null, 'Adjust'), () => openToolSheet('adjust'), { className: 'image-tools-btn image-tools-adjust' });
  looksBtn.hidden = true;
  adjustBtn.hidden = true;
  // Phone only too: the canvas tools (Crop, Text, Draw) as toggles in the
  // window bar; the bar folds what does not fit into its More menu.
  const modeButtons = MODES.slice(1).map(([value, icon, key, label]) => {
    const b = toolButton(icon, t(key, null, label), () => setMode(S.mode === value ? 'adjust' : value), { className: `image-mode-btn image-mode-${value}` });
    b.dataset.mode = value;
    b.setAttribute('aria-pressed', 'false');
    b.hidden = true;
    return b;
  });
  S.els.modeButtons = modeButtons;
  S.els.toolButtons = [looksBtn, adjustBtn, ...modeButtons];
  // The phone icons lead, so the bar folds Undo / Redo (also in the main
  // menu) before the tools; a desktop hides them and reads Undo, Redo, zoom.
  appRight.append(looksBtn, adjustBtn, ...modeButtons, undoBtn, redoBtn, zoomChip);
  appbar.append(backBtn, menuBtn, appHead, appRight);
  tile.appendChild(appbar);

  /* Stage: the borderless canvas fills the window; the overlay canvas on top
     draws the tool feedback (crop frame, a stroke in progress, selection). */
  const area = el('div', 'image-canvas-area');
  const stage = el('div', 'image-stage');
  const view = el('canvas', 'image-view');
  const overlay = el('canvas', 'image-overlay');
  overlay.setAttribute('aria-hidden', 'true');
  stage.append(view, overlay);
  area.appendChild(stage);
  S.els.area = area;
  S.els.stage = stage;
  S.els.view = view;
  S.els.overlay = overlay;
  wireCanvas(view, area);
  tile.appendChild(area);

  /* Bottom dock: the mode switch, then looks + adjustments (Adjust) or the
     tool panel (Crop, Text, Draw). */
  const dock = el('div', 'image-dock');
  const modeRow = el('div', 'image-mode-row');
  const modes = segmented({
    label: t('plugin.image.mode.label', null, 'Tools'),
    options: MODES.map(([value, icon, key, label]) => ({ value, icon, label: t(key, null, label) })),
    value: 'adjust',
    onChange: (value) => setMode(value),
  });
  modes.classList.add('image-mode-switch');
  modeRow.appendChild(modes);
  S.els.modes = modes;
  dock.appendChild(modeRow);

  const body = el('div', 'image-dock-body');

  const looksSection = el('div', 'image-dock-section');
  looksSection.dataset.section = 'looks';
  looksSection.appendChild(eyebrow(t('plugin.image.dock.looks', null, 'Looks'), 'image-dock-eyebrow'));
  const lookRow = el('div', 'image-look-row');
  S.els.lookRow = lookRow;
  looksSection.appendChild(lookRow);
  body.appendChild(looksSection);

  body.appendChild(el('div', 'image-dock-divider'));
  const adjustSection = el('div', 'image-dock-section');
  adjustSection.dataset.section = 'adjust';
  adjustSection.appendChild(eyebrow(t('plugin.image.dock.adjust', null, 'Adjust'), 'image-dock-eyebrow'));
  adjustSection.appendChild(buildAdjustBody());
  body.appendChild(adjustSection);

  dock.appendChild(body);
  S.els.dock = dock;
  S.els.dockBody = body;

  const panel = el('div', 'image-toolpanel');
  panel.hidden = true;
  S.els.cropPanel = buildCropPanel();
  S.els.textPanel = buildTextPanel();
  S.els.drawPanel = buildDrawPanel();
  panel.append(S.els.cropPanel, S.els.textPanel, S.els.drawPanel);
  S.els.toolPanel = panel;
  dock.appendChild(panel);
  tile.appendChild(dock);

  buildToolSheet();
  syncPhoneLayout();
  syncModeUi();

  return tile;
}

/** Load the window's layout stylesheet once (tool panel and overlay). */
function ensureStylesheet() {
  const id = 'photos-editor-css';
  if (typeof document.getElementById !== 'function' || document.getElementById(id) || !document.head) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/photos/editor/editor.css';
  document.head.appendChild(link);
}

/* ── Tool panels ────────────────────────────────────────────────── */

function toggleButton(icon, label, onToggle, className = '') {
  const b = toolButton(icon, label, () => {
    const on = b.getAttribute('aria-pressed') !== 'true';
    b.setPressed(on);
    onToggle(on);
  }, { className });
  b.setPressed = (on) => {
    b.setAttribute('aria-pressed', String(!!on));
    b.classList.toggle('is-active', !!on);
  };
  b.setPressed(false);
  return b;
}

function colorSwatches(value, onChange) {
  return swatches({
    label: t('plugin.image.text.color', null, 'Colour'),
    options: COLORS.map(([color, key, label]) => ({ value: color, color, label: t(`plugin.image.color.${key}`, null, label) })),
    value,
    onChange,
  });
}

function cropRatioLabel(r) {
  if (r === 'free') return t('plugin.image.crop.free', null, 'Free');
  if (r === 'original') return t('plugin.image.crop.original', null, 'Original');
  if (r === '1:1') return t('plugin.image.crop.square', null, 'Square');
  return r;
}

function buildCropPanel() {
  const panel = el('div', 'image-tool-section');
  panel.dataset.tool = 'crop';
  panel.appendChild(eyebrow(t('plugin.image.mode.crop', null, 'Crop'), 'image-dock-eyebrow'));

  const row = el('div', 'image-tool-row');
  const ratio = select({
    label: t('plugin.image.crop.ratio', null, 'Aspect ratio'),
    options: CROP_RATIOS.map((r) => ({ value: r, label: cropRatioLabel(r) })),
    value: 'free',
    onChange: (v) => setCropRatio(v),
  });
  ratio.classList.add('image-crop-ratio');
  S.els.cropRatio = ratio;
  const straighten = dial({
    label: t('plugin.image.crop.straighten', null, 'Straighten'), min: -45, max: 45, step: 0.5,
    format: (v) => `${Math.round(v * 10) / 10}°`,
    onInput: (v) => setCropAngle(v),
    onChange: (v) => setCropAngle(v),
  });
  S.els.straighten = straighten;
  const rotL = toolButton('ui/rotate-left', t('plugin.image.menu.rotateLeft', null, 'Rotate left'), () => void rotateCurrent('left'));
  const rotR = toolButton('ui/rotate-right', t('plugin.image.menu.rotateRight', null, 'Rotate right'), () => void rotateCurrent('right'));
  const flipH = toolButton('ui/flip-h', t('plugin.image.menu.flipH', null, 'Flip horizontal'), () => void flipCurrent('horizontal'));
  const flipV = toolButton('ui/flip-v', t('plugin.image.menu.flipV', null, 'Flip vertical'), () => void flipCurrent('vertical'));
  const spacer = el('span', 'image-tool-spacer');
  const cancel = toolButton('ui/close', t('plugin.image.crop.cancel', null, 'Cancel'), () => setMode('adjust'), { className: 'image-crop-cancel' });
  const apply = uiIconButton({ icon: 'ui/check', label: t('plugin.image.crop.apply', null, 'Apply crop'), variant: 'primary', size: 'sm', onClick: () => void applyCrop(), className: 'image-crop-apply' });
  row.append(ratio, straighten, rotL, rotR, flipH, flipV, spacer, cancel, apply);
  panel.appendChild(row);

  panel.appendChild(eyebrow(t('plugin.image.crop.size', null, 'Size'), 'image-dock-eyebrow'));
  const sizeRow = el('div', 'image-tool-row');
  const num = (key, label, onInput) => input({ type: 'number', min: 1, max: 8192, step: 1, label: t(key, null, label), className: 'image-size-input', onInput });
  const w = num('plugin.image.resize.width', 'Width', (v) => resizeField('w', v));
  const h = num('plugin.image.resize.height', 'Height', (v) => resizeField('h', v));
  const pct = num('plugin.image.resize.percent', 'Percent', (v) => resizeField('p', v));
  pct.max = 800;
  const lock = toggleButton('ui/lock', t('plugin.image.resize.keepRatio', null, 'Keep proportions'), () => {}, 'image-size-lock');
  lock.setPressed(true);
  const resize = uiIconButton({ icon: 'ui/expand', label: t('plugin.image.resize.apply', null, 'Resize'), variant: 'ghost', size: 'sm', onClick: () => void applyResize(), className: 'image-size-apply' });
  const pctWrap = el('span', 'image-size-pct');
  pctWrap.append(pct, el('span', 'image-size-unit', '%'));
  sizeRow.append(w, el('span', 'image-size-unit', '×'), h, lock, pctWrap, resize);
  S.els.size = { w, h, pct, lock };
  panel.appendChild(sizeRow);
  return panel;
}

function buildTextPanel() {
  const panel = el('div', 'image-tool-section');
  panel.dataset.tool = 'text';
  panel.appendChild(eyebrow(t('plugin.image.mode.text', null, 'Text'), 'image-dock-eyebrow'));
  const content = textarea({ rows: 2, placeholder: t('plugin.image.text.placeholder', null, 'Text'), onInput: (v) => onTextTyped(v) });
  content.classList.add('image-text-input');
  content.setAttribute('aria-label', t('plugin.image.text.content', null, 'Text content'));
  S.els.textInput = content;
  panel.appendChild(content);

  const row = el('div', 'image-tool-row');
  const font = select({
    label: t('plugin.image.text.font', null, 'Font'),
    options: [],
    onChange: (v) => setTextStyle({ font: v }),
  });
  font.classList.add('image-text-font');
  S.els.textFont = font;
  const size = dial({
    label: t('plugin.image.text.size', null, 'Size'), min: 6, max: 400, step: 1,
    format: (v) => `${Math.round(v)}`,
    onChange: (v) => setTextStyle({ size: v }),
  });
  S.els.textSize = size;
  const align = segmented({
    label: t('plugin.image.text.align', null, 'Alignment'),
    options: [
      { value: 'left', icon: 'ui/align-left', label: t('plugin.image.text.alignLeft', null, 'Left') },
      { value: 'center', icon: 'ui/align-center', label: t('plugin.image.text.alignCenter', null, 'Centre') },
      { value: 'right', icon: 'ui/align-right', label: t('plugin.image.text.alignRight', null, 'Right') },
    ],
    value: 'left',
    onChange: (v) => setTextStyle({ align: v }),
  });
  align.classList.add('image-text-align');
  S.els.textAlign = align;
  const shadow = toggleButton('ui/layers', t('plugin.image.text.shadow', null, 'Shadow'), (on) => setTextStyle({ shadow: on }), 'image-text-shadow');
  shadow.setPressed(S.textStyle.shadow);
  const outline = toggleButton('ui/stroke', t('plugin.image.text.outline', null, 'Outline'), (on) => setTextStyle({ outline: on }), 'image-text-outline');
  S.els.textShadow = shadow;
  S.els.textOutline = outline;
  const add = toolButton('ui/plus', t('plugin.image.text.add', null, 'Add text'), () => void addText(null), { className: 'image-text-add' });
  const del = toolButton('ui/trash', t('plugin.image.text.delete', null, 'Delete text'), () => void deleteSelected(), { className: 'image-text-delete', danger: true });
  S.els.textDelete = del;
  row.append(font, size, align, shadow, outline, el('span', 'image-tool-spacer'), add, del);
  panel.appendChild(row);
  const colors = colorSwatches(S.textStyle.color, (v) => setTextStyle({ color: v }));
  colors.classList.add('image-text-colors');
  S.els.textColors = colors;
  panel.appendChild(colors);
  return panel;
}

function buildDrawPanel() {
  const panel = el('div', 'image-tool-section');
  panel.dataset.tool = 'draw';
  panel.appendChild(eyebrow(t('plugin.image.mode.draw', null, 'Draw'), 'image-dock-eyebrow'));
  const tools = segmented({
    label: t('plugin.image.draw.tool', null, 'Drawing tool'),
    options: DRAW_TOOLS.map(([value, icon, label]) => ({ value, icon, label: t(`plugin.image.draw.${value}`, null, label) })),
    value: S.draw.tool,
    onChange: (v) => { S.draw.tool = v; syncCursor(); },
  });
  tools.classList.add('image-draw-tools');
  S.els.drawTools = tools;
  panel.appendChild(tools);
  const row = el('div', 'image-tool-row');
  const size = dial({
    label: t('plugin.image.draw.size', null, 'Size'), min: 1, max: 120, step: 1,
    format: (v) => `${Math.round(v)}`,
    onChange: (v) => { S.draw.size = v; },
  });
  S.els.drawSize = size;
  const colors = colorSwatches(S.draw.color, (v) => { S.draw.color = v; });
  colors.classList.add('image-draw-colors');
  S.els.drawColors = colors;
  row.append(size, colors);
  panel.appendChild(row);
  return panel;
}

/* ── Phone: the dock as a bottom sheet ──────────────────────────── */

function isPhone() {
  return document.documentElement?.dataset?.phone === '1';
}

/**
 * The sheet that holds the dock body on a phone: a segmented switch (Looks /
 * Adjust) over the same DOM the inline dock shows on a desktop — the dials
 * keep their listeners, so they work wherever the body sits.
 */
function buildToolSheet() {
  const wrap = el('div', 'image-sheet');
  wrap.dataset.tab = 'adjust';
  const tabs = segmented({
    label: t('plugin.image.sheet.label', null, 'Looks and adjustments'),
    options: [
      { value: 'looks', label: t('plugin.image.dock.looks', null, 'Looks'), icon: 'ui/palette' },
      { value: 'adjust', label: t('plugin.image.dock.adjust', null, 'Adjust'), icon: 'ui/brightness' },
    ],
    value: 'adjust',
    onChange: (value) => { wrap.dataset.tab = value; },
  });
  tabs.classList.add('image-sheet-tabs');
  wrap.appendChild(tabs);
  S.els.sheetWrap = wrap;
  S.els.sheetTabs = tabs;
  S.sheet = sheet({ label: t('plugin.image.sheet.label', null, 'Looks and adjustments'), body: [wrap] });
}

/** Open the tools sheet on one of its sections (phone only). */
export function openToolSheet(tab = 'adjust') {
  if (!S.sheet || !S.phone) return;
  if (S.mode !== 'adjust') setMode('adjust');
  S.els.sheetTabs?.setValue?.(tab, { silent: true });
  if (S.els.sheetWrap) S.els.sheetWrap.dataset.tab = tab;
  S.sheet.open();
}

/**
 * Move the dock body between the inline dock and the sheet, and the tool
 * panel between the dock and the bottom of the window.
 */
export function syncPhoneLayout() {
  const phone = isPhone();
  const { dock, dockBody, sheetWrap, toolButtons, toolPanel } = S.els;
  if (!dock || !dockBody) return;
  if (phone === S.phone && dockBody.parentElement === (phone ? sheetWrap : dock)) return;
  S.phone = phone;
  if (phone) {
    sheetWrap?.appendChild(dockBody);
    // The sheet joins the document now (closed), so the looks and dials stay
    // in the page — and reachable — while it is not open.
    if (S.sheet?.el && !S.sheet.el.parentElement) document.body.appendChild(S.sheet.el);
    dock.hidden = true;
    if (toolPanel && S.tile) S.tile.appendChild(toolPanel);
  } else {
    S.sheet?.close();
    dock.appendChild(dockBody);
    if (toolPanel) dock.appendChild(toolPanel);
    dock.hidden = false;
  }
  for (const b of toolButtons || []) b.hidden = !phone;
  syncModeUi();
  if (S.fit) paintView();
}

/* ── Modes ──────────────────────────────────────────────────────── */

/** Show the controls of the current mode (and only those). */
function syncModeUi() {
  const { dockBody, toolPanel, cropPanel, textPanel, drawPanel, modes, modeButtons } = S.els;
  const tool = S.mode !== 'adjust';
  // On a desktop the dock shows either its body or the tool panel; on a
  // phone the body lives in the sheet and the panel at the window's bottom.
  if (dockBody) dockBody.hidden = !S.phone && tool;
  if (toolPanel) toolPanel.hidden = !tool;
  if (cropPanel) cropPanel.hidden = S.mode !== 'crop';
  if (textPanel) textPanel.hidden = S.mode !== 'text';
  if (drawPanel) drawPanel.hidden = S.mode !== 'draw';
  modes?.setValue?.(S.mode, { silent: true });
  for (const b of modeButtons || []) {
    const on = b.dataset.mode === S.mode;
    b.setAttribute('aria-pressed', String(on));
    b.classList.toggle('is-active', on);
    b.disabled = !S.doc;
  }
  syncCursor();
}

function syncCursor() {
  const view = S.els.view;
  if (!view) return;
  view.classList.toggle('is-tool', S.mode !== 'adjust');
  view.dataset.tool = S.mode === 'draw' ? S.draw.tool : S.mode;
}

/** Switch the canvas tool. Leaving Crop drops the frame without applying. */
export function setMode(mode) {
  if (!MODES.some(([m]) => m === mode)) return;
  if (mode !== 'adjust' && !S.doc) {
    toast(t('plugin.image.toast.openFirst', null, 'Open an image first'), { type: 'error' });
    S.els.modes?.setValue?.(S.mode, { silent: true });
    return;
  }
  const prev = S.mode;
  S.mode = mode;
  S.gesture = null;
  if (mode !== 'text') S.selected = null;
  if (mode === 'crop') startCrop();
  else S.crop = null;
  if (mode === 'text') { void ensureFonts(); syncTextPanel(); }
  if (mode === 'draw') ensureDrawDefaults();
  syncModeUi();
  if (prev === 'crop' || mode === 'crop') paintView();
  else paintOverlay();
}

let phoneObs = null;
let phoneListening = false;

function watchPhone() {
  if (phoneListening) return;
  phoneListening = true;
  PHONE_QUERY?.addEventListener?.('change', syncPhoneLayout);
  // The shell marks the document; follow the mark itself too.
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    phoneObs = new MutationObserver(syncPhoneLayout);
    phoneObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-phone'] });
  }
}

function unwatchPhone() {
  if (!phoneListening) return;
  phoneListening = false;
  PHONE_QUERY?.removeEventListener?.('change', syncPhoneLayout);
  phoneObs?.disconnect();
  phoneObs = null;
}

/* ── Looks (preview thumbnails of every effect) ─────────────────── */

/** Build one thumbnail button per look; the strip image paints in later. */
export function renderLooks() {
  const row = S.els.lookRow;
  if (!row) return;
  if (S.looksUrl) {
    URL.revokeObjectURL(S.looksUrl);
    S.looksUrl = '';
  }
  row.textContent = '';
  row.style.removeProperty('--look-url');
  S.looksRevealed = false;
  const looks = S.doc?.looks || [];
  if (!S.doc || !looks.length) return;
  looks.forEach((look, i) => {
    // A grey square preview tile (a slice of the strip) with the name below.
    const chip = el('button', 'image-look-chip');
    chip.type = 'button';
    chip.title = look.name;
    chip.setAttribute('aria-label', look.name);
    chip.style.setProperty('--i', String(i));
    chip.append(el('span', 'image-look-thumb'), el('span', 'image-look-name', look.name));
    if (look.key === S.doc.look) chip.classList.add('is-active');
    chip.addEventListener('click', () => {
      // Clicking the selected look clears it; otherwise swap the selection.
      if (S.doc.look === look.key) void applyOp({ op: 'look' });
      else void applyOp({ op: 'look', name: look.key });
    });
    row.appendChild(chip);
  });
  void loadLooksStrip();
}

/** Fetch the strip PNG (every look applied to the open image) and show it. */
async function loadLooksStrip() {
  const row = S.els.lookRow;
  if (!row || !S.doc) return;
  const count = (S.doc.looks || []).length;
  if (!count) return;
  try {
    const blob = await api.fetchLooks(S.doc.image_id);
    if (!blob || !blob.size) return;
    const url = URL.createObjectURL(blob);
    if (S.looksUrl) URL.revokeObjectURL(S.looksUrl);
    S.looksUrl = url;
    row.style.setProperty('--look-n', String(count));
    row.style.setProperty('--look-url', `url("${url}")`);
    // First strip for this document: the previews cascade in (later
    // refreshes after edits just repaint).
    if (!S.looksRevealed) {
      S.looksRevealed = true;
      void listReveal(row.children || []);
    }
  } catch (_) {
    /* previews are best-effort */
  }
}

let looksTimer = null;

/** Refresh the previews after edits (trailing debounce — one request per burst). */
function scheduleLooksRefresh() {
  window.clearTimeout(looksTimer);
  looksTimer = window.setTimeout(() => { void loadLooksStrip(); }, 450);
}

/** Reflect the selected look on the filmstrip chips. */
function setActiveLook(look) {
  if (S.doc) S.doc.look = look || null;
  const row = S.els.lookRow;
  if (!row) return;
  const keys = (S.doc?.looks || []).map((l) => l.key);
  const active = S.doc?.look || null;
  [...(row.children || [])].forEach((chip, i) => {
    chip.classList.toggle('is-active', keys[i] === active);
  });
  updateChrome();
}

/** Apply a server-echoed dial state to the document + dials (no request). */
function setSettings(settings) {
  if (!S.doc) return;
  S.doc.settings = settings || {};
  for (const dial of S.els.dials || []) dial.set(S.doc.settings[dial.key] || 0);
}

/** Re-read the document's live state (an AI edit may have baked it away). */
async function syncDocState() {
  if (!S.doc) return;
  try {
    const meta = await api.fetchImageMeta(S.doc.image_id);
    if (!meta) return;
    S.doc.looks = meta.looks || S.doc.looks;
    S.doc.objects = meta.objects || [];
    if (meta.history) setHistory(meta.history);
    if (S.selected && !S.doc.objects.some((o) => o.id === S.selected)) S.selected = null;
    setSettings(meta.adjust || {});
    setActiveLook(meta.look || null);
    if (S.mode === 'crop') startCrop();
    if (S.mode === 'text') syncTextPanel();
    paintOverlay();
    if ((meta.looks || []).length !== (S.els.lookRow?.children || []).length) renderLooks();
  } catch (_) { /* best effort */ }
}

/** A lone look op only swaps the selection — the strip tiles stay valid. */
const isPureLook = (ops) => ops.length === 1 && ops[0]?.op === 'look';

/* ── Adjustments ────────────────────────────────────────────────── */

function fmtValue(spec, v) {
  const n = spec.step < 1 ? String(Math.round(v * 100) / 100) : String(Math.round(v));
  return v > 0 ? `+${n}` : n;
}

/* Dials — persistent, non-destructive settings. Each value lives on the
   document (`images.adjust`) and the picture renders as look(settings(bytes)),
   so dials stay where you put them and fine-tuning a knob REPLACES its value
   instead of stacking deltas. Drag vertical, scroll, or use the arrow keys;
   double-click resets one dial. */
function buildDial(spec) {
  const control = dial({
    label: t(spec.labelKey, null, spec.label), min: spec.min, max: spec.max, step: spec.step,
    format: value => fmtValue(spec, value),
    onInput: value => queueSettings({ [spec.key]: value }, { commit: false }),
    onChange: value => queueSettings({ [spec.key]: value }, { commit: true }),
    onCancel: () => { control.setValue(S.doc?.settings?.[spec.key] || 0); void reloadComposite(); },
  });
  return { key: spec.key, el: control, set: control.setValue, destroy: control.destroy };
}

function buildAdjustBody() {
  const wrap = el('div', 'image-adjust');

  const grid = el('div', 'image-dial-row');
  S.els.dials = ADJUST_DIALS.map((spec) => {
    const dial = buildDial(spec);
    grid.appendChild(dial.el);
    return dial;
  });
  wrap.appendChild(grid);

  const actions = el('div', 'image-oneclicks');
  for (const [op, key, label, iconName] of ONE_CLICKS) {
    const b = button({ label: t(key, null, label), icon: iconName, variant: 'ghost', size: 'sm', onClick: () => void applyOp({ op }) });
    b.classList.add('image-oneclick');
    actions.appendChild(b);
  }
  const revert = button({ label: t('plugin.image.oneClick.revert', null, 'Revert'), icon: 'ui/undo', variant: 'quiet', size: 'sm', onClick: () => void resetCurrent() });
  revert.classList.add('image-oneclick', 'image-oneclick--revert');
  revert.title = t('plugin.image.oneClick.revertTitle', null, 'Restore the original image');
  actions.appendChild(revert);
  wrap.appendChild(actions);

  return wrap;
}

/* ── Rendering pipeline ─────────────────────────────────────────── */

let offscreen = null;

export function plotRaw(w, h, buf) {
  S.render = { w, h, data: new Uint8ClampedArray(buf) };
  if (!offscreen) offscreen = document.createElement('canvas');
  offscreen.width = w;
  offscreen.height = h;
  offscreen.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(buf), w, h), 0, 0);
  if (S.doc) {
    S.doc.width = w;
    S.doc.height = h;
  }
  paintView();
}

/**
 * Show a reduced render of the picture (a dial being dragged). Only the
 * pixels on screen change: the document keeps its size, so zoom and fit are
 * untouched, and the full-size render replaces this when the dial is released.
 */
function plotPreview(w, h, buf) {
  if (!S.render) return;
  if (!offscreen) offscreen = document.createElement('canvas');
  offscreen.width = w;
  offscreen.height = h;
  offscreen.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(buf), w, h), 0, 0);
  paintView();
}

/**
 * The longest side worth asking for while a dial is dragged: what the view
 * shows, in steps of 256 px so the server keeps reusing one reduced copy.
 * 0 (render it whole) when zoomed in past what a preview could show sharply.
 */
function previewSide() {
  const view = S.els.view;
  if (!view || !S.render) return 0;
  const shown = Math.max(view.width, view.height);
  if (shown > PREVIEW_MAX_SIDE) return 0;
  return Math.min(PREVIEW_MAX_SIDE, Math.max(512, Math.ceil(shown / 256) * 256));
}

const PREVIEW_MAX_SIDE = 2048;

export function paintView() {
  const { view, area, stage, overlay } = S.els;
  if (!view || !area) return;
  if (!S.doc || !S.render) {
    view.width = 10;
    view.height = 10;
    view.style.display = 'none';
    if (stage) stage.style.display = 'none';
    renderEmptyState();
    updateChrome();
    return;
  }
  view.style.display = '';
  if (stage) stage.style.display = '';
  area.querySelector('.image-empty')?.remove();
  const { w, h } = S.render;
  // First paint after the window is laid out: fit the document to the view.
  if (S.fit && area.clientWidth > 60 && area.clientHeight > 60) {
    const z = Math.min(
      (area.clientWidth - 40) / Math.max(1, w),
      (area.clientHeight - 40) / Math.max(1, h),
      4,
    );
    S.zoom = Math.max(0.05, z);
  }
  const zw = Math.max(1, Math.round(w * S.zoom));
  const zh = Math.max(1, Math.round(h * S.zoom));
  if (view.width !== zw || view.height !== zh) {
    view.width = zw;
    view.height = zh;
  }
  if (overlay && (overlay.width !== zw || overlay.height !== zh)) {
    overlay.width = zw;
    overlay.height = zh;
  }
  const ctx = view.getContext('2d');
  ctx.imageSmoothingEnabled = S.zoom < 1;
  ctx.clearRect(0, 0, zw, zh);
  if (offscreen && offscreen.width) {
    const angle = S.mode === 'crop' ? S.crop?.angle || 0 : 0;
    if (angle) {
      // Straighten preview: the picture turned about its centre on the same
      // canvas, the frame the crop box is measured in (as the engine does).
      ctx.imageSmoothingEnabled = true;
      ctx.save?.();
      ctx.translate?.(zw / 2, zh / 2);
      ctx.rotate?.((angle * Math.PI) / 180);
      ctx.drawImage(offscreen, -zw / 2, -zh / 2, zw, zh);
      ctx.restore?.();
    } else {
      ctx.drawImage(offscreen, 0, 0, zw, zh);
    }
  }
  if (S.enterPending) {
    S.enterPending = false;
    void cardEnter(view);
  }
  paintOverlay();
  updateChrome();
}

/** Screen pixels per picture pixel. */
function viewScale() {
  const view = S.els.view;
  if (!view || !S.render?.w) return 1;
  return view.width / S.render.w;
}

/** Redraw the tool feedback over the picture. */
function paintOverlay() {
  const overlay = S.els.overlay;
  if (!overlay?.getContext) return;
  const ctx = overlay.getContext('2d');
  if (!ctx) return;
  const accent = (typeof getComputedStyle === 'function' && S.tile
    ? getComputedStyle(S.tile).getPropertyValue('--accent').trim() : '') || '#4c8dff';
  drawOverlay(ctx, {
    mode: S.mode,
    crop: S.crop,
    gesture: S.gesture,
    selected: S.selected,
    objects: S.doc?.objects || [],
  }, viewScale(), [overlay.width, overlay.height], accent);
}

function renderEmptyState() {
  const { area } = S.els;
  if (!area) return;
  let empty = area.querySelector('.image-empty');
  if (!empty) {
    empty = el('div', 'image-empty');
    area.appendChild(empty);
  }
  empty.textContent = '';
  empty.appendChild(emptyState({
    icon: 'ui/image',
    title: t('plugin.image.empty.title', null, 'No image open'),
    body: t('plugin.image.empty.body', null, 'Open or drop a picture to start.'),
  }));
  const open = button({ label: t('plugin.image.empty.open', null, 'Open image'), icon: 'ui/folder-open', arrow: true, onClick: () => void pickFile() });
  open.classList.add('image-empty-open');
  empty.appendChild(open);
}

/** "4032×3024 · 63% · LOOK: NOIR" — the open document at a glance. */
function chromeMeta() {
  if (!S.doc) return [];
  const look = (S.doc.looks || []).find((l) => l.key === S.doc.look);
  return [
    S.doc.width && S.doc.height ? `${S.doc.width}×${S.doc.height}` : '',
    `${Math.round(S.zoom * 100)}%`,
    look ? t('plugin.image.status.look', { name: look.name }, `Look: ${look.name}`) : '',
  ];
}

export function updateChrome() {
  if (S.els.appTitle) S.els.appTitle.textContent = S.doc ? S.doc.title : t('plugin.image.title', null, 'Image');
  S.els.appMeta?.set(chromeMeta());
  if (S.els.zoomChip) {
    S.els.zoomChip.textContent = !S.doc ? ''
      : S.fit ? t('plugin.image.toolbar.actualSize', null, '1:1') : t('plugin.image.toolbar.fit', null, 'Fit');
  }
  for (const b of S.els.toolButtons || []) b.disabled = !S.doc;
  const [undo, redo] = S.els.historyButtons || [];
  if (undo) undo.disabled = !S.doc || !S.history.can_undo;
  if (redo) redo.disabled = !S.doc || !S.history.can_redo;
  for (const b of S.els.modeButtons || []) b.disabled = !S.doc;
}

/* ── Zoom & pan ─────────────────────────────────────────────────── */

export function setZoom(z, { focus = null } = {}) {
  const clamped = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
  const area = S.els.area;
  let cx = null;
  let cy = null;
  if (focus && S.doc) {
    const rect = S.els.view.getBoundingClientRect();
    cx = focus.clientX - rect.left;
    cy = focus.clientY - rect.top;
  }
  const relX = area && cx != null ? (area.scrollLeft + cx) / Math.max(1, S.zoom) : null;
  const relY = area && cy != null ? (area.scrollTop + cy) / Math.max(1, S.zoom) : null;
  S.zoom = clamped;
  S.fit = false;
  paintView();
  if (area && relX != null) {
    area.scrollLeft = relX * S.zoom - cx;
    area.scrollTop = relY * S.zoom - cy;
  }
}

export function zoomToFit() {
  if (!S.doc || !S.els.area) return;
  S.fit = true;
  paintView();
}

let keysWired = false;

function onKeyDown(e) {
  // A closed layer hears nothing: Photos' own keys are the grid's.
  if (!S.tile || S.tile.hidden) return;
  const target = e.target;
  const typing = target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]');
  const mod = e.ctrlKey || e.metaKey;
  // History and tool keys only act on this window (a click on the canvas
  // focuses it), never on another window's Ctrl+Z.
  const inTile = !target || typeof S.tile?.contains !== 'function' || S.tile.contains(target);
  if (!inTile) {
    if (mod && ['=', '+', '-', '0'].includes(e.key)) { /* zoom keys stay global, as before */ } else return;
  }
  if (mod && !typing) {
    const key = String(e.key || '').toLowerCase();
    if (key === 'z') {
      e.preventDefault();
      void historyStep(e.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (key === 'y') {
      e.preventDefault();
      void historyStep('redo');
      return;
    }
  }
  if (!mod && !typing) {
    if (e.key === 'Escape' && S.mode !== 'adjust') {
      if (S.mode === 'text' && S.selected) { selectObject(null); return; }
      e.preventDefault();
      setMode('adjust');
      return;
    }
    if (e.key === 'Enter' && S.mode === 'crop') {
      e.preventDefault();
      void applyCrop();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && S.mode === 'text' && S.selected) {
      e.preventDefault();
      void deleteSelected();
      return;
    }
  }
  if (!mod) return;
  if (e.key === '=' || e.key === '+') {
    e.preventDefault();
    setZoom(S.zoom * 1.15);
  } else if (e.key === '-') {
    e.preventDefault();
    setZoom(S.zoom / 1.15);
  } else if (e.key === '0') {
    e.preventDefault();
    zoomToFit();
  }
}

export function wireCanvas(view, area) {
  view.style.touchAction = 'none';
  S.pointers = new Map();
  const toggleFit = () => (S.fit ? setZoom(1) : zoomToFit());
  const endDrag = (pointerId) => {
    S.drag = null;
    view.classList.remove('is-panning');
    try { view.releasePointerCapture(pointerId); } catch (_) { /* released */ }
  };
  const pinchDistance = () => {
    const [a, b] = [...S.pointers.values()];
    return Math.hypot(b.x - a.x, b.y - a.y);
  };
  const pinchCentre = () => {
    const [a, b] = [...S.pointers.values()];
    return { clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 };
  };
  area.tabIndex = -1;
  view.addEventListener('pointerdown', (e) => {
    if (!S.doc || e.button === 2) return;
    area.focus?.({ preventScroll: true });
    view.setPointerCapture(e.pointerId);
    S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType, moved: false });
    if (S.pointers.size === 1 && S.mode !== 'adjust') {
      // One pointer in a tool mode is the tool, not a pan.
      toolDown(e);
      return;
    }
    if (S.pointers.size === 2) {
      // A second finger: the pan becomes a pinch around the fingers' midpoint.
      if (S.gesture) { S.gesture = null; paintOverlay(); }
      S.drag = null;
      view.classList.remove('is-panning');
      S.pinch = { dist: Math.max(1, pinchDistance()), zoom: S.zoom };
      return;
    }
    if (S.pointers.size > 2) return;
    S.drag = { sx: e.clientX, sy: e.clientY, sl: area.scrollLeft, st: area.scrollTop };
    view.classList.add('is-panning');
  });
  view.addEventListener('pointermove', (e) => {
    const p = S.pointers.get(e.pointerId);
    if (p) {
      if (Math.abs(e.clientX - p.x) > 8 || Math.abs(e.clientY - p.y) > 8) p.moved = true;
      p.x = e.clientX;
      p.y = e.clientY;
    }
    if (!S.doc) return;
    if (S.gesture && S.pointers.size <= 1) {
      toolMove(e);
      return;
    }
    if (S.pinch && S.pointers.size === 2) {
      // Two fingers: zoom by the distance ratio, clamped like the chip.
      const z = S.pinch.zoom * (pinchDistance() / S.pinch.dist);
      if (Math.abs(z - S.zoom) > 0.002) setZoom(z, { focus: pinchCentre() });
      return;
    }
    if (!S.drag) return;
    area.scrollLeft = S.drag.sl - (e.clientX - S.drag.sx);
    area.scrollTop = S.drag.st - (e.clientY - S.drag.sy);
  });
  const end = (e) => {
    const p = S.pointers.get(e.pointerId);
    S.pointers.delete(e.pointerId);
    if (S.gesture) {
      try { view.releasePointerCapture(e.pointerId); } catch (_) { /* released */ }
      if (e.type === 'pointerup') void toolUp(e);
      else { S.gesture = null; paintOverlay(); }
      return;
    }
    if (S.pinch) {
      // Lifting either finger ends the pinch; the other finger starts fresh.
      S.pinch = null;
      S.pointers.clear();
      endDrag(e.pointerId);
      return;
    }
    if (S.drag) endDrag(e.pointerId);
    // A touch double-tap toggles fit ↔ 1:1 (touch fires no dblclick).
    if (e.type === 'pointerup' && p && p.type === 'touch' && !p.moved && S.mode === 'adjust') {
      const now = Date.now();
      const last = S.lastTap;
      if (last && now - last.at < 350 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 30) {
        S.lastTap = null;
        S.touchToggledAt = now;
        toggleFit();
      } else {
        S.lastTap = { at: now, x: e.clientX, y: e.clientY };
      }
    }
  };
  view.addEventListener('pointerup', end);
  view.addEventListener('pointercancel', end);
  view.addEventListener('dblclick', (e) => {
    if (S.mode !== 'adjust') return;
    // A touch double-tap is handled on pointerup; some browsers fire both.
    if (e.sourceCapabilities?.firesTouchEvents || Date.now() - (S.touchToggledAt || 0) < 500) return;
    toggleFit();
  });
  view.addEventListener('wheel', (e) => {
    if (!S.doc) return;
    e.preventDefault();
    setZoom(S.zoom * (e.deltaY < 0 ? 1.12 : 1 / 1.12), { focus: e });
  }, { passive: false });

  if (!keysWired) {
    window.addEventListener('keydown', onKeyDown);
    keysWired = true;
  }
}

/* ── Apply pipeline ─────────────────────────────────────────────── */

/** Send a request body ({operations} or {settings}) and sync the live state. */
async function send(body, { commit }) {
  // A dial step that is not committed only has to look right on screen.
  const preview = !commit && body.settings ? previewSide() : 0;
  const res = await api.rawApply(S.doc.image_id, body, { commit, preview });
  if (res.preview) plotPreview(res.w, res.h, res.buf);
  else plotRaw(res.w, res.h, res.buf);
  setSettings(res.adjust);
  setActiveLook(res.look);
  if (res.history) setHistory(res.history);
  // The strip previews render over the settings base, so they follow every
  // commit except a pure look swap (which leaves the base untouched).
  if (commit && !(body.operations && isPureLook(body.operations))) scheduleLooksRefresh();
  // Operations may add, move or drop objects, or change the size: re-read
  // the objects (with their boxes) the tools hit-test.
  if (commit && body.operations) await syncObjects();
}

/** Reflect the history position on the Undo / Redo buttons. */
function setHistory(h) {
  S.history = { can_undo: !!h?.can_undo, can_redo: !!h?.can_redo, pos: h?.pos ?? 0, length: h?.length ?? 0 };
  updateChrome();
}

/** Re-read the objects and history of the open document. */
async function syncObjects() {
  if (!S.doc) return;
  try {
    const meta = await api.fetchImageMeta(S.doc.image_id);
    if (!meta || meta.image_id !== S.doc.image_id) return;
    S.doc.objects = meta.objects || [];
    if (meta.history) setHistory(meta.history);
    if (S.selected && !S.doc.objects.some((o) => o.id === S.selected)) S.selected = null;
    if (S.mode === 'text') syncTextPanel();
    paintOverlay();
  } catch (_) { /* best effort */ }
}

/* ── History ────────────────────────────────────────────────────── */

/** Undo or redo one step (the engine replays; the crop frame restarts). */
export async function historyStep(dir) {
  if (!S.doc) return;
  if (dir === 'undo' ? !S.history.can_undo : !S.history.can_redo) return;
  await applyOp({ op: dir === 'redo' ? 'redo' : 'undo' });
  if (S.mode === 'crop') { startCrop(); paintView(); }
}

/* ── Canvas tools ───────────────────────────────────────────────── */

/** Pointer position in picture pixels. */
/** Screen pixels per picture pixel, for grab distances under the pointer. */
function screenScale() {
  const rect = S.els.view?.getBoundingClientRect?.();
  if (!rect || !S.render?.w) return 1;
  return Math.max(1e-3, rect.width / S.render.w);
}

function toImage(e) {
  const rect = S.els.view.getBoundingClientRect();
  const w = S.render?.w || 1;
  const h = S.render?.h || 1;
  return [
    ((e.clientX - rect.left) / Math.max(1, rect.width)) * w,
    ((e.clientY - rect.top) / Math.max(1, rect.height)) * h,
  ];
}

function toolDown(e) {
  if (!S.doc || !S.render) return;
  const [x, y] = toImage(e);
  const s = screenScale();
  if (S.mode === 'crop' && S.crop) {
    const r = S.crop.rect;
    const handle = cropHandleAt({ x: r.x * s, y: r.y * s, w: r.w * s, h: r.h * s }, x * s, y * s, GRAB);
    if (handle) S.gesture = { kind: 'crop', handle, start: { ...r }, x0: x, y0: y };
  } else if (S.mode === 'text') {
    const hit = hitObject(S.doc.objects, x, y, GRAB / s, ['text']);
    if (hit) {
      selectObject(hit.id);
      S.gesture = { kind: 'move', id: hit.id, x0: x, y0: y, dx: 0, dy: 0 };
    } else {
      S.gesture = { kind: 'place', x0: x, y0: y, moved: false };
    }
  } else if (S.mode === 'draw') {
    ensureDrawDefaults();
    const tool = S.draw.tool;
    if (STROKE_TOOLS.includes(tool)) {
      S.gesture = { kind: 'stroke', tool, color: S.draw.color, size: S.draw.size, points: [[x, y]] };
    } else if (tool === 'eraser') {
      S.gesture = { kind: 'erase', ids: [] };
      eraseAt(x, y, s);
    } else {
      S.gesture = { kind: 'shape', shape: tool, color: S.draw.color, size: S.draw.size, x1: x, y1: y, x2: x, y2: y };
    }
  }
  paintOverlay();
}

function eraseAt(x, y, s) {
  const g = S.gesture;
  const hit = hitObject(S.doc.objects, x, y, GRAB / s, ['stroke', 'shape']);
  if (hit && !g.ids.includes(hit.id)) g.ids.push(hit.id);
}

function toolMove(e) {
  const g = S.gesture;
  if (!g) return;
  const [x, y] = toImage(e);
  const s = screenScale();
  if (g.kind === 'crop') {
    const { w, h } = S.render;
    const r = ratioValue(S.crop.ratio, w, h);
    // The frame never shrinks below about 24 screen pixels (or 1 picture pixel).
    const min = Math.min(w, h, Math.max(1, 24 / s));
    const next = dragCrop(g.start, g.handle, x - g.x0, y - g.y0, r, min);
    S.crop.rect = constrainCrop(S.crop.rect, next, S.crop.angle, w, h);
  } else if (g.kind === 'move') {
    g.dx = x - g.x0;
    g.dy = y - g.y0;
  } else if (g.kind === 'place') {
    if (Math.hypot(x - g.x0, y - g.y0) * s > 6) g.moved = true;
  } else if (g.kind === 'stroke') {
    const [lx, ly] = g.points[g.points.length - 1];
    if (Math.hypot(x - lx, y - ly) * s >= 1) g.points.push([x, y]);
  } else if (g.kind === 'shape') {
    g.x2 = x;
    g.y2 = y;
  } else if (g.kind === 'erase') {
    eraseAt(x, y, s);
  }
  paintOverlay();
}

const round2 = (v) => Math.round(v * 100) / 100;

async function toolUp() {
  const g = S.gesture;
  if (!g) return;
  const s = screenScale();
  try {
    if (g.kind === 'crop') {
      if (S.crop) S.crop.userRect = { ...S.crop.rect };
    } else if (g.kind === 'move') {
      if (Math.hypot(g.dx, g.dy) * s >= 1) await applyOp({ op: 'move', id: g.id, dx: round2(g.dx), dy: round2(g.dy) });
    } else if (g.kind === 'place') {
      S.gesture = null;
      if (!g.moved) {
        if (S.selected) selectObject(null);
        else await addText([g.x0, g.y0]);
      }
    } else if (g.kind === 'stroke') {
      const points = simplifyPoints(g.points, Math.max(0.5, 1.5 / s)).map(([x, y]) => [round2(x), round2(y)]);
      await applyOp({ op: 'draw', tool: g.tool, color: g.color, size: g.size, points });
    } else if (g.kind === 'shape') {
      if (Math.hypot(g.x2 - g.x1, g.y2 - g.y1) * s >= 4) {
        await applyOp({ op: g.shape, x1: round2(g.x1), y1: round2(g.y1), x2: round2(g.x2), y2: round2(g.y2), color: g.color, size: g.size });
      }
    } else if (g.kind === 'erase') {
      if (g.ids.length) await applyOp({ op: 'delete', ids: g.ids });
    }
  } finally {
    if (S.gesture === g) S.gesture = null;
    paintOverlay();
  }
}

/* ── Crop and size ──────────────────────────────────────────────── */

function startCrop() {
  if (!S.render) { S.crop = null; return; }
  const { w, h } = S.render;
  const ratio = S.els.cropRatio?.select?.value || S.crop?.ratio || 'free';
  const rect = ratioCrop(ratioValue(ratio, w, h), 0, w, h);
  S.crop = { rect, userRect: { ...rect }, angle: 0, ratio };
  S.els.straighten?.setValue?.(0);
  syncSizeFields();
}

function setCropRatio(ratio) {
  if (!S.crop || !S.render) return;
  const { w, h } = S.render;
  S.crop.ratio = ratio;
  S.crop.rect = ratioCrop(ratioValue(ratio, w, h), S.crop.angle, w, h);
  S.crop.userRect = { ...S.crop.rect };
  paintOverlay();
}

function setCropAngle(angle) {
  if (!S.crop || !S.render) return;
  const { w, h } = S.render;
  S.crop.angle = Number(angle) || 0;
  // The frame the user set, shrunk about its centre until it holds only
  // picture at this angle (and grown back when the angle returns).
  S.crop.rect = fitCrop(S.crop.userRect || S.crop.rect, S.crop.angle, w, h);
  paintView();
}

/** Apply the crop frame (and straighten angle) as one step. */
export async function applyCrop() {
  if (!S.crop || !S.doc) return;
  const op = cropOp(S.crop.rect, S.crop.angle);
  const whole = op.x === 0 && op.y === 0 && op.width === S.render.w && op.height === S.render.h && !op.angle;
  if (!whole) await applyOp(op);
  setMode('adjust');
  zoomToFit();
}

function syncSizeFields() {
  const f = S.els.size;
  if (!f || !S.doc) return;
  f.w.value = String(S.doc.width || '');
  f.h.value = String(S.doc.height || '');
  f.pct.value = '100';
}

function resizeField(which, raw) {
  const f = S.els.size;
  if (!f || !S.doc) return;
  const v = Number(raw);
  if (!(v > 0)) return;
  const { width: w, height: h } = S.doc;
  const keep = f.lock.getAttribute('aria-pressed') === 'true';
  if (which === 'p') {
    f.w.value = String(Math.max(1, Math.round((w * v) / 100)));
    f.h.value = String(Math.max(1, Math.round((h * v) / 100)));
  } else if (keep) {
    const k = which === 'w' ? v / w : v / h;
    if (which === 'w') f.h.value = String(Math.max(1, Math.round(h * k)));
    else f.w.value = String(Math.max(1, Math.round(w * k)));
    f.pct.value = String(Math.round(k * 1000) / 10);
  }
}

/** Resize to the size fields (Lanczos, in the engine). */
export async function applyResize() {
  const f = S.els.size;
  if (!f || !S.doc) return;
  const width = Math.round(Number(f.w.value));
  const height = Math.round(Number(f.h.value));
  if (!(width > 0 && height > 0)) return;
  if (width === S.doc.width && height === S.doc.height) return;
  await applyOp({ op: 'resize', width, height, keep_ratio: false });
  syncSizeFields();
  if (S.mode === 'crop') startCrop();
  zoomToFit();
}

/* ── Text ───────────────────────────────────────────────────────── */

async function ensureFonts() {
  if (S.fonts || !S.doc) return;
  try {
    const meta = await api.fetchImageMeta(S.doc.image_id, { fonts: true });
    const list = meta?.fonts?.fonts || [];
    S.fonts = list.map((f) => f.name);
    if (!S.textStyle.font) S.textStyle.font = meta?.fonts?.default || S.fonts[0] || '';
    S.els.textFont?.setOptions?.(S.fonts.map((n) => ({ value: n, label: n })));
    syncTextPanel();
  } catch (_) { S.fonts = null; }
}

function selectedObject() {
  return (S.doc?.objects || []).find((o) => o.id === S.selected) || null;
}

export function selectObject(id) {
  S.selected = id || null;
  syncTextPanel();
  paintOverlay();
}

/** Show the selected text box's style (or the style for the next one). */
function syncTextPanel() {
  const obj = selectedObject();
  const st = obj && obj.kind === 'text' ? obj : S.textStyle;
  if (!S.textStyle.size && S.doc) S.textStyle.size = defaultTextSize();
  const { textInput, textFont, textSize, textAlign, textShadow, textOutline, textColors, textDelete } = S.els;
  if (textInput && document.activeElement !== textInput) textInput.value = obj?.text || '';
  if (textFont?.select && st.font) {
    if (![...(textFont.select.options || [])].some((o) => o.value === st.font) && st.font) {
      textFont.setOptions?.([...(S.fonts || []), ...(S.fonts?.includes(st.font) ? [] : [st.font])].map((n) => ({ value: n, label: n })));
    }
    textFont.select.value = st.font;
  }
  textSize?.setValue?.(st.size || S.textStyle.size);
  textAlign?.setValue?.(st.align || 'left', { silent: true });
  textShadow?.setPressed?.(!!st.shadow);
  textOutline?.setPressed?.(!!st.outline);
  textColors?.setValue?.(String(st.color || '#ffffff').slice(0, 7), { silent: true });
  if (textDelete) textDelete.disabled = !obj;
}

function defaultTextSize() {
  const m = Math.min(S.doc?.width || 400, S.doc?.height || 400);
  return Math.max(12, Math.min(400, Math.round(m * 0.07)));
}

/** A style change: remembered for new boxes, applied to the selected one. */
function setTextStyle(patch) {
  Object.assign(S.textStyle, patch);
  const obj = selectedObject();
  if (obj) void applyOp({ op: 'update', id: obj.id, ...patch });
}

let typeTimer = null;

/** Typing edits the selected box (debounced; quick edits merge into one step). */
function onTextTyped(value) {
  window.clearTimeout(typeTimer);
  typeTimer = window.setTimeout(() => {
    if (!value.trim()) return;
    const obj = selectedObject();
    if (obj) void applyOp({ op: 'update', id: obj.id, text: value });
    else void addText(null, value);
  }, 400);
}

/** Add a text box at `at` (top-left, picture pixels) or centred. */
export async function addText(at, text = null) {
  if (!S.doc) return;
  if (!S.textStyle.size) S.textStyle.size = defaultTextSize();
  const op = {
    op: 'text',
    text: text || t('plugin.image.text.placeholder', null, 'Text'),
    size: S.textStyle.size,
    color: S.textStyle.color,
    align: S.textStyle.align,
    shadow: S.textStyle.shadow,
    outline: S.textStyle.outline,
  };
  if (S.textStyle.font) op.font = S.textStyle.font;
  if (at) { op.x = round2(at[0]); op.y = round2(at[1]); } else op.position = 'center';
  const before = new Set((S.doc.objects || []).map((o) => o.id));
  await applyOp(op);
  const added = (S.doc.objects || []).filter((o) => o.kind === 'text' && !before.has(o.id)).pop();
  if (added) {
    selectObject(added.id);
    if (!text) { S.els.textInput?.focus?.(); S.els.textInput?.select?.(); }
  }
}

/** Delete the selected text box. */
export async function deleteSelected() {
  const obj = selectedObject();
  if (!obj) return;
  S.selected = null;
  await applyOp({ op: 'delete', id: obj.id });
  syncTextPanel();
}

/* ── Draw ───────────────────────────────────────────────────────── */

function ensureDrawDefaults() {
  if (S.draw.size || !S.doc) return;
  const m = Math.min(S.doc.width || 400, S.doc.height || 400);
  S.draw.size = Math.max(3, Math.min(120, Math.round(m * 0.008)));
  S.els.drawSize?.setValue?.(S.draw.size);
}

/* ── Save a copy ────────────────────────────────────────────────── */

const EXPORT_FORMATS = [
  { value: 'png', label: 'PNG' },
  { value: 'jpeg', label: 'JPEG' },
  { value: 'webp', label: 'WebP' },
];

/** Export the visible picture (annotations flattened) and save it to the home. */
export async function exportCurrent(format = 'png', quality = 90) {
  if (!S.doc) return;
  try {
    const blob = await api.fetchExport(S.doc.image_id, format, quality);
    const ext = format === 'jpeg' ? 'jpg' : format;
    await saveOrDownload(blob, { name: `${S.doc.title || 'image'}.${ext}`, dir: 'Pictures', app: 'Image' });
  } catch (e) {
    toast(e.message || t('plugin.image.toast.saveFailed', null, 'Save failed'), { type: 'error' });
  }
}

let exportDialog = null;

/** The Save a Copy dialog: format, JPEG quality, save. */
export function openExportDialog() {
  if (!S.doc) return;
  exportDialog?.destroy?.();
  let format = 'png';
  let quality = 90;
  const qualityValue = el('span', 'image-export-quality-value', String(quality));
  const q = slider({ min: 10, max: 100, step: 1, value: quality, onInput: (v) => { quality = v; qualityValue.textContent = String(v); } });
  q.setAttribute('aria-label', t('plugin.image.export.quality', null, 'Quality'));
  const qRow = el('div', 'image-export-quality');
  qRow.append(q, qualityValue);
  const qField = field({ label: t('plugin.image.export.quality', null, 'Quality'), control: qRow });
  qField.hidden = true;
  const fmt = select({
    label: t('plugin.image.export.format', null, 'Format'),
    options: EXPORT_FORMATS,
    value: format,
    onChange: (v) => { format = v; qField.hidden = v !== 'jpeg'; },
  });
  const save = uiIconButton({
    icon: 'ui/save', label: t('plugin.image.export.save', null, 'Save'), variant: 'primary',
    onClick: () => { exportDialog?.close(); void exportCurrent(format, quality); },
  });
  const actions = el('div', 'image-export-actions');
  actions.appendChild(save);
  exportDialog = modal({
    title: t('plugin.image.export.title', null, 'Save a copy'),
    body: [field({ label: t('plugin.image.export.format', null, 'Format'), control: fmt }), qField, actions],
    removeOnClose: true,
  });
  exportDialog.open();
}

/** Queue a dial-settings update (`{brightness: 30}` — merged server-side). */
export function queueSettings(update, { commit = true } = {}) {
  if (!S.doc) {
    toast(t('plugin.image.toast.openFirst', null, 'Open an image first'), { type: 'error' });
    return;
  }
  S.pending = { body: { settings: update }, commit };
  if (!S.applying) void pump();
}

async function pump() {
  if (!S.doc || S.applying || !S.pending) return;
  S.applying = true;
  const { body, commit } = S.pending;
  S.pending = null;
  try {
    await send(body, { commit });
  } catch (e) {
    toast(e.message || t('plugin.image.toast.editFailed', null, 'Edit failed'), { type: 'error' });
  } finally {
    S.applying = false;
    if (S.pending) void pump();
  }
}

/** Run one operation (or a batch) to completion, awaiting the result. */
export async function applyOp(op, { commit = true } = {}) {
  if (!S.doc) {
    toast(t('plugin.image.toast.openFirst', null, 'Open an image first'), { type: 'error' });
    return;
  }
  const operations = Array.isArray(op) ? op : [op];
  try {
    await send({ operations }, { commit });
  } catch (e) {
    toast(e.message || t('plugin.image.toast.operationFailed', null, 'Operation failed'), { type: 'error' });
  }
}

/* ── Document lifecycle ─────────────────────────────────────────── */

export async function reloadComposite() {
  if (!S.doc) return;
  try {
    const { w, h, buf } = await api.fetchRender(S.doc.image_id);
    plotRaw(w, h, buf);
  } catch (e) {
    toast(e.message || t('plugin.image.toast.renderFailed', null, 'Could not render image'), { type: 'error' });
  }
}

export async function refreshImages() {
  try {
    const r = await api.listImages();
    S.docs = r?.images || [];
  } catch (_) { /* keep the last list */ }
}

export async function openImage(meta) {
  S.doc = {
    image_id: meta.image_id,
    title: meta.title,
    width: meta.width,
    height: meta.height,
    looks: meta.looks || [],
    look: meta.look || null,
    settings: meta.adjust || {},
    objects: meta.objects || [],
  };
  S.render = null;
  S.fit = true;
  S.enterPending = true;
  S.selected = null;
  S.gesture = null;
  S.crop = null;
  S.draw.size = 0;
  S.textStyle.size = 0;
  setHistory(meta.history || {});
  renderLooks();
  setSettings(S.doc.settings);
  await reloadComposite();
  if (!meta.history) void syncObjects();
  if (S.mode === 'crop') { startCrop(); paintView(); }
  syncModeUi();
  updateChrome();
}

/** Open by id, refreshing the metadata so the look list is present. */
async function openImageById(imageId) {
  try {
    const meta = await api.fetchImageMeta(imageId);
    if (meta && meta.image_id) {
      await openImage(meta);
      return true;
    }
  } catch (_) { /* fall back to the list entry */ }
  return false;
}

export async function openNewest() {
  await refreshImages();
  if (S.docs.length) {
    if (!(await openImageById(S.docs[0].image_id))) await openImage(S.docs[0]);
  } else {
    S.doc = null;
    S.render = null;
    if (S.mode !== 'adjust') setMode('adjust');
    setHistory({});
    renderLooks();
    paintView();
  }
}

export async function pickFile() {
  const [file] = await pickFiles({ accept: 'image/*' });
  if (file) void uploadFile(file);
}

export async function uploadFile(file) {
  try {
    const created = await api.createImage(file);
    await refreshImages();
    // The create response carries no look table; fetch the full metadata.
    if (!(await openImageById(created.image_id))) await openImage(created);
    toast(t('plugin.image.toast.opened', { title: created.title }, 'Opened {title}'), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.image.toast.uploadFailed', null, 'Upload failed'), { type: 'error' });
  }
}

/** Save a Copy…: pick a format in the dialog, then export to Pictures. */
export function downloadCurrent() {
  openExportDialog();
}

export async function deleteCurrent(imageId = S.doc?.image_id, title = S.doc?.title) {
  if (!imageId) return;
  const name = title || t('plugin.image.dialog.thisImage', null, 'this image');
  if (!await confirmDialog(t('plugin.image.dialog.deleteConfirm', { title: name }, 'Delete "{title}"?'))) return;
  try {
    await api.deleteImage(imageId);
    if (S.doc?.image_id === imageId) S.doc = null;
    await openNewest();
    toast(t('plugin.image.toast.deleted', null, 'Image deleted'), { type: 'info' });
  } catch (e) {
    toast(e.message || t('plugin.image.toast.deleteFailed', null, 'Could not delete image'), { type: 'error' });
  }
}

export async function resetCurrent() {
  if (!S.doc) return;
  await applyOp({ op: 'reset' });
  toast(t('plugin.image.toast.reverted', null, 'Reverted to the original image'), { type: 'info' });
}

export async function rotateCurrent(dir) {
  if (!S.doc) return;
  await applyOp({ op: 'rotate', angle: dir === 'left' ? -90 : 90 });
  if (S.mode === 'crop') startCrop();
  zoomToFit();
}

export async function flipCurrent(axis) {
  if (!S.doc) return;
  await applyOp({ op: axis === 'vertical' ? 'flip_v' : 'flip_h' });
  if (S.mode === 'crop') { startCrop(); paintView(); }
}

/** Bake every text box, stroke and shape into the pixels (one step). */
export async function flattenCurrent() {
  if (!S.doc || !(S.doc.objects || []).length) return;
  S.selected = null;
  await applyOp({ op: 'flatten' });
}

/* ── Mount / unmount ────────────────────────────────────────────── */

/** Build the layer. `onBack` closes it, `onShow` reveals it; Photos opens a
 *  picture afterwards (`openFromHome`, `openNewest`, `uploadFile`). */
export function mountEditor({ onBack = null, onShow = null } = {}) {
  S.onBack = onBack;
  S.onShow = onShow;
  const tile = buildWorkspace();
  wireDropTarget(S.els.area);
  if (typeof ResizeObserver !== 'undefined' && S.els.area) {
    S.resizeObs = new ResizeObserver(() => {
      if (S.fit) paintView();
    });
    S.resizeObs.observe(S.els.area);
  }
  watchPhone();
  return tile;
}

export function getEditorElement() {
  return S.tile;
}

export function unmountEditor() {
  for (const control of S.els.dials || []) control.destroy();
  for (const control of [S.els.straighten, S.els.textSize, S.els.drawSize]) control?.destroy?.();
  for (const control of [S.els.modes, S.els.textAlign, S.els.drawTools, S.els.textColors, S.els.drawColors]) control?.destroy?.();
  exportDialog?.destroy?.();
  exportDialog = null;
  window.clearTimeout(typeTimer);
  S.mode = 'adjust';
  S.crop = null;
  S.selected = null;
  S.gesture = null;
  S.fonts = null;
  S.els.sheetTabs?.destroy?.();
  S.sheet?.destroy();
  S.sheet = null;
  S.phone = false;
  unwatchPhone();
  window.removeEventListener('keydown', onKeyDown);
  keysWired = false;
  window.clearTimeout(looksTimer);
  S.resizeObs?.disconnect();
  S.resizeObs = null;
  S.tile?.remove();
  S.tile = null;
  S.onBack = null;
  S.onShow = null;
  S.els = {};
  S.docs = [];
  S.doc = null;
  S.render = null;
  S.drag = null;
  S.pinch = null;
  S.pointers = null;
  S.lastTap = null;
  if (S.looksUrl) URL.revokeObjectURL(S.looksUrl);
  S.looksUrl = '';
}

/* ── Menus ──────────────────────────────────────────────────────── */

export function openMainMenu(anchor) {
  const rect = anchor?.getBoundingClientRect?.() || { left: 8, bottom: 8 };
  const entries = buildMenu();
  if (entries.length) openContextMenu(entries, rect.left, rect.bottom + 3);
}

function buildMenu() {
  const hasDoc = !!S.doc;
  return [
    { type: 'heading', label: t('plugin.image.menu.file', null, 'File') },
    { type: 'item', label: t('plugin.image.menu.open', null, 'Open…'), icon: 'ui/upload', onClick: () => void pickFile() },
    { type: 'item', label: t('plugin.image.menu.saveCopy', null, 'Save a Copy…'), icon: 'ui/save', disabled: !hasDoc, onClick: () => openExportDialog() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.image.menu.delete', null, 'Delete image'), icon: 'ui/trash', danger: true, disabled: !hasDoc, onClick: () => void deleteCurrent() },
    { type: 'separator' },
    { type: 'heading', label: t('plugin.image.menu.edit', null, 'Edit') },
    { type: 'item', label: t('plugin.image.toolbar.undo', null, 'Undo'), icon: 'ui/undo', disabled: !hasDoc || !S.history.can_undo, onClick: () => void historyStep('undo') },
    { type: 'item', label: t('plugin.image.toolbar.redo', null, 'Redo'), icon: 'ui/redo', disabled: !hasDoc || !S.history.can_redo, onClick: () => void historyStep('redo') },
    { type: 'item', label: t('plugin.image.menu.flatten', null, 'Flatten annotations'), icon: 'ui/layers', disabled: !hasDoc || !(S.doc?.objects || []).length, onClick: () => void flattenCurrent() },
    { type: 'separator' },
    { type: 'heading', label: t('plugin.image.menu.image', null, 'Image') },
    { type: 'item', label: t('plugin.image.mode.crop', null, 'Crop'), icon: 'ui/crop', disabled: !hasDoc, onClick: () => setMode('crop') },
    { type: 'item', label: t('plugin.image.mode.text', null, 'Text'), icon: 'ui/type', disabled: !hasDoc, onClick: () => setMode('text') },
    { type: 'item', label: t('plugin.image.mode.draw', null, 'Draw'), icon: 'ui/brush', disabled: !hasDoc, onClick: () => setMode('draw') },
    { type: 'item', label: t('plugin.image.menu.rotateLeft', null, 'Rotate left'), icon: 'ui/rotate-left', disabled: !hasDoc, onClick: () => void rotateCurrent('left') },
    { type: 'item', label: t('plugin.image.menu.rotateRight', null, 'Rotate right'), icon: 'ui/rotate-right', disabled: !hasDoc, onClick: () => void rotateCurrent('right') },
    { type: 'item', label: t('plugin.image.menu.flipH', null, 'Flip horizontal'), icon: 'ui/flip-h', disabled: !hasDoc, onClick: () => void flipCurrent('horizontal') },
    { type: 'item', label: t('plugin.image.menu.flipV', null, 'Flip vertical'), icon: 'ui/flip-v', disabled: !hasDoc, onClick: () => void flipCurrent('vertical') },
    { type: 'separator' },
    { type: 'item', label: t('plugin.image.menu.revert', null, 'Revert to original'), icon: 'ui/refresh', disabled: !hasDoc, onClick: () => void resetCurrent() },
    { type: 'separator' },
    { type: 'heading', label: t('plugin.image.menu.view', null, 'View') },
    { type: 'item', label: t('plugin.image.menu.zoomIn', null, 'Zoom in'), icon: 'ui/zoom-in', onClick: () => setZoom(S.zoom * 1.15) },
    { type: 'item', label: t('plugin.image.menu.zoomOut', null, 'Zoom out'), icon: 'ui/zoom-out', onClick: () => setZoom(S.zoom / 1.15) },
    { type: 'item', label: t('plugin.image.menu.fit', null, 'Fit'), onClick: zoomToFit },
    { type: 'item', label: t('plugin.image.menu.actualSize', null, 'Actual size'), onClick: () => setZoom(1) },
  ];
}

/* ── Window integration ─────────────────────────────────────────── */

/** The assistant's `image_*` actions bring the editor up on the picture they
 *  touched. Wired once; inert while the layer is not mounted. */
export function wireEditorEvents() {
  if (S.wired) return;
  S.wired = true;
  window.addEventListener('agent:actions', onAgentActions);
}

/** Open a file of the home (Files' "open with", Photos' Edit, a generated
 *  picture) as a new editor document. */
export async function openFromHome(path, name) {
  return importFromFiles(path, name);
}

export async function importFromFiles(path, name) {
  try {
    if (!S.tile) return;
    const blob = await api.blobFromHome(path);
    if (!blob || blob.size === 0) throw new Error(t('plugin.image.error.emptyFile', null, 'That file is empty'));
    const type = blob.type || '';
    const ext = String(name || '').toLowerCase().split('.').pop();
    const knownImage = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext);
    if (type && !type.startsWith('image/') && !knownImage) {
      const label = name || t('plugin.image.error.unnamedFile', null, 'file');
      throw new Error(t('plugin.image.error.notAnImage', { name: label }, '“{name}” is not an image the editor can open'));
    }
    const file = new File([blob], name || 'image', { type: type || 'image/png' });
    await uploadFile(file);
  } catch (e) {
    toast(e.message || t('plugin.image.toast.openFailed', null, 'Could not open file'), { type: 'error' });
  }
}

function onAgentActions(e) {
  const actions = (e.detail || []).filter((a) => /^image_/.test(a?.action || ''));
  if (!actions.length || !S.tile) return;
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: PLUGIN_NAME } }));
  S.onShow?.();
  const touchedId = actions.map((a) => a.data?.image_id).find((id) => !!id);
  const deleted = actions.some((a) => a.action === 'image_delete' && a.result === 'ok');
  void (async () => {
    await refreshImages();
    if (deleted) {
      if (S.doc && !S.docs.some((i) => i.image_id === S.doc.image_id)) await openNewest();
    } else if (touchedId && S.doc?.image_id !== touchedId) {
      const found = S.docs.find((i) => i.image_id === touchedId);
      if (found && !(await openImageById(touchedId))) await openImage(found);
    } else if (S.doc) {
      await reloadComposite();
      await syncDocState();
      scheduleLooksRefresh();
    }
  })();
}

export function editorContextMenu() {
  const hasDoc = !!S.doc;
  return [
    { type: 'item', label: t('plugin.image.ctx.open', null, 'Open image…'), icon: 'ui/upload', onClick: () => void pickFile() },
    { type: 'item', label: t('plugin.image.menu.revert', null, 'Revert to original'), icon: 'ui/refresh', disabled: !hasDoc, onClick: () => void resetCurrent() },
    { type: 'separator' },
    { type: 'item', label: t('plugin.image.menu.delete', null, 'Delete image'), icon: 'ui/trash', danger: true, disabled: !hasDoc, onClick: () => void deleteCurrent() },
  ];
}

/* Drag an image file onto the canvas to open it. */
export function wireDropTarget(area) {
  if (!area) return;
  area.addEventListener('dragover', (e) => { e.preventDefault(); area.classList.add('is-drop'); });
  area.addEventListener('dragleave', () => area.classList.remove('is-drop'));
  area.addEventListener('drop', (e) => {
    e.preventDefault();
    area.classList.remove('is-drop');
    const file = [...(e.dataTransfer?.files || [])].find((f) => f.type.startsWith('image/'));
    if (file) void uploadFile(file);
  });
}
