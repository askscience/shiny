import {
  menuSurface, menuItem, confirmDialog, promptDialog, toolButton, menuButton, toolbar, input as uiInput,
  placePopover, toast, setTileGlow, glowFromDrawable, button, emptyState, listReveal,
  setIcon, iconButton, compactToolbar, segmented, swatches, checkbox, selectControl, controlButton,
  themeMode,
} from '../../ui/index.js';

/**
 * plugin.js: the Calc plugin's window (a spreadsheet of several sheets).
 *
 * Layout, top to bottom: the bar (spreadsheet menu, title, save state, save,
 * New, zoom), the formatting row (one compact row of icon tools that folds
 * into "More" when narrow), the formula bar, the grid, and the foot (the
 * sheet tabs and a mono status line).
 *
 * Data: a spreadsheet is a workbook (`{ sheets: [...], active }`, see the
 * plugin's `workbook.rs`): each sheet holds its cells (`A1` → stored text),
 * formats, column widths, row heights, frozen panes, charts and an
 * autofilter. The window keeps the whole workbook, autosaves it
 * (PUT /api/spreadsheets/:id) and asks the Rust engine for the values
 * (POST /api/spreadsheets/evaluate), so formulas across sheets
 * (`=Data!B2*2`) compute exactly as the AI tools and the exports see them.
 *
 * The grid is virtual: only the cells in view are in the DOM. A sticky
 * viewport sits over a sizer that gives the scroll range; the viewport holds
 * the headers and up to four panes (frozen corner, frozen rows, frozen
 * columns, the scrolling body), each a clipped box whose layer of absolutely
 * placed cells is translated by the scroll offset. Up to 10,000 rows by 200
 * columns.
 *
 * Editing: range selection (drag, Shift+click, Shift+arrows), Delete, undo
 * and redo for values, formats and sheet changes alike, copy / cut / paste
 * (formulas move their relative refs), F2 / Enter / double click to edit,
 * column and row sizes dragged on the headers.
 *
 * AI wiring: `calc_*` tool outcomes arrive via `agent:actions`; the window
 * reloads what the AI touched (a `calc_export` is fetched and saved).
 */

import { apiFetch } from '../../js/api.js';
import { t, tp, getLocale } from '../../js/i18n.js';
import { formatMenuDate, appendMenuFooter } from '../../js/officeMenu.js';
import { saveOrDownload, onOpenFromFiles, fileFromHome, pickFiles } from '../../js/files.js';
import {
  separators, toStored, toEditable, formatNumber, colName, shiftFormula,
  toTsv, parseTsv, ERROR_KEYS, parseRef, cellRef, parseRange, rangeText, quoteSheet, renameSheetRefs,
  buildAxis, indexAt, formattedText, parseDateInput, plainText, hiddenRows,
} from './sheet.js';
import { chartData, chartSvg, CHART_KINDS } from './chart.js';

export const CALC_PLUGIN = 'calc';

const MAX_ROWS = 10000;
const MAX_COLS = 200;
const DEFAULT_ROWS = 100;
const DEFAULT_COLS = 26;
const DEFAULT_COL_WIDTH = 110;
const MIN_COL_WIDTH = 40;
const MAX_COL_WIDTH = 600;
const MIN_ROW_HEIGHT = 16;
const MAX_ROW_HEIGHT = 400;
const HEAD_W = 48;
const HEAD_H = 28;
const UNDO_LIMIT = 200;
const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
const defaultRowH = () => (coarse() ? 36 : 28);

let tileEl = null;
let sheetMenuBtn = null;
let titleInput = null;
let statusEl = null;
let saveStateEl = null;
let bodyEl = null;
let emptyEl = null;
let formulaRefEl = null;
let formulaInputEl = null;
let formatRowEl = null;
let tabsEl = null;
let toolBtns = {};

/* Virtual grid DOM */
let wrapEl = null;       // the scroll container (focusable: the keyboard lands here)
let sizerEl = null;      // gives the scroll range
let viewEl = null;       // sticky viewport, the size of the visible area
let contentEl = null;    // zoomed content inside the viewport
let panes = null;        // { corner, top, left, main, colFrozen, colMain, rowFrozen, rowMain, cornerHead }
let editorInputEl = null;

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_STEP = 1.2;
let zoom = 1;
let pinchedAt = 0;

let docs = [];             // the spreadsheet list (menu)
let current = null;        // { id, title, updated_at, wb: { sheets, active } }
let values = [];           // per sheet: Map ref → { t, v }
let dirty = false;
let saveTimer = null;
let saveSeq = 0;
let evalTimer = null;
let evalSeq = 0;
let sel = { row: 1, col: 0 };
let anchor = { row: 1, col: 0 };
let editing = false;
let editMode = 'enter';
let undoStack = [];
let redoStack = [];
let clip = null;
let dragSelecting = false;
let selectedChart = null;  // chart id
let sortHeader = true;

/* Geometry of the active sheet (rebuilt when sizes or the filter change). */
let colX = new Float64Array(1);
let rowY = new Float64Array(1);
let hidden = new Set();

/* Popups (body-level; the tile clips overflow) */
let sheetMenuPopup = null;
let sheetMenuOpen = false;
let popup = null;
let popupAnchor = null;

/* ── Workbook model ─────────────────────────────────────────── */

function sheetFromJson(s = {}) {
  return {
    name: s.name || 'Sheet1',
    cells: new Map(Object.entries(s.cells || {})),
    formats: new Map(Object.entries(s.formats || {})),
    col_widths: { ...(s.col_widths || {}) },
    row_heights: { ...(s.row_heights || {}) },
    rows: Math.min(MAX_ROWS, Math.max(1, s.rows || DEFAULT_ROWS)),
    cols: Math.min(MAX_COLS, Math.max(1, s.cols || DEFAULT_COLS)),
    freeze: { rows: s.freeze?.rows || 0, cols: s.freeze?.cols || 0 },
    charts: Array.isArray(s.charts) ? s.charts.map((c) => ({ ...c })) : [],
    filter: s.filter ? { range: s.filter.range, columns: { ...(s.filter.columns || {}) } } : null,
  };
}

function sheetToJson(s) {
  const out = {
    name: s.name,
    cells: Object.fromEntries(s.cells),
    rows: s.rows,
    cols: s.cols,
    freeze: s.freeze,
  };
  if (s.formats.size) out.formats = Object.fromEntries(s.formats);
  if (Object.keys(s.col_widths).length) out.col_widths = s.col_widths;
  if (Object.keys(s.row_heights).length) out.row_heights = s.row_heights;
  if (s.charts.length) out.charts = s.charts;
  if (s.filter) out.filter = s.filter;
  return out;
}

function wbToJson(wb = current?.wb) {
  return { sheets: wb.sheets.map(sheetToJson), active: wb.active };
}

function wbFromJson(j) {
  const sheets = (j?.sheets?.length ? j.sheets : [{}]).map(sheetFromJson);
  return { sheets, active: Math.min(sheets.length - 1, Math.max(0, j?.active || 0)) };
}

const sheet = () => current?.wb.sheets[current.wb.active];
const si = () => current?.wb.active ?? 0;
const vals = () => values[si()] || new Map();

function nextSheetName(wb) {
  const base = t('plugin.calc.tabs.base', null, 'Sheet');
  for (let n = wb.sheets.length + 1; ; n++) {
    const name = `${base}${n}`;
    if (!wb.sheets.some((s) => s.name.toLowerCase() === name.toLowerCase())) return name;
  }
}

