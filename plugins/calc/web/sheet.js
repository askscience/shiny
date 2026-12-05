/**
 * sheet.js — the Calc window's cell text, without the DOM.
 *
 * Cells are stored the way the formula engine (plugin's `engine.rs`) and the
 * AI read them: numbers with a `.` decimal mark and no grouping (`2.50`,
 * `1000`, `10%`, `€ 5.00`), formulas with `,` between arguments and `.` in
 * numbers. People type and read them in their own language: `2,50`,
 * `1.000`, `=ROUND(B5;1)`, `=B2*1,22`. These helpers convert between the
 * two, format computed values for a cell, move formula references when a
 * cell is pasted elsewhere, and turn a block of cells into tab-separated
 * text and back.
 */

const sepCache = new Map();

/** The decimal mark and grouping separator of a locale. */
export function separators(locale) {
  if (sepCache.has(locale)) return sepCache.get(locale);
  const found = readSeparators(locale);
  sepCache.set(locale, found);
  return found;
}

function readSeparators(locale) {
  try {
    const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
    return {
      decimal: parts.find((p) => p.type === 'decimal')?.value || '.',
      group: parts.find((p) => p.type === 'group')?.value || ',',
    };
  } catch {
    return { decimal: '.', group: ',' };
  }
}

const CURRENCY = '€$£¥';
// [lead currency][sign][currency][number][%][trail currency], spaces around.
const DECORATED = new RegExp(
  `^(\\s*(?:[${CURRENCY}]\\s*)?)([+-]?)(\\s*(?:[${CURRENCY}]\\s*)?)`
  + `([0-9][0-9.,\\s\\u00a0\\u202f']*[0-9]|[0-9])`
  + `(\\s*%?\\s*(?:[${CURRENCY}])?\\s*)$`,
);

