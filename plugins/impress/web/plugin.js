import {
  menuSurface, menuItem, confirmDialog, menuButton, toolbar, field as uiField,
  textarea as uiTextarea, element as h, input as uiInput, selectControl,
  button, toolButton, paneStack,
  emptyState, toast, setTileGlow, glowGradient,
  setIcon, listReveal, cardEnter, metaLine, segmented, swatches, floating, controlButton,
} from '../../ui/index.js';

/**
 * impress.js — the Impress plugin's window (slide deck builder).
 *
 * Decks are stored server-side as a JSON array of slides (the SDK `Slide`
 * model) and exported as real OpenDocument Presentation (.odp) files. This
 * window is the human editor: a slide strip (thumbnails + reorder/add), a
 * 16:9 stage whose text is edited directly (contentEditable), a slim
 * editorial inspector (mono labels, hairline-underlined selects and notes,
 * slide ops as small grey pills), and a Present overlay. The window bar keeps
 * the deck menu, the title with its mono meta ("5 SLIDES · AURORA · SAVED
 * 14:02"), the theme, a grey "New" pill and the Present pill; the file
 * actions live in the deck menu's footer.
 *
 * The body is a pane stack (ui paneStack): wide, the strip is a column on
 * the left and the inspector sits under the stage; narrow or on a phone the
 * strip is a row of thumbnails above the stage (the floor) and the inspector
 * slides in over it from the bar's properties button, closing with Back /
 * Escape. A phone also gets an action bar with "Add slide" at the thumb.
 *
 * What you see is what the .odp holds: slides are drawn from `slide-spec.js`
 * (generated from the SDK's `odp_spec.rs`, which the writer uses too) as
 * fixed boxes on the 640×360 page, with the file's fonts, sizes, line
 * heights and colours. Text that overflows its box is shrunk (the slide's
 * `fit`, measured on the stage and written into the file).
 *
 * AI wiring: `slide_*` tool outcomes arrive via the `agent:actions` event —
 * the window refreshes its deck list and opens what the AI touched.
 */

import { apiFetch } from '../../js/api.js';
import { t, tp } from '../../js/i18n.js';
import { formatMenuDate, formatMenuTime, appendMenuFooter, showDocumentMenu } from '../../js/officeMenu.js';
import { saveOrDownload, onOpenFromFiles, fileFromHome, pickFiles, SHINY_FILE_MIME } from '../../js/files.js';
// How every layout looks — boxes, type, colours, rules, backgrounds — is the
// same description the .odp writer uses (generated from the SDK's
// odp_spec.rs), so the stage shows what the exported file contains.
import SPEC from './slide-spec.js';
import {
  normalizeElement, makeElement, renderElement, sideBox, placementBox, placementOf,
  containBox, bounds, isLine, resizeGeometry, snap, mediaId, mediaUrl, newElementId,
  MAX_ELEMENTS, MAX_TABLE_ROWS, MAX_TABLE_COLS,
} from './elements.js';
import { createHistory, slideDelta } from './deck-state.js';
import { slidesToPdf, printSlides, blobToDataUrl } from './pdf.js';

export const IMPRESS_PLUGIN = 'impress';

// The names come from the shared slide spec (odp_spec.rs, the writer's own).
const THEMES = SPEC.themeNames;
// Glow colours per theme — must stay in sync with web/css/tiles.css.
const THEME_GLOW = {
  aurora: { accent: '#6366f1', darkB: '#2b2b52' },
  slate: { accent: '#475569', darkB: '#1e293b' },
  ocean: { accent: '#0ea5e9', darkB: '#0c4a6e' },
  mono: { accent: '#18181b', darkB: '#1c1c1c' },
  ember: { accent: '#f97316', darkB: '#2d1f14' },
};
const LAYOUTS = SPEC.layoutNames;
// Display names for the slide themes and layouts (the stored values stay keys).
const THEME_LABELS = {
  aurora: ['plugin.impress.theme.aurora', 'Aurora'],
  slate: ['plugin.impress.theme.slate', 'Slate'],
  ocean: ['plugin.impress.theme.ocean', 'Ocean'],
  mono: ['plugin.impress.theme.mono', 'Mono'],
  ember: ['plugin.impress.theme.ember', 'Ember'],
};
const LAYOUT_LABELS = {
  title: ['plugin.impress.layout.title', 'Title'],
  section: ['plugin.impress.layout.section', 'Section'],
  content: ['plugin.impress.layout.content', 'Content'],
  'two-column': ['plugin.impress.layout.twoColumn', 'Two columns'],
  quote: ['plugin.impress.layout.quote', 'Quote'],
  blank: ['plugin.impress.layout.blank', 'Blank'],
};
const labelOf = (table, key) => (table[key] ? t(table[key][0], null, table[key][1]) : key);
// Per-slide animation: the SDK's `odp::TRANSITIONS` (the ODF export maps each
// one to a standard effect) and `odp::REVEALS`, through the spec.
const TRANSITIONS = SPEC.transitions;
const REVEALS = SPEC.reveals;
const TRANSITION_LABELS = {
  none: { labelKey: 'plugin.impress.transition.none' },
  fade: { labelKey: 'plugin.impress.transition.fade' },
  slide: { labelKey: 'plugin.impress.transition.slide' },
  push: { labelKey: 'plugin.impress.transition.push' },
  zoom: { labelKey: 'plugin.impress.transition.zoom' },
};
const REVEAL_LABELS = {
  all: { labelKey: 'plugin.impress.reveal.all' },
  bullets: { labelKey: 'plugin.impress.reveal.bullets' },
};

let tileEl = null;
let deckMenuBtn = null;
let presentBtn = null;
let titleInput = null;
let themeSelect = null;
let metaEl = null;        // mono "5 SLIDES · AURORA · SAVED 14:02" in the bar
let stripEl = null;
let stageEl = null;
let presentEl = null;
let stageWrapEl = null;
let inspectorEl = null;
let inspectorBtn = null;  // bar: opens the inspector pane while stacked
let nav = null;           // paneStack() handle (stage floor, inspector pane)
let stageSlideNode = null;
let resizeObserver = null;

// Inspector controls (created once; repopulated per selection). Slide text is
// edited directly on the stage via contentEditable; the inspector keeps only
// the layout selector, speaker notes and slide operations.
let layoutSelect = null;
let transitionSelect = null;
let revealSelect = null;
let fieldNotes = null;
let thumbRefreshTimer = null;

let decks = [];
let current = null;   // { id, title, theme, aspect, slides: [], updated_at }
let selIndex = 0;
let presentIndex = -1; // -1 = not presenting
let presentStep = 0;   // bullets revealed on the current slide (reveal: 'bullets')
let presentFrags = []; // the current slide's bullet nodes ([] unless building)
let presentFullBtn = null;
let dirty = false;
let saveTimer = null;
let saveSeq = 0;

/* Popup (body-level, the tile clips overflow) */
let deckMenuPopup = null;
let deckMenuOpen = false;

/* ── API ────────────────────────────────────────────────────── */

async function listDecks() {
  const res = await apiFetch('/api/presentations');
  return res?.data || [];
}

async function fetchDeck(id) {
  const res = await apiFetch(`/api/presentations/${encodeURIComponent(id)}`);
  return res?.data;
}

async function createDeck(title = 'Untitled') {
  const res = await apiFetch('/api/presentations', {
    method: 'POST',
    body: JSON.stringify({ title, theme: 'aurora' }),
  });
  return res?.data;
}