/** A tab name as the engine accepts it, unique in the workbook, or null. */
function cleanSheetName(name, wb, except = -1) {
  const n = String(name || '').replace(/[[\]*?/\\:']/g, '').trim().slice(0, 31);
  if (!n) return null;
  if (wb.sheets.some((s, i) => i !== except && s.name.toLowerCase() === n.toLowerCase())) return null;
  return n;
}

/** Formulas everywhere follow a renamed (or deleted, `to` null) tab. */
function renameInFormulas(wb, from, to) {
  for (const s of wb.sheets) {
    for (const [ref, raw] of s.cells) {
      if (!raw.startsWith('=') || !raw.includes('!')) continue;
      const next = renameSheetRefs(raw, from, to);
      if (next !== raw) s.cells.set(ref, next);
    }
  }
}

/* ── API ────────────────────────────────────────────────────── */

async function listDocs() {
  const res = await apiFetch('/api/spreadsheets');
  return res?.data || [];
}

async function fetchDoc(id) {
  const res = await apiFetch(`/api/spreadsheets/${encodeURIComponent(id)}`);
  return res?.data;
}

async function createDoc(title = t('plugin.calc.sheet.untitled', null, 'Untitled'), workbook = undefined) {
  const res = await apiFetch('/api/spreadsheets', {
    method: 'POST',
    body: JSON.stringify(workbook ? { title, workbook } : { title }),
  });
  return res?.data;
}

async function deleteDoc(id) {
  await apiFetch(`/api/spreadsheets/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ── Values ─────────────────────────────────────────────────── */

const seps = () => separators(getLocale());
const bools = () => [
  t('plugin.calc.value.true', null, 'TRUE'),
  t('plugin.calc.value.false', null, 'FALSE'),
];

function fmtAt(ref, s = sheet()) {
  return s?.formats.get(ref) || null;
}

/** What a cell shows, from its stored text, value and format. */
function displayValue(ref, s = sheet(), map = vals()) {
  const raw = s?.cells.get(ref);
  if (raw == null) return '';
  return formattedText(raw, map.get(ref), fmtAt(ref, s)?.num, getLocale(), seps(), bools());
}

function errorExplanation(code) {
  const key = ERROR_KEYS[code];
  if (!key) return '';
  const fallback = {
    div0: 'Division by zero',
    value: 'A value of the wrong kind: text where a number is needed',
    name: 'Unknown function or name',
    ref: 'The reference points outside the sheet, or to a deleted sheet',
    num: 'The number is out of range',
    na: 'No value available',
    circ: 'The formula refers to itself, directly or through other cells',
    parse: 'The formula cannot be read: check brackets and separators',
  }[key];
  return t(`plugin.calc.error.${key}`, null, fallback);
}

/** Ask the engine for every value of the workbook (debounced; only the
 *  latest answer is painted). */
function scheduleRecompute(delay = 120) {
  window.clearTimeout(evalTimer);
  evalTimer = window.setTimeout(() => void recompute(), delay);
}

async function recompute() {
  if (!current) return;
  const seq = ++evalSeq;
  const doc = current;
  try {
    const res = await apiFetch('/api/spreadsheets/evaluate', {
      method: 'POST',
      body: JSON.stringify({ workbook: wbToJson(doc.wb) }),
    });
    if (seq !== evalSeq || doc !== current) return;
    const list = res?.data?.values || [];
    values = doc.wb.sheets.map((_, i) => new Map(Object.entries(list[i] || {})));
    refreshGeometry();
    paintAll();
    updateGlow();
  } catch (e) {
    if (seq === evalSeq) toast(e.message || t('plugin.calc.toast.computeFailed', null, 'Could not compute the sheet'), { type: 'error' });
  }
}

/* ── Ambient glow ───────────────────────────────────────────── */

function updateGlow() {
  if (!current || !tileEl) { setTileGlow(tileEl, null); return; }
  const W = 64;
  const H = 32;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) { setTileGlow(tileEl, null); return; }
  const css = getComputedStyle(tileEl);
  const token = (name, fallback) => css.getPropertyValue(name).trim() || fallback;
  const base = token('--bg-elevated', token('--bg', 'black'));
  const low = token('--accent-2', token('--accent', 'gray'));
  const high = token('--accent', low);
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, W, H);
  const points = [];
  for (const [ref, val] of vals()) {
    if (val?.t !== 'n' || !Number.isFinite(val.v)) continue;
    const pos = parseRef(ref);
    if (pos) points.push({ row: pos.row, col: pos.col, v: val.v });
    if (points.length > 4000) break;
  }
  if (!points.length) { setTileGlow(tileEl, null); return; }
  let min = Infinity;
  let max = -Infinity;
  for (const p of points) { min = Math.min(min, p.v); max = Math.max(max, p.v); }
  const span = max - min || 1;
  for (const p of points) {
    ctx.globalAlpha = 1;
    ctx.fillStyle = low;
    ctx.fillRect(p.col % W, p.row % H, 2, 2);
    ctx.globalAlpha = (p.v - min) / span;
    ctx.fillStyle = high;
    ctx.fillRect(p.col % W, p.row % H, 2, 2);
  }
  ctx.globalAlpha = 1;
  setTileGlow(tileEl, glowFromDrawable(canvas));
}

/* ── Status / persistence ───────────────────────────────────── */

function setStatus(mode) {
  const now = new Date();
  let time;
  try { time = now.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' }); } catch { time = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  let short;
  if (mode === 'saving') short = t('plugin.calc.status.saving', null, 'Saving…');
  else if (mode === 'dirty') short = t('plugin.calc.status.unsaved', null, 'Unsaved');
  else short = t('plugin.calc.status.savedAt', { time }, 'Saved {time}');
  if (saveStateEl) {
    saveStateEl.textContent = short;
    saveStateEl.dataset.state = mode;
  }
  paintStatusLine();
}

/** The status line: sum, average and count of a range; an error's meaning;
 *  else how many cells are filled. */
function paintStatusLine() {
  if (!statusEl) return;
  const s = sheet();
  const r = selRange();
  statusEl.classList.remove('is-message');
  if (s && (r.r1 !== r.r2 || r.c1 !== r.c2)) {
    let sum = 0;
    let count = 0;
    const map = vals();
    // A whole column holds at most what is filled: walk the values.
    for (const [ref, v] of map) {
      if (v?.t !== 'n' || !Number.isFinite(v.v)) continue;
      const p = parseRef(ref);
      if (p && p.row >= r.r1 && p.row <= r.r2 && p.col >= r.c1 && p.col <= r.c2 && !hidden.has(p.row)) { sum += v.v; count++; }
    }
    const loc = getLocale();
    statusEl.textContent = count
      ? t('plugin.calc.status.range', {
        sum: formatNumber(sum, loc),
        average: formatNumber(Math.round((sum / count) * 1e4) / 1e4, loc),
        count: formatNumber(count, loc),
      }, 'Sum {sum} · Average {average} · Count {count}')
      : tp('plugin.calc.status.cells', s.cells.size);
    return;
  }
  const v = s ? vals().get(cellRef(sel.row, sel.col)) : null;
  if (v?.t === 'e') {
    statusEl.classList.add('is-message');
    statusEl.textContent = `${v.v}: ${errorExplanation(v.v)}`;
    return;
  }
  statusEl.textContent = tp('plugin.calc.status.cells', s?.cells.size || 0);
}

function syncEmpty() {
  const empty = !current;
  tileEl?.classList.toggle('is-empty', empty);
  bodyEl?.classList.toggle('hidden', empty);
  emptyEl?.classList.toggle('hidden', !empty);
  if (formatRowEl) formatRowEl.hidden = empty;
  if (titleInput) {
    titleInput.disabled = empty;
    if (empty) titleInput.value = '';
  }
  if (saveStateEl) saveStateEl.hidden = empty;
}

function markDirty() {
  dirty = true;
  setStatus('dirty');
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void persist(), 1200);
}

async function persist() {
  if (!current || !dirty) return;
  dirty = false;
  const doc = current;
  const seq = ++saveSeq;
  setStatus('saving');
  try {
    await apiFetch(`/api/spreadsheets/${encodeURIComponent(doc.id)}`, {
      method: 'PUT',
      body: JSON.stringify({ title: titleInput.value.trim(), workbook: wbToJson(doc.wb) }),
    });
    if (doc !== current) return;
    doc.title = titleInput.value.trim();
    doc.updated_at = new Date().toISOString();
    if (seq === saveSeq && !dirty) setStatus('saved');
  } catch (e) {
    if (doc !== current) return;
    dirty = true;
    setStatus('dirty');
    toast(e.message || t('plugin.calc.toast.saveFailed', null, 'Save failed'), { type: 'error' });
  }
}

/* ── Changes and undo ───────────────────────────────────────── */

const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));

/**
 * Apply one step: a list of operations, each knowing its before and after.
 *   { t: 'cell', s, ref, before, after }   a stored value
 *   { t: 'fmt',  s, ref, before, after }   a format (null: none)
 *   { t: 'meta', s, key, before, after }   a sheet property (widths, freeze, charts, …)
 *   { t: 'wb',   before, after }           the whole workbook (tabs)
 */
function applyOps(ops, dir) {
  const wb = current.wb;
  let structural = false;
  let geometry = false;
  for (const op of dir > 0 ? ops : [...ops].reverse()) {
    const v = dir > 0 ? op.after : op.before;
    if (op.t === 'wb') {
      current.wb = wbFromJson(v);
      structural = true;
      continue;
    }
    const s = wb.sheets[op.s];
    if (!s) continue;
    if (op.t === 'cell') {
      if (v) s.cells.set(op.ref, v); else s.cells.delete(op.ref);
      const p = parseRef(op.ref);
      if (p) { s.rows = Math.max(s.rows, p.row); s.cols = Math.max(s.cols, p.col + 1); }
    } else if (op.t === 'fmt') {
      if (v) s.formats.set(op.ref, clone(v)); else s.formats.delete(op.ref);
    } else if (op.t === 'meta') {
      s[op.key] = clone(v);
      geometry = true;
    }
  }
  return { structural, geometry };
}

/** Record and apply a step (`ops` not applied yet). */
function commit(ops, { record = true, recompute: re = true } = {}) {
  if (!current || !ops.length) return;
  const { structural, geometry } = applyOps(ops, 1);
  if (record) {
    undoStack.push(ops);
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack = [];
  }
  afterChange(ops, structural, geometry, re);
}

function afterChange(ops, structural, geometry, re = true) {
  markDirty();
  if (structural) {
    values = current.wb.sheets.map(() => new Map());
    renderTabs();
    rebuildView();
  } else {
    // A plain value repaints at once; formulas follow when the engine answers.
    const map = vals();
    for (const op of ops) if (op.t === 'cell' && op.s === si() && !String(op.after || '').startsWith('=')) map.delete(op.ref);
    if (geometry || ops.some((o) => o.t === 'cell' && o.s === si())) refreshGeometry();
    paintAll();
  }
  syncFormulaBar();
  syncToolState();
  if (re) scheduleRecompute();
}

function stepHistory(dir) {
  const from = dir < 0 ? undoStack : redoStack;
  const to = dir < 0 ? redoStack : undoStack;
  const ops = from.pop();
  if (!ops || !current) return;
  to.push(ops);
  const { structural, geometry } = applyOps(ops, dir);
  // Show the sheet the step touched.
  const touched = ops.find((o) => o.s != null)?.s;
  if (touched != null && touched !== si() && current.wb.sheets[touched]) {
    current.wb.active = touched;
    renderTabs();
    rebuildView();
  }
  afterChange(ops, structural, geometry);
  const cells = ops.filter((o) => o.ref && o.s === si()).map((o) => parseRef(o.ref)).filter(Boolean);
  if (cells.length) {
    anchor = { row: Math.min(...cells.map((p) => p.row)), col: Math.min(...cells.map((p) => p.col)) };
    selectCell(Math.max(...cells.map((p) => p.row)), Math.max(...cells.map((p) => p.col)), { extend: true, scroll: true });
  }
}

/** Change cells of the active sheet: `[{ ref, value }]`, stored form. */
function setCells(changes, { sheetIndex = si() } = {}) {
  const s = current?.wb.sheets[sheetIndex];
  if (!s) return;
  const ops = [];
  for (const { ref, value } of changes) {
    const before = s.cells.get(ref) ?? '';
    const after = String(value ?? '').trim() === '' ? '' : String(value);
    if (before !== after) ops.push({ t: 'cell', s: sheetIndex, ref, before, after });
  }
  commit(ops);
}

/** A struct change of the active sheet's property (widths, freeze, …). */
function setMeta(key, after) {
  const s = sheet();
  if (!s) return;
  const before = clone(s[key]);
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  commit([{ t: 'meta', s: si(), key, before, after: clone(after) }], { recompute: false });
}

/** A change to the tabs: `fn(wb)` mutates the workbook. */
function changeWorkbook(fn) {
  if (!current) return;
  const before = wbToJson();
  const draft = wbFromJson(before);
  if (fn(draft) === false) return;
  const after = wbToJson(draft);
  commit([{ t: 'wb', before, after }]);
}

/* ── Open / create / delete ─────────────────────────────────── */

async function openDoc(doc) {
  window.clearTimeout(saveTimer);
  if (current && dirty) await persist();
  dirty = false;
  saveSeq++;
  try {
    const full = doc.workbook ? doc : await fetchDoc(doc.id);
    // An older server answers one sheet's cells instead of a workbook.
    const wbJson = full.workbook || { sheets: [{ cells: full.cells, col_widths: full.col_widths, rows: full.rows, cols: full.cols }], active: 0 };
    current = { id: full.id, title: full.title, updated_at: full.updated_at, wb: wbFromJson(wbJson) };
    const list = Array.isArray(full.values) ? full.values : null;
    values = current.wb.sheets.map((_, i) => new Map(Object.entries(list?.[i] || {})));
    undoStack = [];
    redoStack = [];
    selectedChart = null;
    titleInput.value = full.title;
    sel = { row: 1, col: 0 };
    anchor = { ...sel };
    syncEmpty();
    renderTabs();
    rebuildView();
    setStatus('saved');
    updateGlow();
    if (!list) void recompute();
  } catch (e) {
    toast(e.message || t('plugin.calc.toast.openFailed', null, 'Could not open spreadsheet'), { type: 'error' });
  }
}

async function openNewest() {
  docs = await listDocs();
  if (docs.length) await openDoc(docs[0]);
  else { current = null; syncEmpty(); }
}

/** The spreadsheet the launcher's search handed to this window, if any. */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name !== CALC_PLUGIN || typeof pending.sheet_id !== 'string') return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? pending.sheet_id : null;
}

/** The widget's "new" hand-off (`{ new: token }`), taken once per token:
 *  the pending copy and the focus event carry the same one. */
let handledNew = null;
function takeNewHandOff(d = window.__pendingPluginFocus) {
  if (d?.name !== CALC_PLUGIN || !d.new || d.new === handledNew) return false;
  if (window.__pendingPluginFocus?.name === CALC_PLUGIN) window.__pendingPluginFocus = null;
  if (d.ts && Date.now() - d.ts >= 60000) return false;
  handledNew = d.new;
  return true;
}

/** Open one spreadsheet by id; the newest one when it is gone. */
async function openById(id) {
  docs = await listDocs();
  // The list holds the newest 200: an older one is fetched on its own.
  const found = docs.find((d) => d.id === id) || await fetchDoc(id).catch(() => null);
  if (found) await openDoc(found);
  else await openNewest();
}

async function newDoc() {
  try {
    const created = await createDoc();
    await refreshDocs();
    await openDoc(created);
  } catch (e) {
    toast(e.message || t('plugin.calc.toast.createFailed', null, 'Could not create spreadsheet'), { type: 'error' });
  }
}

async function removeCurrent() {
  if (!current) return;
  const target = current;
  if (!await confirmDialog(t('plugin.calc.dialog.delete', { title: current.title }, 'Delete "{title}"?'))) return;
  if (current !== target || !tileEl) return;
  try {
    dirty = false;
    window.clearTimeout(saveTimer);
    await deleteDoc(current.id);
    current = null;
    await openNewest();
    updateGlow();
  } catch (e) {
    toast(e.message || t('plugin.calc.toast.deleteFailed', null, 'Could not delete spreadsheet'), { type: 'error' });
  }
}

async function refreshDocs() {
  try { docs = await listDocs(); } catch (_) { /* keep the last list */ }
}

/* ── Spreadsheet menu ───────────────────────────────────────── */

function ensureSheetMenu() {
  if (sheetMenuPopup) return;
  sheetMenuPopup = menuSurface({ className: 'calc-sheet-menu', onEscape: closeSheetMenu });
  document.body.appendChild(sheetMenuPopup);
}

function closeSheetMenu() {
  if (!sheetMenuOpen) return;
  sheetMenuOpen = false;
  sheetMenuPopup?.classList.add('hidden');
  sheetMenuBtn?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', onSheetMenuOutside, true);
}

function onSheetMenuOutside(e) {
  if (sheetMenuPopup && !sheetMenuPopup.contains(e.target) && sheetMenuBtn && !sheetMenuBtn.contains(e.target)) closeSheetMenu();
}

function renderSheetMenuItems() {
  sheetMenuPopup.innerHTML = '';
  if (!docs.length) {
    const empty = document.createElement('div');
    empty.className = 'calc-sheet-menu-empty';
    empty.textContent = t('plugin.calc.menu.noSheets', null, 'No spreadsheets yet');
    sheetMenuPopup.appendChild(empty);
  } else {
    for (const doc of docs) {
      const item = menuItem({ className: 'calc-sheet-menu-item' });
      if (doc.id === current?.id) item.classList.add('is-active');
      const title = document.createElement('span');
      title.className = 'calc-sheet-menu-title';
      title.textContent = doc.title;
      const time = document.createElement('span');
      time.className = 'calc-sheet-menu-time';
      time.textContent = formatMenuDate(doc.updated_at);
      const check = document.createElement('span');
      check.className = 'calc-sheet-menu-check';
      item.append(title, time, check);
      void setIcon(check, 'ui/check', { size: 13 });
      item.addEventListener('click', () => {
        closeSheetMenu();
        if (doc.id !== current?.id) void openDoc(doc);
      });
      sheetMenuPopup.appendChild(item);
    }
  }
  const listItems = [...sheetMenuPopup.querySelectorAll('.calc-sheet-menu-item, .calc-sheet-menu-empty')];
  appendMenuFooter(sheetMenuPopup, {
    prefix: 'calc-sheet',
    close: closeSheetMenu,
    items: [
      { icon: 'ui/plus', label: t('plugin.calc.toolbar.newSheet', null, 'New spreadsheet'), onClick: () => void newDoc() },
      { icon: 'ui/upload', label: t('plugin.calc.toolbar.import', null, 'Import (.xlsx, .ods, .csv)'), onClick: pickImportFile },
      { icon: 'ui/download', label: t('plugin.calc.toolbar.exportXlsx', null, 'Save as .xlsx'), onClick: () => void exportDoc('xlsx') },
      { icon: 'ui/save', label: t('plugin.calc.toolbar.exportOds', null, 'Save as .ods'), onClick: () => void exportDoc('ods') },
      { icon: 'ui/trash', label: t('plugin.calc.toolbar.deleteSheet', null, 'Delete spreadsheet'), danger: true, onClick: () => void removeCurrent() },
    ],
  });
  return listItems;
}

function openSheetMenu() {
  ensureSheetMenu();
  const items = renderSheetMenuItems();
  sheetMenuPopup.classList.remove('hidden');
  void listReveal(items);
  placePopover(sheetMenuPopup, sheetMenuBtn);
  sheetMenuPopup.focusFirst();
  sheetMenuOpen = true;
  sheetMenuBtn.setAttribute('aria-expanded', 'true');
  document.addEventListener('pointerdown', onSheetMenuOutside, true);
}

function toggleSheetMenu() {
  if (sheetMenuOpen) closeSheetMenu();
  else void refreshDocs().then(openSheetMenu);
}

/* ── Import / export ────────────────────────────────────────── */

const ACCEPT = '.xlsx,.ods,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.oasis.opendocument.spreadsheet,text/csv';

async function pickImportFile() {
  const [file] = await pickFiles({ accept: ACCEPT });
  if (file) void importFile(file);
}

/** `.xlsx`, `.ods` and `.csv` are all read by the plugin (the same code the
 *  AI's calc_import uses). */
async function importFile(file) {
  const form = new FormData();
  form.append('file', file);
  try {
    const res = await apiFetch('/api/spreadsheets/import', { method: 'POST', body: form });
    toast(t('plugin.calc.toast.imported', { name: file.name }, 'Imported {name}'), { type: 'info' });
    await refreshDocs();
    const id = res?.data?.id;
    const found = id && docs.find((d) => d.id === id);
    if (found) await openDoc(found); else await openNewest();
  } catch (e) {
    toast(e.message || t('plugin.calc.toast.importFailed', null, 'Import failed: is this a valid .xlsx, .ods or CSV file?'), { type: 'error' });
  }
}

async function exportDoc(format = 'xlsx', doc = current) {
  if (!doc) return;
  try {
    if (doc === current && dirty) await persist();
    const blob = await apiFetch(`/api/spreadsheets/${encodeURIComponent(doc.id)}/export?format=${format}`, { responseType: 'blob' });
    await saveOrDownload(blob, { name: `${doc.title || 'spreadsheet'}.${format}`, dir: 'Documents', app: 'Calc' });
  } catch (e) {
    toast(e.message || t('plugin.calc.toast.saveFailed', null, 'Save failed'), { type: 'error' });
  }
}

/* ── Geometry ───────────────────────────────────────────────── */

const widthOf = (col, s = sheet()) => {
  const w = Number(s?.col_widths[col]);
  return Number.isFinite(w) && w > 0 ? w : DEFAULT_COL_WIDTH;
};
const heightOf = (row, s = sheet()) => {
  if (hidden.has(row)) return 0;
  const h = Number(s?.row_heights[row]);
  return Number.isFinite(h) && h > 0 ? h : defaultRowH();
};

/** Rebuild the axes (sizes, hidden rows) and the scroll range. */
function refreshGeometry() {
  const s = sheet();
  if (!s) return;
  hidden = s.filter ? hiddenRows(s.filter, (ref) => vals().get(ref), s.rows) : new Set();
  colX = buildAxis(s.cols, (c) => widthOf(c, s));
  rowY = buildAxis(s.rows, (i) => heightOf(i + 1, s));
  if (sizerEl) {
    sizerEl.style.width = `${(HEAD_W + colX[s.cols]) * zoom}px`;
    sizerEl.style.height = `${(HEAD_H + rowY[s.rows]) * zoom}px`;
  }
}

const frozenCols = () => Math.min(sheet()?.freeze.cols || 0, (sheet()?.cols || 1) - 1);
const frozenRows = () => Math.min(sheet()?.freeze.rows || 0, (sheet()?.rows || 1) - 1);

/** The scroll offset in content pixels. */
function scrollOffset() {
  return { sx: (wrapEl?.scrollLeft || 0) / zoom, sy: (wrapEl?.scrollTop || 0) / zoom };
}

/** Where a cell sits in the viewport's content coordinates. */
function cellBox(row, col) {
  const { sx, sy } = scrollOffset();
  const fc = frozenCols();
  const fr = frozenRows();
  const x = HEAD_W + colX[col] - (col >= fc ? sx : 0);
  const y = HEAD_H + rowY[row - 1] - (row - 1 >= fr ? sy : 0);
  return { x, y, w: colX[col + 1] - colX[col], h: rowY[row] - rowY[row - 1] };
}

/** The cell (or header) under a viewport point given in content pixels. */
function hitTest(x, y) {
  const s = sheet();
  const { sx, sy } = scrollOffset();
  const FW = colX[frozenCols()];
  const FH = rowY[frozenRows()];
  const gx = x - HEAD_W;
  const gy = y - HEAD_H;
  const col = gx < 0 ? -1 : indexAt(colX, gx < FW ? gx : gx + sx);
  const rowIdx = gy < 0 ? -1 : indexAt(rowY, gy < FH ? gy : gy + sy);
  return { col: Math.min(col, s.cols - 1), row: rowIdx < 0 ? 0 : rowIdx + 1, inColHead: gy < 0, inRowHead: gx < 0 };
}

/* ── Virtual grid ───────────────────────────────────────────── */

function makePane(cls) {
  const box = document.createElement('div');
  box.className = `calc-pane ${cls}`;
  const layer = document.createElement('div');
  layer.className = 'calc-layer';
  box.appendChild(layer);
  contentEl.appendChild(box);
  return { box, layer, cells: new Map(), sel: null, active: null, range: null };
}

function buildView() {
  contentEl.innerHTML = '';
  panes = {
    main: makePane('calc-pane--main'),
    top: makePane('calc-pane--top'),
    left: makePane('calc-pane--left'),
    corner: makePane('calc-pane--corner'),
    colMain: makePane('calc-pane--colhead'),
    colFrozen: makePane('calc-pane--colhead calc-pane--frozen'),
    rowMain: makePane('calc-pane--rowhead'),
    rowFrozen: makePane('calc-pane--rowhead calc-pane--frozen'),
    head: makePane('calc-pane--corner-head'),
  };
  for (const p of [panes.main, panes.top, panes.left, panes.corner]) {
    p.sel = document.createElement('div');
    p.sel.className = 'calc-selbox';
    p.active = document.createElement('div');
    p.active.className = 'calc-activebox';
    p.layer.append(p.sel, p.active);
  }
  panes.charts = document.createElement('div');
  panes.charts.className = 'calc-charts';
  panes.main.layer.appendChild(panes.charts);
  const corner = document.createElement('div');
  corner.className = 'calc-corner';
  corner.title = t('plugin.calc.grid.selectAll', null, 'Select all');
  panes.head.layer.appendChild(corner);
  editorInputEl = null;
}

/** New sheet or new workbook: start the view over. */
function rebuildView() {
  if (!contentEl || !current) return;
  closePopup();
  if (editing) hideEditor();
  buildView();
  refreshGeometry();
  const s = sheet();
  sel = { row: Math.min(sel.row, s.rows), col: Math.min(sel.col, s.cols - 1) };
  anchor = { ...sel };
  wrapEl.scrollLeft = 0;
  wrapEl.scrollTop = 0;
  layoutView(true);
  syncFormulaBar();
  syncToolState();
}

/** Size and place the panes for the current scroll and viewport size, then
 *  fill each with the cells in view. `full` repaints every cell. */
function layoutView(full = false) {
  if (!panes || !current) return;
  const s = sheet();
  const vw = wrapEl.clientWidth / zoom;
  const vh = wrapEl.clientHeight / zoom;
  viewEl.style.width = `${wrapEl.clientWidth}px`;
  viewEl.style.height = `${wrapEl.clientHeight}px`;
  contentEl.style.width = `${vw}px`;
  contentEl.style.height = `${vh}px`;
  const { sx, sy } = scrollOffset();
  const fc = frozenCols();
  const fr = frozenRows();
  const FW = colX[fc];
  const FH = rowY[fr];
  const restW = Math.max(0, vw - HEAD_W - FW);
  const restH = Math.max(0, vh - HEAD_H - FH);
  const place = (p, x, y, w, h, tx, ty) => {
    p.box.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
    p.box.hidden = w <= 0 || h <= 0;
    p.layer.style.transform = `translate(${-tx}px,${-ty}px)`;
  };
  place(panes.head, 0, 0, HEAD_W, HEAD_H, 0, 0);
  place(panes.colFrozen, HEAD_W, 0, FW, HEAD_H, 0, 0);
  place(panes.colMain, HEAD_W + FW, 0, restW, HEAD_H, FW + sx, 0);
  place(panes.rowFrozen, 0, HEAD_H, HEAD_W, FH, 0, 0);
  place(panes.rowMain, 0, HEAD_H + FH, HEAD_W, restH, 0, FH + sy);
  place(panes.corner, HEAD_W, HEAD_H, FW, FH, 0, 0);
  place(panes.top, HEAD_W + FW, HEAD_H, restW, FH, FW + sx, 0);
  place(panes.left, HEAD_W, HEAD_H + FH, FW, restH, 0, FH + sy);
  place(panes.main, HEAD_W + FW, HEAD_H + FH, restW, restH, FW + sx, FH + sy);

  // Visible ranges.
  const cMain = [Math.max(fc, indexAt(colX, FW + sx)), Math.min(s.cols - 1, indexAt(colX, FW + sx + restW))];
  const rMain = [Math.max(fr, indexAt(rowY, FH + sy)), Math.min(s.rows - 1, indexAt(rowY, FH + sy + restH))];
  const cFro = fc > 0 ? [0, fc - 1] : null;
  const rFro = fr > 0 ? [0, fr - 1] : null;
  fillPane(panes.main, rMain, cMain, full);
  fillPane(panes.top, rFro, cMain, full);
  fillPane(panes.left, rMain, cFro, full);
  fillPane(panes.corner, rFro, cFro, full);
  fillColHeads(panes.colMain, cMain);
  fillColHeads(panes.colFrozen, cFro);
  fillRowHeads(panes.rowMain, rMain);
  fillRowHeads(panes.rowFrozen, rFro);
  paintSelection();
  paintCharts(full);
  if (editing) placeEditor();
}

/** Keep exactly the cells of rows × cols in a pane (row indexes 0-based). */
function fillPane(p, rows, cols, full) {
  const want = new Set();
  if (rows && cols) {
    for (let ri = rows[0]; ri <= rows[1]; ri++) {
      if (hidden.has(ri + 1)) continue;
      for (let c = cols[0]; c <= cols[1]; c++) want.add(ri * 256 + c);
    }
  }
  for (const [key, el] of p.cells) {
    if (!want.has(key)) { el.remove(); p.cells.delete(key); }
  }
  const frag = document.createDocumentFragment();
  for (const key of want) {
    let el = p.cells.get(key);
    const row = Math.floor(key / 256) + 1;
    const col = key % 256;
    if (!el) {
      el = document.createElement('div');
      // `calc-cell--data` and `data-ref` are the hooks the core layout
      // checks (scripts/test-responsive-ui.mjs) find cells by.
      el.className = 'calc-c calc-cell--data';
      el.dataset.ref = cellRef(row, col);
      el.dataset.row = String(row);
      el.dataset.col = String(col);
      p.cells.set(key, el);
      paintCell(el, row, col);
      frag.appendChild(el);
    } else if (full) {
      paintCell(el, row, col);
    }
  }
  if (frag.childNodes.length) p.layer.insertBefore(frag, p.sel);
  p.range = rows && cols ? { rows, cols } : null;
}

function fillHeads(p, range, make) {
  const want = new Set();
  if (range) for (let i = range[0]; i <= range[1]; i++) want.add(i);
  for (const [i, el] of p.cells) if (!want.has(i)) { el.remove(); p.cells.delete(i); }
  for (const i of want) {
    let el = p.cells.get(i);
    if (!el) { el = make(i); p.cells.set(i, el); p.layer.appendChild(el); }
    else make(i, el);
  }
}

function fillColHeads(p, range) {
  const r = selRange();
  fillHeads(p, range, (c, el = document.createElement('div')) => {
    if (!el.dataset.col) {
      el.className = 'calc-h calc-h--col';
      el.dataset.col = String(c);
      el.textContent = colName(c);
      const handle = document.createElement('div');
      handle.className = 'calc-col-resize';
      handle.dataset.resizeCol = String(c);
      el.appendChild(handle);
    }
    el.style.cssText = `left:${colX[c]}px;width:${colX[c + 1] - colX[c]}px;height:${HEAD_H}px`;
    el.classList.toggle('is-active', c >= r.c1 && c <= r.c2);
    return el;
  });
}

function fillRowHeads(p, range) {
  const r = selRange();
  fillHeads(p, range, (ri, el = document.createElement('div')) => {
    const row = ri + 1;
    if (!el.dataset.row) {
      el.className = 'calc-h calc-h--row';
      el.dataset.row = String(row);
      el.textContent = String(row);
      const handle = document.createElement('div');
      handle.className = 'calc-row-resize';
      handle.dataset.resizeRow = String(row);
      el.appendChild(handle);
    }
    const h = rowY[ri + 1] - rowY[ri];
    el.style.cssText = `top:${rowY[ri]}px;height:${h}px;width:${HEAD_W}px${h ? '' : ';display:none'}`;
    el.classList.toggle('is-active', row >= r.r1 && row <= r.r2);
    return el;
  });
}

const BORDER_CSS = { thin: '1px solid', medium: '2px solid', thick: '3px solid', dashed: '1px dashed' };

/**
 * Paint one cell: text, format, and where its value sits (numbers right,
 * errors centred, text left, unless aligned). Text with empty cells to its
 * right runs on over them, as in a spreadsheet.
 */
function paintCell(el, row, col) {
  const s = sheet();
  const ref = cellRef(row, col);
  const raw = s.cells.get(ref);
  const val = vals().get(ref);
  const fmt = s.formats.get(ref);
  const text = raw != null ? displayValue(ref) : '';
  const formula = String(raw ?? '').startsWith('=');
  const kind = raw == null ? '' : val?.t === 'e' ? 'error'
    : val?.t === 'n' || val?.t === 'b' ? (fmt?.num?.kind === 'text' ? 'text' : 'number')
      : formula && !val ? 'number' : 'text';
  const w = colX[col + 1] - colX[col];
  const h = rowY[row] - rowY[row - 1];
  let css = `left:${colX[col]}px;top:${rowY[row - 1]}px;width:${w}px;height:${h}px;`;
  const align = fmt?.align || (kind === 'number' ? 'right' : kind === 'error' ? 'center' : 'left');
  css += `justify-content:${align === 'right' ? 'flex-end' : align === 'center' ? 'center' : 'flex-start'};`;
  if (fmt) {
    if (fmt.b) css += 'font-weight:700;';
    if (fmt.i) css += 'font-style:italic;';
    if (fmt.u || fmt.s) css += `text-decoration:${[fmt.u ? 'underline' : '', fmt.s ? 'line-through' : ''].join(' ').trim()};`;
    if (fmt.color) css += `color:${fmt.color};`;
    if (fmt.fill) css += `background:${fmt.fill};`;
    if (fmt.valign) css += `align-items:${fmt.valign === 'top' ? 'flex-start' : fmt.valign === 'middle' ? 'center' : 'flex-end'};`;
    const b = fmt.border;
    if (b) for (const side of ['top', 'right', 'bottom', 'left']) if (b[side]) css += `border-${side}:${BORDER_CSS[b[side]] || BORDER_CSS.thin} var(--text);`;
  }
  el.style.cssText = css;
  el.classList.toggle('is-error', kind === 'error');
  el.classList.toggle('is-formula', formula);
  el.classList.toggle('is-selected', row === sel.row && col === sel.col);
  el.classList.toggle('is-wrap', !!fmt?.wrap);
  el.title = kind === 'error' ? `${text}: ${errorExplanation(text)}` : '';
  let spill = 0;
  if (kind === 'text' && text && !fmt?.wrap && align === 'left') {
    for (let k = col + 1; k < s.cols && k <= col + 12; k++) {
      if (s.cells.has(cellRef(row, k))) break;
      spill += widthOf(k);
    }
  }
  el.classList.toggle('is-spill', spill > 0);
  el.textContent = '';
  if (text) {
    const span = document.createElement('span');
    span.className = 'calc-c-text';
    span.textContent = text;
    if (spill > 0) span.style.maxWidth = `${w + spill - 12}px`;
    el.appendChild(span);
  }
  // The autofilter's buttons sit in the header row of its range.
  const f = s.filter && parseRange(s.filter.range, s.rows);
  if (f && row === f.r1 && col >= f.c1 && col <= f.c2) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'calc-filter-btn';
    btn.classList.toggle('is-on', !!s.filter.columns[colName(col)]);
    btn.dataset.filterCol = String(col);
    btn.setAttribute('aria-label', t('plugin.calc.filter.open', { column: colName(col) }, 'Filter column {column}'));
    btn.title = btn.getAttribute('aria-label');
    void setIcon(btn, 'ui/filter', { size: 11 });
    el.appendChild(btn);
  }
}

/** Repaint every cell in view (values, formats), headers and charts. */
function paintAll() {
  if (!panes) return;
  layoutView(true);
  paintStatusLine();
}

function selRange() {
  return {
    r1: Math.min(sel.row, anchor.row),
    r2: Math.max(sel.row, anchor.row),
    c1: Math.min(sel.col, anchor.col),
    c2: Math.max(sel.col, anchor.col),
  };
}

/** Draw the selection boxes in each body pane, and the header highlight. */
function paintSelection() {
  if (!panes || !current) return;
  const r = selRange();
  const multi = r.r1 !== r.r2 || r.c1 !== r.c2;
  const box = (el, r1, r2, c1, c2) => {
    const x = colX[c1];
    const y = rowY[r1 - 1];
    el.style.cssText = `left:${x}px;top:${y}px;width:${colX[c2 + 1] - x}px;height:${rowY[r2] - y}px`;
  };
  for (const p of [panes.main, panes.top, panes.left, panes.corner]) {
    p.sel.hidden = !multi;
    if (multi) box(p.sel, r.r1, r.r2, r.c1, r.c2);
    box(p.active, sel.row, sel.row, sel.col, sel.col);
  }
  contentEl.querySelectorAll('.calc-c.is-selected').forEach((el) => el.classList.remove('is-selected'));
  contentEl.querySelectorAll(`.calc-c[data-ref="${cellRef(sel.row, sel.col)}"]`).forEach((el) => el.classList.add('is-selected'));
  for (const [c, el] of [...panes.colMain.cells, ...panes.colFrozen.cells]) el.classList.toggle('is-active', c >= r.c1 && c <= r.c2);
  for (const [ri, el] of [...panes.rowMain.cells, ...panes.rowFrozen.cells]) el.classList.toggle('is-active', ri + 1 >= r.r1 && ri + 1 <= r.r2);
}

/* ── Charts ─────────────────────────────────────────────────── */

function chartCell(ref) {
  const v = vals().get(ref);
  const raw = sheet()?.cells.get(ref);
  return {
    text: raw == null ? '' : displayValue(ref),
    num: v?.t === 'n' && Number.isFinite(v.v) ? v.v : null,
  };
}

let chartCache = new Map(); // id → { key, el }

function paintCharts(full) {
  if (!panes?.charts) return;
  const s = sheet();
  const seen = new Set();
  for (const c of s.charts) {
    seen.add(c.id);
    const p = parseRef(c.anchor) || { row: 2, col: 4 };
    const row = Math.min(p.row, s.rows);
    const col = Math.min(p.col, s.cols - 1);
    let entry = chartCache.get(c.id);
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'calc-chart';
      el.dataset.chart = c.id;
      el.tabIndex = -1;
      const body = document.createElement('div');
      body.className = 'calc-chart-body';
      const handle = document.createElement('div');
      handle.className = 'calc-chart-resize';
      handle.dataset.chartResize = c.id;
      el.append(body, handle);
      entry = { key: '', el, body };
      chartCache.set(c.id, entry);
      panes.charts.appendChild(entry.el);
    }
    if (!entry.el.isConnected) panes.charts.appendChild(entry.el);
    entry.el.style.cssText = `left:${colX[col]}px;top:${rowY[row - 1]}px;width:${c.width}px;height:${c.height}px`;
    entry.el.classList.toggle('is-selected', selectedChart === c.id);
    const key = JSON.stringify(c);
    if (full || entry.key !== key) {
      entry.key = key;
      const data = chartData(c, chartCell, { maxRow: s.rows });
      entry.body.innerHTML = chartSvg(c, data, {
        width: c.width,
        height: c.height,
        mode: themeMode() === 'light' ? 'light' : 'dark',
        format: (n) => formatNumber(n, getLocale()),
        emptyText: t('plugin.calc.chart.empty', null, 'No numbers in the range'),
      });
    }
  }
  for (const [id, entry] of chartCache) if (!seen.has(id)) { entry.el.remove(); chartCache.delete(id); }
}

function chartById(id) {
  return sheet()?.charts.find((c) => c.id === id) || null;
}

function updateChart(id, patch) {
  const s = sheet();
  const charts = clone(s.charts).map((c) => (c.id === id ? { ...c, ...patch } : c));
  setMeta('charts', charts);
}

function newChartId() {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** A chart from the selected range (or the table around the active cell). */
function addChart(kind = 'column') {
  const s = sheet();
  if (!s) return;
  let r = selRange();
  if (r.r1 === r.r2 && r.c1 === r.c2) r = tableAround(sel.row, sel.col);
  if (s.charts.length >= 24) return;
  const chart = {
    id: newChartId(),
    kind,
    range: rangeText(r),
    title: '',
    anchor: cellRef(Math.max(1, r.r1), Math.min(s.cols - 1, r.c2 + 2)),
    width: 480,
    height: 300,
    header: true,
    labels: r.c2 > r.c1,
  };
  setMeta('charts', [...clone(s.charts), chart]);
  selectedChart = chart.id;
  paintCharts(false);
  const el = chartCache.get(chart.id)?.el;
  if (el) {
    const box = cellBox(parseRef(chart.anchor).row, parseRef(chart.anchor).col);
    if (box.x > wrapEl.clientWidth / zoom || box.y > wrapEl.clientHeight / zoom) ensureVisible(parseRef(chart.anchor).row, parseRef(chart.anchor).col);
    openChartEditor(el, chart.id);
  }
}

/** The block of filled cells around a cell (for a chart or a sort). */
function tableAround(row, col) {
  const s = sheet();
  const filled = (r, c) => s.cells.has(cellRef(r, c));
  let r1 = row; let r2 = row; let c1 = col; let c2 = col;
  let grew = true;
  while (grew) {
    grew = false;
    const rowHas = (r) => { for (let c = c1; c <= c2; c++) if (filled(r, c)) return true; return false; };
    const colHas = (c) => { for (let r = r1; r <= r2; r++) if (filled(r, c)) return true; return false; };
    if (r1 > 1 && rowHas(r1 - 1)) { r1--; grew = true; }
    if (r2 < s.rows && rowHas(r2 + 1)) { r2++; grew = true; }
    if (c1 > 0 && colHas(c1 - 1)) { c1--; grew = true; }
    if (c2 < s.cols - 1 && colHas(c2 + 1)) { c2++; grew = true; }
    if (r2 - r1 > 5000) break;
  }
  return { r1, r2, c1, c2 };
}

function deleteChart(id) {
  setMeta('charts', clone(sheet().charts).filter((c) => c.id !== id));
  if (selectedChart === id) selectedChart = null;
}

/** Move (drag the body) or resize (drag the corner) a chart. */
function startChartDrag(e, id, resize) {
  const c = chartById(id);
  if (!c) return;
  e.preventDefault();
  e.stopPropagation();
  selectedChart = id;
  paintCharts(false);
  const el = chartCache.get(id)?.el;
  const start = { x: e.clientX, y: e.clientY, w: c.width, h: c.height };
  const p = parseRef(c.anchor) || { row: 2, col: 4 };
  const origin = { x: colX[p.col], y: rowY[p.row - 1] };
  let moved = false;
  let result = null;
  const move = (ev) => {
    const dx = (ev.clientX - start.x) / zoom;
    const dy = (ev.clientY - start.y) / zoom;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
    if (!moved) return;
    if (resize) {
      result = { width: Math.round(Math.max(160, Math.min(1600, start.w + dx))), height: Math.round(Math.max(120, Math.min(1200, start.h + dy))) };
      el.style.width = `${result.width}px`;
      el.style.height = `${result.height}px`;
    } else {
      const col = indexAt(colX, Math.max(0, origin.x + dx));
      const row = indexAt(rowY, Math.max(0, origin.y + dy)) + 1;
      result = { anchor: cellRef(row, col) };
      el.style.left = `${colX[col]}px`;
      el.style.top = `${rowY[row - 1]}px`;
    }
  };
  const up = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    if (moved && result) updateChart(id, result);
    else if (!moved) wrapEl.focus({ preventScroll: true });
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

function openChartEditor(anchorEl, id) {
  const c = chartById(id);
  if (!c) return;
  const pop = menuSurface({ className: 'calc-popup calc-chart-editor', onEscape: closePopup });
  pop.setAttribute('role', 'dialog');
  const kinds = segmented({
    label: t('plugin.calc.chart.type', null, 'Chart type'),
    options: CHART_KINDS.map((k) => ({ value: k, label: t(`plugin.calc.chart.kind.${k}`, null, { column: 'Column', bar: 'Bar', line: 'Line', area: 'Area', pie: 'Pie' }[k]) })),
    value: c.kind,
    onChange: (v) => updateChart(id, { kind: v }),
  });
  const title = uiInput({ value: c.title, placeholder: t('plugin.calc.chart.title', null, 'Title'), label: t('plugin.calc.chart.title', null, 'Title') });
  title.addEventListener('change', () => updateChart(id, { title: title.value.trim() }));
  const range = uiInput({ value: c.range, placeholder: 'A1:C8', label: t('plugin.calc.chart.range', null, 'Data range') });
  range.addEventListener('change', () => {
    if (parseRange(range.value)) updateChart(id, { range: range.value.trim().toUpperCase() });
    else range.value = chartById(id)?.range || '';
  });
  const header = checkbox({ label: t('plugin.calc.chart.header', null, 'First row names the series'), checked: c.header, onChange: (v) => updateChart(id, { header: v }) });
  const labels = checkbox({ label: t('plugin.calc.chart.labels', null, 'First column names the categories'), checked: c.labels, onChange: (v) => updateChart(id, { labels: v }) });
  const actions = document.createElement('div');
  actions.className = 'calc-popup-actions';
  actions.append(
    toolButton('ui/trash', t('plugin.calc.chart.delete', null, 'Delete chart'), () => { closePopup(); deleteChart(id); }, { danger: true }),
    toolButton('ui/check', t('plugin.calc.chart.done', null, 'Done'), closePopup),
  );
  pop.append(kinds, title, range, header, labels, actions);
  openPopup(pop, anchorEl);
  title.focus({ preventScroll: true });
}

/* ── Selection, editing ─────────────────────────────────────── */

function selectCell(row, col, { scroll = false, extend = false, focus = true } = {}) {
  const s = sheet();
  if (!s) return;
  sel = { row: Math.max(1, Math.min(s.rows, row)), col: Math.max(0, Math.min(s.cols - 1, col)) };
  if (!extend) anchor = { ...sel };
  if (selectedChart) { selectedChart = null; paintCharts(false); }
  if (scroll) ensureVisible(sel.row, sel.col);
  paintSelection();
  syncFormulaBar();
  syncToolState();
  paintStatusLine();
  if (focus && document.activeElement !== wrapEl && !editing) wrapEl?.focus({ preventScroll: true });
}

/** Scroll so a (non-frozen) cell is in view. */
function ensureVisible(row, col) {
  const vw = wrapEl.clientWidth / zoom;
  const vh = wrapEl.clientHeight / zoom;
  const { sx, sy } = scrollOffset();
  const fc = frozenCols();
  const fr = frozenRows();
  const FW = colX[fc];
  const FH = rowY[fr];
  let nx = sx;
  let ny = sy;
  if (col >= fc) {
    const left = colX[col] - FW;
    const right = colX[col + 1] - FW;
    const visW = vw - HEAD_W - FW;
    if (left < sx) nx = left;
    else if (right > sx + visW) nx = right - visW;
  }
  if (row - 1 >= fr) {
    const top = rowY[row - 1] - FH;
    const bottom = rowY[row] - FH;
    const visH = vh - HEAD_H - FH;
    if (top < sy) ny = top;
    else if (bottom > sy + visH) ny = bottom - visH;
  }
  if (nx !== sx) wrapEl.scrollLeft = nx * zoom;
  if (ny !== sy) wrapEl.scrollTop = ny * zoom;
  layoutView();
}

/** Step over hidden (filtered) rows. */
function nextRow(row, dir) {
  const s = sheet();
  let r = row + dir;
  while (r >= 1 && r <= s.rows && hidden.has(r)) r += dir;
  return r < 1 || r > s.rows ? row : r;
}

function ensureEditor() {
  if (editorInputEl && editorInputEl.isConnected) return;
  editorInputEl = uiInput();
  editorInputEl.classList.add('calc-cell-editor');
  editorInputEl.autocomplete = 'off';
  editorInputEl.addEventListener('keydown', (e) => {
    e.stopPropagation();
    const arrow = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
    if (e.key === 'Enter') { e.preventDefault(); commitEdit(e.shiftKey ? [-1, 0] : [1, 0]); }
    else if (e.key === 'Tab') { e.preventDefault(); commitEdit(e.shiftKey ? [0, -1] : [0, 1]); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
    else if (arrow && (editMode === 'enter' || arrow[0] !== 0) && !e.shiftKey) { e.preventDefault(); commitEdit(arrow); }
  });
  editorInputEl.addEventListener('blur', () => {
    if (!editing) return;
    const value = editorInputEl.value;
    const ref = cellRef(sel.row, sel.col);
    hideEditor();
    writeTyped(ref, value);
  });
  contentEl.appendChild(editorInputEl);
}

/** What a person typed, stored the way the cell's format reads it: a date
 *  in a date cell becomes its serial, a number in a percent cell a percent,
 *  anything in a text cell stays text. */
function storedFromTyped(ref, typed) {
  const num = fmtAt(ref)?.num;
  const text = String(typed ?? '');
  if (!text.trim() || text.trim().startsWith('=')) return toStored(text, seps());
  if (num?.kind === 'text') return text.startsWith("'") ? text : `'${text}`;
  if (num && ['date', 'time', 'datetime'].includes(num.kind)) {
    const serial = parseDateInput(text, getLocale());
    if (serial != null) return String(Math.round(serial * 1e8) / 1e8);
  }
  const stored = toStored(text, seps());
  if (num?.kind === 'percent' && /^-?\d+(\.\d+)?$/.test(stored)) return `${stored}%`;
  return stored;
}

/** The stored text as the person edits it (a date cell shows its date). */
function editableOf(ref) {
  const raw = sheet()?.cells.get(ref) ?? '';
  const num = fmtAt(ref)?.num;
  if (num && ['date', 'time', 'datetime'].includes(num.kind) && /^-?\d+(\.\d+)?$/.test(raw)) return displayValue(ref);
  if (num?.kind === 'text' && raw.startsWith("'")) return raw.slice(1);
  return toEditable(raw, seps());
}

function writeTyped(ref, typed) {
  const stored = storedFromTyped(ref, typed);
  if ((sheet()?.cells.get(ref) ?? '') !== stored && !(stored === '' && !sheet()?.cells.has(ref))) setCells([{ ref, value: stored }]);
}

function showEditor(prefill = null, mode = prefill != null ? 'enter' : 'edit') {
  if (!current) return;
  ensureVisible(sel.row, sel.col);
  ensureEditor();
  editing = true;
  editMode = mode;
  editorInputEl.value = prefill != null ? prefill : editableOf(cellRef(sel.row, sel.col));
  editorInputEl.style.display = 'block';
  placeEditor();
  editorInputEl.focus({ preventScroll: true });
  const end = editorInputEl.value.length;
  editorInputEl.setSelectionRange(end, end);
}

function placeEditor() {
  if (!editorInputEl || !editing) return;
  const b = cellBox(sel.row, sel.col);
  const fmt = fmtAt(cellRef(sel.row, sel.col));
  editorInputEl.style.left = `${b.x}px`;
  editorInputEl.style.top = `${b.y}px`;
  editorInputEl.style.width = `${Math.max(b.w, 60)}px`;
  editorInputEl.style.height = `${Math.max(b.h, 24)}px`;
  editorInputEl.style.fontWeight = fmt?.b ? '700' : '';
  editorInputEl.style.fontStyle = fmt?.i ? 'italic' : '';
}

function hideEditor() {
  editing = false;
  if (editorInputEl) editorInputEl.style.display = 'none';
}

function commitEdit(move = [1, 0]) {
  if (!editing || !current) return;
  const value = editorInputEl?.value ?? '';
  const ref = cellRef(sel.row, sel.col);
  hideEditor();
  writeTyped(ref, value);
  const row = move[0] ? nextRow(sel.row, move[0]) : sel.row;
  selectCell(row, sel.col + move[1], { scroll: true });
}

function cancelEdit() {
  hideEditor();
  wrapEl?.focus({ preventScroll: true });
}

/* ── Zoom ───────────────────────────────────────────────────── */

function setZoom(value, focal = null) {
  const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value * 100) / 100));
  if (!wrapEl || next === zoom) return;
  const box = wrapEl.getBoundingClientRect();
  const fx = focal ? focal.x - box.left : box.width / 2;
  const fy = focal ? focal.y - box.top : box.height / 2;
  const cx = (wrapEl.scrollLeft + fx) / zoom;
  const cy = (wrapEl.scrollTop + fy) / zoom;
  zoom = next;
  contentEl.style.setProperty('--calc-zoom', String(zoom));
  refreshGeometry();
  wrapEl.scrollLeft = cx * zoom - fx;
  wrapEl.scrollTop = cy * zoom - fy;
  layoutView();
}

