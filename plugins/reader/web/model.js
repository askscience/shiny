/**
 * model.js — the Reader window's pure logic (no DOM): page arithmetic,
 * text-offset bookkeeping, settings to style variables, labels. Kept apart
 * from plugin.js so `model.test.mjs` can run it under plain node.
 *
 * A location is `chapter:offset`, the offset counted in characters of the
 * chapter's `textContent` (the server counts the same characters).
 */

export const THEMES = ['auto', 'light', 'sepia', 'dark'];
export const FONTS = ['book', 'serif', 'sans', 'mono'];
export const MARGINS = ['narrow', 'normal', 'wide'];
export const LAYOUTS = ['paged', 'scroll'];
export const HIGHLIGHT_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'];

export const DEFAULT_SETTINGS = Object.freeze({
  theme: 'auto',
  font: 'book',
  size: 100,
  line_height: 1.5,
  margins: 'normal',
  layout: 'paged',
  justify: false,
  publisher_styles: true,
});

const FONT_STACKS = {
  book: 'var(--font-body, system-ui, sans-serif)',
  serif: "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, 'Noto Serif', serif",
  sans: "system-ui, -apple-system, 'Segoe UI', 'Noto Sans', 'Helvetica Neue', Arial, sans-serif",
  mono: "ui-monospace, 'SF Mono', 'Cascadia Mono', 'DejaVu Sans Mono', Menlo, monospace",
};

/** Horizontal page margin as a fraction of the page width. */
const MARGIN_FRACTION = { narrow: 0.04, normal: 0.08, wide: 0.14 };

/** Merge a patch over settings, keeping only valid values. */
export function mergeSettings(base, patch = {}) {
  const out = { ...DEFAULT_SETTINGS, ...(base || {}) };
  const p = patch || {};
  if (THEMES.includes(p.theme)) out.theme = p.theme;
  if (FONTS.includes(p.font)) out.font = p.font;
  if (MARGINS.includes(p.margins)) out.margins = p.margins;
  if (LAYOUTS.includes(p.layout)) out.layout = p.layout;
  if (Number.isFinite(Number(p.size)) && p.size !== null && p.size !== '') out.size = Math.min(200, Math.max(70, Math.round(Number(p.size))));
  if (Number.isFinite(Number(p.line_height)) && p.line_height !== null && p.line_height !== '') {
    out.line_height = Math.min(2.4, Math.max(1, Math.round(Number(p.line_height) * 10) / 10));
  }
  if (typeof p.justify === 'boolean') out.justify = p.justify;
  if (typeof p.publisher_styles === 'boolean') out.publisher_styles = p.publisher_styles;
  return out;
}

/** CSS custom properties for the reading page. */
export function settingsStyle(s, width = 800) {
  const set = mergeSettings(s);
  const frac = MARGIN_FRACTION[set.margins] ?? MARGIN_FRACTION.normal;
  const pad = Math.round(Math.max(16, Math.min(160, width * frac)));
  return {
    '--reader-font': FONT_STACKS[set.font] || FONT_STACKS.book,
    '--reader-size': `${(set.size / 100) * 1.0625}rem`,
    '--reader-line': String(set.line_height),
    '--reader-pad-x': `${pad}px`,
    '--reader-align': set.justify ? 'justify' : 'start',
  };
}

/** Horizontal padding in px for a viewport width (mirrors settingsStyle). */
export function padFor(s, width) {
  const frac = MARGIN_FRACTION[mergeSettings(s).margins] ?? MARGIN_FRACTION.normal;
  return Math.round(Math.max(16, Math.min(160, width * frac)));
}

/**
 * Column geometry for paged mode. `width` is the content box width; a wide
 * page shows two columns side by side (a spread).
 */
export function columns(width, height, gap) {
  const spread = width >= 860 && width / Math.max(1, height) > 1.25;
  const colWidth = spread ? Math.floor((width - gap) / 2) : Math.floor(width);
  return { spread, colWidth, step: width + gap };
}

/** Number of pages for a content `scrollWidth` at `step`. */
export function pageCount(scrollWidth, step, gap) {
  if (!(step > 0)) return 1;
  return Math.max(1, Math.round((scrollWidth + gap) / step));
}

/** Page index holding a horizontal position (relative to the first page). */
export function pageAt(x, step) {
  if (!(step > 0)) return 0;
  return Math.max(0, Math.floor((x + 1) / step));
}

/** `chapter:offset` → `{ chapter, offset }` (null when malformed). */
export function parseLocation(loc) {
  const m = /^\s*(\d+)\s*:\s*(\d+)\s*$/.exec(String(loc ?? ''));
  return m ? { chapter: Number(m[1]), offset: Number(m[2]) } : null;
}

export function formatLocation(chapter, offset) {
  return `${Math.max(0, chapter | 0)}:${Math.max(0, offset | 0)}`;
}

/**
 * Where `offset` falls in a list of text-node lengths:
 * `{ index, local }` (the last node's end when past the text).
 */
export function locateOffset(lengths, offset) {
  let rest = Math.max(0, offset | 0);
  for (let i = 0; i < lengths.length; i += 1) {
    if (rest < lengths[i] || (rest === lengths[i] && i === lengths.length - 1)) return { index: i, local: rest };
    rest -= lengths[i];
  }
  if (!lengths.length) return { index: -1, local: 0 };
  return { index: lengths.length - 1, local: lengths[lengths.length - 1] };
}

/**
 * The pieces of `[start, end)` per text node: `[{ index, from, to }]`
 * (empty pieces dropped).
 */
