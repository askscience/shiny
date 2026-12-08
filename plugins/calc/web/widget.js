/**
 * widget.js: Calc's desktop widget, "Recent spreadsheets" (see
 * docs/window.md, Widget, and web/js/widgets/widgetHost.js for the contract).
 *
 *   recent  2x2  the latest spreadsheets, one line each (icon, name, when)
 *           4x2  the same in two columns (one on a narrow phone card)
 *           4x4  the latest spreadsheet big (the top left cells of the sheet
 *                it was left on, with their computed values) and the others
 *                under it
 *
 * Spreadsheets come from GET /api/spreadsheets (newest first); the 4x4
 * cells from GET /api/spreadsheets/:id (`values` of the active sheet). A tap
 * opens the spreadsheet in the window (`{ sheet_id }` hand-off); the + in
 * the head opens the window on a new one (`{ new }` hand-off, see
 * plugin.js). Reloads every minute while visible and on a `calc_*`
 * assistant action.
 */
import { widgetRecent, widgetTime } from '../../ui/index.js';
import { apiFetch } from '../../js/api.js';
import { getLocale, t } from '../../js/i18n.js';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/* ── Calc ─────────────────────────────────────────────────────────── */

const w = (key, fallback) => t(`plugin.calc.widget.${key}`, null, fallback);
const PREVIEW_COLS = 5;
const PREVIEW_ROWS = 9;

function colName(i) {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** A computed value as the cell would read it (no number formats). */
function cellText(value, raw) {
  if (value && typeof value === 'object') {
    if (value.t === 'n') {
      const n = Number(value.v);
      try { return new Intl.NumberFormat(getLocale() || undefined, { maximumFractionDigits: 2 }).format(n); } catch (_) { return String(n); }
    }
    if (value.t === 'b') return value.v ? 'TRUE' : 'FALSE';
    if (value.t === 'z') return '';
    return String(value.v ?? '');
  }
  return raw && !String(raw).startsWith('=') ? String(raw) : '';
}

/** The top left cells of the sheet the spreadsheet was left on. */
async function cellsPreview(item) {
  const res = await apiFetch(`/api/spreadsheets/${encodeURIComponent(item.id)}`, { authRedirect: false });
  const data = res?.data || {};
  const active = Number(data.workbook?.active) || 0;
  const values = (Array.isArray(data.values) ? data.values[active] : data.values) || {};
  const cells = data.workbook?.sheets?.[active]?.cells || (active ? {} : data.cells) || {};
  const grid = el('span', 'calc-w-cells');
  grid.style.gridTemplateColumns = `repeat(${PREVIEW_COLS}, minmax(0, 1fr))`;
  let any = false;
  for (let r = 1; r <= PREVIEW_ROWS; r += 1) {
    for (let c = 0; c < PREVIEW_COLS; c += 1) {
      const ref = `${colName(c)}${r}`;
      const v = values[ref];
      const text = cellText(v, cells[ref]);
      if (text) any = true;
      const cell = el('span', 'calc-w-cell');
      cell.append(el('span', '', text));
      if (v?.t === 'n') cell.classList.add('is-num');
      if (r === 1) cell.classList.add('is-first');
      grid.append(cell);
    }
  }
  return any ? grid : null;
}

const recent = widgetRecent({
  prefix: 'calc-w',
  styles: import.meta.url,
  appIcon: 'apps/calc',
  label: () => w('label', 'Spreadsheets'),
  newLabel: () => w('new', 'New spreadsheet'),
  emptyText: () => w('empty', 'No spreadsheets yet'),
  failText: () => w('unavailable', 'Not available right now'),
  agent: /^calc_/,
  async load() {
    const res = await apiFetch('/api/spreadsheets', { authRedirect: false });
    const untitled = t('plugin.calc.sheet.untitled', null, 'Untitled');
    return (Array.isArray(res?.data) ? res.data : []).map((d) => ({
      key: `${d.id}@${d.updated_at}`,
      id: d.id,
      title: d.title || untitled,
      edited: widgetTime(d.updated_at),
      open: { sheet_id: d.id },
    }));
  },
  preview: cellsPreview,
  create: () => ({ new: Date.now() }),
});

export default { recent };