function zoomBy(factor) { setZoom(zoom * factor); }

function wirePinch(wrap) {
  const pts = new Map();
  let startDist = 0;
  let startZoom = 1;
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const mid = () => { const [a, b] = [...pts.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  wrap.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { startDist = dist(); startZoom = zoom; pinchedAt = Date.now(); }
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2 && startDist > 0) setZoom(startZoom * (dist() / startDist), mid());
  });
  const end = (e) => { pts.delete(e.pointerId); if (pts.size < 2) startDist = 0; };
  wrap.addEventListener('pointerup', end);
  wrap.addEventListener('pointercancel', end);
  wrap.addEventListener('touchmove', (e) => { if (e.touches.length >= 2) e.preventDefault(); }, { passive: false });
  wrap.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), { x: e.clientX, y: e.clientY });
  }, { passive: false });
  wrap.addEventListener('gesturestart', (e) => { e.preventDefault(); startZoom = zoom; pinchedAt = Date.now(); });
  wrap.addEventListener('gesturechange', (e) => { e.preventDefault(); setZoom(startZoom * (e.scale || 1)); });
}

/* ── Pointer on the grid ────────────────────────────────────── */

function contentPoint(e) {
  const r = contentEl.getBoundingClientRect();
  return { x: (e.clientX - r.left) / zoom, y: (e.clientY - r.top) / zoom };
}