async function saveDeck(id, { title, theme, slides }) {
  const res = await apiFetch(`/api/presentations/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ title, theme, slides }),
  });
  return res?.data || {};
}

/** Autosave of the changed slides only (see deck-state.js `slideDelta`). */
async function patchDeck(id, body) {
  const res = await apiFetch(`/api/presentations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
  return res?.data || {};
}

/** Store a picture with the deck: `{ src: 'media:<id>', width, height }`. */
async function uploadPicture(deckId, blob, name) {
  const form = new FormData();
  form.append('file', blob, name || blob.name || 'picture');
  const res = await apiFetch(`/api/presentations/${encodeURIComponent(deckId)}/media`, { method: 'POST', body: form });
  return res?.data;
}

async function deleteDeck(id) {
  await apiFetch(`/api/presentations/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/* ── Slide model helpers ────────────────────────────────────── */

function newSlide(layout = 'content') {
  return {
    layout,
    title: '',
    subtitle: '',
    bullets: [],
    columns: [[], []],
    body: '',
    attribution: '',
    notes: '',
    transition: 'none',
    reveal: 'all',
    fit: 1,
    image_side: 'none',
    elements: [],
  };
}

function normalizeSlide(s) {
  const slide = { ...newSlide(), ...(s || {}) };
  // Layout, transition, reveal and fit are made canonical by the plugin
  // (`canonical_slide`) on every read and save; here they only get defaults.
  slide.bullets = Array.isArray(slide.bullets) ? slide.bullets : [];
  slide.columns = Array.isArray(slide.columns) ? slide.columns : [[], []];
  slide.title = String(slide.title || '');
  slide.subtitle = String(slide.subtitle || '');
  slide.body = String(slide.body || '');
  slide.attribution = String(slide.attribution || '');
  slide.notes = String(slide.notes || '');
  slide.fit = clampFit(slide.fit);
  slide.image_side = ['left', 'right'].includes(slide.image_side) ? slide.image_side : 'none';
  slide.elements = (Array.isArray(slide.elements) ? slide.elements : []).map(normalizeElement).filter(Boolean);
  return slide;
}

/** The shrink-on-overflow scale, kept within what the writer accepts. */
function clampFit(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(SPEC.minFit, n)) : 1;
}

function slideCount() {
  return current?.slides?.length || 0;
}

/* ── Rendering ──────────────────────────────────────────────── */

/** Render one slide as a DOM node (used by the stage and thumbnails).
 *  `editable` makes the stage slide's text contentEditable so it can be
 *  edited in place; thumbnails and the Present overlay render read-only. */
function slideEl(slide, theme, editable = false, opts = {}) {
  const layout = SPEC.layouts[slide.layout] || SPEC.layouts.content;
  const pal = SPEC.themes[theme] || SPEC.themes.aurora;
  const el = h('div', `impress-slide impress-slide--${slide.layout}`);
  el.dataset.theme = theme;
  el.style.setProperty('--im-accent', pal.accent);
  el.style.setProperty('--im-bullet', JSON.stringify(SPEC.bullet.char));
  el.style.setProperty('--im-bullet-size', `${SPEC.bullet.relative * 100}%`);
  el.style.setProperty('--im-bullet-indent', `${SPEC.bullet.indent}px`);
  el.style.setProperty('--im-bullet-font', `'${SPEC.fonts.fallback}', sans-serif`);
  const bg = layout.background;
  el.style.background = bg.kind === 'gradient'
    ? `linear-gradient(${bg.angle}deg, ${pal[bg.from]}, ${pal[bg.to]})`
    : pal[bg.color];
  const fit = clampFit(slide.fit);
  const filled = (field) => String(slide[field] || '').trim() !== '';
  const side = slide.image_side || 'none';
  // A picture slide sets the layout's text in the half the picture leaves.
  const sided = (b, keepWidth) => (side === 'none' ? b : { ...b, ...sideBox(side, b.x, b.w, keepWidth) });
  const elOpts = { pal, dark: !!layout.dark, mediaSrc: opts.mediaSrc || mediaUrl, editable };
  const elements = slide.elements || [];
  // Objects marked `behind` sit between the background and the layout text.
  for (const e of elements) if (e.behind) el.appendChild(renderElement(e, elOpts));

  // Accent rules: the file draws one only under a filled field; the editor
  // always does, as part of the empty field it introduces.
  for (const rule of layout.rules) {
    if (!editable && !filled(rule.with)) continue;
    const bar = h('div', 'impress-slide-rule');
    place(bar, sided(rule, true));
    bar.style.borderRadius = `${rule.radius}px`;
    bar.style.background = pal[rule.color];
    el.appendChild(bar);
  }

  for (const spec of layout.texts) {
    const box = sided(spec, false);
    if (box.literal) {
      if (!editable && !filled(box.with)) continue;
      const mark = textBox(box, pal, fit);
      mark.appendChild(h('div', 'impress-slide-mark', box.literal));
      mark.setAttribute('aria-hidden', 'true');
      el.appendChild(mark);
      continue;
    }
    if (box.list) {
      const [field, col] = box.field.split('.');
      const items = field === 'columns' ? (slide.columns || [])[Number(col)] || [] : slide.bullets;
      if (!editable && !items.some((b) => String(b).trim() !== '')) continue;
      const wrap = textBox(box, pal, fit);
      wrap.appendChild(bulletList(items, field, Number(col || 0), editable));
      el.appendChild(wrap);
      continue;
    }
    const content = slide[box.field];
    if (!editable && !filled(box.field)) continue;
    const wrap = textBox(box, pal, fit);
    wrap.appendChild(textField(slide, box.field, content, editable));
    el.appendChild(wrap);
  }
  for (const e of elements) if (!e.behind) el.appendChild(renderElement(e, elOpts));
  return el;
}

/** Absolute placement of a spec box on the 640×360 slide. */
function place(node, b) {
  node.style.left = `${b.x}px`;
  node.style.top = `${b.y}px`;
  node.style.width = `${b.w}px`;
  node.style.height = `${b.h}px`;
}

/** A text box: fixed geometry, anchored like the file's frame, with the
 *  file's typography (`typeset`). */
function textBox(box, pal, fit) {
  const wrap = h('div', 'impress-slide-box');
  place(wrap, box);
  wrap.dataset.valign = box.valign;
  wrap.style.fontFamily = `'${box.display ? SPEC.fonts.display : SPEC.fonts.text}', '${SPEC.fonts.fallback}', sans-serif`;
  wrap.style.fontWeight = String(box.weight);
  wrap.style.color = pal[box.color];
  wrap.style.textAlign = box.center ? 'center' : 'left';
  wrap._box = box;
  if (box.shrink) wrap.dataset.shrink = '1';
  typeset(wrap, box, box.shrink ? fit : 1);
  return wrap;
}

/** Size, fixed line height, tracking and paragraph gap at a fit scale. */
function typeset(wrap, box, fit) {
  const size = box.size * fit;
  wrap.style.fontSize = `${size}px`;
  wrap.style.lineHeight = `${size * box.line}px`;
  wrap.style.letterSpacing = box.tracking ? `${box.tracking}em` : '';
  wrap.style.setProperty('--im-gap', `${box.gap * fit}px`);
}

const FIELD_CLASS = {
  title: 'impress-slide-title',
  subtitle: 'impress-slide-subtitle',
  body: 'impress-slide-body',
  attribution: 'impress-slide-attribution',
};

function textField(slide, field, content, editable) {
  const node = h('div', FIELD_CLASS[field] || 'impress-slide-body', content || '');
  if (!editable) return node;
  node.contentEditable = 'true';
  node.spellcheck = false;
  node.dataset.field = field;
  if (field === 'body') node.dataset.multiline = '1';
  node.setAttribute('role', 'textbox');
  const placeholder = field === 'body'
    ? (slide.layout === 'blank' ? t('plugin.impress.slide.addText', null, 'Add text') : '')
    : ({
      title: t('plugin.impress.slide.addTitle', null, 'Add a title'),
      subtitle: t('plugin.impress.slide.addSubtitle', null, 'Add a subtitle'),
      attribution: t('plugin.impress.slide.attribution', null, 'Attribution'),
    }[field] || '');
  if (placeholder) node.dataset.placeholder = placeholder;
  wireTextField(node);
  return node;
}

/** Shrink on overflow (after DeckCraft's autofit): the largest scale at
 *  which every shrinkable box of the stage slide holds its text. Stored on
 *  the slide, so the thumbnails, the show and the .odp use it too. */
let fitFrame = 0;
function scheduleFit() {
  if (fitFrame) cancelAnimationFrame(fitFrame);
  fitFrame = requestAnimationFrame(() => { fitFrame = 0; measureFit(); });
}

function measureFit() {
  const slide = currentSlide();
  if (!slide || !stageSlideNode?.isConnected) return;
  const boxes = [...stageSlideNode.querySelectorAll('.impress-slide-box[data-shrink]')];
  if (!boxes.length) return;
  const apply = (fit) => boxes.forEach((b) => typeset(b, b._box, fit));
  const overflows = () => boxes.some((b) => {
    const child = b.firstElementChild;
    return child && child.offsetHeight > b._box.h + 0.5;
  });
  let best = 1;
  apply(1);
  if (overflows()) {
    let lo = SPEC.minFit;
    let hi = 1;
    best = lo;
    for (let i = 0; i < 9; i++) {
      const mid = (lo + hi) / 2;
      apply(mid);
      if (overflows()) hi = mid; else { lo = mid; best = mid; }
    }
    best = Math.floor(best * 100) / 100;
  }
  apply(best);
  if (Math.abs(best - clampFit(slide.fit)) > 0.004) {
    slide.fit = best;
    markDirty({ history: false });
    scheduleThumbRefresh();
  }
}

function bulletList(items, field, colIdx, editable) {
  const ul = h('div', 'impress-slide-bullets');
  ul.dataset.field = field;
  if (field === 'columns') ul.dataset.col = String(colIdx);
  let list = (items || []).filter((b) => editable || String(b).trim() !== '');
  if (editable && list.length === 0) list = [''];
  for (const b of list) ul.appendChild(makeBullet(String(b), ul, editable));
  return ul;
}

function makeBullet(text, containerEl, editable) {
  const d = document.createElement('div');
  d.className = 'impress-slide-bullet';
  d.textContent = text;
  if (!editable) return d;

  d.contentEditable = 'true';
  d.spellcheck = true;
  d.addEventListener('input', () => syncBullets(containerEl));
  d.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const next = makeBullet('', containerEl, true);
      d.after(next);
      next.focus();
      syncBullets(containerEl);
    } else if (e.key === 'Backspace' && d.textContent === '') {
      const siblings = [...containerEl.querySelectorAll('.impress-slide-bullet')];
      if (siblings.length > 1) {
        e.preventDefault();
        const idx = siblings.indexOf(d);
        d.remove();
        (siblings[idx - 1] || siblings[idx + 1])?.focus();
        syncBullets(containerEl);
      }
    }
  });
  return d;
}

function syncBullets(containerEl) {
  const slide = currentSlide();
  if (!slide) return;
  const items = [...containerEl.querySelectorAll('.impress-slide-bullet')]
    .map((b) => b.textContent);
  if (containerEl.dataset.field === 'columns') {
    const col = Number(containerEl.dataset.col || 0);
    while (slide.columns.length <= col) slide.columns.push([]);
    slide.columns[col] = items;
  } else {
    slide.bullets = items;
  }
  markDirty({ coalesce: true });
  scheduleThumbRefresh();
  scheduleFit();
}

function wireTextField(node) {
  node.addEventListener('input', () => {
    const slide = currentSlide();
    if (!slide) return;
    slide[node.dataset.field] = node.innerText;
    markDirty({ coalesce: true });
    scheduleThumbRefresh();
    scheduleFit();
  });
  if (!node.dataset.multiline) {
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); node.blur(); }
    });
  }
}

function renderStage() {
  if (!stageEl || !current) return;
  resizeStage();
  stageEl.innerHTML = '';
  editingId = null;
  const slide = current.slides[selIndex];
  if (slide) {
    if (selectedId && !slide.elements.some((e) => e.id === selectedId)) selectedId = null;
    stageSlideNode = slideEl(slide, current.theme, true);
    stageSlideNode.addEventListener('pointerdown', onStagePointerDown);
    stageSlideNode.addEventListener('dblclick', onStageDblClick);
    stageEl.appendChild(stageSlideNode);
    fitSlide(stageEl, stageSlideNode);
    renderSelection();
    // Fonts may still be loading: measure again once they are in.
    measureFit();
    document.fonts?.ready?.then(() => scheduleFit());
  } else {
    stageSlideNode = null;
    selectedId = null;
  }
}

/* ── Objects on the stage (pictures, tables, text boxes, shapes) ── */

let selectedId = null;   // the selected object of the stage slide
let editingId = null;    // the object whose text is being typed
let clipboardEl = null;  // Ctrl+C / Ctrl+V within the window
let drag = null;         // the move/resize in progress

function selectedElement() {
  const slide = currentSlide();
  return slide?.elements?.find((e) => e.id === selectedId) || null;
}

function stageScale() {
  return stageEl && stageEl.clientWidth ? stageEl.clientWidth / 640 : 1;
}

function elementNode(id) {
  return stageSlideNode?.querySelector(`.impress-el[data-el="${id}"]`) || null;
}

/** Redraw one object in place (a drag, an inspector change). */
function redrawElement(e) {
  const old = elementNode(e.id);
  if (!old) return;
  const slide = currentSlide();
  const layout = SPEC.layouts[slide.layout] || SPEC.layouts.content;
  const pal = SPEC.themes[current.theme] || SPEC.themes.aurora;
  old.replaceWith(renderElement(e, { pal, dark: !!layout.dark, editable: true }));
  renderSelection();
}

/** The selection frame with its handles, drawn in slide coordinates. */
function renderSelection() {
  stageSlideNode?.querySelector('.impress-sel')?.remove();
  stageSlideNode?.querySelectorAll('.impress-el.is-selected').forEach((n) => n.classList.remove('is-selected'));
  const e = selectedElement();
  if (!e || !stageSlideNode) return;
  elementNode(e.id)?.classList.add('is-selected');
  const b = bounds(e);
  const sel = h('div', 'impress-sel');
  sel.style.left = `${b.x}px`;
  sel.style.top = `${b.y}px`;
  sel.style.width = `${b.w}px`;
  sel.style.height = `${b.h}px`;
  const s = stageScale();
  sel.style.setProperty('--im-handle', `${10 / s}px`);
  sel.style.setProperty('--im-hair', `${1.5 / s}px`);
  if (isLine(e)) {
    sel.classList.add('is-line');
    const ends = [['p1', e.x, e.y], ['p2', e.x + e.w, e.y + e.h]];
    for (const [name, x, y] of ends) {
      const hd = h('span', 'impress-sel-handle');
      hd.dataset.h = name;
      hd.style.left = `${x - b.x}px`;
      hd.style.top = `${y - b.y}px`;
      sel.appendChild(hd);
    }
  } else if (editingId !== e.id) {
    for (const name of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
      const hd = h('span', `impress-sel-handle impress-sel-handle--${name}`);
      hd.dataset.h = name;
      sel.appendChild(hd);
    }
  }
  stageSlideNode.appendChild(sel);
}

function selectElement(id) {
  if (editingId && editingId !== id) stopEditing();
  selectedId = id;
  renderSelection();
  renderObjectPanel();
}

function onStagePointerDown(ev) {
  if (ev.button !== 0 || !current) return;
  const slide = currentSlide();
  const handle = ev.target.closest?.('.impress-sel-handle');
  const node = ev.target.closest?.('.impress-el');
  if (node && node.dataset.el === editingId) return; // typing inside it
  if (!handle && !node) {
    if (selectedId) selectElement(null);
    return;
  }
  const id = handle ? selectedId : node.dataset.el;
  const e = slide.elements.find((x) => x.id === id);
  if (!e) return;
  ev.preventDefault();
  stageEl?.focus({ preventScroll: true });
  if (id !== selectedId) selectElement(id);
  drag = {
    id,
    handle: handle ? handle.dataset.h : null,
    start: { x: e.x, y: e.y, w: e.w, h: e.h },
    px: ev.clientX,
    py: ev.clientY,
    scale: stageScale(),
    moved: false,
  };
  stageSlideNode.setPointerCapture?.(ev.pointerId);
  stageSlideNode.addEventListener('pointermove', onStagePointerMove);
  stageSlideNode.addEventListener('pointerup', onStagePointerUp);
  stageSlideNode.addEventListener('pointercancel', onStagePointerUp);
}

function onStagePointerMove(ev) {
  if (!drag) return;
  const e = currentSlide()?.elements.find((x) => x.id === drag.id);
  if (!e) return;
  const dx = (ev.clientX - drag.px) / drag.scale;
  const dy = (ev.clientY - drag.py) / drag.scale;
  if (!drag.moved && Math.hypot(dx, dy) < 2) return;
  drag.moved = true;
  if (!drag.handle) {
    const b = bounds({ ...e, ...drag.start });
    const offX = drag.start.x - b.x;
    const offY = drag.start.y - b.y;
    const nx = ev.altKey ? b.x + dx : snap(b.x + dx, b.w, 640);
    const ny = ev.altKey ? b.y + dy : snap(b.y + dy, b.h, 360);
    e.x = Math.round(nx + offX);
    e.y = Math.round(ny + offY);
  } else {
    const ratio = e.kind === 'image' ? !ev.shiftKey : ev.shiftKey;
    const g = resizeGeometry(drag.start, drag.handle, dx, dy, { ratio: ratio && drag.handle.length === 2 });
    Object.assign(e, { x: Math.round(g.x), y: Math.round(g.y), w: Math.round(g.w), h: Math.round(g.h) });
  }
  redrawElement(e);
}

function onStagePointerUp() {
  if (!drag) return;
  const moved = drag.moved;
  drag = null;
  stageSlideNode?.removeEventListener('pointermove', onStagePointerMove);
  stageSlideNode?.removeEventListener('pointerup', onStagePointerUp);
  stageSlideNode?.removeEventListener('pointercancel', onStagePointerUp);
  if (moved) {
    syncImageSide(currentSlide());
    markDirty();
    scheduleThumbRefresh();
    renderObjectPanel();
  }
}

function onStageDblClick(ev) {
  // The pointer capture taken on pointerdown retargets click/dblclick to the
  // slide itself: find what is really under the pointer.
  const hit = document.elementFromPoint(ev.clientX, ev.clientY) || ev.target;
  const node = hit.closest?.('.impress-el') || ev.target.closest?.('.impress-el');
  if (!node) return;
  const e = currentSlide()?.elements.find((x) => x.id === node.dataset.el);
  if (!e || isLine(e) || e.kind === 'image') return;
  startEditing(e.id, hit);
}

/** Type into a text box, a shape's label or a table's cells. */
function startEditing(id, target = null) {
  const e = currentSlide()?.elements.find((x) => x.id === id);
  const node = elementNode(id);
  if (!e || !node) return;
  selectedId = id;
  editingId = id;
  renderSelection();
  node.classList.add('is-editing');
  const caretToEnd = (el) => {
    el.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  };
  const onKey = (ev) => {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); stopEditing(); }
  };
  if (e.kind === 'table') {
    const cells = [...node.querySelectorAll('td, th')];
    for (const cell of cells) {
      cell.contentEditable = 'true';
      cell.spellcheck = true;
      cell.addEventListener('keydown', onKey);
      cell.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Tab') return;
        ev.preventDefault();
        const i = cells.indexOf(cell) + (ev.shiftKey ? -1 : 1);
        if (cells[i]) caretToEnd(cells[i]);
      });
      cell.addEventListener('input', () => {
        const r = Number(cell.dataset.row);
        const c = Number(cell.dataset.col);
        if (e.rows[r]) e.rows[r][c] = cell.innerText.replace(/\n$/, '');
        markDirty({ coalesce: true });
        scheduleThumbRefresh();
      });
    }
    const start = target?.closest?.('td, th') || cells[0];
    if (start) caretToEnd(start);
    return;
  }
  const field = node.querySelector(e.kind === 'text' ? '.impress-el-text' : '.impress-el-label');
  if (!field) return;
  field.contentEditable = 'true';
  field.spellcheck = true;
  field.addEventListener('keydown', onKey);
  field.addEventListener('input', () => {
    e.text = field.innerText.replace(/\n$/, '');
    markDirty({ coalesce: true });
    scheduleThumbRefresh();
  });
  caretToEnd(field);
}

function stopEditing() {
  if (!editingId) return;
  const slide = currentSlide();
  const i = slide?.elements.findIndex((x) => x.id === editingId) ?? -1;
  editingId = null;
  if (i >= 0) {
    slide.elements[i] = normalizeElement(slide.elements[i]);
    redrawElement(slide.elements[i]);
  }
  window.getSelection()?.removeAllRanges();
  stageEl?.focus({ preventScroll: true });
}

/** A picture slide's side layout lasts while its side picture is there. */
function syncImageSide(slide) {
  if (!slide || slide.image_side === 'none') return;
  const box = placementBox(slide.image_side);
  const has = slide.elements.some((e) => e.kind === 'image' && placementOf(e) === slide.image_side && box);
  if (!has) slide.image_side = 'none';
}

/** Add an object to the current slide and select it. */
function addElement(e, { edit = false } = {}) {
  const slide = currentSlide();
  if (!slide || !e) return;
  if (slide.elements.length >= MAX_ELEMENTS) {
    toast(t('plugin.impress.toast.tooManyObjects', null, 'This slide has too many objects'), { type: 'error' });
    return;
  }
  slide.elements.push(e);
  selectedId = e.id;
  markDirty();
  renderStage();
  renderStrip();
  renderObjectPanel();
  nav?.back();
  if (edit) startEditing(e.id);
}

function insertObject(kind) {
  if (!current) return;
  if (kind === 'picture') { void pickPictures(); return; }
  if (kind === 'generated') { void openGeneratedPictures(); return; }
  addElement(makeElement(kind), { edit: kind === 'text' || kind === 'table' });
}

function removeSelected() {
  const slide = currentSlide();
  if (!slide || !selectedId) return;
  slide.elements = slide.elements.filter((e) => e.id !== selectedId);
  selectedId = null;
  editingId = null;
  syncImageSide(slide);
  markDirty();
  renderStage();
  renderStrip();
  renderObjectPanel();
}

function duplicateSelected() {
  const e = selectedElement();
  if (!e) return;
  addElement(normalizeElement({ ...JSON.parse(JSON.stringify(e)), id: newElementId(), x: e.x + 16, y: e.y + 16, behind: false }));
}

/** Z-order: `front`, `back`, `forward`, `backward`. */
function reorderSelected(where) {
  const slide = currentSlide();
  const i = slide?.elements.findIndex((e) => e.id === selectedId) ?? -1;
  if (i < 0) return;
  const list = slide.elements;
  const [e] = list.splice(i, 1);
  const to = { front: list.length, back: 0, forward: Math.min(list.length, i + 1), backward: Math.max(0, i - 1) }[where] ?? i;
  list.splice(to, 0, e);
  markDirty();
  renderStage();
  scheduleThumbRefresh();
}

/** Change the selected object (an inspector control). */
function updateSelected(fn, { redraw = true, panel = false, coalesce = false } = {}) {
  const slide = currentSlide();
  const i = slide?.elements.findIndex((e) => e.id === selectedId) ?? -1;
  if (i < 0) return;
  fn(slide.elements[i], slide);
  slide.elements[i] = normalizeElement(slide.elements[i]);
  syncImageSide(slide);
  markDirty({ coalesce });
  if (redraw === 'full') renderStage();
  else if (redraw) redrawElement(slide.elements[i]);
  scheduleThumbRefresh();
  if (panel) renderObjectPanel();
}

/** Place a picture by preset (the picture layouts). */
function applyPlacement(e, slide, name, size = null) {
  const p = placementBox(name);
  if (!p) return;
  let box = { x: p.x, y: p.y, w: p.w, h: p.h };
  const pw = size?.width || 0;
  const ph = size?.height || 0;
  if (p.fit === 'contain' && pw && ph) box = containBox(p.x, p.y, p.w, p.h, pw, ph);
  Object.assign(e, box, { fit: p.fit, behind: p.behind });
  if (p.side !== 'none') {
    // One picture per side: the previous side picture gives way.
    slide.elements = slide.elements.filter((x) => x === e || !(x.kind === 'image' && placementOf(x) === p.side));
    slide.image_side = p.side;
  } else if (name === 'full') {
    slide.image_side = 'none';
  }
}

/* ── Pictures in ─────────────────────────────────────────────── */

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];
const extOf = (name) => String(name || '').split('.').pop().toLowerCase();
const isImageFile = (f) => (f?.type || '').startsWith('image/') || IMAGE_EXTS.includes(extOf(f?.name));
const pictureSizes = new Map(); // media id → { width, height }

async function insertPictures(blobs, placement = 'center') {
  if (!current || !currentSlide()) return;
  for (const blob of blobs) {
    try {
      const pic = await uploadPicture(current.id, blob, blob.name);
      if (!pic?.src) throw new Error('no picture');
      pictureSizes.set(mediaId(pic.src), { width: pic.width, height: pic.height });
      const slide = currentSlide();
      const e = makeElement('image', { src: pic.src, alt: String(blob.name || '').replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ') });
      applyPlacement(e, slide, placement, pic);
      addElement(e);
    } catch (err) {
      toast(err.message || t('plugin.impress.toast.pictureFailed', null, 'Could not add the picture'), { type: 'error' });
    }
  }
}

async function pickPictures() {
  const files = await pickFiles({ accept: IMAGE_EXTS.map((e) => `.${e}`).concat('image/*').join(','), multiple: true });
  if (files.length) await insertPictures(files);
}

/** The pictures the AI made (`~/Pictures/Generated`), newest first. */
async function openGeneratedPictures() {
  let entries = [];
  try {
    const res = await apiFetch('/api/files/list?path=Pictures%2FGenerated');
    entries = (res?.data?.entries || []).filter((x) => x && x.kind !== 'dir' && IMAGE_EXTS.includes(extOf(x.name)));
    entries.sort((a, b) => String(b.modified || b.mtime || b.name).localeCompare(String(a.modified || a.mtime || a.name)));
  } catch (_) { entries = []; }
  const grid = h('div', 'impress-gen-grid');
  const panel = floating({ title: t('plugin.impress.insert.generated', null, 'AI pictures'), label: t('plugin.impress.insert.generated', null, 'AI pictures'), body: [grid], key: 'impress-generated', removeOnClose: true });
  if (!entries.length) {
    grid.appendChild(emptyState({
      title: t('plugin.impress.generated.empty', null, 'No AI pictures yet'),
      body: t('plugin.impress.generated.emptyBody', null, 'Ask the assistant to make one, then pick it here.'),
    }));
  }
  for (const entry of entries.slice(0, 60)) {
    const item = controlButton();
    item.classList.add('impress-gen-item');
    item.title = entry.name;
    item.setAttribute('aria-label', entry.name);
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = `/api/files/thumb?path=${encodeURIComponent(entry.path)}&size=192`;
    item.appendChild(img);
    item.addEventListener('click', async () => {
      panel.close();
      try {
        const file = await fileFromHome(entry.path, entry.name, `image/${extOf(entry.name) === 'jpg' ? 'jpeg' : extOf(entry.name)}`);
        await insertPictures([file]);
      } catch (err) {
        toast(err.message || t('plugin.impress.toast.pictureFailed', null, 'Could not add the picture'), { type: 'error' });
      }
    });
    grid.appendChild(item);
  }
  panel.open();
}

/* ── Object inspector ────────────────────────────────────────── */

let objectPanelEl = null;

const COLOR_CHOICES = [
  ['auto', 'plugin.impress.color.auto', 'Text colour'],
  ['accent', 'plugin.impress.color.accent', 'Accent'],
  ['ink', 'plugin.impress.color.ink', 'Ink'],
  ['body', 'plugin.impress.color.body', 'Grey'],
  ['light', 'plugin.impress.color.light', 'White'],
  ['darkA', 'plugin.impress.color.dark', 'Dark'],
  ['none', 'plugin.impress.color.none', 'None'],
];

function colorSwatches(label, value, allowed, onChange) {
  const slide = currentSlide();
  const layout = SPEC.layouts[slide?.layout] || SPEC.layouts.content;
  const pal = SPEC.themes[current?.theme] || SPEC.themes.aurora;
  const options = COLOR_CHOICES.filter(([v]) => allowed.includes(v)).map(([v, key, fb]) => ({
    value: v,
    color: v === 'none' ? undefined : (v === 'auto' ? (layout.dark ? pal.onDark : pal.ink) : pal[v]),
    label: t(key, null, fb),
  }));
  const known = options.some((o) => o.value === value);
  if (!known && /^#/.test(String(value))) options.push({ value, color: value, label: value });
  return panelField(label, swatches({ label, options, value, onChange }));
}

function panelField(label, control) {
  const wrap = h('div', 'impress-field impress-obj-field');
  wrap.appendChild(h('span', 'impress-field-label', label));
  wrap.appendChild(control);
  return wrap;
}

function numberInput(value, { min, max, step = 1, onChange }) {
  const input = uiInput();
  input.type = 'number';
  input.classList.add('impress-field-input', 'impress-obj-number');
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.addEventListener('change', () => {
    const n = Number(input.value);
    if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
  });
  return input;
}

function toggleTool(iconName, label, active, onClick) {
  const btn = toolButton(iconName, label, onClick);
  btn.classList.toggle('is-active', !!active);
  btn.setAttribute('aria-pressed', String(!!active));
  return btn;
}

const KIND_LABELS = {
  image: ['plugin.impress.object.picture', 'Picture'],
  text: ['plugin.impress.object.text', 'Text box'],
  table: ['plugin.impress.object.table', 'Table'],
  rect: ['plugin.impress.object.rect', 'Rectangle'],
  ellipse: ['plugin.impress.object.ellipse', 'Ellipse'],
  line: ['plugin.impress.object.line', 'Line'],
  arrow: ['plugin.impress.object.arrow', 'Arrow'],
};

/** The selected object's settings, above the slide's own. */
function renderObjectPanel() {
  if (!objectPanelEl) return;
  const e = selectedElement();
  // While an object is selected the inspector is about it: the slide's own
  // settings step aside. On a wide window it keeps the height it had, so
  // the stage does not jump when a selection comes and goes (it scrolls).
  if (inspectorEl) {
    const wide = !inspectorEl.closest('.impress-body')?.classList.contains('is-stacked');
    if (e && wide && !inspectorEl.classList.contains('has-object')) inspectorEl.style.height = `${inspectorEl.offsetHeight}px`;
    if (!e || !wide) inspectorEl.style.height = '';
    inspectorEl.classList.toggle('has-object', !!e);
  }
  objectPanelEl.innerHTML = '';
  objectPanelEl.hidden = !e;
  const kindKey = e ? (e.kind === 'shape' ? e.shape : e.kind) : '';
  const title = inspectorEl?.querySelector('.impress-inspector-title');
  if (title) title.textContent = e ? labelOf(KIND_LABELS, kindKey) : t('plugin.impress.inspector.title', null, 'Slide');
  if (!e) return;
  const head = h('div', 'impress-obj-head');
  head.appendChild(h('span', 'impress-field-label', labelOf(KIND_LABELS, kindKey)));
  const tools = h('div', 'impress-obj-tools');
  tools.append(
    toolButton('ui/chevron-up', t('plugin.impress.object.forward', null, 'Bring forward'), () => reorderSelected('forward')),
    toolButton('ui/chevron-down', t('plugin.impress.object.backward', null, 'Send backward'), () => reorderSelected('backward')),
    toggleTool('ui/layers', t('plugin.impress.object.behind', null, 'Behind the slide text'), e.behind, () => updateSelected((x) => { x.behind = !x.behind; }, { redraw: 'full', panel: true })),
    toolButton('ui/copy', t('plugin.impress.object.duplicate', null, 'Duplicate'), duplicateSelected),
    toolButton('ui/trash', t('plugin.impress.object.delete', null, 'Delete object'), removeSelected, { danger: true }),
  );
  head.appendChild(tools);
  objectPanelEl.appendChild(head);

  const textControls = (withFill) => {
    const row = h('div', 'impress-obj-row');
    row.append(
      panelField(t('plugin.impress.object.size', null, 'Size'), numberInput(e.size || 18, { min: 6, max: 160, onChange: (n) => updateSelected((x) => { x.size = n; }) })),
      toggleTool('ui/bold', t('plugin.impress.object.bold', null, 'Bold'), e.bold, () => updateSelected((x) => { x.bold = !x.bold; }, { panel: true })),
    );
    if (e.kind === 'text') row.appendChild(toggleTool('ui/italic', t('plugin.impress.object.italic', null, 'Italic'), e.italic, () => updateSelected((x) => { x.italic = !x.italic; }, { panel: true })));
    objectPanelEl.appendChild(row);
    objectPanelEl.appendChild(panelField(t('plugin.impress.object.align', null, 'Alignment'), segmented({
      label: t('plugin.impress.object.align', null, 'Alignment'),
      value: e.align || (e.kind === 'text' ? 'left' : 'center'),
      options: [
        { value: 'left', icon: 'ui/align-left', label: t('plugin.impress.object.alignLeft', null, 'Left') },
        { value: 'center', icon: 'ui/align-center', label: t('plugin.impress.object.alignCenter', null, 'Centre') },
        { value: 'right', icon: 'ui/align-right', label: t('plugin.impress.object.alignRight', null, 'Right') },
      ],
      onChange: (v) => updateSelected((x) => { x.align = v; }),
    })));
    objectPanelEl.appendChild(colorSwatches(t('plugin.impress.object.color', null, 'Text colour'), e.color || (e.kind === 'text' ? 'auto' : 'light'),
      ['auto', 'accent', 'ink', 'body', 'light', 'darkA'], (v) => updateSelected((x) => { x.color = v; })));
    if (withFill) {
      objectPanelEl.appendChild(colorSwatches(t('plugin.impress.object.fill', null, 'Fill'), e.fill, ['none', 'accent', 'light', 'body', 'darkA', 'ink'], (v) => updateSelected((x) => { x.fill = v; })));
    }
  };

  if (e.kind === 'image') {
    objectPanelEl.appendChild(panelField(t('plugin.impress.object.placement', null, 'Picture layout'), segmented({
      label: t('plugin.impress.object.placement', null, 'Picture layout'),
      value: placementOf(e),
      options: [
        { value: 'full', label: t('plugin.impress.placement.full', null, 'Full') },
        { value: 'left', label: t('plugin.impress.placement.left', null, 'Left') },
        { value: 'right', label: t('plugin.impress.placement.right', null, 'Right') },
        { value: 'center', label: t('plugin.impress.placement.center', null, 'Framed') },
      ],
      onChange: (v) => updateSelected((x, slide) => applyPlacement(x, slide, v, pictureSizes.get(mediaId(x.src)) || naturalSize(x)), { redraw: 'full', panel: true }),
    })));
    objectPanelEl.appendChild(panelField(t('plugin.impress.object.fit', null, 'Fit'), segmented({
      label: t('plugin.impress.object.fit', null, 'Fit'),
      value: e.fit,
      options: [
        { value: 'contain', label: t('plugin.impress.fit.contain', null, 'Whole') },
        { value: 'cover', label: t('plugin.impress.fit.cover', null, 'Fill') },
      ],
      onChange: (v) => updateSelected((x) => { x.fit = v; }),
    })));
    const alt = uiInput();
    alt.classList.add('impress-field-input');
    alt.value = e.alt || '';
    alt.placeholder = t('plugin.impress.object.altPlaceholder', null, 'Describe the picture');
    alt.addEventListener('change', () => updateSelected((x) => { x.alt = alt.value.trim(); }, { redraw: false }));
    objectPanelEl.appendChild(panelField(t('plugin.impress.object.alt', null, 'Description'), alt));
  } else if (e.kind === 'text') {
    textControls(true);
    objectPanelEl.appendChild(panelField(t('plugin.impress.object.valign', null, 'Vertical'), segmented({
      label: t('plugin.impress.object.valign', null, 'Vertical'),
      value: e.valign,
      options: [
        { value: 'top', label: t('plugin.impress.valign.top', null, 'Top') },
        { value: 'middle', label: t('plugin.impress.valign.middle', null, 'Middle') },
        { value: 'bottom', label: t('plugin.impress.valign.bottom', null, 'Bottom') },
      ],
      onChange: (v) => updateSelected((x) => { x.valign = v; }),
    })));
  } else if (e.kind === 'table') {
    const row = h('div', 'impress-obj-row');
    const rowsCtl = h('div', 'impress-obj-tools');
    rowsCtl.append(
      toolButton('ui/plus', t('plugin.impress.table.addRow', null, 'Add row'), () => updateSelected((x) => {
        if (x.rows.length < MAX_TABLE_ROWS) { x.rows.push(Array(x.rows[0].length).fill('')); x.h += x.h / (x.rows.length - 1); }
      }, { panel: true })),
      toolButton('ui/minus', t('plugin.impress.table.removeRow', null, 'Remove row'), () => updateSelected((x) => {
        if (x.rows.length > 1) { x.h -= x.h / x.rows.length; x.rows.pop(); }
      }, { panel: true })),
    );
    const colsCtl = h('div', 'impress-obj-tools');
    colsCtl.append(
      toolButton('ui/plus', t('plugin.impress.table.addColumn', null, 'Add column'), () => updateSelected((x) => {
        if (x.rows[0].length < MAX_TABLE_COLS) x.rows.forEach((r) => r.push(''));
      }, { panel: true })),
      toolButton('ui/minus', t('plugin.impress.table.removeColumn', null, 'Remove column'), () => updateSelected((x) => {
        if (x.rows[0].length > 1) x.rows.forEach((r) => r.pop());
      }, { panel: true })),
    );
    row.append(
      panelField(t('plugin.impress.table.rows', null, 'Rows'), rowsCtl),
      panelField(t('plugin.impress.table.columns', null, 'Columns'), colsCtl),
    );
    objectPanelEl.appendChild(row);
    const opts = h('div', 'impress-obj-row');
    opts.append(
      panelField(t('plugin.impress.object.size', null, 'Size'), numberInput(e.size, { min: 6, max: 60, onChange: (n) => updateSelected((x) => { x.size = n; }) })),
      toggleTool('ui/heading', t('plugin.impress.table.header', null, 'Header row'), e.header, () => updateSelected((x) => { x.header = !x.header; }, { panel: true })),
    );
    objectPanelEl.appendChild(opts);
  } else if (e.kind === 'shape') {
    const line = isLine(e);
    if (!line) {
      objectPanelEl.appendChild(colorSwatches(t('plugin.impress.object.fill', null, 'Fill'), e.fill, ['none', 'accent', 'light', 'body', 'darkA', 'ink'], (v) => updateSelected((x) => { x.fill = v; })));
    }
    objectPanelEl.appendChild(colorSwatches(t('plugin.impress.object.stroke', null, 'Outline'), e.stroke, ['none', 'accent', 'ink', 'body', 'light', 'darkA'], (v) => updateSelected((x) => { x.stroke = v; })));
    objectPanelEl.appendChild(panelField(t('plugin.impress.object.strokeWidth', null, 'Outline width'),
      numberInput(e.stroke_width, { min: 0.5, max: 24, step: 0.5, onChange: (n) => updateSelected((x) => { x.stroke_width = n; }) })));
    if (!line && e.text) textControls(false);
  }
  if (e.kind !== 'image' && !isLine(e)) {
    objectPanelEl.appendChild(h('p', 'impress-hint', t('plugin.impress.object.editHint', null, 'Double-click the object to type in it.')));
  }
}

/** A stored picture's pixel size, read from its drawn image. */
function naturalSize(e) {
  const img = elementNode(e.id)?.querySelector('img');
  return img?.naturalWidth ? { width: img.naturalWidth, height: img.naturalHeight } : null;
}

/** Draw the slide strip. `reveal` cascades the thumbnails in (a deck just
 *  opened) — the debounced refresh while typing redraws without motion. */
function renderStrip({ reveal = false } = {}) {
  if (!stripEl || !current) return;
  stripEl.innerHTML = '';
  const items = [];
  current.slides.forEach((slide, i) => {
    const item = h('button', 'impress-thumb');
    item.type = 'button';
    item.dataset.index = String(i);
    if (i === selIndex) item.classList.add('is-active');
    const num = h('span', 'impress-thumb-num', String(i + 1).padStart(2, '0'));
    const frame = h('span', 'impress-thumb-frame');
    const mini = slideEl(slide, current.theme);
    mini.classList.add('impress-thumb-slide');
    frame.appendChild(mini);
    item.append(num, frame);
    item.title = t('plugin.impress.strip.thumbTitle', { n: i + 1, title: slide.title || labelOf(LAYOUT_LABELS, slide.layout) }, `${i + 1}. ${slide.title || slide.layout}`);
    item.addEventListener('click', () => selectSlide(i));
    items.push(item);
  });
  items.forEach((item) => stripEl.appendChild(item));
  fitThumbs();
  if (reveal) void listReveal(items);
}

/** Scale the 640px-wide logical slide to each thumbnail frame's real width
 *  (again when the strip changes shape: a column wide, a row stacked). */
function fitThumbs() {
  if (!stripEl) return;
  for (const item of stripEl.querySelectorAll('.impress-thumb')) {
    const frame = item.querySelector('.impress-thumb-frame');
    const mini = item.querySelector('.impress-slide');
    if (frame && mini) fitSlide(frame, mini);
  }
}

/** Scale a 640×360 logical slide to fill a container's width. */
function fitSlide(container, node) {
  node.style.transformOrigin = 'top left';
  node.style.transform = `scale(${container.clientWidth / 640})`;
}

/** Size the stage container to the largest 16:9 box that fits its wrap
 *  (width- and height-constrained; the inspector has its own row, or is a
 *  pane over it). The slide inside is then scaled by fitSlide to fill it
 *  exactly. */
function resizeStage() {
  if (!stageEl || !stageWrapEl) return;
  const gutter = 24;           // 12px horizontal inset on each side
  const vgap = 12;             // vertical breathing room around the stage
  const availW = stageWrapEl.clientWidth - gutter;
  const availH = stageWrapEl.clientHeight - vgap * 2;
  if (availW <= 0 || availH <= 0) return;
  const scale = Math.min(availW / 640, availH / 360);
  stageEl.style.width = `${Math.floor(640 * scale)}px`;
  stageEl.style.height = `${Math.floor(360 * scale)}px`;
}

function observeStageSize() {
  if (typeof ResizeObserver === 'undefined' || resizeObserver || !stageWrapEl) return;
  resizeObserver = new ResizeObserver(() => {
    resizeStage();
    if (stageSlideNode && stageEl) fitSlide(stageEl, stageSlideNode);
    fitThumbs();
  });
  resizeObserver.observe(stageWrapEl);
  if (inspectorEl) resizeObserver.observe(inspectorEl);
  if (stripEl) resizeObserver.observe(stripEl);
}

function currentSlide() {
  return current?.slides?.[selIndex] || null;
}

function renderInspector() {
  if (!current) return;
  const slide = current.slides[selIndex] || newSlide();
  layoutSelect.value = slide.layout;
  if (transitionSelect) transitionSelect.value = slide.transition;
  if (revealSelect) revealSelect.value = slide.reveal;
  fieldNotes.value = slide.notes;
}

/** Copy the selected slide's transition + bullet build onto every slide. */
function applyAnimationToAll() {
  if (!current) return;
  const source = current.slides[selIndex] || newSlide();
  for (const slide of current.slides) {
    slide.transition = source.transition;
    slide.reveal = source.reveal;
  }
  markDirty();
}

/** Debounce thumbnail redraws while the user types on the stage — the stage
 *  itself must NOT be re-rendered mid-edit or the caret/focus is lost. */
function scheduleThumbRefresh() {
  window.clearTimeout(thumbRefreshTimer);
  thumbRefreshTimer = window.setTimeout(() => {
    thumbRefreshTimer = null;
    if (current) renderStrip();
  }, 300);
}

/* ── State / persistence ────────────────────────────────────── */

/** The bar's mono meta: slide count, theme, save state. */
function setStatus(mode) {
  if (!metaEl) return;
  const n = slideCount();
  let state;
  if (mode === 'saving') state = t('plugin.impress.state.saving', null, 'Saving');
  else if (mode === 'dirty') state = t('plugin.impress.state.unsaved', null, 'Unsaved');
  else {
    const time = formatMenuTime(current?.updated_at);
    state = t('plugin.impress.state.saved', { time }, `Saved ${time}`);
  }
  metaEl.classList.toggle('is-pending', mode !== 'saved');
  metaEl.set(current ? [
    tp('plugin.impress.info.slides', n, null, `${n} slides`),
    labelOf(THEME_LABELS, current.theme),
    state,
  ] : []);
}

/* Undo/redo: every edit reaches markDirty, which records a snapshot (at
 * once for a command, after a pause while typing). See deck-state.js. */
const history = createHistory({ limit: 150 });
let historyTimer = 0;
let undoBtn = null;
let redoBtn = null;

function snapshot() {
  return { json: JSON.stringify({ title: current.title, theme: current.theme, slides: current.slides }), sel: selIndex };
}

function commitHistory() {
  window.clearTimeout(historyTimer);
  historyTimer = 0;
  if (current) history.commit(snapshot());
  syncUndoButtons();
}

function syncUndoButtons() {
  const live = current ? snapshot() : null;
  if (undoBtn) undoBtn.disabled = !current || !history.canUndo(live);
  if (redoBtn) redoBtn.disabled = !current || !history.canRedo();
}

function restoreSnapshot(snap) {
  const d = JSON.parse(snap.json);
  current.title = d.title;
  current.theme = d.theme;
  current.slides = (d.slides || []).map(normalizeSlide);
  if (!current.slides.length) current.slides.push(newSlide('title'));
  selIndex = Math.max(0, Math.min(snap.sel ?? selIndex, current.slides.length - 1));
  selectedId = null;
  editingId = null;
  if (titleInput) titleInput.value = current.title;
  if (themeSelect) themeSelect.value = current.theme;
  markDirty({ history: false });
  renderStrip();
  renderStage();
  renderInspector();
  renderObjectPanel();
  updateGlow();
  syncUndoButtons();
}

function undo() {
  if (!current) return;
  if (editingId) stopEditing();
  window.clearTimeout(historyTimer);
  historyTimer = 0;
  const snap = history.undo(snapshot());
  if (snap) restoreSnapshot(snap);
}

function redo() {
  if (!current) return;
  if (editingId) stopEditing();
  commitHistory();
  const snap = history.redo();
  if (snap) restoreSnapshot(snap);
}

function markDirty({ coalesce = false, history: record = true } = {}) {
  dirty = true;
  setStatus('dirty');
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void persist(), 1200);
  if (!record) return;
  window.clearTimeout(historyTimer);
  if (coalesce) {
    historyTimer = window.setTimeout(commitHistory, 700);
    syncUndoButtons();
  } else {
    commitHistory();
  }
}

/* Autosave sends only the slides that changed since the last save
 * (`slideDelta`); a structural change, or a deck that changed on the
 * server meanwhile, sends the whole deck. */
let savedSlides = null; // the slides as JSON, as last saved

async function persist() {
  if (!current || !dirty) return;
  dirty = false;
  window.clearTimeout(saveTimer);
  setStatus('saving');
  const deck = current;
  const title = titleInput.value.trim();
  const jsons = deck.slides.map((s) => JSON.stringify(s));
  try {
    const delta = slideDelta(savedSlides, jsons);
    let res = null;
    if (!delta.full) {
      res = await patchDeck(deck.id, {
        title,
        theme: deck.theme,
        count: jsons.length,
        changes: delta.changes.map((index) => ({ index, slide: deck.slides[index] })),
      });
    }
    if (delta.full || res?.stale) {
      res = await saveDeck(deck.id, { title, theme: deck.theme, slides: deck.slides });
    }
    if (deck !== current) return;
    savedSlides = jsons;
    current.title = title;
    current.updated_at = res?.updated_at || new Date().toISOString();
    setStatus(dirty ? 'dirty' : 'saved');
  } catch (e) {
    if (deck !== current) return;
    dirty = true;
    setStatus('dirty');
    toast(e.message || t('plugin.impress.toast.saveFailed', null, 'Save failed'), { type: 'error' });
  }
}

/* ── Open / create / delete ─────────────────────────────────── */

/** Repaint the deck's ambient glow from its slide theme (null = no deck). */
function updateGlow() {
  const theme = THEME_GLOW[current?.theme] || THEME_GLOW.aurora;
  setTileGlow(tileEl, current
    ? glowGradient(theme.accent, theme.darkB, { x: 22, y: 0, x2: 82, y2: 100 })
    : null);
}

function selectSlide(i) {
  const prev = selIndex;
  if (editingId) stopEditing();
  if (prev !== i) selectedId = null;
  renderObjectPanel();
  selIndex = Math.max(0, Math.min(i, slideCount() - 1));
  renderStrip();
  renderStage();
  renderInspector();
  updateGlow();
  if (selIndex !== prev && stageEl) void cardEnter(stageEl);
}

/** Open a deck. `keepHistory` (an AI edit of the open deck) keeps the undo
 *  steps and records the new state as one more, so the edit can be undone. */
async function openDeck(deck, { keepHistory = false } = {}) {
  const same = keepHistory && current && current.id === deck.id;
  if (same) commitHistory();
  window.clearTimeout(saveTimer);
  dirty = false;
  saveSeq++;
  try {
    const full = deck.slides != null ? deck : await fetchDeck(deck.id);
    current = {
      id: full.id,
      title: full.title,
      theme: full.theme || 'aurora',
      aspect: full.aspect || '16x9',
      slides: (full.slides || []).map(normalizeSlide),
      updated_at: full.updated_at,
    };
    savedSlides = current.slides.map((sl) => JSON.stringify(sl));
    if (current.slides.length === 0) current.slides.push(newSlide('title'));
    titleInput.value = current.title;
    themeSelect.value = current.theme;
    selIndex = same ? Math.min(selIndex, current.slides.length - 1) : 0;
    selectedId = null;
    editingId = null;
    if (same) history.commit(snapshot()); else history.reset(snapshot());
    syncUndoButtons();
    renderStrip({ reveal: !same });
    renderStage();
    renderInspector();
    renderObjectPanel();
    setStatus('saved');
    updateGlow();
    if (stageEl && !same) void cardEnter(stageEl);
  } catch (e) {
    toast(e.message || t('plugin.impress.toast.openFailed', null, 'Could not open presentation'), { type: 'error' });
  }
}

async function openNewest() {
  const list = await listDecks();
  decks = list;
  if (list.length) await openDeck(list[0]);
}

/** The deck the launcher's search handed to this window, if any. */
function takeHandOff() {
  const pending = window.__pendingPluginFocus;
  if (pending?.name !== IMPRESS_PLUGIN || typeof pending.deck_id !== 'string') return null;
  window.__pendingPluginFocus = null;
  return Date.now() - (pending.ts || 0) < 60000 ? pending.deck_id : null;
}

/** The widget's "new" hand-off (`{ new: token }`), taken once per token:
 *  the pending copy and the focus event carry the same one. */
let handledNew = null;
function takeNewHandOff(d = window.__pendingPluginFocus) {
  if (d?.name !== IMPRESS_PLUGIN || !d.new || d.new === handledNew) return false;
  if (window.__pendingPluginFocus?.name === IMPRESS_PLUGIN) window.__pendingPluginFocus = null;
  if (d.ts && Date.now() - d.ts >= 60000) return false;
  handledNew = d.new;
  return true;
}

/** Open one deck by id, saving the open one first; the newest when it is gone. */
async function openById(id) {
  if (current && dirty) await persist();
  decks = await listDecks();
  const found = decks.find((d) => d.id === id) || await fetchDeck(id).catch(() => null);
  if (found) await openDeck(found);
  else if (decks.length) await openDeck(decks[0]);
}

async function newDeck() {
  try {
    const created = await createDeck();
    await refreshDecks();
    await openDeck(created);
  } catch (e) {
    toast(e.message || t('plugin.impress.toast.createFailed', null, 'Could not create presentation'), { type: 'error' });
  }
}

async function removeCurrent() {
  if (!current) return;
  const target = current;
  if (!await confirmDialog(t('plugin.impress.dialog.deleteDeck', { title: current.title }, `Delete "${current.title}"?`))) return;
  if (current !== target || !tileEl) return;
  try {
    await deleteDeck(current.id);
    current = null;
    updateGlow();
    await refreshDecks();
    await openNewest();
  } catch (e) {
    toast(e.message || t('plugin.impress.toast.deleteFailed', null, 'Could not delete presentation'), { type: 'error' });
  }
}

async function refreshDecks() {
  try {
    decks = await listDecks();
  } catch (_) { /* keep last list */ }
}

/* ── Deck menu ──────────────────────────────────────────────── */

function ensureDeckMenu() {
  if (deckMenuPopup) return;
  deckMenuPopup = menuSurface({ className: 'impress-deck-menu', onEscape: closeDeckMenu });
  document.body.appendChild(deckMenuPopup);
}

function closeDeckMenu() {
  if (!deckMenuOpen) return;
  deckMenuOpen = false;
  deckMenuPopup?.classList.add('hidden');
  if (deckMenuBtn) deckMenuBtn.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', onDeckMenuOutside, true);
  document.removeEventListener('keydown', onDeckMenuKey, true);
}

function onDeckMenuOutside(e) {
  if (deckMenuPopup && !deckMenuPopup.contains(e.target)
    && deckMenuBtn && !deckMenuBtn.contains(e.target)) {
    closeDeckMenu();
  }
}

function onDeckMenuKey(e) {
  if (e.key === 'Escape') closeDeckMenu();
}

function renderDeckMenuItems() {
  if (!deckMenuPopup) return;
  deckMenuPopup.innerHTML = '';
  if (!decks.length) {
    const empty = h('div', 'impress-deck-menu-empty', t('plugin.impress.menu.empty', null, 'No presentations yet'));
    deckMenuPopup.appendChild(empty);
  } else {
    decks.forEach((deck) => {
      const item = menuItem({ className: 'impress-deck-menu-item' });
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      if (deck.id === current?.id) item.classList.add('is-active');

      // The first slide as a thumbnail, from the list metadata (`cover`):
      // the list never loads a deck's slides.
      const thumb = h('span', 'impress-deck-menu-thumb');
      const mini = slideEl(normalizeSlide(deck.cover || newSlide('title')), deck.theme || 'aurora');
      mini.style.transform = `scale(${56 / 640})`;
      mini.setAttribute('aria-hidden', 'true');
      thumb.appendChild(mini);
      const title = h('span', 'impress-deck-menu-title', deck.title);
      const meta = h('span', 'impress-deck-menu-time', `${deck.slide_count || 0} · ${formatMenuDate(deck.updated_at)}`);
      const check = h('span', 'impress-deck-menu-check');
      item.append(thumb, title, meta, check);
      void setIcon(check, 'ui/check', { size: 13 });

      item.addEventListener('click', () => {
        closeDeckMenu();
        if (deck.id !== current?.id) void openDeck(deck);
      });
      deckMenuPopup.appendChild(item);
    });
  }

  appendMenuFooter(deckMenuPopup, {
    prefix: 'impress-deck',
    close: closeDeckMenu,
    buttonType: true,
    items: [
      { icon: 'ui/plus', label: t('plugin.impress.menu.newDeck', null, 'New presentation'), onClick: () => void newDeck() },
      { icon: 'ui/folder-open', label: t('plugin.impress.menu.import', null, 'Import .odp or .pptx'), onClick: pickOdpFile },
      { icon: 'ui/save', label: t('plugin.impress.menu.saveNow', null, 'Save now'), onClick: () => void persist() },
      { icon: 'ui/upload', label: t('plugin.impress.menu.saveToDocuments', null, 'Save to Documents'), onClick: () => void exportAs('odp') },
      { icon: 'ui/file', label: t('plugin.impress.menu.exportPdf', null, 'Export as PDF'), onClick: () => void exportAs('pdf') },
      { icon: 'ui/download', label: t('plugin.impress.menu.exportPptx', null, 'Export as PowerPoint'), onClick: () => void exportAs('pptx') },
      { icon: 'ui/trash', label: t('plugin.impress.menu.deleteDeck', null, 'Delete presentation'), danger: true, onClick: () => void removeCurrent() },
    ],
  });
}

function openDeckMenu() {
  ensureDeckMenu();
  renderDeckMenuItems();
  deckMenuOpen = true;
  showDocumentMenu(deckMenuPopup, deckMenuBtn, onDeckMenuOutside, onDeckMenuKey);
}

function toggleDeckMenu() {
  if (deckMenuOpen) closeDeckMenu();
  else openDeckMenu();
}

/* ── Import / export ────────────────────────────────────────── */

const MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const MIME_ODP = 'application/vnd.oasis.opendocument.presentation';

async function pickOdpFile() {
  const [file] = await pickFiles({ accept: `.odp,.pptx,${MIME_ODP},${MIME_PPTX}` });
  if (file) void importOdp(file);
}

/** Import an .odp or .pptx (the plugin tells them apart by content). */
async function importOdp(file) {
  const form = new FormData();
  form.append('file', file);
  try {
    const res = await apiFetch('/api/presentations/import', { method: 'POST', body: form });
    toast(t('plugin.impress.toast.imported', { name: file.name }, `Imported ${file.name}`), { type: 'info' });
    await refreshDecks();
    const id = res?.data?.id;
    const found = id && decks.find((d) => d.id === id);
    if (found) await openDeck(found); else await openNewest();
  } catch (e) {
    toast(e.message || t('plugin.impress.toast.importFailed', null, 'Import failed: is this a valid .odp or .pptx file?'), { type: 'error' });
  }
}

/** Save the deck as a file in Documents: `odp`, `pptx` or `pdf`. */
async function exportAs(format, { name } = {}) {
  if (!current) return;
  if (editingId) stopEditing();
  if (dirty) await persist();
  const fileName = name || `${current.title || 'presentation'}.${format}`;
  try {
    const blob = format === 'pdf'
      ? await renderPdf()
      : await apiFetch(`/api/presentations/${encodeURIComponent(current.id)}/export?format=${format}`, { responseType: 'blob' });
    if (!blob) return;
    await saveOrDownload(blob, { name: fileName, dir: 'Documents', app: 'Impress' });
  } catch (e) {
    toast(e.message || t('plugin.impress.toast.exportFailed', null, 'Export failed'), { type: 'error' });
  }
}

/** The deck as a PDF blob, drawn like the stage. Null when the engine could
 *  not draw it and the slides went to the print path instead. */
async function renderPdf() {
  const deck = current;
  const media = new Map();
  for (const slide of deck.slides) {
    for (const e of slide.elements || []) {
      if (e.kind !== 'image' || !e.src || media.has(mediaId(e.src))) continue;
      try {
        const blob = await apiFetch(mediaUrl(e.src), { responseType: 'blob' });
        media.set(mediaId(e.src), await blobToDataUrl(blob));
      } catch (_) { /* a missing picture leaves its box empty */ }
    }
  }
  const render = (slide) => slideEl(slide, deck.theme, false, { mediaSrc: (src) => media.get(mediaId(src)) || '' });
  toast(t('plugin.impress.toast.exportingPdf', null, 'Making the PDF'), { type: 'info' });
  try {
    await document.fonts?.ready;
    const bytes = await slidesToPdf(deck.slides, render, { title: deck.title });
    return new Blob([bytes], { type: 'application/pdf' });
  } catch (_) {
    printSlides(deck.slides.map(render), { title: deck.title });
    toast(t('plugin.impress.toast.pdfPrint', null, 'Choose Save as PDF in the print dialog'), { type: 'info' });
    return null;
  }
}

/* ── Present mode ───────────────────────────────────────────── */

/* Input guards for the show. The overlay covers the whole screen (including the
 * toolbar button that started it), so "advance" must only fire for a press that
 * began on the overlay — and never for the click that started the show. A short
 * arm delay after the start additionally swallows the second click of an
 * impatient double-click and any stray Enter/Space, so the starting gesture can
 * never be read as "next slide". */
const PRESENT_ARM_MS = 500;
let presentPressFromOverlay = false;
let presentArmedAt = 0;

/** True during the brief window right after the show starts. */
function presentInputLocked() {
  return performance.now() - presentArmedAt < PRESENT_ARM_MS;
}

function ensurePresentEl() {
  if (presentEl) return;
  presentEl = h('div', 'impress-present hidden');
  // Focusable so the show owns the keyboard: without this, the toolbar's
  // Present button keeps focus and Space/Enter re-trigger it (restarting the
  // deck) instead of advancing.
  presentEl.tabIndex = -1;
  presentEl.addEventListener('pointerdown', (e) => {
    presentPressFromOverlay = presentEl.contains(e.target) && !inPresentControls(e.target);
  });
  presentEl.addEventListener('pointercancel', () => { presentPressFromOverlay = false; });
  presentEl.addEventListener('keydown', onPresentKey);
  presentEl.addEventListener('click', (e) => {
    const fromOverlay = presentPressFromOverlay && presentEl.contains(e.target);
    presentPressFromOverlay = false;
    if (!fromOverlay || inPresentControls(e.target)) return;
    if (e.detail > 1) return;      // 2nd click of a double-click on Present
    if (presentInputLocked()) return;
    nextSlide();
  });

  // Keep the full-screen button (and the slide's fit) in sync when the user
  // enters/leaves full screen with the button, Esc/F11, or resizes the window.
  document.addEventListener('fullscreenchange', onPresentViewportChange);
  window.addEventListener('resize', onPresentViewportChange);
  // The show is a window-sized preview inside the tile; only the full-screen
  // control promotes it to the browser's top layer.
  tileEl.appendChild(presentEl);
}

/** Re-fit the show after a viewport change (window resize, full screen). */
function onPresentViewportChange() {
  syncPresentFullBtn();
  fitPresentSlide();
  // Leaving/entering full screen relayouts a frame later in some browsers.
  requestAnimationFrame(fitPresentSlide);
}

/** Scale the current slide to fill the overlay. The 640×360 slide is the
 *  logical canvas; the transform is inline so it must be re-applied on every
 *  size change (and never while the overlay is hidden, where it measures 0). */
function fitPresentSlide() {
  const node = presentEl?.querySelector('.impress-present-stage > .impress-slide');
  if (!node) return;
  const w = presentEl.clientWidth;
  const h = presentEl.clientHeight;
  if (!w || !h) return;   // hidden — the stylesheet's scale(1) stands in
  node.style.transformOrigin = 'center center';
  node.style.transform = `scale(${Math.min(w / 640, h / 360)})`;
}

/** The overlay's control bar: back to the editor + real (browser) full screen. */
function buildPresentControls() {
  const controls = h('div', 'impress-present-controls');
  const control = (iconName, label, onClick) => {
    const btn = button({ icon: iconName, variant: 'ghost', onClick });
    btn.classList.add('ui-btn--icon', 'impress-present-btn');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    // A control press is not a "next slide" press.
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => e.stopPropagation());
    controls.appendChild(btn);
    return btn;
  };
  control('ui/arrow-left', t('plugin.impress.present.backToEditor', null, 'Back to the editor'), stopPresent);
  presentFullBtn = control('ui/expand', t('plugin.impress.present.fullScreen', null, 'Full screen'), togglePresentFullscreen);
  syncPresentFullBtn();
  return controls;
}

/** True when `target` is one of the overlay's own controls. */
function inPresentControls(target) {
  const controls = presentEl?.querySelector('.impress-present-controls');
  return !!(controls && target && controls.contains(target));
}

function startPresent() {
  if (!current || !slideCount()) return;
  ensurePresentEl();
  presentPressFromOverlay = false;
  presentArmedAt = performance.now();
  presentIndex = 0;
  presentStep = 0;
  presentFrags = [];
  // Show the overlay *before* rendering: the slide is scaled from the
  // overlay's measured size, and a `display: none` overlay measures 0 — which
  // rendered slide 1 at scale(0), i.e. an apparently blank first slide.
  presentEl.classList.remove('hidden');
  renderPresent();
  presentEl.focus({ preventScroll: true });
}

function stopPresent() {
  if (presentIndex < 0) return;
  presentIndex = -1;
  presentStep = 0;
  presentFrags = [];
  presentPressFromOverlay = false;
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  presentEl?.classList.add('hidden');
  syncPresentFullBtn();
  presentBtn?.focus({ preventScroll: true });
}

/** Keyboard while presenting. Bound to the overlay (which holds focus), so the
 *  rest of the app keeps its own keys while the preview is up. */
function onPresentKey(e) {
  if (presentIndex < 0) return;
  const k = e.key;
  if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' || k === ' ' || k === 'Enter') {
    e.preventDefault();
    if (!presentInputLocked()) nextSlide();
  } else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp') {
    e.preventDefault();
    if (!presentInputLocked()) prevSlide();
  } else if (k === 'Escape') {
    // In full screen the browser consumes the first Esc to leave it.
    e.preventDefault();
    stopPresent();
  }
}

/** Toggle real browser full screen for the show. */
async function togglePresentFullscreen() {
  if (!presentEl) return;
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await presentEl.requestFullscreen({ navigationUI: 'hide' });
  } catch (_) {
    toast(t('plugin.impress.present.blocked', null, 'Full screen was blocked by the browser'), { type: 'info' });
  }
  syncPresentFullBtn();
}

function syncPresentFullBtn() {
  if (!presentFullBtn) return;
  const full = !!document.fullscreenElement;
  presentFullBtn.classList.toggle('is-active', full);
  presentFullBtn.title = full
    ? t('plugin.impress.present.exitFullScreen', null, 'Exit full screen')
    : t('plugin.impress.present.fullScreen', null, 'Full screen');
  presentFullBtn.setAttribute('aria-label', full
    ? t('plugin.impress.present.exitFullScreen', null, 'Exit full screen')
    : t('plugin.impress.present.fullScreen', null, 'Full screen'));
}

function renderPresent() {
  if (!presentEl || presentIndex < 0) return;
  presentEl.innerHTML = '';
  const slide = current.slides[presentIndex];
  presentFrags = [];
  presentStep = 0;
  if (slide) {
    const node = slideEl(slide, current.theme);
    // The slide carries the fit-to-screen scale as an inline transform, so the
    // entrance animation must run on a wrapper — a CSS animation on the slide
    // itself would override `scale()` and blow the layout up to 640×360.
    const stage = h('div', 'impress-present-stage');
    presentEl.dataset.transition = TRANSITIONS.includes(slide.transition) ? slide.transition : 'none';
    stage.appendChild(node);
    presentEl.appendChild(stage);
    fitPresentSlide();

    // Progressive bullet build: bullets start hidden and arrive one advance at
    // a time (`reveal: 'bullets'`). Hidden keeps layout stable (opacity only).
    presentFrags = slide.reveal === 'bullets'
      ? [...node.querySelectorAll('.impress-slide-bullet')]
      : [];
    revealFragments(0);
  }
  const count = h('div', 'impress-present-count', `${String(presentIndex + 1).padStart(2, '0')} / ${String(slideCount()).padStart(2, '0')}`);
  presentEl.appendChild(count);
  presentEl.appendChild(buildPresentControls());
}

/** Show the first `n` bullet fragments of the current slide. */
function revealFragments(n) {
  presentStep = Math.max(0, Math.min(n, presentFrags.length));
  presentFrags.forEach((frag, i) => frag.classList.toggle('is-hidden', i >= presentStep));
}

function nextSlide() {
  // A slide with a bullet build spends one advance per bullet first.
  if (presentStep < presentFrags.length) {
    revealFragments(presentStep + 1);
    return;
  }
  if (presentIndex < slideCount() - 1) {
    presentIndex++;
    renderPresent();
  } else {
    stopPresent();
  }
}

function prevSlide() {
  // Step back through a bullet build before leaving the slide.
  if (presentStep > 0) {
    revealFragments(presentStep - 1);
    return;
  }
  if (presentIndex > 0) {
    presentIndex--;
    renderPresent();
    // Arriving from the right, the previous slide shows in full.
    revealFragments(presentFrags.length);
  }
}

/* ── Insert menu, keys, drops ────────────────────────────────── */

let insertBtn = null;
let insertPopup = null;
let insertOpen = false;

function closeInsertMenu() {
  if (!insertOpen) return;
  insertOpen = false;
  insertPopup?.classList.add('hidden');
  insertBtn?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', onInsertOutside, true);
  document.removeEventListener('keydown', onInsertKey, true);
}

function onInsertOutside(e) {
  if (insertPopup && !insertPopup.contains(e.target) && insertBtn && !insertBtn.contains(e.target)) closeInsertMenu();
}

function onInsertKey(e) {
  if (e.key === 'Escape') closeInsertMenu();
}

function toggleInsertMenu() {
  if (insertOpen) { closeInsertMenu(); return; }
  if (!current) return;
  if (!insertPopup) {
    insertPopup = menuSurface({ className: 'impress-deck-menu impress-insert-menu', onEscape: closeInsertMenu });
    document.body.appendChild(insertPopup);
  }
  insertPopup.innerHTML = '';
  const entries = [
    ['picture', 'ui/image', t('plugin.impress.insert.picture', null, 'Picture from Files')],
    ['generated', 'ui/magic-wand', t('plugin.impress.insert.generated', null, 'AI pictures')],
    ['table', 'ui/grid', t('plugin.impress.insert.table', null, 'Table')],
    ['text', 'ui/type', t('plugin.impress.insert.text', null, 'Text box')],
    ['rect', 'ui/marquee-rect', t('plugin.impress.object.rect', null, 'Rectangle')],
    ['ellipse', 'ui/marquee-ellipse', t('plugin.impress.object.ellipse', null, 'Ellipse')],
    ['line', 'ui/minus', t('plugin.impress.object.line', null, 'Line')],
    ['arrow', 'ui/forward', t('plugin.impress.object.arrow', null, 'Arrow')],
  ];
  for (const [kind, iconName, label] of entries) {
    const item = menuItem({ className: 'impress-deck-menu-item impress-insert-item', onClick: () => { closeInsertMenu(); insertObject(kind); } });
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    const ic = h('span', 'impress-deck-menu-foot-icon');
    void setIcon(ic, iconName, { size: 15 });
    item.append(ic, h('span', 'impress-deck-menu-title', label));
    insertPopup.appendChild(item);
  }
  insertOpen = true;
  showDocumentMenu(insertPopup, insertBtn, onInsertOutside, onInsertKey);
}

/** The window's keys: slides, objects, undo/redo. */
function onTileKey(e) {
  if (presentIndex >= 0) return;
  const mod = e.ctrlKey || e.metaKey;
  const active = document.activeElement;
  const tag = (active?.tagName || '').toLowerCase();
  const inField = ['input', 'textarea', 'select'].includes(tag);
  const key = e.key.toLowerCase();
  if (mod && !e.altKey && (key === 'z' || key === 'y') && !inField) {
    e.preventDefault();
    if (key === 'y' || e.shiftKey) redo(); else undo();
    return;
  }
  if (inField || active?.isContentEditable) return;
  const sel = selectedElement();
  if (sel) {
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSelected(); return; }
    if (e.key === 'Escape') { e.preventDefault(); selectElement(null); return; }
    if (e.key === 'Enter' && sel.kind !== 'image' && !isLine(sel)) { e.preventDefault(); startEditing(sel.id); return; }
    if (mod && key === 'd') { e.preventDefault(); duplicateSelected(); return; }
    if (mod && (key === 'c' || key === 'x')) {
      clipboardEl = JSON.parse(JSON.stringify(sel));
      if (key === 'x') removeSelected();
      e.preventDefault();
      return;
    }
    const step = e.shiftKey ? 10 : 1;
    const nudge = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (nudge) {
      e.preventDefault();
      updateSelected((x) => { x.x += nudge[0]; x.y += nudge[1]; }, { coalesce: true });
      return;
    }
  }
  if (mod && key === 'v' && clipboardEl) {
    e.preventDefault();
    addElement(normalizeElement({ ...JSON.parse(JSON.stringify(clipboardEl)), id: newElementId(), x: clipboardEl.x + 16, y: clipboardEl.y + 16 }));
    clipboardEl = { ...clipboardEl, x: clipboardEl.x + 16, y: clipboardEl.y + 16 };
    return;
  }
  if (e.key === 'ArrowRight') { e.preventDefault(); selectSlide(selIndex + 1); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); selectSlide(selIndex - 1); }
}

/** Pictures dropped on the stage (from Files or the desktop) or pasted. */
function wireStageDrops(wrap) {
  const accepts = (e) => {
    const types = [...(e.dataTransfer?.types || [])];
    return types.includes(SHINY_FILE_MIME) || types.includes('Files');
  };
  wrap.addEventListener('dragover', (e) => {
    if (!accepts(e) || !current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    tileEl?.classList.add('is-dropping');
  });
  wrap.addEventListener('dragleave', (e) => {
    if (!wrap.contains(e.relatedTarget)) tileEl?.classList.remove('is-dropping');
  });
  wrap.addEventListener('drop', (e) => {
    if (!accepts(e) || !current) return;
    e.preventDefault();
    tileEl?.classList.remove('is-dropping');
    const shiny = e.dataTransfer.getData(SHINY_FILE_MIME);
    void (async () => {
      let files = [...(e.dataTransfer.files || [])];
      if (shiny) {
        try {
          const { path, name } = JSON.parse(shiny);
          if (IMAGE_EXTS.includes(extOf(name))) files = [await fileFromHome(path, name, `image/${extOf(name) === 'jpg' ? 'jpeg' : extOf(name)}`)];
          else if (/\.(odp|pptx)$/i.test(name)) { await importFromFiles(path, name); return; }
          else files = [];
        } catch (_) { files = []; }
      }
      const pictures = files.filter(isImageFile);
      if (pictures.length) await insertPictures(pictures);
      else toast(t('plugin.impress.toast.dropUnsupported', null, 'Drop pictures on the slide'), { type: 'info' });
    })();
  });
  tileEl.addEventListener('paste', (e) => {
    const active = document.activeElement;
    if (active?.isContentEditable || ['input', 'textarea'].includes((active?.tagName || '').toLowerCase())) return;
    const pics = [...(e.clipboardData?.files || [])].filter(isImageFile);
    if (!pics.length || !current) return;
    e.preventDefault();
    void insertPictures(pics);
  });
}

/** The window's own layout rules for the objects (scoped, see plugin.css). */
function ensureStylesheet() {
  const id = 'impress-plugin-css';
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = '/plugins/impress/plugin.css';
  document.head.appendChild(link);
}

/* ── Tile lifecycle ─────────────────────────────────────────── */

/** Create the Impress tile element (the plugin's window container). */
export function mountImpressTile() {
  if (tileEl) return tileEl;
  ensureStylesheet();

  tileEl = document.createElement('section');
  tileEl.className = 'tile impress-tile';
  tileEl.dataset.plugin = IMPRESS_PLUGIN;

  /* Window bar: deck menu + title + mono meta, theme, New, Present */
  const bar = toolbar([], { className: 'impress-bar' });
  bar.dataset.windowBar = '';

  deckMenuBtn = menuButton({ icon: 'ui/present', label: t('plugin.impress.toolbar.presentations', null, 'Presentations'), onClick: toggleDeckMenu, className: 'impress-deck-btn' });

  titleInput = uiInput();
  titleInput.classList.add('impress-title');
  titleInput.type = 'text';
  titleInput.placeholder = t('plugin.impress.toolbar.titlePlaceholder', null, 'Untitled');
  titleInput.maxLength = 120;
  titleInput.autocomplete = 'off';
  titleInput.addEventListener('change', () => {
    if (current) {
      current.title = titleInput.value.trim();
      markDirty();
    }
  });

  metaEl = metaLine([], 'impress-meta');

  const spacer = h('span', 'tile-bar-spacer');

  themeSelect = selectControl();
  themeSelect.classList.add('impress-theme');
  // A narrow window folds the theme picker whole into the More menu.
  themeSelect.dataset.foldable = '';
  themeSelect.title = t('plugin.impress.toolbar.theme', null, 'Theme');
  themeSelect.setAttribute('aria-label', t('plugin.impress.toolbar.theme', null, 'Theme'));
  for (const name of THEMES) {
    const opt = document.createElement('option');
    opt.value = name;
    opt.textContent = labelOf(THEME_LABELS, name);
    themeSelect.appendChild(opt);
  }
  themeSelect.addEventListener('change', () => {
    if (!current) return;
    current.theme = themeSelect.value;
    markDirty();
    renderStage();
    renderStrip();
    updateGlow();
  });

  // Present is the window's one labelled action; New is an icon beside it.
  const newBtn = toolButton('ui/file', t('plugin.impress.toolbar.newDeck', null, 'New presentation'), () => void newDeck(), { className: 'impress-new' });

  presentBtn = button({ label: t('plugin.impress.toolbar.present', null, 'Present'), icon: 'ui/present', iconSize: 14, variant: 'ghost', size: 'sm', arrow: true, onClick: startPresent });
  presentBtn.classList.add('impress-present-pill');

  // Narrow: the inspector is a pane over the stage, opened from here. Wide,
  // it sits under the stage and the button steps out of the bar.
  inspectorBtn = toolButton('ui/properties', t('plugin.impress.toolbar.inspector', null, 'Slide settings'),
    () => nav?.show('inspector'), { className: 'impress-inspector-btn' });
  inspectorBtn.dataset.keep = '';
  inspectorBtn.hidden = true;

  undoBtn = toolButton('ui/undo', t('plugin.impress.toolbar.undo', null, 'Undo'), undo, { className: 'impress-undo' });
  redoBtn = toolButton('ui/redo', t('plugin.impress.toolbar.redo', null, 'Redo'), redo, { className: 'impress-redo' });
  undoBtn.disabled = true;
  redoBtn.disabled = true;
  insertBtn = menuButton({ icon: 'ui/shape', label: t('plugin.impress.toolbar.insert', null, 'Insert'), onClick: toggleInsertMenu, className: 'impress-insert-btn' });

  // Phone: Add slide sits in the bar (the inspector, which holds it on a
  // wide window, is a pane there). Early in the bar so it is the last to fold.
  const addSlideBtn = toolButton('ui/plus', t('plugin.impress.ops.addSlide', null, 'Add slide'), addSlide, { className: 'impress-add-slide' });
  addSlideBtn.hidden = document.documentElement.dataset.phone !== '1';

  bar.append(deckMenuBtn, titleInput, metaEl, spacer, addSlideBtn, undoBtn, redoBtn, insertBtn, themeSelect, presentBtn, newBtn, inspectorBtn);
  tileEl.appendChild(bar);

  /* Body: strip + stage + inspector (a grid while wide, a stack while narrow) */
  const body = h('div', 'impress-body');

  stripEl = h('div', 'impress-strip');

  const stageWrap = h('div', 'impress-stage-wrap');
  stageWrapEl = stageWrap;
  stageEl = h('div', 'impress-stage');
  stageEl.tabIndex = -1;
  stageEl.appendChild(emptyState({
    title: t('plugin.impress.empty.noDeck', null, 'No presentation'),
    body: t('plugin.impress.empty.noDeckBody', null, 'Create one, or ask the AI to build a deck.'),
  }));
  stageWrap.appendChild(stageEl);

  const inspector = buildInspector();
  inspectorEl = inspector;

  body.append(stripEl, stageWrap, inspector);
  tileEl.appendChild(body);

  nav = paneStack(body, {
    panes: [
      { id: 'stage', el: stageWrap },
      { id: 'inspector', el: inspector },
    ],
    onChange: ({ stacked }) => { if (inspectorBtn) inspectorBtn.hidden = !stacked; },
  });

  // Keyboard: left/right move slides (ignore when typing in a field). While
  // presenting, the overlay owns the keyboard (it lives on <body>).
  tileEl.addEventListener('keydown', onTileKey);
  wireStageDrops(stageWrap);

  observeStageSize();
  if (takeNewHandOff()) void newDeck();
  else {
    const handed = takeHandOff();
    void (handed ? openById(handed) : openNewest());
  }
  updateGlow();
  return tileEl;
}

function buildInspector() {
  const panel = h('div', 'impress-inspector');

  // The head is the pane's bar: the stack prepends Back to it while the
  // inspector is a pane; a wide window never shows it.
  const head = h('div', 'impress-inspector-head');
  head.dataset.paneBar = '';
  head.appendChild(h('span', 'impress-inspector-title', t('plugin.impress.inspector.title', null, 'Slide')));
  panel.appendChild(head);

  // The selected object's settings (hidden while nothing is selected).
  objectPanelEl = h('div', 'impress-obj');
  objectPanelEl.hidden = true;
  panel.appendChild(objectPanelEl);

  const layoutField = field(t('plugin.impress.inspector.layout', null, 'Layout'), () => {
    layoutSelect = selectControl();
    layoutSelect.classList.add('impress-field-input');
    for (const l of LAYOUTS) {
      const opt = document.createElement('option');
      opt.value = l;
      opt.textContent = labelOf(LAYOUT_LABELS, l);
      layoutSelect.appendChild(opt);
    }
    layoutSelect.addEventListener('change', () => {
      if (!current) return;
      current.slides[selIndex].layout = layoutSelect.value;
      markDirty();
      renderStage();
      renderStrip();
    });
    return layoutSelect;
  });
  panel.appendChild(layoutField);

  // Animation: transition on entry + bullet build, both per slide.
  const animation = h('div', 'impress-anim');
  const animField = (label, options, labels, onChange) => {
    const wrap = h('div', 'impress-field');
    wrap.appendChild(h('label', 'impress-field-label', label));
    const select = selectControl();
    select.classList.add('impress-field-input');
    for (const value of options) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = labels[value] ? t(labels[value].labelKey) : value;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => onChange(select.value));
    wrap.appendChild(select);
    return { wrap, select };
  };

  const transitionField = animField(t('plugin.impress.inspector.transition', null, 'Transition'), TRANSITIONS, TRANSITION_LABELS, (value) => {
    if (!current) return;
    current.slides[selIndex].transition = value;
    markDirty();
  });
  transitionSelect = transitionField.select;
  animation.appendChild(transitionField.wrap);

  const revealField = animField(t('plugin.impress.inspector.bullets', null, 'Bullets'), REVEALS, REVEAL_LABELS, (value) => {
    if (!current) return;
    current.slides[selIndex].reveal = value;
    markDirty();
  });
  revealSelect = revealField.select;
  animation.appendChild(revealField.wrap);

  // Applying the current slide's animation to the whole deck is the common
  // case — a per-slide-only editor would mean 20 edits for a 20-slide deck.
  const applyAll = button({
    icon: 'ui/loop',
    iconSize: 14,
    variant: 'ghost',
    size: 'sm',
    onClick: () => applyAnimationToAll(),
  });
  applyAll.classList.add('impress-anim-apply');
  applyAll.title = t('plugin.impress.inspector.applyAll', null, 'Apply this transition and bullet build to every slide');
  applyAll.setAttribute('aria-label', t('plugin.impress.inspector.applyAllLabel', null, 'Apply to all slides'));
  animation.appendChild(applyAll);

  panel.appendChild(animation);

  // Speaker notes are the one field that has no on-slide home.
  fieldNotes = buildField(t('plugin.impress.inspector.speakerNotes', null, 'Speaker notes'), 'textarea');
  const notesInput = fieldNotes.querySelector('textarea');
  notesInput.rows = 3;
  notesInput.style.resize = 'none';
  notesInput.addEventListener('input', () => {
    if (!current) return;
    current.slides[selIndex].notes = notesInput.value;
    markDirty({ coalesce: true });
  });
  panel.appendChild(fieldNotes);

  // Hint + slide operations.
  panel.appendChild(h('p', 'impress-hint', t('plugin.impress.inspector.hint', null, 'Click any text on the slide to edit it directly.')));

  // Slide operations: small grey pills; "Add slide" carries its label (on a
  // phone the library shows the icon alone).
  const ops = h('div', 'impress-ops');
  const opBtn = (iconName, label, onClick, { danger = false, text = false } = {}) => {
    const btn = button({ icon: iconName, iconSize: 14, label: text ? label : undefined, variant: 'ghost', size: 'sm', onClick });
    btn.classList.add('impress-op');
    if (!text) btn.classList.add('impress-op--icon');
    if (danger) btn.classList.add('impress-op--danger');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    return btn;
  };
  ops.append(
    opBtn('ui/plus', t('plugin.impress.ops.addSlide', null, 'Add slide'), addSlide, { text: true }),
    opBtn('ui/chevron-left', t('plugin.impress.ops.moveUp', null, 'Move up'), () => moveSlide(-1)),
    opBtn('ui/chevron-right', t('plugin.impress.ops.moveDown', null, 'Move down'), () => moveSlide(1)),
    opBtn('ui/trash', t('plugin.impress.ops.deleteSlide', null, 'Delete slide'), removeSlide, { danger: true }),
  );
  panel.appendChild(ops);

  return panel;
}

/** Build a labelled form field (used for the layout selector + notes). */
function buildField(label, kind) {
  const control = kind === 'textarea' ? uiTextarea({ rows: 4 }) : uiInput();
  control.classList.add('impress-field-input');
  control.autocomplete = 'off';
  return field(label, () => control);
}

function field(label, make) {
  const wrap = uiField({ label, control: make() });
  wrap.classList.add('impress-field');
  return wrap;
}

function addSlide() {
  if (!current) return;
  current.slides.push(newSlide('content'));
  selIndex = current.slides.length - 1;
  markDirty();
  renderStrip();
  renderStage();
  renderInspector();
  // Stacked: the new slide is on the stage, under the inspector — show it.
  nav?.back();
  if (stageEl) void cardEnter(stageEl);
}

function removeSlide() {
  if (!current) return;
  if (current.slides.length <= 1) {
    current.slides = [newSlide('title')];
  } else {
    current.slides.splice(selIndex, 1);
  }
  selIndex = Math.min(selIndex, current.slides.length - 1);
  markDirty();
  renderStrip();
  renderStage();
  renderInspector();
}

function moveSlide(delta) {
  if (!current) return;
  const to = selIndex + delta;
  if (to < 0 || to >= current.slides.length) return;
  const arr = current.slides;
  [arr[selIndex], arr[to]] = [arr[to], arr[selIndex]];
  selIndex = to;
  markDirty();
  renderStrip();
}

/** Deactivated mid-edit: flush, drop the window. */
export function unmountImpressTile() {
  if (current && dirty) void persist();
  stopPresent();
  presentEl?.remove();
  document.removeEventListener('fullscreenchange', onPresentViewportChange);
  window.removeEventListener('resize', onPresentViewportChange);
  window.clearTimeout(thumbRefreshTimer);
  resizeObserver?.disconnect();
  nav?.destroy();
  nav = null;
  inspectorBtn = null;
  closeInsertMenu();
  insertPopup?.remove();
  insertPopup = null;
  insertBtn = null;
  undoBtn = null;
  redoBtn = null;
  objectPanelEl = null;
  selectedId = null;
  editingId = null;
  drag = null;
  window.clearTimeout(historyTimer);
  tileEl?.remove();
  tileEl = null;
  stripEl = null;
  stageEl = null;
  presentEl = null;
  stageWrapEl = null;
  inspectorEl = null;
  stageSlideNode = null;
  resizeObserver = null;
  deckMenuBtn = null;
  presentBtn = null;
  presentPressFromOverlay = false;
  titleInput = null;
  themeSelect = null;
  metaEl = null;
  layoutSelect = null;
  transitionSelect = null;
  revealSelect = null;
  fieldNotes = null;
  presentStep = 0;
  presentFrags = [];
  presentFullBtn = null;
  thumbRefreshTimer = null;
}

/** The tile element (or null when the Impress window is not mounted). */
export function getImpressTileElement() {
  return tileEl;
}

/* ── AI wiring ──────────────────────────────────────────────── */

function onAgentActions(e) {
  const actions = e.detail || [];
  const slideActions = actions.filter((a) => /^slide_/.test(a?.action || ''));
  if (!slideActions.length) return;

  // Always surface the Impress window when the AI touches presentations.
  window.dispatchEvent(new CustomEvent('plugin:focus', { detail: { name: IMPRESS_PLUGIN } }));

  const created = slideActions.some((a) => a.action === 'slide_create' && a.result === 'ok');
  const wrote = slideActions.some((a) => /^slide_(write|edit|image|table|shape|element)$/.test(a.action) && a.result === 'ok');
  const exports = slideActions.filter((a) => a.action === 'slide_export' && a.result === 'ok' && a.data?.format);
  const imported = slideActions.find((a) => a.action === 'slide_import' && a.result === 'ok');
  if (exports.length) void runExports(exports);
  const read = slideActions.some((a) => a.action === 'slide_read' && a.result === 'ok');
  const deleted = slideActions.some((a) => a.action === 'slide_delete' && a.result === 'ok');

  const touchedId = slideActions
    .map((a) => a.data?.deck_id)
    .find((id) => !!id);

  if (created || imported) {
    void refreshDecks().then(() => window.setTimeout(() => {
      if (dirty) return; // never clobber the user's unsaved edits
      if (touchedId) {
        const found = decks.find((d) => d.id === touchedId);
        if (found) void openDeck(found);
      } else {
        void openNewest();
      }
    }, 250));
  } else if (wrote || read || deleted) {
    void (async () => {
      // Do NOT persist a stale local deck over an AI write to the SAME deck —
      // that would clobber the AI's changes with the user's old slides.
      if (dirty && !(wrote && touchedId === current?.id)) await persist();
      await refreshDecks();
      if (touchedId && current?.id !== touchedId) {
        const found = decks.find((d) => d.id === touchedId);
        if (found) void openDeck(found);
      } else if (wrote && current) {
        const full = decks.find((d) => d.id === current.id);
        if (full) void openDeck(full, { keepHistory: true });
      } else if (deleted) {
        void openNewest();
      }
    })();
  }
}

/** The AI's `slide_export`: the window saves the file to Documents. */
async function runExports(exports) {
  for (const ex of exports) {
    const { deck_id: deckId, format, filename } = ex.data;
    try {
      if (format === 'pdf') {
        if (!getImpressTileElement()) mountImpressTile();
        // The PDF is drawn from the deck as the window shows it.
        for (let i = 0; i < 40 && !current; i++) await new Promise((r) => setTimeout(r, 100));
        if (current?.id !== deckId) {
          await refreshDecks();
          const found = decks.find((d) => d.id === deckId);
          if (found) await openDeck(found);
        }
        await exportAs('pdf', { name: filename });
      } else if (ex.data.url) {
        const blob = await apiFetch(ex.data.url, { responseType: 'blob' });
        await saveOrDownload(blob, { name: filename || `presentation.${format}`, dir: 'Documents', app: 'Impress' });
      }
    } catch (err) {
      toast(err.message || t('plugin.impress.toast.exportFailed', null, 'Export failed'), { type: 'error' });
    }
  }
}

async function importFromFiles(path, name) {
  try {
    if (!getImpressTileElement()) mountImpressTile();
    const file = await fileFromHome(path, name, /\.pptx$/i.test(name) ? MIME_PPTX : MIME_ODP);
    await importOdp(file);
  } catch (e) {
    toast(e.message || t('plugin.impress.toast.openFileFailed', null, 'Could not open file'), { type: 'error' });
  }
}

let wired = false;
export function wireImpressEvents() {
  if (wired) return;
  wired = true;
  window.addEventListener('agent:actions', onAgentActions);
  window.addEventListener('plugin:focus', (e) => {
    const d = e.detail;
    if (d?.name === IMPRESS_PLUGIN && tileEl && takeNewHandOff(d)) { void newDeck(); return; }
    if (d?.name !== IMPRESS_PLUGIN || typeof d.deck_id !== 'string' || !tileEl) return;
    if (window.__pendingPluginFocus?.name === IMPRESS_PLUGIN) window.__pendingPluginFocus = null;
    if (d.deck_id !== current?.id) void openById(d.deck_id).catch(() => {});
  });
  onOpenFromFiles(IMPRESS_PLUGIN, (d) => importFromFiles(d.path, d.name));
  window.addEventListener('beforeunload', (e) => {
    if (current && dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

/** Entries core splices into this window's right-click menu (PLUGINS.md §19).
 *  Core supplies the surrounding separators + window management. */
export function impressContextMenu(ctx) {
  const hasDeck = !!current;
  const presenting = presentIndex >= 0;
  return [
    { type: 'item', label: t('plugin.impress.ctx.newDeck', null, 'New presentation'), icon: 'ui/plus', onClick: () => void newDeck() },
    { type: 'item', label: t('plugin.impress.ctx.addSlide', null, 'Add slide'), icon: 'ui/plus', disabled: !hasDeck, onClick: () => addSlide() },
    { type: 'item', label: t('plugin.impress.ctx.saveNow', null, 'Save now'), icon: 'ui/save', disabled: !hasDeck || !dirty, onClick: () => void persist() },
    { type: 'item', label: t('plugin.impress.insert.picture', null, 'Picture from Files'), icon: 'ui/image', disabled: !hasDeck, onClick: () => insertObject('picture') },
    { type: 'item', label: t('plugin.impress.toolbar.undo', null, 'Undo'), icon: 'ui/undo', disabled: !hasDeck || !history.canUndo(snapshot()), onClick: undo },
    { type: 'item', label: t('plugin.impress.toolbar.redo', null, 'Redo'), icon: 'ui/redo', disabled: !hasDeck || !history.canRedo(), onClick: redo },
    { type: 'item', label: t('plugin.impress.menu.exportPdf', null, 'Export as PDF'), icon: 'ui/file', disabled: !hasDeck, onClick: () => void exportAs('pdf') },
    { type: 'separator' },
    {
      type: 'item',
      label: presenting ? t('plugin.impress.ctx.stopPresenting', null, 'Stop presenting') : t('plugin.impress.ctx.present', null, 'Present'),
      icon: 'ui/present',
      disabled: !hasDeck,
      onClick: () => (presenting ? stopPresent() : startPresent()),
    },
    { type: 'separator' },
    { type: 'item', label: t('plugin.impress.ctx.deleteDeck', null, 'Delete presentation'), icon: 'ui/trash', danger: true, disabled: !hasDeck, onClick: () => void removeCurrent() },
  ];
}

/** Read-only slide drawing, for tests and previews. */
export function renderSlide(slide, theme = 'aurora') {
  return slideEl(normalizeSlide(slide), theme);
}

export default {
  name: 'impress',
  icon: 'ui/present',
  mount: mountImpressTile,
  unmount: unmountImpressTile,
  getElement: getImpressTileElement,
  wireEvents: wireImpressEvents,
  contextMenu: impressContextMenu,
};