const GROUP_SPACES = /[\s  ']/g;

function isGrouped(int, mark) {
  const parts = int.split(mark);
  return parts.length > 1 && /^\d{1,3}$/.test(parts[0]) && parts.slice(1).every((p) => /^\d{3}$/.test(p));
}

/**
 * The digits of a number as a person typed them, in canonical form
 * (`1234.50`), or null when they do not read as one number. In the locale
 * the locale's decimal mark is the decimal mark; the other mark is grouping
 * when it groups by three (`1.000`), and a lone other mark that does not
 * group (`1.20` typed in Italian) is read as the decimal mark too, which is
 * what the person meant.
 */
export function canonicalNumber(part, seps) {
  const raw = String(part);
  // Spaces (or ') only as thousands grouping: `1 000`, `12 345,5` — a phone
  // number like `333 1234567` stays text.
  if (GROUP_SPACES.test(raw) && !/^\d{1,3}([\s\u00a0\u202f']\d{3})+([.,]\d+)?$/.test(raw)) return null;
  GROUP_SPACES.lastIndex = 0;
  const s = raw.replace(GROUP_SPACES, '');
  if (!/^[0-9.,]+$/.test(s) || !/[0-9]/.test(s)) return null;
  const dec = seps.decimal === ',' ? ',' : '.';
  const other = dec === ',' ? '.' : ',';
  let int = s;
  let frac = null;
  if (s.includes(dec)) {
    const bits = s.split(dec);
    if (bits.length !== 2) return null;
    [int, frac] = bits;
    if (frac.includes(other)) return null;
    if (int.includes(other)) {
      if (!isGrouped(int, other)) return null;
      int = int.split(other).join('');
    }
  } else if (s.includes(other)) {
    if (isGrouped(s, other)) int = s.split(other).join('');
    else {
      const bits = s.split(other);
      if (bits.length !== 2) return null;
      [int, frac] = bits;
    }
  }
  if (!/^\d*$/.test(int) || (frac != null && !/^\d+$/.test(frac))) return null;
  if (!int && frac == null) return null;
  return frac != null ? `${int || '0'}.${frac}` : int;
}

/** A typed value or formula, in the form it is stored in. */
export function toStored(input, seps) {
  const text = String(input ?? '');
  const trimmed = text.trim();
  if (trimmed.startsWith('=')) return formulaToStored(trimmed, seps);
  const m = trimmed.match(DECORATED);
  if (!m) return trimmed;
  const number = canonicalNumber(m[4], seps);
  if (number == null) return trimmed;
  return `${m[1]}${m[2]}${m[3]}${number}${m[5]}`.trim();
}

/** A stored value or formula, as the person edits it in their language. */
export function toEditable(stored, seps) {
  const text = String(stored ?? '');
  if (text.trim().startsWith('=')) return formulaToEditable(text.trim(), seps);
  if (seps.decimal !== ',') return text;
  const m = text.match(DECORATED);
  if (!m || !/^\d+(\.\d+)?$/.test(m[4])) return text;
  return `${m[1]}${m[2]}${m[3]}${m[4].replace('.', ',')}${m[5]}`;
}

/** Walk a formula outside its "strings", calling `visit(i)` per position. */
function mapFormula(src, onNumber, onChar) {
  let out = '';
  let i = 0;
  const isWord = (ch) => /[\p{L}\p{N}_$.]/u.test(ch || '');
  while (i < src.length) {
    const ch = src[i];
    // A quoted sheet name ('Q1 data'!A1) is copied whole, like a string.
    if (ch === "'") {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '"') {
      const end = (() => {
        let j = i + 1;
        while (j < src.length) {
          if (src[j] === '"') {
            if (src[j + 1] === '"') { j += 2; continue; }
            return j + 1;
          }
          j += 1;
        }
        return src.length;
      })();
      out += src.slice(i, end);
      i = end;
      continue;
    }
    // A word (a ref like B5, a function name like SOMMA.SE): copied whole,
    // so its digits are never read as a number.
    if (/[\p{L}_$]/u.test(ch)) {
      let j = i;
      while (j < src.length && isWord(src[j])) j += 1;
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const [text, end] = onNumber(src, i);
      out += text;
      i = end;
      continue;
    }
    out += onChar(ch);
    i += 1;
  }
  return out;
}

function formulaToStored(src, seps) {
  const comma = seps.decimal === ',';
  return mapFormula(
    src,
    (s, i) => {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j += 1;
      let text = s.slice(i, j);
      // `1,22` in a decimal-comma language is one number.
      if (comma && s[j] === ',' && /[0-9]/.test(s[j + 1] || '') && !text.includes('.')) {
        let k = j + 1;
        while (k < s.length && /[0-9]/.test(s[k])) k += 1;
        text = `${text}.${s.slice(j + 1, k)}`;
        j = k;
      }
      return [text, j];
    },
    (ch) => (ch === ';' ? ',' : ch),
  );
}

function formulaToEditable(src, seps) {
  if (seps.decimal !== ',') return src;
  return mapFormula(
    src,
    (s, i) => {
      let j = i;
      while (j < s.length && /[0-9.]/.test(s[j])) j += 1;
      return [s.slice(i, j).replace('.', ','), j];
    },
    (ch) => (ch === ',' ? ';' : ch),
  );
}

/** Spreadsheet error codes and the catalogue key that explains each. */
export const ERROR_KEYS = {
  '#DIV/0!': 'div0',
  '#VALUE!': 'value',
  '#NAME?': 'name',
  '#REF!': 'ref',
  '#NUM!': 'num',
  '#N/A': 'na',
  '#CIRC!': 'circ',
  '#ERROR!': 'parse',
};

const formatCache = new Map();

function numberFormat(locale, options) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let f = formatCache.get(key);
  if (!f) {
    try { f = new Intl.NumberFormat(locale, options); } catch { f = new Intl.NumberFormat('en', options); }
    formatCache.set(key, f);
  }
  return f;
}

/** A computed number for a cell: grouped, up to 10 decimals, in the locale. */
export function formatNumber(n, locale) {
  if (!Number.isFinite(n)) return '#NUM!';
  const a = Math.abs(n);
  if (a !== 0 && (a >= 1e15 || a < 1e-9)) {
    const [mant, exp] = n.toExponential(6).split('e');
    const m = numberFormat(locale, { maximumFractionDigits: 6 }).format(Number(mant));
    return `${m}E${exp.replace('+', '')}`;
  }
  return numberFormat(locale, { maximumFractionDigits: 10 }).format(n);
}

/**
 * What a cell shows. `value` is the engine's `{ t, v }` (`n` number, `s`
 * text, `b` boolean, `e` error, `z` empty) or undefined before it arrives.
 * A typed number keeps what was typed around it (`€`, `%`) and its number of
 * decimals (`2,50`), grouped in the locale; a formula's number is formatted
 * plainly. `bools` names TRUE and FALSE in the interface language.
 */
export function cellText(raw, value, locale, seps, bools = ['TRUE', 'FALSE']) {
  const text = String(raw ?? '');
  if (!text) return '';
  const formula = text.trim().startsWith('=');
  if (!value) return formula ? '' : localizePlain(text, locale, seps);
  switch (value.t) {
    case 'e': return String(value.v);
    case 'b': return value.v ? bools[0] : bools[1];
    case 's': return String(value.v);
    case 'z': return '';
    case 'n': return formula ? formatNumber(value.v, locale) : localizePlain(text, locale, seps);
    default: return text;
  }
}

/** A typed number in the locale (`1000000` → `1.000.000`, `2.50` → `2,50`). */
export function localizePlain(text, locale, seps) {
  const m = text.match(DECORATED);
  if (!m) return text;
  // Stored values are canonical; older or AI-written ones are read leniently.
  const number = canonicalNumber(m[4], { decimal: '.' }) ?? canonicalNumber(m[4], seps);
  if (number == null) return text;
  const decimals = number.includes('.') ? number.split('.')[1].length : 0;
  // A leading zero (a postcode, a code) is not a quantity: leave it alone.
  if (/^0\d/.test(number)) return text;
  const formatted = numberFormat(locale, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(Number(number));
  return `${m[1]}${m[2]}${m[3]}${formatted}${m[5]}`;
}

/* ── references ─────────────────────────────────────────────── */

export function colName(col) {
  let n = col + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function colIndex(letters) {
  let col = 0;
  for (const ch of letters.toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return col - 1;
}

/**
 * A formula moved by (dRow, dCol), as when it is pasted elsewhere: relative
 * refs follow, `$`-fixed parts stay. A ref pushed off the sheet is `#REF!`.
 */
export function shiftFormula(formula, dRow, dCol) {
  const src = String(formula);
  if (!src.trim().startsWith('=') || (!dRow && !dCol)) return src;
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < src.length && !(src[j] === '"' && src[j + 1] !== '"')) j += src[j] === '"' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      // A quoted sheet name: kept as it is.
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    if (/[\p{L}_$]/u.test(ch)) {
      let j = i;
      while (j < src.length && /[\p{L}\p{N}_$.]/u.test(src[j])) j += 1;
      const word = src.slice(i, j);
      const rest = src.slice(j).trimStart();
      const m = word.match(/^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*)$/);
      // `Sheet2!A1`: the sheet name is not a ref, the ref after it moves.
      if (m && !rest.startsWith('(') && !rest.startsWith('!')) {
        const col = m[1] ? colIndex(m[2]) : colIndex(m[2]) + dCol;
        const row = m[3] ? Number(m[4]) : Number(m[4]) + dRow;
        out += col < 0 || row < 1 ? '#REF!' : `${m[1]}${colName(col)}${m[3]}${row}`;
      } else {
        out += word;
      }
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/* ── clipboard text ─────────────────────────────────────────── */

/** Rows of cell texts as tab-separated lines (quoted where needed). */
export function toTsv(rows) {
  const field = (s) => {
    const v = String(s ?? '');
    return /[\t\n\r"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  };
  return rows.map((r) => r.map(field).join('\t')).join('\n');
}

/** Tab-separated text (from a spreadsheet, a table, a plain list) as rows. */
export function parseTsv(text) {
  return parseDelimited(String(text ?? ''), '\t');
}

/**
 * Delimited text as rows: quoted fields with `""` for a quote, CRLF or LF
 * line ends; one trailing line end is not an extra empty row.
 */
export function parseDelimited(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * The delimiter of a CSV file: `;` when the first line has more of them
 * than commas outside quotes (Italian, German, French spreadsheets export
 * that way, with a decimal comma), else `,`.
 */
export function csvDelimiter(text) {
  const line = String(text ?? '').split(/\r?\n/, 1)[0] || '';
  let quoted = false;
  let commas = 0;
  let semis = 0;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ',') commas += 1;
    else if (!quoted && ch === ';') semis += 1;
  }
  return semis > commas ? ';' : ',';
}

/* ── references (parse) ─────────────────────────────────────── */

/** `B7` → `{ row: 7, col: 1 }` (columns up to three letters), else null. */
export function parseRef(ref) {
  const m = /^([A-Z]{1,3})([1-9][0-9]*)$/.exec(String(ref || '').trim().toUpperCase());
  if (!m) return null;
  return { row: Number(m[2]), col: colIndex(m[1]) };
}

export function cellRef(row, col) {
  return `${colName(col)}${row}`;
}

/** `A1:C5` (or one cell, or `B:B` with `maxRow`) → ordered corners, else null.
 *  A `Sheet!` prefix is ignored. */
export function parseRange(text, maxRow = 10000) {
  let s = String(text || '').trim().toUpperCase();
  const bang = s.lastIndexOf('!');
  if (bang >= 0) s = s.slice(bang + 1);
  s = s.replace(/\$/g, '');
  const [a, b = a] = s.split(':');
  const col = /^[A-Z]{1,3}$/;
  if (col.test(a) && col.test(b)) {
    const c1 = colIndex(a);
    const c2 = colIndex(b);
    return { r1: 1, r2: maxRow, c1: Math.min(c1, c2), c2: Math.max(c1, c2) };
  }
  const p = parseRef(a);
  const q = parseRef(b);
  if (!p || !q) return null;
  return { r1: Math.min(p.row, q.row), r2: Math.max(p.row, q.row), c1: Math.min(p.col, q.col), c2: Math.max(p.col, q.col) };
}

export function rangeText(r) {
  const a = cellRef(r.r1, r.c1);
  const b = cellRef(r.r2, r.c2);
  return a === b ? a : `${a}:${b}`;
}

/** A sheet name as a formula writes it: quoted when it is not a plain word. */
export function quoteSheet(name) {
  return /^[\p{L}_][\p{L}\p{N}_.]*$/u.test(name) && !parseRef(name) ? name : `'${String(name).replace(/'/g, "''")}'`;
}

/**
 * A formula with its references to sheet `from` renamed to `to` (or, with
 * `to` null, the sheet deleted: those references become `#REF!`).
 * Text in "strings" is left alone.
 */
export function renameSheetRefs(formula, from, to) {
  const src = String(formula);
  if (!src.startsWith('=') || !src.includes('!')) return src;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const forms = [...new Set([quoteSheet(from), `'${from.replace(/'/g, "''")}'`, from])].map(esc);
  const target = '\\$?[A-Za-z]{1,3}\\$?\\d+(?::\\$?[A-Za-z]{1,3}\\$?\\d+)?|\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}';
  const re = new RegExp(`(^|[^\\p{L}\\p{N}_.'])(${forms.join('|')})!(${target})`, 'giu');
  return src.split(/("(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part
    : part.replace(re, (m, pre, _name, ref) => (to == null ? `${pre}#REF!` : `${pre}${quoteSheet(to)}!${ref}`)))).join('');
}

/* ── axes (the virtual grid's geometry) ─────────────────────── */

/**
 * Positions along one axis: `pos[i]` is where item i starts (0-based), so
 * `pos[count]` is the total. `sizeOf(i)` gives an item's size (0 hides it).
 */
export function buildAxis(count, sizeOf) {
  const pos = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) pos[i + 1] = pos[i] + sizeOf(i);
  return pos;
}

/** The item at offset `x` (clamped to the axis). */
export function indexAt(pos, x) {
  const n = pos.length - 1;
  if (n <= 0) return 0;
  if (x <= 0) return 0;
  if (x >= pos[n]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pos[mid] <= x) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/* ── number formats ─────────────────────────────────────────── */

const DAY_MS = 86400000;
// Day 0 of the serial dates (1899-12-30), as every spreadsheet counts them.
const EPOCH = Date.UTC(1899, 11, 30);

/** A date serial → a UTC Date. */
export function serialToDate(serial) {
  return new Date(EPOCH + Math.round(serial * DAY_MS));
}

/** Year, month (1-12), day (and a time) → a date serial. */
export function dateToSerial(y, m, d, hh = 0, mm = 0, ss = 0) {
  return (Date.UTC(y, m - 1, d, hh, mm, ss) - EPOCH) / DAY_MS;
}

/**
 * A typed date or time as a serial, or null: ISO (`2026-03-15`, with a time),
 * `15/03/2026` (day first, or month first in `en-US`), `15.03.2026`, and
 * `14:30` / `14:30:15` alone.
 */
export function parseDateInput(text, locale = 'en') {
  const s = String(text ?? '').trim();
  let m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (m) {
    const [h, mi, se] = [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
    return h < 24 && mi < 60 && se < 60 ? (h * 3600 + mi * 60 + se) / 86400 : null;
  }
  let y; let mo; let d; let rest = '';
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})(.*)$/.exec(s);
  if (m) { [y, mo, d, rest] = [Number(m[1]), Number(m[2]), Number(m[3]), m[4]]; } else {
    m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(.*)$/.exec(s);
    if (!m) return null;
    const monthFirst = /^en-US$/i.test(locale) || /^en$/i.test(locale) && m[0].includes('/') && Number(m[2]) > 12;
    [d, mo] = monthFirst ? [Number(m[2]), Number(m[1])] : [Number(m[1]), Number(m[2])];
    y = Number(m[3]);
    if (y < 100) y += 2000;
    rest = m[4];
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  let hh = 0; let mm = 0; let ss = 0;
  if (rest.trim()) {
    const t = /^[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(rest);
    if (!t) return null;
    [hh, mm, ss] = [Number(t[1]), Number(t[2]), Number(t[3] || 0)];
  }
  const serial = dateToSerial(y, mo, d, hh, mm, ss);
  const back = serialToDate(serial);
  return back.getUTCDate() === d ? serial : null;
}

const dateCache = new Map();
function dateFormat(locale, options) {
  const key = `${locale}|${JSON.stringify(options)}`;
  let f = dateCache.get(key);
  if (!f) {
    try { f = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options }); } catch { f = new Intl.DateTimeFormat('en', { timeZone: 'UTC', ...options }); }
    dateCache.set(key, f);
  }
  return f;
}

/**
 * A computed number under a cell's number format (`num`, the model the
 * engine stores: `{ kind, decimals, thousands, symbol }`), in the locale.
 * Null when the format does not change how the number shows.
 */
export function formatWithNum(n, num, locale) {
  if (!num || !Number.isFinite(n)) return null;
  const dec = (fallback) => Math.max(0, Math.min(10, num.decimals ?? fallback));
  switch (num.kind) {
    case 'number': {
      const d = dec(2);
      return numberFormat(locale, { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: !!num.thousands }).format(n);
    }
    case 'percent': {
      const d = dec(0);
      return numberFormat(locale, { style: 'percent', minimumFractionDigits: d, maximumFractionDigits: d }).format(n);
    }
    case 'currency': {
      const d = dec(2);
      const sym = num.symbol || '€';
      const body = numberFormat(locale, { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: true }).format(Math.abs(n));
      const sign = n < 0 ? '-' : '';
      return sym === '€' ? `${sign}${body} €` : `${sign}${sym}${body}`;
    }
    case 'date':
      return dateFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit' }).format(serialToDate(n));
    case 'time':
      return dateFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(serialToDate(n));
    case 'datetime':
      return dateFormat(locale, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(serialToDate(n));
    default:
      return null;
  }
}

/** What a cell shows, with its format applied on top of `cellText`. */
export function formattedText(raw, value, num, locale, seps, bools) {
  const text = String(raw ?? '');
  if (num?.kind === 'text') return text.startsWith("'") ? text.slice(1) : text;
  if (value?.t === 'n' && num) {
    const f = formatWithNum(value.v, num, locale);
    if (f != null) return f;
  }
  if (!value && !text.trim().startsWith('=') && text.startsWith("'")) return text.slice(1);
  if (value?.t === 's' && text.startsWith("'")) return String(value.v);
  return cellText(raw, value, locale, seps, bools);
}

/* ── filters ────────────────────────────────────────────────── */

/** A computed value as the plain text a filter compares (the engine's). */
export function plainText(value) {
  if (!value) return '';
  switch (value.t) {
    case 'n': {
      // 15 significant digits, as the engine prints (0.1 + 0.2 is 0.3).
      return String(Number(Number(value.v).toPrecision(15)));
    }
    case 'b': return value.v ? 'TRUE' : 'FALSE';
    case 'z': return '';
    default: return String(value.v ?? '');
  }
}

function wildcard(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '~' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}

/** Does a computed value meet a condition (`>100`, `<>x`, `ap*`, `=5`)? */
export function matchCondition(cond, value) {
  const m = /^(<=|>=|<>|<|>|=)?(.*)$/s.exec(String(cond ?? '').trim());
  const op = m[1] || '=';
  const rhs = m[2].trim();
  const num = rhs !== '' && Number.isFinite(Number(rhs)) ? Number(rhs) : null;
  const isNum = value?.t === 'n';
  if (num != null && isNum) {
    const v = value.v;
    return { '=': v === num, '<>': v !== num, '<': v < num, '>': v > num, '<=': v <= num, '>=': v >= num }[op];
  }
  const text = plainText(value);
  if (op === '=' || op === '<>') {
    const eq = rhs === '' ? text === '' : wildcard(rhs).test(text);
    return op === '=' ? eq : !eq;
  }
  if (num != null) return false;
  const c = text.localeCompare(rhs, undefined, { sensitivity: 'base' });
  return { '<': c < 0, '>': c > 0, '<=': c <= 0, '>=': c >= 0 }[op];
}

/**
 * The rows a sheet's filter hides: `filter` is `{ range, columns: { B:
 * { values?, condition? } } }`, `valueAt(ref)` the computed value.
 */
export function hiddenRows(filter, valueAt, maxRow = 10000) {
  const hidden = new Set();
  const r = filter ? parseRange(filter.range, maxRow) : null;
  if (!r) return hidden;
  const cols = Object.entries(filter.columns || {})
    .map(([letter, fc]) => ({ col: colIndex(letter), fc }))
    .filter((c) => c.col >= 0);
  if (!cols.length) return hidden;
  for (let row = r.r1 + 1; row <= r.r2; row++) {
    for (const { col, fc } of cols) {
      const v = valueAt(cellRef(row, col));
      const text = plainText(v);
      const byValues = Array.isArray(fc.values) && !fc.values.includes(text);
      const byCond = fc.condition && String(fc.condition).trim() && !matchCondition(fc.condition, v || { t: 'z' });
      if (byValues || byCond) { hidden.add(row); break; }
    }
  }
  return hidden;
}