let touchStart = null;

function onGridPointerDown(e) {
  if (!current || editing && e.target === editorInputEl) return;
  const chartResize = e.target.closest?.('[data-chart-resize]');
  if (chartResize) { startChartDrag(e, chartResize.dataset.chartResize, true); return; }
  const chartEl = e.target.closest?.('.calc-chart');
  if (chartEl) {
    if (e.button > 0) { selectedChart = chartEl.dataset.chart; paintCharts(false); return; }
    startChartDrag(e, chartEl.dataset.chart, false);
    return;
  }
  const filterBtn = e.target.closest?.('[data-filter-col]');
  if (filterBtn) { e.preventDefault(); e.stopPropagation(); openFilterPopup(filterBtn, Number(filterBtn.dataset.filterCol)); return; }
  const rc = e.target.closest?.('[data-resize-col]');
  if (rc) { startResize(e, 'col', Number(rc.dataset.resizeCol)); return; }
  const rr = e.target.closest?.('[data-resize-row]');
  if (rr) { startResize(e, 'row', Number(rr.dataset.resizeRow)); return; }
  if (editing) commitEdit([0, 0]);
  const { x, y } = contentPoint(e);
  const hit = hitTest(x, y);
  const s = sheet();
  if (e.pointerType !== 'mouse') {
    // A finger pans: a tap (no travel) selects, on pointerup.
    touchStart = { x: e.clientX, y: e.clientY, hit, again: sel.row === hit.row && sel.col === hit.col && !hit.inColHead && !hit.inRowHead };
    return;
  }
  if (e.button > 0) {
    const r = selRange();
    if (hit.row >= r.r1 && hit.row <= r.r2 && hit.col >= r.c1 && hit.col <= r.c2) return;
  }
  e.preventDefault();
  wrapEl.focus({ preventScroll: true });
  if (hit.inColHead && hit.inRowHead) { anchor = { row: 1, col: 0 }; selectCell(s.rows, s.cols - 1, { extend: true }); return; }
  if (hit.inColHead) {
    if (e.shiftKey) { anchor = { row: 1, col: anchor.col }; selectCell(s.rows, hit.col, { extend: true }); } else { anchor = { row: 1, col: hit.col }; selectCell(s.rows, hit.col, { extend: true }); }
    dragHeads('col');
    return;
  }
  if (hit.inRowHead) {
    if (e.shiftKey) { anchor = { row: anchor.row, col: 0 }; } else { anchor = { row: hit.row, col: 0 }; }
    selectCell(hit.row, s.cols - 1, { extend: true });
    dragHeads('row');
    return;
  }
  selectCell(hit.row, hit.col, { extend: e.shiftKey });
  if (e.button === 0 && !e.shiftKey) {
    dragSelecting = true;
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup', onDragEnd);
  }
}

