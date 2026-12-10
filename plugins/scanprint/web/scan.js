/**
 * Scan & Print: the Scan section.
 *
 * The server does the work (`src/sane.rs`, `src/pages.rs`,
 * `src/scan_routes.rs`): it lists the scanners, reads a scanner's options,
 * runs `scanimage`, keeps the pages until they are saved and writes the PDF
 * or images into Documents/Scans. This draws it:
 *
 * - the settings: scanner, source (glass or feeder), colour, resolution and
 *   the file type;
 * - the preview of the whole glass with a crop frame to drag (a scan from the
 *   glass takes only the frame);
 * - the pages scanned so far, to reorder or delete, and Save.
 *
 * Preview, Scan and Save are icon buttons in the window bar (`actions`); a
 * running scan shows over the preview with Cancel. A scan runs on the server
 * in the background: the section reads `GET /api/scanprint/scan` until it
 * is done.
 */

import {
  segmented, toolButton, iconButton, select, field, emptyState, spinner, toast, confirmDialog, icon,
} from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { t } from '../../js/i18n.js';

/** Something done, for a child's trophies (nothing on an adult's account or an older host). */
const familyEvent = (name, value) => { import('../../js/familyTrophies.js').then((m) => m.familyEvent(name, value)).catch(() => {}); };

const m = (key, params, fallback) => t(`plugin.scanprint.${key}`, params, fallback);
const PREFS_KEY = 'scanprint.scan';
const FORMATS = ['pdf', 'jpeg', 'png'];
/** The smallest crop frame, as a fraction of the glass. */
const MIN_FRAME = 0.04;

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function savePrefs(p) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (_) { /* private mode */ }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** A failed scan's reason in the user's language. */
function reasonText(reason, fallback) {
  const texts = {
    missing: m('scan.error.missing', null, 'Scanning needs SANE on this computer'),
    busy: m('scan.error.busy', null, 'The scanner is busy. Try again in a moment.'),
    no_paper: m('scan.error.noPaper', null, 'There is no paper in the feeder'),
    jammed: m('scan.error.jammed', null, 'The paper is jammed'),
    cover_open: m('scan.error.coverOpen', null, 'The scanner\'s cover is open'),
    unreachable: m('scan.error.unreachable', null, 'The scanner did not answer. Check that it is on and on this network.'),
    timed_out: m('scan.error.timedOut', null, 'The scanner took too long'),
    invalid: m('scan.error.invalid', null, 'The scanner does not accept these settings'),
  };
  return texts[reason] || fallback || m('scan.error.failed', null, 'The scan failed');
}

/**
 * The reason of a refused scan route. The routes answer `{error, data:
 * {reason}}` but the shared fetch keeps only the message (in English, from
 * `src/sane.rs`), so the reason is read back from it.
 */
function reasonOf(err) {
  if (err?.status === 409) return 'busy';
  const msg = String(err?.message || '').toLowerCase();
  const known = [
    ['needs sane', 'missing'], ['busy', 'busy'], ['no paper', 'no_paper'], ['jammed', 'jammed'],
    ['cover', 'cover_open'], ['did not answer', 'unreachable'], ['too long', 'timed_out'], ['not valid', 'invalid'],
  ];
  return known.find(([k]) => msg.includes(k))?.[1] || null;
}