export function segments(lengths, start, end) {
  const out = [];
  let base = 0;
  for (let i = 0; i < lengths.length; i += 1) {
    const len = lengths[i];
    const from = Math.max(start, base);
    const to = Math.min(end, base + len);
    if (to > from) out.push({ index: i, from: from - base, to: to - base });
    base += len;
    if (base >= end) break;
  }
  return out;
}

/** Fraction of the whole book from chapter lengths (mirrors the server). */
export function bookProgress(lengths, chapter, fraction) {
  if (!lengths?.length) return 0;
  const f = Math.min(1, Math.max(0, fraction || 0));
  const w = lengths.map((l) => Math.max(1, l || 0));
  const total = w.reduce((a, b) => a + b, 0);
  const before = w.slice(0, Math.max(0, chapter)).reduce((a, b) => a + b, 0);
  const here = (w[chapter] || 0) * f;
  return Math.min(1, Math.max(0, (before + here) / total));
}

/** The inverse: `{ chapter, fraction }` for a fraction of the book. */
export function locateProgress(lengths, progress) {
  if (!lengths?.length) return { chapter: 0, fraction: 0 };
  const w = lengths.map((l) => Math.max(1, l || 0));
  const total = w.reduce((a, b) => a + b, 0);
  let target = Math.min(1, Math.max(0, progress || 0)) * total;
  for (let i = 0; i < w.length; i += 1) {
    if (target < w[i] || i === w.length - 1) return { chapter: i, fraction: Math.min(1, target / w[i]) };
    target -= w[i];
  }
  return { chapter: w.length - 1, fraction: 1 };
}

/** Whole percent for display. */
export function percent(p) {
  return Math.round(Math.min(1, Math.max(0, Number(p) || 0)) * 100);
}

/** The occurrence-th case-insensitive match of `query` in `text` (-1 when none). */
export function nthIndex(text, query, occurrence = 0) {
  const hay = String(text || '').toLowerCase();
  const needle = String(query || '').toLowerCase();
  if (!needle) return -1;
  let from = 0;
  for (let n = 0; ; n += 1) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return -1;
    if (n >= occurrence) return at;
    from = at + needle.length;
  }
}

/** Tap zone of a click at `x` in a box of `width`: prev | menu | next. */
export function tapZone(x, width) {
  if (!(width > 0)) return 'menu';
  const r = x / width;
  if (r < 0.3) return 'prev';
  if (r > 0.7) return 'next';
  return 'menu';
}

/** Initials shown on a book without a cover. */
export function initials(title) {
  const words = String(title || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  return (words.slice(0, 2).map((w) => w[0]).join('') || '?').toUpperCase();
}

/** A stable hue for a placeholder cover. */
export function hueFor(text) {
  let h = 0;
  for (const c of String(text || '')) h = (h * 31 + c.codePointAt(0)) % 360;
  return h;
}

/* ── Discover ─────────────────────────────────────────────── */

/** The desktop's languages: Discover offers its books in each of them. */
export const DISCOVER_LANGS = [
  'bg', 'cs', 'da', 'de', 'el', 'en', 'es', 'et', 'fi', 'fr', 'ga', 'hr', 'hu',
  'it', 'lt', 'lv', 'mt', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'uk',
];

/** Gutenberg's ready-made lists, in the order the window shows them. */
export const DISCOVER_LISTS = ['popular', 'fiction', 'poetry', 'children', 'adventure', 'mystery', 'scifi', 'drama', 'philosophy', 'history'];

/** The books' language for a UI locale (`it-IT` → `it`), English otherwise. */
export function discoverLang(locale) {
  const base = String(locale || '').toLowerCase().split(/[-_.]/)[0];
  return DISCOVER_LANGS.includes(base) ? base : 'en';
}

/** The query string of GET /api/reader/discover (empty values left out; no language = `all`). */
export function discoverParams({ source = 'gutenberg', catalog = '', list = '', query = '', lang = '', page = 1, url = '' } = {}) {
  const qs = new URLSearchParams();
  qs.set('source', source);
  if (catalog) qs.set('catalog', catalog);
  if (query.trim()) qs.set('q', query.trim());
  else if (list) qs.set('list', list);
  qs.set('lang', lang || 'all');
  if (page > 1) qs.set('page', String(page));
  if (url) qs.set('url', url);
  return qs.toString();
}

/** A source value of the window's switcher: `gutenberg`, `standard` or `catalog:<id>`. */
export function parseSource(value) {
  const v = String(value || 'gutenberg');
  if (v.startsWith('catalog:')) return { source: 'catalog', catalog: v.slice(8) };
  return { source: v === 'standard' ? 'standard' : 'gutenberg', catalog: '' };
}

/** Whole percent of a download job, or null while the size is unknown. */
export function jobPercent(job) {
  const total = Number(job?.total) || 0;
  if (job?.state === 'done') return 100;
  if (!total) return null;
  return Math.max(0, Math.min(100, Math.round(((Number(job.received) || 0) / total) * 100)));
}

/** Append a page of results, skipping ids already shown. */
export function mergeItems(shown, more) {
  const seen = new Set(shown.map((i) => i.id));
  return shown.concat((more || []).filter((i) => i && !seen.has(i.id) && seen.add(i.id)));
}

/**
 * A language's name in the UI language (`it` in English: "Italian").
 * Capitalized for lists; `inSentence` keeps the language's own casing
 * ("italiano" in Italian) for use inside a sentence.
 */
export function languageName(code, locale, { inSentence = false } = {}) {
  if (!code) return '';
  try {
    const name = new Intl.DisplayNames([locale || 'en'], { type: 'language' }).of(code);
    if (name && name !== code) return inSentence ? name : name.charAt(0).toLocaleUpperCase(locale || 'en') + name.slice(1);
  } catch (_) { /* old engine or bad code */ }
  return String(code).toUpperCase();
}