function onGridPointerUp(e) {
  if (!touchStart || e.pointerType === 'mouse') return;
  const st = touchStart;
  touchStart = null;
  if (Math.hypot(e.clientX - st.x, e.clientY - st.y) > 8 || Date.now() - pinchedAt < 600) return;
  const s = sheet();
  const { hit } = st;
  if (hit.inColHead && hit.inRowHead) { anchor = { row: 1, col: 0 }; selectCell(s.rows, s.cols - 1, { extend: true }); return; }
  if (hit.inColHead) { anchor = { row: 1, col: hit.col }; selectCell(s.rows, hit.col, { extend: true }); return; }
  if (hit.inRowHead) { anchor = { row: hit.row, col: 0 }; selectCell(hit.row, s.cols - 1, { extend: true }); return; }
  if (st.again) { showEditor(null, 'edit'); return; }
  selectCell(hit.row, hit.col);
}

function dragHeads(kind) {
  const move = (ev) => {
    const hit = hitTest(contentPoint(ev).x, contentPoint(ev).y);
    const s = sheet();
    if (kind === 'col') selectCell(s.rows, Math.max(0, hit.col), { extend: true, focus: false });
    else selectCell(Math.max(1, hit.row), s.cols - 1, { extend: true, focus: false });
  };
  const up = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

function onDragMove(e) {
  if (!dragSelecting) return;
  const { x, y } = contentPoint(e);
  const hit = hitTest(x, y);
  const row = Math.max(1, hit.row);
  const col = Math.max(0, hit.col);
  if (row !== sel.row || col !== sel.col) selectCell(row, col, { extend: true, focus: false });
  // Near the edge, scroll on.
  const r = wrapEl.getBoundingClientRect();
  if (e.clientY > r.bottom - 12) wrapEl.scrollTop += 24;
  else if (e.clientY < r.top + HEAD_H * zoom) wrapEl.scrollTop -= 24;
  if (e.clientX > r.right - 12) wrapEl.scrollLeft += 24;
  else if (e.clientX < r.left + HEAD_W * zoom) wrapEl.scrollLeft -= 24;
}

function onDragEnd() {
  if (!dragSelecting) return;
  dragSelecting = false;
  document.removeEventListener('pointermove', onDragMove);
  document.removeEventListener('pointerup', onDragEnd);
}

function onGridDblClick(e) {
  if (!current || e.target.closest?.('.calc-chart')) {
    const chartEl = e.target.closest?.('.calc-chart');
    if (chartEl) openChartEditor(chartEl, chartEl.dataset.chart);
    return;
  }
  if (e.target.closest?.('[data-resize-col]')) {
    const col = Number(e.target.closest('[data-resize-col]').dataset.resizeCol);
    const widths = { ...sheet().col_widths };
    delete widths[col];
    setMeta('col_widths', widths);
    return;
  }
  if (e.target.closest?.('[data-resize-row]')) {
    const row = Number(e.target.closest('[data-resize-row]').dataset.resizeRow);
    const heights = { ...sheet().row_heights };
    delete heights[row];
    setMeta('row_heights', heights);
    return;
  }
  const { x, y } = contentPoint(e);
  const hit = hitTest(x, y);
  if (hit.inColHead || hit.inRowHead) return;
  if (editing && sel.row === hit.row && sel.col === hit.col) return;
  selectCell(hit.row, hit.col);
  showEditor(null, 'edit');
}

/** Drag a header edge: a column's width or a row's height (a selected
 *  range of columns or rows resizes together). */
function startResize(e, kind, index) {
  e.preventDefault();
  e.stopPropagation();
  const s = sheet();
  const startPos = kind === 'col' ? e.clientX : e.clientY;
  const startSize = kind === 'col' ? widthOf(index) : heightOf(index);
  const r = selRange();
  const many = kind === 'col'
    ? (r.r1 === 1 && r.r2 === s.rows && index >= r.c1 && index <= r.c2 ? [r.c1, r.c2] : [index, index])
    : (r.c1 === 0 && r.c2 === s.cols - 1 && index >= r.r1 && index <= r.r2 ? [r.r1, r.r2] : [index, index]);
  const key = kind === 'col' ? 'col_widths' : 'row_heights';
  const before = clone(s[key]);
  const draft = { ...before };
  const move = (ev) => {
    const d = ((kind === 'col' ? ev.clientX : ev.clientY) - startPos) / zoom;
    const size = Math.round(kind === 'col'
      ? Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, startSize + d))
      : Math.min(MAX_ROW_HEIGHT, Math.max(MIN_ROW_HEIGHT, startSize + d)));
    for (let i = many[0]; i <= many[1]; i++) draft[i] = size;
    s[key] = draft;
    refreshGeometry();
    layoutView(true);
  };
  const up = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    s[key] = before;
    setMeta(key, draft);
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
}

/* ── Formula bar ────────────────────────────────────────────── */

function syncFormulaBar() {
  if (!formulaRefEl || !formulaInputEl || !current) return;
  const r = selRange();
  formulaRefEl.textContent = rangeText(r);
  if (document.activeElement !== formulaInputEl) formulaInputEl.value = editableOf(cellRef(sel.row, sel.col));
}

/* ── Clear, copy, cut, paste ────────────────────────────────── */

function forEachFilled(r, fn) {
  const s = sheet();
  const big = (r.r2 - r.r1 + 1) * (r.c2 - r.c1 + 1) > s.cells.size;
  if (big) {
    for (const ref of [...s.cells.keys()]) {
      const p = parseRef(ref);
      if (p && p.row >= r.r1 && p.row <= r.r2 && p.col >= r.c1 && p.col <= r.c2) fn(ref, p);
    }
    return;
  }
  for (let row = r.r1; row <= r.r2; row++) {
    for (let col = r.c1; col <= r.c2; col++) {
      const ref = cellRef(row, col);
      if (s.cells.has(ref)) fn(ref, { row, col });
    }
  }
}

function clearSelection() {
  if (!current) return;
  const changes = [];
  forEachFilled(selRange(), (ref) => changes.push({ ref, value: '' }));
  setCells(changes);
}

function gridHasFocus() {
  return !!(wrapEl && current && !editing && document.activeElement === wrapEl);
}

function copySelection() {
  const r = selRange();
  const s = sheet();
  const r2 = Math.min(r.r2, Math.max(r.r1, s.rows));
  const shown = [];
  const raw = [];
  const fmts = [];
  for (let row = r.r1; row <= r2 && row - r.r1 < 5000; row++) {
    if (hidden.has(row)) continue;
    const a = []; const b = []; const f = [];
    for (let col = r.c1; col <= r.c2; col++) {
      const ref = cellRef(row, col);
      a.push(displayValue(ref));
      b.push(s.cells.get(ref) ?? '');
      f.push(s.formats.get(ref) || null);
    }
    shown.push(a); raw.push(b); fmts.push(f);
  }
  const text = toTsv(shown);
  clip = { text, rows: raw, fmts, origin: { row: r.r1, col: r.c1 } };
  return text;
}

/** Paste at the selection: cells copied here keep formulas (refs moved) and
 *  formats; text from elsewhere reads as rows and columns. */
function pasteText(text) {
  const s = sheet();
  if (!s) return;
  const r = selRange();
  const ops = [];
  const internal = clip && clip.text === text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  let height;
  let width;
  if (internal) {
    const rows = clip.rows;
    const single = rows.length === 1 && rows[0].length === 1;
    height = single ? r.r2 - r.r1 + 1 : rows.length;
    width = single ? r.c2 - r.c1 + 1 : rows[0].length;
    for (let i = 0; i < height && i < MAX_ROWS; i++) {
      for (let j = 0; j < width; j++) {
        const row = r.r1 + i;
        const col = r.c1 + j;
        if (row > MAX_ROWS || col >= MAX_COLS) continue;
        const src = single ? rows[0][0] : rows[i][j];
        const from = single ? clip.origin : { row: clip.origin.row + i, col: clip.origin.col + j };
        const ref = cellRef(row, col);
        const after = shiftFormula(src, row - from.row, col - from.col);
        const before = s.cells.get(ref) ?? '';
        if (before !== after) ops.push({ t: 'cell', s: si(), ref, before, after });
        const fa = single ? clip.fmts[0][0] : clip.fmts[i][j];
        const fb = s.formats.get(ref) || null;
        if (JSON.stringify(fa) !== JSON.stringify(fb)) ops.push({ t: 'fmt', s: si(), ref, before: clone(fb), after: clone(fa) });
      }
    }
  } else {
    const rows = parseTsv(text);
    if (!rows.length) return;
    const sp = seps();
    height = rows.length;
    width = Math.max(...rows.map((l) => l.length));
    rows.forEach((line, i) => line.forEach((value, j) => {
      const row = r.r1 + i;
      const col = r.c1 + j;
      if (row > MAX_ROWS || col >= MAX_COLS) return;
      const ref = cellRef(row, col);
      const after = toStored(value, sp);
      const before = s.cells.get(ref) ?? '';
      if (before !== after) ops.push({ t: 'cell', s: si(), ref, before, after });
    }));
  }
  commit(ops);
  anchor = { row: r.r1, col: r.c1 };
  selectCell(Math.min(MAX_ROWS, r.r1 + height - 1), Math.min(MAX_COLS - 1, r.c1 + width - 1), { extend: true });
}

function onCopy(e) {
  if (!gridHasFocus()) return;
  e.preventDefault();
  e.clipboardData?.setData('text/plain', copySelection());
}

function onCut(e) {
  if (!gridHasFocus()) return;
  e.preventDefault();
  e.clipboardData?.setData('text/plain', copySelection());
  clearSelection();
}

function onPaste(e) {
  if (!gridHasFocus()) return;
  const text = e.clipboardData?.getData('text/plain');
  if (text == null) return;
  e.preventDefault();
  pasteText(text);
}

async function pasteFromMenu() {
  let text = null;
  try { text = await navigator.clipboard?.readText(); } catch { text = null; }
  if (text == null && clip) text = clip.text;
  if (text == null) {
    toast(t('plugin.calc.toast.pasteKeys', null, 'Use Ctrl+V to paste'), { type: 'info' });
    return;
  }
  wrapEl?.focus();
  pasteText(text);
}

/* ── Formatting ─────────────────────────────────────────────── */

/** Change the format of every cell of the selection: `fn(fmt)` returns the
 *  new format (or null). One step of undo. */
function formatSelection(fn) {
  const s = sheet();
  if (!s) return;
  const r = selRange();
  const r2 = Math.min(r.r2, s.rows);
  if ((r2 - r.r1 + 1) * (r.c2 - r.c1 + 1) > 200000) {
    toast(t('plugin.calc.toast.rangeTooLarge', null, 'That range is too large to format'), { type: 'error' });
    return;
  }
  const ops = [];
  for (let row = r.r1; row <= r2; row++) {
    for (let col = r.c1; col <= r.c2; col++) {
      const ref = cellRef(row, col);
      const before = s.formats.get(ref) || null;
      let after = fn(clone(before) || {}, row, col, r);
      if (after) {
        for (const k of Object.keys(after)) if (after[k] == null || after[k] === false) delete after[k];
        if (after.border && !Object.keys(after.border).length) delete after.border;
        if (!Object.keys(after).length) after = null;
      }
      if (JSON.stringify(before) !== JSON.stringify(after)) ops.push({ t: 'fmt', s: si(), ref, before, after });
    }
  }
  commit(ops, { recompute: false });
}