export function createScanSection({ openFiles, onScanners } = {}) {
  const prefs = loadPrefs();
  const s = {
    scanners: null, // null while looking
    available: true,
    device: prefs.device || '',
    options: null,
    optionsError: '',
    mode: prefs.mode || 'color',
    source: prefs.source || 'flatbed',
    resolution: prefs.resolution || 0,
    format: FORMATS.includes(prefs.format) ? prefs.format : 'pdf',
    area: null, // [x, y, w, h] or null for the whole glass
    state: { busy: null, error: null, preview: null, pages: [], folder: 'Documents/Scans' },
    saved: null,
    pollTimer: 0,
    shown: false,
    saving: false,
  };

  const root = el('div', 'sp-scan');
  root.hidden = true;

  // Settings
  const settings = el('div', 'sp-scan-settings');
  const scannerSelect = select({ label: m('scan.scanner', null, 'Scanner'), options: [], onChange: (v) => void chooseScanner(v) });
  const sourceSlot = el('div', 'sp-scan-slot');
  const modeSlot = el('div', 'sp-scan-slot');
  const resolutionSelect = select({
    label: m('scan.resolution', null, 'Resolution'),
    options: [],
    onChange: (v) => { s.resolution = Number(v) || 0; remember(); },
  });
  const formatSelect = select({
    label: m('scan.format', null, 'Save as'),
    options: [
      { value: 'pdf', label: m('scan.format.pdf', null, 'PDF (one file)') },
      { value: 'jpeg', label: m('scan.format.jpeg', null, 'JPEG (one per page)') },
      { value: 'png', label: m('scan.format.png', null, 'PNG (one per page)') },
    ],
    value: s.format,
    onChange: (v) => { s.format = FORMATS.includes(v) ? v : 'pdf'; remember(); },
  });
  const scannerField = field({ label: m('scan.scanner', null, 'Scanner'), control: scannerSelect });
  const sourceField = field({ label: m('scan.source', null, 'Source'), control: sourceSlot });
  const modeField = field({ label: m('scan.colour', null, 'Colour'), control: modeSlot });
  const resolutionField = field({ label: m('scan.resolution', null, 'Resolution'), control: resolutionSelect });
  const formatField = field({ label: m('scan.format', null, 'Save as'), control: formatSelect });
  const settingsNote = el('p', 'sp-scan-note');
  settings.append(scannerField, sourceField, modeField, resolutionField, formatField, settingsNote);

  // Preview stage
  const stage = el('div', 'sp-scan-stage');
  const glass = el('div', 'sp-scan-glass');
  const previewImg = el('img', 'sp-scan-preview');
  previewImg.alt = '';
  previewImg.draggable = false;
  const frame = el('div', 'sp-scan-frame');
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    const h = el('span', `sp-scan-handle sp-scan-handle--${corner}`);
    h.dataset.corner = corner;
    frame.append(h);
  }
  glass.append(previewImg, frame);
  const stageEmpty = el('div', 'sp-scan-stage-empty');
  const busyEl = el('div', 'sp-scan-busy');
  const busyText = el('span', 'sp-scan-busy-text');
  const cancelBtn = iconButton({ icon: 'ui/stop', label: m('scan.cancel', null, 'Cancel'), onClick: () => void cancel() });
  busyEl.append(spinner({ size: 22 }), busyText, cancelBtn);
  const errorEl = el('p', 'sp-scan-error');
  errorEl.setAttribute('role', 'alert');
  const wholeBtn = iconButton({ icon: 'ui/expand', label: m('scan.whole', null, 'Whole glass'), size: 'sm', onClick: () => setArea(null) });
  wholeBtn.classList.add('sp-scan-whole');
  stage.append(glass, stageEmpty, busyEl, wholeBtn, errorEl);

  // Pages
  const pagesEl = el('div', 'sp-scan-pages');
  const pagesHead = el('div', 'sp-scan-pages-head');
  const pagesTitle = el('span', 'sp-scan-pages-title');
  const clearBtn = toolButton('ui/trash', m('scan.clear', null, 'Delete all pages'), () => void clearPages(), { danger: true });
  pagesHead.append(pagesTitle, clearBtn);
  const strip = el('div', 'sp-scan-strip');
  const savedEl = el('div', 'sp-scan-saved');
  pagesEl.append(pagesHead, strip, savedEl);

  const main = el('div', 'sp-scan-main');
  main.append(stage, pagesEl);
  root.append(settings, main);

  // Window bar actions
  const previewBtn = toolButton('ui/eye', m('scan.preview', null, 'Preview'), () => void start(true));
  const scanBtn = toolButton('ui/scanner', m('scan.scan', null, 'Scan'), () => void start(false));
  const saveBtn = toolButton('ui/save', m('scan.save', null, 'Save'), () => void save());
  const actions = [previewBtn, scanBtn, saveBtn];
  for (const a of actions) a.hidden = true;

  /* ── Data ─────────────────────────────────────────────────── */

  function remember() {
    savePrefs({ device: s.device, mode: s.mode, source: s.source, resolution: s.resolution, format: s.format });
  }

  async function loadScanners() {
    s.scanners = null;
    render();
    try {
      const data = (await apiFetch('/api/scanprint/scanners'))?.data;
      s.available = data?.available !== false;
      s.scanners = Array.isArray(data?.scanners) ? data.scanners : [];
    } catch (err) {
      s.scanners = [];
      s.optionsError = reasonText(null, err?.message);
    }
    if (!s.scanners.some((x) => x.device === s.device)) s.device = s.scanners[0]?.device || '';
    onScanners?.(s.scanners);
    render();
    if (s.device && s.shown) await loadOptions();
  }

  async function loadOptions() {
    s.options = null;
    s.optionsError = '';
    render();
    const device = s.device;
    try {
      const data = (await apiFetch(`/api/scanprint/scan/options?device=${encodeURIComponent(device)}`))?.data;
      if (device !== s.device) return;
      s.options = data?.options || null;
    } catch (err) {
      if (device !== s.device) return;
      s.optionsError = reasonText(reasonOf(err), err?.message);
    }
    const o = s.options;
    if (o) {
      if (o.modes.length && !o.modes.some((c) => c.kind === s.mode)) s.mode = o.modes[0].kind;
      if (o.sources.length && !o.sources.some((c) => c.kind === s.source)) s.source = o.sources[0].kind;
      if (!o.resolutions.includes(s.resolution)) s.resolution = o.resolution;
    }
    render();
  }

  async function loadState() {
    try {
      const data = (await apiFetch('/api/scanprint/scan'))?.data;
      if (data) applyState(data);
    } catch (_) { /* the next poll tries again */ }
  }

  function applyState(data) {
    const wasBusy = !!s.state.busy;
    const prevStamp = s.state.preview?.stamp;
    s.state = { ...s.state, ...data };
    if (wasBusy && !s.state.busy && s.state.added > 0) {
      window.requestAnimationFrame?.(() => { strip.scrollLeft = strip.scrollWidth; });
    }
    if (s.state.preview?.stamp !== prevStamp && s.state.preview && s.state.preview.device !== s.device) setArea(null, false);
    render();
    schedule();
  }

  function schedule() {
    window.clearTimeout(s.pollTimer);
    if (!s.shown || !s.state.busy) return;
    s.pollTimer = window.setTimeout(() => void loadState(), 700);
  }

  /* ── Actions ──────────────────────────────────────────────── */

  async function chooseScanner(device) {
    s.device = device;
    remember();
    setArea(null, false);
    await loadOptions();
  }

  async function start(preview) {
    if (!s.device || s.state.busy) return;
    s.saved = null;
    const body = { device: s.device, mode: s.mode, source: s.source, resolution: s.resolution || undefined };
    if (!preview && s.area && s.source === 'flatbed') body.area = s.area;
    try {
      const data = (await apiFetch(`/api/scanprint/scan/${preview ? 'preview' : 'page'}`, { method: 'POST', body: JSON.stringify(body) }))?.data;
      if (data) applyState(data);
    } catch (err) {
      toast(reasonText(reasonOf(err), err?.message), { type: 'error' });
    }
  }

  async function cancel() {
    try {
      const data = (await apiFetch('/api/scanprint/scan/cancel', { method: 'POST', body: '{}' }))?.data;
      if (data) applyState(data);
    } catch (_) { /* the poll shows the outcome */ }
  }

  async function pageOp(path, method, body) {
    try {
      const data = (await apiFetch(path, { method, body: body ? JSON.stringify(body) : undefined }))?.data;
      if (data) applyState(data);
    } catch (err) {
      toast(err?.message || m('error.failed', null, 'Something went wrong'), { type: 'error' });
    }
  }

  async function clearPages() {
    const n = s.state.pages.length;
    if (!n) return;
    const yes = await confirmDialog(m('scan.clearConfirm', null, 'Delete the scanned pages? They are not saved yet.'));
    if (yes) await pageOp('/api/scanprint/scan/pages', 'DELETE');
  }

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
  }

  async function save() {
    if (!s.state.pages.length || s.state.busy || s.saving) return;
    s.saving = true;
    render();
    try {
      const data = (await apiFetch('/api/scanprint/scan/save', {
        method: 'POST',
        body: JSON.stringify({ format: s.format, stamp: stamp() }),
      }))?.data;
      s.saved = { files: data?.files || [], folder: data?.folder || s.state.folder };
      familyEvent('scan');
      toast(m('scan.savedToast', { folder: s.saved.folder }, `Saved to ${s.saved.folder}`), { type: 'info', duration: 3000 });
      await loadState();
    } catch (err) {
      toast(err?.message || m('scan.saveFailed', null, 'Could not save the scan'), { type: 'error' });
    } finally {
      s.saving = false;
      render();
    }
  }

  /* ── Crop frame ───────────────────────────────────────────── */

  function setArea(area, draw = true) {
    const whole = !area || (area[0] <= 0.005 && area[1] <= 0.005 && area[2] >= 0.99 && area[3] >= 0.99);
    s.area = whole ? null : area;
    if (draw) renderFrame();
  }

  function renderFrame() {
    const a = s.area || [0, 0, 1, 1];
    frame.style.left = `${a[0] * 100}%`;
    frame.style.top = `${a[1] * 100}%`;
    frame.style.width = `${a[2] * 100}%`;
    frame.style.height = `${a[3] * 100}%`;
    frame.classList.toggle('is-whole', !s.area);
    wholeBtn.hidden = !s.area || !s.state.preview;
  }

  let drag = null;
  glass.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !s.state.preview || s.state.busy) return;
    const r = glass.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const at = [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    const a = s.area || [0, 0, 1, 1];
    const corner = e.target?.dataset?.corner;
    const inside = at[0] >= a[0] && at[0] <= a[0] + a[2] && at[1] >= a[1] && at[1] <= a[1] + a[3];
    drag = { r, start: at, from: a.slice(), mode: corner || (inside && s.area ? 'move' : 'draw') };
    glass.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  glass.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const { r, start: st, from } = drag;
    const clamp = (v) => Math.min(1, Math.max(0, v));
    const p = [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
    let a;
    if (drag.mode === 'move') {
      const x = Math.min(1 - from[2], Math.max(0, from[0] + p[0] - st[0]));
      const y = Math.min(1 - from[3], Math.max(0, from[1] + p[1] - st[1]));
      a = [x, y, from[2], from[3]];
    } else {
      // Draw from the press point, or pull one corner with the other fixed.
      let fixed = st;
      if (drag.mode !== 'draw') {
        fixed = [drag.mode.includes('w') ? from[0] + from[2] : from[0], drag.mode.includes('n') ? from[1] + from[3] : from[1]];
      }
      const x0 = Math.min(fixed[0], p[0]);
      const y0 = Math.min(fixed[1], p[1]);
      a = [x0, y0, Math.abs(p[0] - fixed[0]), Math.abs(p[1] - fixed[1])];
    }
    if (a[2] >= MIN_FRAME && a[3] >= MIN_FRAME) {
      s.area = a;
      renderFrame();
    }
  });
  const endDrag = () => { drag = null; };
  glass.addEventListener('pointerup', endDrag);
  glass.addEventListener('pointercancel', endDrag);
  glass.addEventListener('dblclick', () => setArea(null));

  /* ── Drawing ──────────────────────────────────────────────── */

  function choiceSegmented(slot, choices, value, labels, onChange) {
    slot.textContent = '';
    if (choices.length < 2) {
      slot.append(el('span', 'sp-scan-fixed', labels[choices[0]?.kind] || choices[0]?.value || '—'));
      return;
    }
    slot.append(segmented({
      options: choices.map((c) => ({ value: c.kind, label: labels[c.kind] || c.value })),
      value,
      onChange,
    }));
  }

  function renderSettings() {
    const list = s.scanners;
    scannerSelect.setOptions(
      list === null
        ? [{ value: '', label: m('scan.looking', null, 'Looking for scanners…'), disabled: true }]
        : list.length
          ? list.map((x) => ({ value: x.device, label: x.label }))
          : [{ value: '', label: m('scan.none', null, 'No scanner found'), disabled: true }],
    );
    scannerSelect.select.value = s.device;
    scannerSelect.select.disabled = !list?.length || !!s.state.busy;

    const o = s.options;
    sourceField.hidden = !o || o.sources.length === 0;
    modeField.hidden = !o || o.modes.length === 0;
    resolutionField.hidden = !o || o.resolutions.length === 0;
    if (o) {
      choiceSegmented(sourceSlot, o.sources, s.source, {
        flatbed: m('scan.source.flatbed', null, 'Glass'),
        feeder: m('scan.source.feeder', null, 'Feeder'),
        duplex: m('scan.source.duplex', null, 'Feeder, both sides'),
      }, (v) => { s.source = v; remember(); render(); });
      choiceSegmented(modeSlot, o.modes, s.mode, {
        color: m('scan.mode.color', null, 'Colour'),
        gray: m('scan.mode.gray', null, 'Grey'),
        lineart: m('scan.mode.lineart', null, 'Black and white'),
      }, (v) => { s.mode = v; remember(); });
      resolutionSelect.setOptions(o.resolutions.map((d) => ({ value: String(d), label: m('scan.dpi', { dpi: d }, `${d} dpi`) })));
      resolutionSelect.select.value = String(s.resolution);
    }
    formatSelect.select.value = s.format;

    let note = '';
    if (!s.available) note = m('scan.error.missing', null, 'Scanning needs SANE on this computer');
    else if (s.optionsError) note = s.optionsError;
    else if (list && !list.length) note = m('scan.noneHint', null, 'Turn the scanner on and connect it to this computer or to the same network, then look again.');
    else if (o && s.source !== 'flatbed') note = m('scan.feederHint', null, 'The feeder scans every page it holds.');
    settingsNote.textContent = note;
    settingsNote.hidden = !note;
  }

  function renderStage() {
    const p = s.state.preview;
    const busy = s.state.busy;
    const feeder = s.source !== 'flatbed';
    glass.hidden = !p;
    if (p) {
      const src = `/api/scanprint/scan/image/preview?v=${p.stamp}`;
      if (previewImg.getAttribute('src') !== src) previewImg.src = src;
      glass.style.setProperty('--sp-ratio', String(p.width / Math.max(1, p.height)));
    }
    glass.classList.toggle('is-locked', feeder);
    frame.hidden = feeder;
    stageEmpty.hidden = !!p;
    stageEmpty.textContent = '';
    if (!p) {
      stageEmpty.append(emptyState({
        icon: 'ui/scanner',
        title: m('scan.emptyTitle', null, 'Place a page on the glass'),
        body: m('scan.emptyBody', null, 'Preview to see it and choose the part to scan, or scan straight away.'),
      }));
    }
    busyEl.hidden = !busy && !s.saving;
    cancelBtn.hidden = !busy;
    busyText.textContent = s.saving
      ? m('scan.saving', null, 'Saving…')
      : busy === 'preview'
        ? m('scan.previewing', null, 'Previewing…')
        : m('scan.scanning', null, 'Scanning…');
    const err = s.state.error;
    errorEl.hidden = !err;
    errorEl.textContent = err ? reasonText(err.reason, err.message) : '';
    renderFrame();
  }

  function pageCard(page, i, n) {
    const card = el('figure', 'sp-scan-page');
    const img = el('img', 'sp-scan-thumb');
    img.alt = m('scan.pageN', { n: i + 1 }, `Page ${i + 1}`);
    img.src = `/api/scanprint/scan/image/${encodeURIComponent(page.name)}`;
    img.loading = 'lazy';
    img.draggable = false;
    const cap = el('figcaption', 'sp-scan-page-bar');
    const num = el('span', 'sp-scan-page-num', String(i + 1));
    num.setAttribute('aria-hidden', 'true');
    const left = iconButton({ icon: 'ui/chevron-left', label: m('scan.moveBack', null, 'Move back'), size: 'sm', disabled: i === 0,
      onClick: () => void pageOp(`/api/scanprint/scan/pages/${encodeURIComponent(page.name)}/move`, 'POST', { to: i - 1 }) });
    const right = iconButton({ icon: 'ui/chevron-right', label: m('scan.moveForward', null, 'Move forward'), size: 'sm', disabled: i === n - 1,
      onClick: () => void pageOp(`/api/scanprint/scan/pages/${encodeURIComponent(page.name)}/move`, 'POST', { to: i + 1 }) });
    const del = iconButton({ icon: 'ui/trash', label: m('scan.deletePage', null, 'Delete page'), size: 'sm',
      onClick: () => void pageOp(`/api/scanprint/scan/pages/${encodeURIComponent(page.name)}`, 'DELETE') });
    cap.append(left, right, del);
    card.append(img, num, cap);
    return card;
  }

  function renderPages() {
    const pages = s.state.pages || [];
    pagesEl.classList.toggle('is-empty', !pages.length);
    pagesTitle.textContent = pages.length
      ? m('scan.pagesCount', { count: pages.length }, `Pages: ${pages.length}`)
      : m('scan.pagesNone', null, 'No pages yet');
    clearBtn.hidden = !pages.length;
    strip.textContent = '';
    pages.forEach((p, i) => strip.append(pageCard(p, i, pages.length)));
    savedEl.textContent = '';
    savedEl.hidden = !s.saved || pages.length > 0;
    if (s.saved && !pages.length) {
      const first = s.saved.files[0] || '';
      const name = first.split('/').pop();
      const text = s.saved.files.length > 1
        ? m('scan.savedMany', { folder: s.saved.folder }, `Files saved in ${s.saved.folder}`)
        : m('scan.savedOne', { name, folder: s.saved.folder }, `${name} saved in ${s.saved.folder}`);
      savedEl.append(icon('ui/check', { size: 16 }), el('span', 'sp-scan-saved-text', text));
      if (openFiles && first) {
        savedEl.append(iconButton({ icon: 'ui/folder-open', label: m('scan.showInFiles', null, 'Show in Files'), size: 'sm', onClick: () => openFiles(first) }));
      }
    }
  }

  function renderActions() {
    const busy = !!s.state.busy;
    const ready = !!s.device && !!s.options && !busy;
    previewBtn.disabled = !ready || s.saving || s.source !== 'flatbed';
    scanBtn.disabled = !ready || s.saving;
    saveBtn.disabled = busy || s.saving || !(s.state.pages || []).length;
    for (const a of actions) a.hidden = !s.shown;
  }

  function render() {
    renderSettings();
    renderStage();
    renderPages();
    renderActions();
  }

  return {
    el: root,
    actions,
    show() {
      s.shown = true;
      root.hidden = false;
      render();
      void loadState();
      if ((s.scanners === null && !s.loading) || (s.scanners && !s.scanners.length)) void loadScanners();
      else if (!s.options) void loadOptions();
    },
    hide() {
      s.shown = false;
      root.hidden = true;
      window.clearTimeout(s.pollTimer);
      renderActions();
    },
    /** Look for scanners again (the bar's refresh). */
    refresh() { void loadScanners(); },
    /** The scanner list for Devices, read once. */
    ensureScanners() { if (s.scanners === null && !s.loading) { s.loading = true; void loadScanners().finally(() => { s.loading = false; }); } },
    /** `{ scanner }` from another window: pick that scanner. */
    focus(detail) {
      if (detail?.scanner) {
        s.device = String(detail.scanner);
        remember();
        if (s.scanners?.length && s.shown) void loadOptions();
      }
    },
    destroy() {
      window.clearTimeout(s.pollTimer);
      s.shown = false;
    },
  };
}