const activeFmt = () => fmtAt(cellRef(sel.row, sel.col)) || {};

function toggleFlag(key) {
  const on = !activeFmt()[key];
  formatSelection((f) => ({ ...f, [key]: on }));
}

function setFormatKey(key, value) {
  formatSelection((f) => ({ ...f, [key]: value || null }));
}

function applyBorders(mode, style = 'thin') {
  formatSelection((f, row, col, r) => {
    const b = { ...(f.border || {}) };
    const edge = { top: row === r.r1, bottom: row === Math.min(r.r2, sheet().rows), left: col === r.c1, right: col === r.c2 };
    const set = (side, on) => { if (on) b[side] = style; };
    switch (mode) {
      case 'none': return { ...f, border: null };
      case 'all': ['top', 'right', 'bottom', 'left'].forEach((side) => set(side, true)); break;
      case 'outer': ['top', 'right', 'bottom', 'left'].forEach((side) => set(side, edge[side])); break;
      case 'inner': set('right', !edge.right); set('bottom', !edge.bottom); break;
      default: set(mode, edge[mode]);
    }
    return { ...f, border: b };
  });
}

function setNumFormat(kind) {
  if (kind === 'general') { setFormatKey('num', null); return; }
  const base = { kind };
  if (kind === 'number') { base.decimals = 2; base.thousands = true; }
  if (kind === 'percent') base.decimals = 0;
  if (kind === 'currency') { base.decimals = 2; base.thousands = true; base.symbol = currencySymbol(); }
  formatSelection((f) => ({ ...f, num: base }));
}

function currencySymbol() {
  try {
    const loc = getLocale();
    if (/^en-GB/i.test(loc)) return '£';
    if (/^en(-US)?$/i.test(loc)) return '$';
  } catch { /* the euro */ }
  return '€';
}

function stepDecimals(dir) {
  formatSelection((f, row, col) => {
    const num = f.num ? { ...f.num } : null;
    const v = vals().get(cellRef(row, col));
    if (!num || !['number', 'percent', 'currency'].includes(num.kind)) {
      if (v?.t !== 'n') return f;
      const shown = String(v.v).split('.')[1]?.length || 0;
      return { ...f, num: { kind: 'number', decimals: Math.max(0, Math.min(10, shown + dir)) } };
    }
    num.decimals = Math.max(0, Math.min(10, (num.decimals ?? (num.kind === 'percent' ? 0 : 2)) + dir));
    return { ...f, num };
  });
}

function clearFormats() {
  formatSelection(() => null);
}

/** Pressed state of the toggles for the active cell. */
function syncToolState() {
  const f = activeFmt();
  const set = (name, on) => { const b = toolBtns[name]; if (b) { b.classList.toggle('is-active', !!on); b.setAttribute('aria-pressed', String(!!on)); } };
  set('bold', f.b);
  set('italic', f.i);
  set('underline', f.u);
  set('strike', f.s);
  set('wrap', f.wrap);
  set('left', f.align === 'left');
  set('center', f.align === 'center');
  set('right', f.align === 'right');
  set('filter', !!sheet()?.filter);
  set('freeze', !!(sheet()?.freeze.rows || sheet()?.freeze.cols));
}

/* ── Popups ─────────────────────────────────────────────────── */

function openPopup(pop, anchorEl) {
  closePopup();
  popup = pop;
  popupAnchor = anchorEl;
  document.body.appendChild(pop);
  pop.classList.remove('hidden');
  placePopover(pop, anchorEl);
  pop.focusFirst?.();
  anchorEl?.setAttribute?.('aria-expanded', 'true');
  document.addEventListener('pointerdown', onPopupOutside, true);
}

function closePopup() {
  if (!popup) return;
  popup.remove();
  popupAnchor?.setAttribute?.('aria-expanded', 'false');
  popup = null;
  popupAnchor = null;
  document.removeEventListener('pointerdown', onPopupOutside, true);
}

function onPopupOutside(e) {
  if (!popup || popup.contains(e.target) || popupAnchor?.contains?.(e.target)) return;
  if (e.target.closest?.('.ui-select-menu, .ui-modal')) return;
  closePopup();
}

/** A popup menu of `{ label, icon?, onClick, active?, danger?, separator? }`. */
function popupMenu(anchorEl, items) {
  const pop = menuSurface({ className: 'calc-popup calc-popup-menu', onEscape: closePopup });
  for (const it of items) {
    if (it.separator) {
      const sep = document.createElement('div');
      sep.className = 'calc-popup-sep';
      pop.appendChild(sep);
      continue;
    }
    const item = menuItem({ className: 'calc-popup-item', disabled: !!it.disabled });
    if (it.icon) {
      const ic = document.createElement('span');
      ic.className = 'calc-popup-icon';
      void setIcon(ic, it.icon, { size: 14 });
      item.appendChild(ic);
    }
    const label = document.createElement('span');
    label.textContent = it.label;
    item.appendChild(label);
    if (it.active) item.classList.add('is-active');
    if (it.danger) item.classList.add('is-danger');
    item.addEventListener('click', () => { closePopup(); it.onClick?.(); });
    pop.appendChild(item);
  }
  openPopup(pop, anchorEl);
}

const TEXT_COLORS = ['', '#1f2328', '#5b636e', '#1d5fbf', '#0f766e', '#2f7d32', '#b45309', '#b91c1c', '#8b1e3f', '#6d28d9'];
const FILL_COLORS = ['', '#fff3a3', '#d9f99d', '#bae6fd', '#fbcfe8', '#fed7aa', '#e5e7eb', '#c7d2fe', '#fecaca', '#99f6e4'];

function openColors(anchorEl, key) {
  const colors = key === 'fill' ? FILL_COLORS : TEXT_COLORS;
  const pop = menuSurface({ className: 'calc-popup calc-popup-swatches', onEscape: closePopup });
  const sw = swatches({
    label: key === 'fill' ? t('plugin.calc.format.fill', null, 'Fill colour') : t('plugin.calc.format.color', null, 'Text colour'),
    options: colors.map((c) => ({ value: c, color: c || undefined, label: c || t('plugin.calc.format.auto', null, 'Automatic') })),
    value: activeFmt()[key] || '',
    onChange: (v) => { closePopup(); setFormatKey(key, v); },
  });
  pop.appendChild(sw);
  openPopup(pop, anchorEl);
}

function openBorders(anchorEl) {
  const L = (k, f) => t(`plugin.calc.border.${k}`, null, f);
  popupMenu(anchorEl, [
    { label: L('all', 'All borders'), onClick: () => applyBorders('all') },
    { label: L('outer', 'Outside borders'), onClick: () => applyBorders('outer') },
    { label: L('inner', 'Inside borders'), onClick: () => applyBorders('inner') },
    { label: L('top', 'Top border'), onClick: () => applyBorders('top') },
    { label: L('bottom', 'Bottom border'), onClick: () => applyBorders('bottom') },
    { label: L('left', 'Left border'), onClick: () => applyBorders('left') },
    { label: L('right', 'Right border'), onClick: () => applyBorders('right') },
    { label: L('thick', 'Thick outside border'), onClick: () => applyBorders('outer', 'thick') },
    { separator: true },
    { label: L('none', 'No borders'), icon: 'ui/eraser', onClick: () => applyBorders('none') },
  ]);
}

function openNumFormats(anchorEl) {
  const kind = activeFmt().num?.kind || 'general';
  const L = (k, f) => t(`plugin.calc.numfmt.${k}`, null, f);
  const opt = (k, f) => ({ label: L(k, f), active: kind === k, onClick: () => setNumFormat(k) });
  popupMenu(anchorEl, [
    opt('general', 'Automatic'),
    opt('number', 'Number'),
    opt('percent', 'Percent'),
    opt('currency', 'Currency'),
    opt('date', 'Date'),
    opt('time', 'Time'),
    opt('datetime', 'Date and time'),
    opt('text', 'Text'),
    { separator: true },
    { label: L('moreDecimals', 'More decimals'), icon: 'ui/plus', onClick: () => stepDecimals(1) },
    { label: L('fewerDecimals', 'Fewer decimals'), icon: 'ui/minus', onClick: () => stepDecimals(-1) },
  ]);
}

function openFreeze(anchorEl) {
  const L = (k, f) => t(`plugin.calc.freeze.${k}`, null, f);
  const fz = sheet()?.freeze || { rows: 0, cols: 0 };
  popupMenu(anchorEl, [
    { label: L('topRow', 'Freeze top row'), active: fz.rows === 1 && !fz.cols, onClick: () => setMeta('freeze', { rows: 1, cols: 0 }) },
    { label: L('firstCol', 'Freeze first column'), active: !fz.rows && fz.cols === 1, onClick: () => setMeta('freeze', { rows: 0, cols: 1 }) },
    { label: L('both', 'Freeze top row and first column'), active: fz.rows === 1 && fz.cols === 1, onClick: () => setMeta('freeze', { rows: 1, cols: 1 }) },
    { label: L('toCell', 'Freeze above and left of the cell'), onClick: () => setMeta('freeze', { rows: sel.row - 1, cols: sel.col }) },
    { separator: true },
    { label: L('none', 'Unfreeze'), disabled: !fz.rows && !fz.cols, onClick: () => setMeta('freeze', { rows: 0, cols: 0 }) },
  ]);
}

function openChartMenu(anchorEl) {
  const L = (k, f) => t(`plugin.calc.chart.kind.${k}`, null, f);
  const names = { column: 'Column', bar: 'Bar', line: 'Line', area: 'Area', pie: 'Pie' };
  popupMenu(anchorEl, CHART_KINDS.map((k) => ({ label: L(k, names[k]), onClick: () => addChart(k) })));
}

/* ── Sort and filter ────────────────────────────────────────── */

/** The range a sort acts on: the selection, or the table around the cell. */
function sortRange() {
  const r = selRange();
  if (r.r1 !== r.r2 || r.c1 !== r.c2) return { ...r, r2: Math.min(r.r2, Math.max(r.r1, sheet().rows)) };
  return tableAround(sel.row, sel.col);
}

async function runSort(r, keys, header) {
  const s = sheet();
  if (!s || !keys.length) return;
  try {
    if (r.r2 - r.r1 > 20000) r.r2 = r.r1 + 20000;
    const res = await apiFetch('/api/spreadsheets/sort', {
      method: 'POST',
      body: JSON.stringify({ workbook: wbToJson(), sheet: si(), range: rangeText(r), keys, header }),
    });
    const cells = res?.data?.cells || {};
    const formats = res?.data?.formats || {};
    const ops = [];
    for (const [ref, after] of Object.entries(cells)) {
      const before = s.cells.get(ref) ?? '';
      if (before !== after) ops.push({ t: 'cell', s: si(), ref, before, after });
    }
    for (const [ref, after] of Object.entries(formats)) {
      const before = s.formats.get(ref) || null;
      if (JSON.stringify(before) !== JSON.stringify(after)) ops.push({ t: 'fmt', s: si(), ref, before, after });
    }
    commit(ops);
    anchor = { row: r.r1, col: r.c1 };
    selectCell(r.r2, r.c2, { extend: true });
  } catch (e) {
    toast(e.message || t('plugin.calc.toast.sortFailed', null, 'Could not sort'), { type: 'error' });
  }
}

function quickSort(desc) {
  const r = sortRange();
  void runSort(r, [{ col: sel.col, desc }], sortHeader && r.r2 > r.r1 && looksLikeHeader(r));
}

/** A first row of text over numbers below reads as a header. */
function looksLikeHeader(r) {
  const s = sheet();
  let textTop = 0;
  let numBelow = 0;
  for (let c = r.c1; c <= r.c2; c++) {
    const top = vals().get(cellRef(r.r1, c));
    const below = vals().get(cellRef(r.r1 + 1, c));
    if (top?.t === 's') textTop++;
    if (below?.t === 'n') numBelow++;
  }
  return textTop > 0 && (numBelow > 0 || s.formats.get(cellRef(r.r1, r.c1))?.b);
}

function openSortPopup(anchorEl) {
  const r = sortRange();
  const pop = menuSurface({ className: 'calc-popup calc-sort-popup', onEscape: closePopup });
  pop.setAttribute('role', 'dialog');
  const title = document.createElement('div');
  title.className = 'calc-popup-title';
  title.textContent = t('plugin.calc.sort.title', { range: rangeText(r) }, 'Sort {range}');
  let header = looksLikeHeader(r);
  const keys = [{ col: sel.col >= r.c1 && sel.col <= r.c2 ? sel.col : r.c1, desc: false }];
  const list = document.createElement('div');
  list.className = 'calc-sort-keys';
  const colLabel = (c) => {
    const name = header ? String(displayValue(cellRef(r.r1, c)) || '').slice(0, 24) : '';
    return name ? `${colName(c)} · ${name}` : t('plugin.calc.sort.column', { column: colName(c) }, 'Column {column}');
  };
  const renderKeys = () => {
    list.innerHTML = '';
    keys.forEach((k, i) => {
      const row = document.createElement('div');
      row.className = 'calc-sort-key';
      const options = [];
      for (let c = r.c1; c <= r.c2 && c - r.c1 < 200; c++) options.push({ value: String(c), label: colLabel(c) });
      const pick = selectControl({ options, value: String(k.col), label: t('plugin.calc.sort.by', null, 'Sort by'), onChange: (v) => { k.col = Number(v); } });
      const dir = segmented({
        label: t('plugin.calc.sort.order', null, 'Order'),
        options: [
          { value: 'asc', icon: 'ui/arrow-up', label: t('plugin.calc.sort.asc', null, 'Ascending') },
          { value: 'desc', icon: 'ui/chevron-down', label: t('plugin.calc.sort.desc', null, 'Descending') },
        ],
        value: k.desc ? 'desc' : 'asc',
        onChange: (v) => { k.desc = v === 'desc'; },
      });
      row.append(pick, dir);
      if (i > 0) row.appendChild(toolButton('ui/close', t('plugin.calc.sort.removeKey', null, 'Remove this column'), () => { keys.splice(i, 1); renderKeys(); }));
      list.appendChild(row);
    });
  };
  renderKeys();
  const headerBox = checkbox({ label: t('plugin.calc.sort.header', null, 'The first row is a header'), checked: header, onChange: (v) => { header = v; sortHeader = v; renderKeys(); } });
  const actions = document.createElement('div');
  actions.className = 'calc-popup-actions';
  actions.append(
    toolButton('ui/plus', t('plugin.calc.sort.addKey', null, 'Then by another column'), () => {
      if (keys.length >= 4 || r.c2 === r.c1) return;
      const used = new Set(keys.map((k) => k.col));
      let c = r.c1;
      while (used.has(c) && c < r.c2) c++;
      keys.push({ col: c, desc: false });
      renderKeys();
    }),
    toolButton('ui/check', t('plugin.calc.sort.apply', null, 'Sort'), () => { closePopup(); void runSort(r, keys.map((k) => ({ col: k.col, desc: k.desc })), header); }),
  );
  pop.append(title, list, headerBox, actions);
  openPopup(pop, anchorEl);
}

function toggleFilter() {
  const s = sheet();
  if (!s) return;
  if (s.filter) { setMeta('filter', null); refreshGeometry(); layoutView(true); return; }
  let r = selRange();
  if (r.r1 === r.r2 && r.c1 === r.c2) r = tableAround(sel.row, sel.col);
  if (r.r2 <= r.r1) r = { ...r, r2: Math.min(s.rows, r.r1 + 1) };
  setMeta('filter', { range: rangeText({ ...r, r2: Math.min(r.r2, s.rows) }), columns: {} });
}

function openFilterPopup(anchorEl, col) {
  const s = sheet();
  const f = s.filter;
  const r = f && parseRange(f.range, s.rows);
  if (!r) return;
  const letter = colName(col);
  const fc = f.columns[letter] || {};
  // Distinct shown values under the header (the engine's plain text).
  const counts = new Map();
  for (let row = r.r1 + 1; row <= r.r2; row++) {
    const text = plainText(vals().get(cellRef(row, col)));
    counts.set(text, (counts.get(text) || 0) + 1);
    if (counts.size > 500) break;
  }
  const items = [...counts.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const chosen = new Set(Array.isArray(fc.values) ? fc.values : items);
  const pop = menuSurface({ className: 'calc-popup calc-filter-popup', onEscape: closePopup });
  pop.setAttribute('role', 'dialog');
  const title = document.createElement('div');
  title.className = 'calc-popup-title';
  title.textContent = displayValue(cellRef(r.r1, col)) || t('plugin.calc.sort.column', { column: letter }, 'Column {column}');
  const sorts = document.createElement('div');
  sorts.className = 'calc-popup-actions';
  const body = { r1: r.r1, r2: r.r2, c1: r.c1, c2: r.c2 };
  sorts.append(
    toolButton('ui/arrow-up', t('plugin.calc.sort.asc', null, 'Ascending'), () => { closePopup(); void runSort(body, [{ col, desc: false }], true); }),
    toolButton('ui/chevron-down', t('plugin.calc.sort.desc', null, 'Descending'), () => { closePopup(); void runSort(body, [{ col, desc: true }], true); }),
  );
  const list = document.createElement('div');
  list.className = 'calc-filter-list';
  const all = checkbox({
    label: t('plugin.calc.filter.all', null, 'Select all'),
    checked: chosen.size === items.length,
    onChange: (v) => { if (v) items.forEach((i) => chosen.add(i)); else chosen.clear(); boxes.forEach((b) => b.setChecked(v, { silent: true })); },
  });
  const boxes = items.map((text) => checkbox({
    label: text === '' ? t('plugin.calc.filter.blank', null, '(empty)') : text,
    checked: chosen.has(text),
    onChange: (v) => { if (v) chosen.add(text); else chosen.delete(text); all.setChecked(chosen.size === items.length, { silent: true }); },
  }));
  list.append(all, ...boxes);
  const cond = uiInput({
    value: fc.condition || '',
    placeholder: t('plugin.calc.filter.conditionHint', null, 'Condition, e.g. >100 or ap*'),
    label: t('plugin.calc.filter.condition', null, 'Condition'),
  });
  const actions = document.createElement('div');
  actions.className = 'calc-popup-actions';
  const apply = (clearCol) => {
    const columns = { ...f.columns };
    const condition = cond.value.trim();
    if (clearCol || (chosen.size === items.length && !condition)) delete columns[letter];
    else {
      const entry = {};
      if (chosen.size !== items.length) entry.values = [...chosen];
      if (condition) entry.condition = condition;
      columns[letter] = entry;
    }
    closePopup();
    setMeta('filter', { range: f.range, columns });
    refreshGeometry();
    layoutView(true);
  };
  actions.append(
    toolButton('ui/eraser', t('plugin.calc.filter.clear', null, 'Clear this filter'), () => apply(true)),
    toolButton('ui/trash', t('plugin.calc.filter.remove', null, 'Remove the filter'), () => { closePopup(); toggleFilter(); }, { danger: true }),
    toolButton('ui/check', t('plugin.calc.filter.apply', null, 'Apply'), () => apply(false)),
  );
  cond.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); apply(false); } });
  pop.append(title, sorts, list, cond, actions);
  openPopup(pop, anchorEl);
}

/* ── Sheet tabs ─────────────────────────────────────────────── */

function switchSheet(index) {
  if (!current || index === si() || !current.wb.sheets[index]) return;
  if (editing) commitEdit([0, 0]);
  current.wb.active = index;
  sel = { row: 1, col: 0 };
  anchor = { ...sel };
  selectedChart = null;
  chartCache = new Map();
  renderTabs();
  rebuildView();
  paintStatusLine();
  updateGlow();
  // The active tab is saved with the workbook (the AI reads it by default).
  markDirty();
}

function addSheet() {
  changeWorkbook((wb) => {
    if (wb.sheets.length >= 64) return false;
    wb.sheets.splice(wb.active + 1, 0, sheetFromJson({ name: nextSheetName(wb) }));
    wb.active += 1;
    return true;
  });
  chartCache = new Map();
}

async function renameSheet(index = si()) {
  const wb = current?.wb;
  if (!wb) return;
  const old = wb.sheets[index].name;
  const name = await promptDialog(t('plugin.calc.tabs.renamePrompt', null, 'Sheet name'), old);
  if (name == null || name.trim() === old) return;
  const clean = cleanSheetName(name, wb, index);
  if (!clean) {
    toast(t('plugin.calc.toast.badSheetName', null, 'That name is empty or already used'), { type: 'error' });
    return;
  }
  changeWorkbook((draft) => {
    draft.sheets[index].name = clean;
    renameInFormulas(draft, old, clean);
    return true;
  });
}

function duplicateSheet(index = si()) {
  changeWorkbook((wb) => {
    if (wb.sheets.length >= 64) return false;
    const copy = sheetFromJson(sheetToJson(wb.sheets[index]));
    const base = wb.sheets[index].name.slice(0, 27);
    let n = 2;
    while (!cleanSheetName(`${base} (${n})`, wb)) n++;
    copy.name = `${base} (${n})`;
    copy.charts = copy.charts.map((c) => ({ ...c, id: newChartId() }));
    wb.sheets.splice(index + 1, 0, copy);
    wb.active = index + 1;
    return true;
  });
  chartCache = new Map();
}

async function deleteSheet(index = si()) {
  const wb = current?.wb;
  if (!wb || wb.sheets.length <= 1) return;
  const s = wb.sheets[index];
  if (s.cells.size && !await confirmDialog(t('plugin.calc.tabs.deleteConfirm', { name: s.name }, 'Delete the sheet "{name}"? Formulas that use it will show #REF!.'))) return;
  changeWorkbook((draft) => {
    const [gone] = draft.sheets.splice(index, 1);
    renameInFormulas(draft, gone.name, null);
    draft.active = Math.max(0, Math.min(draft.active > index ? draft.active - 1 : draft.active, draft.sheets.length - 1));
    return true;
  });
  chartCache = new Map();
}

function moveSheet(index, dir) {
  const to = index + dir;
  if (!current || to < 0 || to >= current.wb.sheets.length) return;
  changeWorkbook((wb) => {
    const [s] = wb.sheets.splice(index, 1);
    wb.sheets.splice(to, 0, s);
    wb.active = to;
    return true;
  });
}

function renderTabs() {
  if (!tabsEl) return;
  tabsEl.innerHTML = '';
  if (!current) return;
  current.wb.sheets.forEach((s, i) => {
    const b = controlButton();
    b.className = 'calc-tab';
    b.classList.toggle('is-active', i === si());
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(i === si()));
    b.textContent = s.name;
    b.title = s.name;
    b.addEventListener('click', () => {
      if (i === si()) openTabMenu(b, i);
      else switchSheet(i);
    });
    b.addEventListener('dblclick', () => void renameSheet(i));
    b.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); if (i !== si()) switchSheet(i); openTabMenu(b, i); });
    tabsEl.appendChild(b);
  });
  const add = toolButton('ui/plus', t('plugin.calc.tabs.add', null, 'Add sheet'), addSheet, { className: 'calc-tab-add' });
  tabsEl.appendChild(add);
  tabsEl.querySelector('.calc-tab.is-active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

function openTabMenu(anchorEl, index) {
  const L = (k, f) => t(`plugin.calc.tabs.${k}`, null, f);
  const n = current.wb.sheets.length;
  popupMenu(anchorEl, [
    { label: L('rename', 'Rename'), icon: 'ui/pencil', onClick: () => void renameSheet(index) },
    { label: L('duplicate', 'Duplicate'), icon: 'ui/copy', disabled: n >= 64, onClick: () => duplicateSheet(index) },
    { label: L('moveLeft', 'Move left'), icon: 'ui/chevron-left', disabled: index === 0, onClick: () => moveSheet(index, -1) },
    { label: L('moveRight', 'Move right'), icon: 'ui/chevron-right', disabled: index === n - 1, onClick: () => moveSheet(index, 1) },
    { separator: true },
    { label: L('delete', 'Delete sheet'), icon: 'ui/trash', danger: true, disabled: n <= 1, onClick: () => void deleteSheet(index) },
  ]);
}

/* ── Keyboard ───────────────────────────────────────────────── */

function onGridKey(e) {
  if (editing || !current) return;
  const s = sheet();
  const ctrl = e.ctrlKey || e.metaKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (selectedChart && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); deleteChart(selectedChart); return; }
  const arrow = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
  if (arrow) {
    e.preventDefault();
    let row = sel.row;
    let col = sel.col + arrow[1];
    if (ctrl) {
      // Ctrl+arrow jumps to the edge of the data.
      if (arrow[0] < 0) row = 1; else if (arrow[0] > 0) row = Math.max(1, ...[...s.cells.keys()].map((r) => (parseRef(r)?.col === sel.col ? parseRef(r).row : 1)));
      if (arrow[1] < 0) col = 0; else if (arrow[1] > 0) col = Math.max(0, ...[...s.cells.keys()].map((r) => (parseRef(r)?.row === sel.row ? parseRef(r).col : 0)));
    } else if (arrow[0]) row = nextRow(sel.row, arrow[0]);
    selectCell(row, col, { scroll: true, extend: e.shiftKey });
  } else if (e.key === 'PageDown' || e.key === 'PageUp') {
    e.preventDefault();
    const step = Math.max(1, Math.floor(wrapEl.clientHeight / zoom / defaultRowH()) - 2);
    selectCell(sel.row + (e.key === 'PageDown' ? step : -step), sel.col, { scroll: true, extend: e.shiftKey });
  } else if (e.key === 'Home') { e.preventDefault(); selectCell(ctrl ? 1 : sel.row, 0, { scroll: true, extend: e.shiftKey }); }
  else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); showEditor(null, 'edit'); }
  else if (e.key === 'Tab') { e.preventDefault(); selectCell(sel.row, sel.col + (e.shiftKey ? -1 : 1), { scroll: true }); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); clearSelection(); }
  else if (e.key === 'Escape') { e.preventDefault(); selectCell(sel.row, sel.col); }
  else if (ctrl && key === 'z' && !e.shiftKey) { e.preventDefault(); stepHistory(-1); }
  else if (ctrl && (key === 'y' || (key === 'z' && e.shiftKey))) { e.preventDefault(); stepHistory(1); }
  else if (ctrl && key === 'b') { e.preventDefault(); toggleFlag('b'); }
  else if (ctrl && key === 'i') { e.preventDefault(); toggleFlag('i'); }
  else if (ctrl && key === 'u') { e.preventDefault(); toggleFlag('u'); }
  else if (ctrl && key === 'a') { e.preventDefault(); anchor = { row: 1, col: 0 }; selectCell(s.rows, s.cols - 1, { extend: true }); }
  else if (ctrl && (e.key === 'PageDown' || e.key === 'PageUp')) { e.preventDefault(); switchSheet(si() + (e.key === 'PageDown' ? 1 : -1)); }
  else if (e.key.length === 1 && !ctrl && !e.altKey) { e.preventDefault(); showEditor(e.key, 'enter'); }
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

function ensureStylesheet() {
  const id = 'calc-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/calc/plugin.css';
  document.head.appendChild(link);
}

function buildFormatRow() {
  const row = toolbar([], { className: 'calc-format-row' });
  toolBtns = {};
  const tool = (name, icon, label, onClick) => {
    const b = toolButton(icon, label, onClick, { className: 'calc-tool' });
    toolBtns[name] = b;
    return b;
  };
  const cluster = (...kids) => {
    const c = document.createElement('div');
    c.className = 'calc-cluster';
    c.append(...kids);
    return c;
  };
  const T = (k, f) => t(`plugin.calc.format.${k}`, null, f);
  const colorBtn = tool('color', 'ui/text-color', T('color', 'Text colour'), () => openColors(colorBtn, 'color'));
  const fillBtn = tool('fill', 'ui/paint-bucket', T('fill', 'Fill colour'), () => openColors(fillBtn, 'fill'));
  const borderBtn = tool('border', 'ui/grid', T('borders', 'Borders'), () => openBorders(borderBtn));
  const numBtn = tool('num', 'ui/calculator', T('number', 'Number format'), () => openNumFormats(numBtn));
  const sortBtn = tool('sort', 'ui/list-ordered', t('plugin.calc.sort.button', null, 'Sort'), () => openSortPopup(sortBtn));
  const freezeBtn = tool('freeze', 'ui/lock', t('plugin.calc.freeze.button', null, 'Freeze panes'), () => openFreeze(freezeBtn));
  const chartBtn = tool('chart', 'ui/curves', t('plugin.calc.chart.add', null, 'Insert chart'), () => openChartMenu(chartBtn));
  row.append(
    cluster(
      tool('bold', 'ui/bold', T('bold', 'Bold (Ctrl+B)'), () => toggleFlag('b')),
      tool('italic', 'ui/italic', T('italic', 'Italic (Ctrl+I)'), () => toggleFlag('i')),
      tool('underline', 'ui/underline', T('underline', 'Underline (Ctrl+U)'), () => toggleFlag('u')),
      tool('strike', 'ui/strikethrough', T('strike', 'Strikethrough'), () => toggleFlag('s')),
      colorBtn, fillBtn),
    cluster(
      tool('left', 'ui/align-left', T('alignLeft', 'Align left'), () => setFormatKey('align', activeFmt().align === 'left' ? null : 'left')),
      tool('center', 'ui/align-center', T('alignCenter', 'Centre'), () => setFormatKey('align', activeFmt().align === 'center' ? null : 'center')),
      tool('right', 'ui/align-right', T('alignRight', 'Align right'), () => setFormatKey('align', activeFmt().align === 'right' ? null : 'right')),
      tool('wrap', 'ui/page-break', T('wrap', 'Wrap text'), () => toggleFlag('wrap')),
      borderBtn),
    cluster(numBtn, tool('clear', 'ui/clear-format', T('clear', 'Clear formatting'), clearFormats)),
    cluster(sortBtn, tool('filter', 'ui/filter', t('plugin.calc.filter.button', null, 'Filter'), toggleFilter), freezeBtn, chartBtn),
  );
  compactToolbar(row);
  return row;
}

export function mountCalcTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();
  tileEl = document.createElement('section');
  tileEl.className = 'tile calc-tile';
  tileEl.dataset.plugin = CALC_PLUGIN;

  const bar = toolbar([], { className: 'calc-bar' });
  bar.dataset.windowBar = '';
  sheetMenuBtn = menuButton({ icon: 'ui/calc', label: t('plugin.calc.bar.spreadsheets', null, 'Spreadsheets'), onClick: toggleSheetMenu, className: 'calc-sheet-btn' });
  titleInput = uiInput();
  titleInput.classList.add('calc-title');
  titleInput.placeholder = t('plugin.calc.sheet.untitled', null, 'Untitled');
  titleInput.maxLength = 120;
  titleInput.autocomplete = 'off';
  titleInput.addEventListener('change', () => { if (current) { markDirty(); void persist(); } });
  saveStateEl = document.createElement('span');
  saveStateEl.className = 'calc-save-state';
  saveStateEl.setAttribute('role', 'status');
  const saveBtn = toolButton('ui/save', t('plugin.calc.toolbar.saveNow', null, 'Save now'), () => void persist(), { className: 'calc-tool' });
  const newLabel = t('plugin.calc.toolbar.newSheet', null, 'New spreadsheet');
  const newBtn = button({ icon: 'ui/plus', label: t('plugin.calc.bar.new', null, 'New'), variant: 'ghost', size: 'sm', className: 'calc-new-btn', onClick: () => void newDoc() });
  newBtn.title = newLabel;
  newBtn.setAttribute('aria-label', newLabel);
  const undoBtn = toolButton('ui/undo', t('plugin.calc.cell.undo', null, 'Undo'), () => stepHistory(-1), { className: 'calc-tool' });
  const redoBtn = toolButton('ui/redo', t('plugin.calc.cell.redo', null, 'Redo'), () => stepHistory(1), { className: 'calc-tool' });
  const zoomOutBtn = toolButton('ui/zoom-out', t('plugin.calc.toolbar.zoomOut', null, 'Zoom out'), () => zoomBy(1 / ZOOM_STEP), { className: 'calc-tool calc-zoom-out' });
  const zoomInBtn = toolButton('ui/zoom-in', t('plugin.calc.toolbar.zoomIn', null, 'Zoom in'), () => zoomBy(ZOOM_STEP), { className: 'calc-tool calc-zoom-in' });
  bar.append(sheetMenuBtn, titleInput, saveStateEl, saveBtn, newBtn, undoBtn, redoBtn, zoomOutBtn, zoomInBtn);
  tileEl.appendChild(bar);

  formatRowEl = buildFormatRow();
  tileEl.appendChild(formatRowEl);

  bodyEl = document.createElement('div');
  bodyEl.className = 'calc-body';
  tileEl.appendChild(bodyEl);

  const emptyActions = document.createElement('div');
  emptyActions.className = 'calc-empty-actions';
  emptyActions.append(
    iconButton({ icon: 'ui/plus', label: newLabel, onClick: () => void newDoc(), variant: 'primary', iconSize: 20 }),
    iconButton({ icon: 'ui/upload', label: t('plugin.calc.toolbar.import', null, 'Import (.xlsx, .ods, .csv)'), onClick: pickImportFile, iconSize: 20 }),
  );
  emptyEl = emptyState({
    icon: 'ui/calc',
    title: t('plugin.calc.menu.noSheets', null, 'No spreadsheets yet'),
    body: t('plugin.calc.empty.body', null, 'Start a blank sheet, import an .xlsx, .ods or CSV file, or ask the AI to build one.'),
    action: emptyActions,
  });
  emptyEl.classList.add('calc-empty', 'hidden');
  tileEl.appendChild(emptyEl);

  /* Formula bar */
  const formulaBar = toolbar([], { className: 'calc-formula-bar' });
  formulaRefEl = document.createElement('span');
  formulaRefEl.className = 'calc-formula-ref';
  formulaRefEl.textContent = 'A1';
  formulaInputEl = uiInput();
  formulaInputEl.classList.add('calc-formula-input');
  formulaInputEl.placeholder = t('plugin.calc.formula.placeholder', null, 'Value or formula (=SUM(A1:A5))');
  formulaInputEl.autocomplete = 'off';
  const commitFormula = () => {
    if (!current) return;
    writeTyped(cellRef(sel.row, sel.col), formulaInputEl.value);
    syncFormulaBar();
  };
  formulaInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitFormula(); wrapEl.focus({ preventScroll: true }); }
    else if (e.key === 'Escape') { e.preventDefault(); formulaInputEl.value = editableOf(cellRef(sel.row, sel.col)); wrapEl.focus({ preventScroll: true }); }
  });
  formulaInputEl.addEventListener('blur', commitFormula);
  formulaBar.append(formulaRefEl, formulaInputEl);
  bodyEl.appendChild(formulaBar);

  /* The virtual grid */
  wrapEl = document.createElement('div');
  wrapEl.className = 'calc-vwrap';
  wrapEl.tabIndex = 0;
  wrapEl.setAttribute('role', 'grid');
  wrapEl.setAttribute('aria-label', t('plugin.calc.grid.label', null, 'Spreadsheet grid'));
  viewEl = document.createElement('div');
  viewEl.className = 'calc-view';
  contentEl = document.createElement('div');
  // `calc-grid` brings core's zoom rule (`zoom: var(--calc-zoom)`), the
  // hook the core layout checks read.
  contentEl.className = 'calc-content calc-grid';
  contentEl.style.setProperty('--calc-zoom', String(zoom));
  viewEl.appendChild(contentEl);
  sizerEl = document.createElement('div');
  sizerEl.className = 'calc-sizer';
  wrapEl.append(viewEl, sizerEl);
  wrapEl.addEventListener('scroll', () => layoutView(), { passive: true });
  wrapEl.addEventListener('keydown', onGridKey);
  contentEl.addEventListener('pointerdown', onGridPointerDown);
  contentEl.addEventListener('pointerup', onGridPointerUp);
  contentEl.addEventListener('dblclick', onGridDblClick);
  wirePinch(wrapEl);
  bodyEl.appendChild(wrapEl);
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => layoutView());
    ro.observe(wrapEl);
    wrapEl.__ro = ro;
  }

  /* Foot: sheet tabs and the status line */
  const foot = document.createElement('div');
  foot.className = 'calc-foot';
  tabsEl = document.createElement('div');
  tabsEl.className = 'calc-tabs';
  tabsEl.setAttribute('role', 'tablist');
  tabsEl.setAttribute('aria-label', t('plugin.calc.tabs.label', null, 'Sheets'));
  statusEl = document.createElement('span');
  statusEl.className = 'calc-foot-status';
  foot.append(tabsEl, statusEl);
  bodyEl.appendChild(foot);

  document.addEventListener('copy', onCopy);
  document.addEventListener('cut', onCut);
  document.addEventListener('paste', onPaste);

  if (takeNewHandOff()) void newDoc();
  else {
    const handed = takeHandOff();
    void (handed ? openById(handed) : openNewest()).catch(() => syncEmpty());
  }
  return tileEl;
}

export function unmountCalcTile() {
  if (current && dirty) void persist();
  hideEditor();
  closePopup();
  closeSheetMenu();
  document.removeEventListener('copy', onCopy);
  document.removeEventListener('cut', onCut);
  document.removeEventListener('paste', onPaste);
  onDragEnd();
  wrapEl?.__ro?.disconnect();
  tileEl?.remove();
  tileEl = null;
  wrapEl = null;
  sizerEl = null;
  viewEl = null;
  contentEl = null;
  panes = null;
  chartCache = new Map();
  editorInputEl = null;
  sheetMenuBtn = null;
  titleInput = null;
  statusEl = null;
  saveStateEl = null;
  bodyEl = null;
  emptyEl = null;
  formulaRefEl = null;
  formulaInputEl = null;
  formatRowEl = null;
  tabsEl = null;
  toolBtns = {};
}

export function getCalcTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

function onAgentActions(e) {
  const actions = e.detail || [];
  const calcActions = actions.filter((a) => /^calc_/.test(a?.action || '') && a.result === 'ok');
  if (!calcActions.length) return;
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: CALC_PLUGIN } }));
  const touchedId = calcActions.map((a) => a.data?.sheet_id).find(Boolean);
  const changed = calcActions.some((a) => !['calc_read', 'calc_list', 'calc_export'].includes(a.action)
    && !(a.action === 'calc_sheets' && !a.data?.done) && !(a.action === 'calc_chart' && !a.data?.done));
  const deleted = calcActions.some((a) => a.action === 'calc_delete');
  for (const a of calcActions.filter((x) => x.action === 'calc_export' && x.data?.url)) {
    void (async () => {
      try {
        if (current?.id === a.data.sheet_id && dirty) await persist();
        const blob = await apiFetch(a.data.url, { responseType: 'blob' });
        await saveOrDownload(blob, { name: a.data.filename || `spreadsheet.${a.data.format || 'xlsx'}`, dir: 'Documents', app: 'Calc' });
      } catch (err) {
        toast(err.message || t('plugin.calc.toast.saveFailed', null, 'Save failed'), { type: 'error' });
      }
    })();
  }
  void (async () => {
    if (!tileEl) return;
    // Flush local edits first so nothing is lost, then show what the AI did.
    if (dirty && !deleted) await persist();
    await refreshDocs();
    if (deleted && !docs.some((d) => d.id === current?.id)) { await openNewest(); return; }
    const target = touchedId && docs.find((d) => d.id === touchedId);
    if (target && (target.id !== current?.id || changed)) {
      const keepSel = target.id === current?.id ? { sel: { ...sel }, anchor: { ...anchor } } : null;
      await openDoc(target);
      if (keepSel && current) {
        sel = keepSel.sel;
        anchor = keepSel.anchor;
        selectCell(sel.row, sel.col, { extend: true, focus: false });
      }
    } else if (!current && docs.length) {
      await openDoc(docs[0]);
    }
  })();
}

async function importFromFiles(path, name) {
  try {
    if (!getCalcTileElement()) mountCalcTile();
    const file = await fileFromHome(path, name, 'application/octet-stream');
    await importFile(file);
  } catch (e) {
    toast(e.message || t('plugin.calc.toast.openFileFailed', null, 'Could not open file'), { type: 'error' });
  }
}

let wired = false;
export function wireCalcEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('plugin:focus', (e) => {
    const d = e.detail;
    if (d?.name === CALC_PLUGIN && tileEl && takeNewHandOff(d)) { void newDoc(); return; }
    if (d?.name !== CALC_PLUGIN || typeof d.sheet_id !== 'string' || !tileEl) return;
    if (window.__pendingPluginFocus?.name === CALC_PLUGIN) window.__pendingPluginFocus = null;
    if (d.sheet_id !== current?.id) void openById(d.sheet_id).catch(() => {});
  });
  onOpenFromFiles(CALC_PLUGIN, (d) => importFromFiles(d.path, d.name));
  window.addEventListener('beforeunload', (e) => {
    if (current && dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

/** Entries core splices into this window's right-click menu. */
export function calcContextMenu(ctx) {
  const hasSheet = !!current;
  const target = ctx?.target;
  const items = [];
  const chartEl = hasSheet ? target?.closest?.('.calc-chart') : null;
  if (chartEl) {
    const id = chartEl.dataset.chart;
    items.push(
      { type: 'item', label: t('plugin.calc.chart.edit', null, 'Edit chart'), icon: 'ui/pencil', onClick: () => openChartEditor(chartEl, id) },
      { type: 'item', label: t('plugin.calc.chart.delete', null, 'Delete chart'), icon: 'ui/trash', danger: true, onClick: () => deleteChart(id) },
      { type: 'separator' },
    );
  } else if (hasSheet && target?.closest?.('.calc-pane') && contentEl?.contains(target)) {
    const el = target.closest('.calc-c');
    if (el) {
      const row = Number(el.dataset.row);
      const col = Number(el.dataset.col);
      const rg = selRange();
      if (!(row >= rg.r1 && row <= rg.r2 && col >= rg.c1 && col <= rg.c2)) selectCell(row, col);
    }
    let filled = false;
    forEachFilled(selRange(), () => { filled = true; });
    const viaKeys = (cmd) => () => {
      wrapEl?.focus();
      try { document.execCommand(cmd); } catch { /* the keys still work */ }
    };
    items.push(
      { type: 'item', label: t('plugin.calc.cell.edit', null, 'Edit cell'), icon: 'ui/pencil', onClick: () => showEditor(null, 'edit') },
      { type: 'item', label: t('plugin.calc.cell.copy', null, 'Copy'), icon: 'ui/copy', onClick: viaKeys('copy') },
      { type: 'item', label: t('plugin.calc.cell.cut', null, 'Cut'), icon: 'ui/scissors', disabled: !filled, onClick: viaKeys('cut') },
      { type: 'item', label: t('plugin.calc.cell.paste', null, 'Paste'), icon: 'ui/clipboard', onClick: () => void pasteFromMenu() },
      { type: 'item', label: t('plugin.calc.cell.clear', null, 'Clear cell'), icon: 'ui/eraser', disabled: !filled, onClick: clearSelection },
      { type: 'separator' },
      { type: 'item', label: t('plugin.calc.sort.asc', null, 'Ascending'), icon: 'ui/arrow-up', onClick: () => quickSort(false) },
      { type: 'item', label: t('plugin.calc.sort.desc', null, 'Descending'), icon: 'ui/chevron-down', onClick: () => quickSort(true) },
      { type: 'item', label: t('plugin.calc.chart.add', null, 'Insert chart'), icon: 'ui/curves', onClick: () => addChart('column') },
      { type: 'separator' },
      { type: 'item', label: t('plugin.calc.cell.undo', null, 'Undo'), icon: 'ui/undo', disabled: !undoStack.length, onClick: () => stepHistory(-1) },
      { type: 'item', label: t('plugin.calc.cell.redo', null, 'Redo'), icon: 'ui/redo', disabled: !redoStack.length, onClick: () => stepHistory(1) },
      { type: 'separator' },
    );
  }
  return [
    ...items,
    { type: 'item', label: t('plugin.calc.toolbar.newSheet', null, 'New spreadsheet'), icon: 'ui/plus', onClick: () => void newDoc() },
    { type: 'item', label: t('plugin.calc.toolbar.saveNow', null, 'Save now'), icon: 'ui/save', disabled: !hasSheet || !dirty, onClick: () => void persist() },
    { type: 'item', label: t('plugin.calc.toolbar.exportXlsx', null, 'Save as .xlsx'), icon: 'ui/download', disabled: !hasSheet, onClick: () => void exportDoc('xlsx') },
    { type: 'item', label: t('plugin.calc.toolbar.exportOds', null, 'Save as .ods'), icon: 'ui/save', disabled: !hasSheet, onClick: () => void exportDoc('ods') },
    { type: 'separator' },
    { type: 'item', label: t('plugin.calc.toolbar.deleteSheet', null, 'Delete spreadsheet'), icon: 'ui/trash', danger: true, disabled: !hasSheet, onClick: () => void removeCurrent() },
  ];
}

/* For tests: the pure pieces of the window. */
export const __test = { sheetFromJson, sheetToJson, wbFromJson, cleanSheetName, renameInFormulas, nextSheetName };

export default {
  name: 'calc',
  icon: 'ui/calc',
  mount: mountCalcTile,
  unmount: unmountCalcTile,
  getElement: getCalcTileElement,
  wireEvents: wireCalcEvents,
  contextMenu: calcContextMenu,
};
