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
  return { source: v === 'standard' || v === 'arxiv' ? v : 'gutenberg', catalog: '' };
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

/* ── Read aloud ───────────────────────────────────────────── */

/** Longest text sent to /api/tts in one request (characters). */
export const TTS_MAX_CHARS = 240;
/** A sentence shorter than this takes the next one along (same paragraph). */
export const TTS_MIN_CHARS = 80;
/** Speeds the player offers (the Settings speed is added when missing). */
export const TTS_SPEEDS = [0.8, 0.9, 1, 1.1, 1.2, 1.35, 1.5, 1.75, 2];
/** Sleep timer choices in minutes (`chapter` is the end of the chapter). */
export const TTS_SLEEP_MINUTES = [15, 30, 60];

/**
 * Words that end with a full stop without ending the sentence, per language
 * (lowercase, inner dots kept: `e.g`, `sig.ra`). Single letters (initials)
 * never end a sentence either. `etc` and `ecc` are left out on purpose: they
 * close sentences as often as not, and the next word's capital decides.
 */
const ABBREVIATIONS = {
  en: ['mr', 'mrs', 'ms', 'mx', 'dr', 'prof', 'st', 'jr', 'sr', 'vs', 'e.g', 'i.e', 'no', 'nos', 'vol', 'vols', 'fig', 'figs', 'p', 'pp', 'ch', 'chap', 'cf', 'approx', 'dept', 'est', 'inc', 'ltd', 'co', 'corp', 'mt', 'rev', 'gen', 'col', 'capt', 'lt', 'sgt', 'gov', 'hon', 'messrs', 'a.m', 'p.m', 'u.s', 'u.k', 'ed', 'eds', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec'],
  it: ['sig', 'sigg', 'sig.ra', 'sig.na', 'sig.ri', 'dott', 'dott.ssa', 'prof', 'prof.ssa', 'avv', 'ing', 'arch', 'geom', 'rag', 'on', 'sen', 'dr', 'pag', 'pagg', 'cap', 'capp', 'vol', 'voll', 'fig', 'es', 'cfr', 'ca', 'sec', 'secc', 'n', 'nn', 'tel', 'sg', 'ss', 'mons', 'gen', 'col', 'cav', 'comm', 'egr', 'gent', 'spett', 'ill', 'mo', 'ma', 'c.so', 'v.le', 'p.za', 'ecc.mo', 'rev', 'd.c', 'a.c', 'p.es'],
  de: ['z.b', 'usw', 'bzw', 'ca', 'dr', 'hr', 'fr', 'nr', 'str', 'vgl', 'evtl', 'ggf', 'u.a', 'd.h', 'bspw', 'inkl', 'prof', 'st', 's', 'u.s.w', 'z.t', 'o.ä'],
  fr: ['m', 'mm', 'mme', 'mmes', 'mlle', 'mlles', 'dr', 'pr', 'st', 'ste', 'p.ex', 'cf', 'av', 'apr', 'env', 'chap', 'vol', 'fig', 'n°'],
  es: ['sr', 'sra', 'srta', 'sres', 'dr', 'dra', 'ud', 'uds', 'vd', 'vds', 'pág', 'págs', 'vol', 'fig', 'cap', 'núm', 'p.ej', 'av', 'gral', 'lic'],
  pt: ['sr', 'sra', 'srta', 'dr', 'dra', 'prof', 'profa', 'exa', 'exmo', 'v.exa', 'pág', 'vol', 'fig', 'cap', 'av', 'p.ex'],
};
const ABBR_SETS = Object.fromEntries(Object.entries(ABBREVIATIONS).map(([k, v]) => [k, new Set(v)]));
// Titles every European language shares, so a quote in another language still reads well.
const ABBR_COMMON = new Set(['dr', 'prof', 'st', 'mr', 'mrs', 'ms', 'vol', 'fig', 'cap', 'pag', 'p', 'pp', 'cf', 'cfr', 'e.g', 'i.e', 'z.b', 'p.ex', 'p.ej']);

const TERMINATORS = '.!?…‽';
/** Stands in for a skipped character (a footnote marker) while splitting. */
const MASK = '\u0000';
const CJK_TERMINATORS = '。！？';
const CLOSERS = '"\'”’»)]›」』';
const OPENERS = '"\'“‘«([‹¿¡—–-「『';

/** The two-letter language for speech: the book's, else the UI's, else English. */
export function ttsLang(bookLang, uiLang) {
  for (const l of [bookLang, uiLang]) {
    const base = String(l || '').trim().toLowerCase().split(/[-_.]/)[0];
    if (/^[a-z]{2,3}$/.test(base)) return base;
  }
  return 'en';
}

/** Whether `word` (the letters before a full stop) is an abbreviation in `lang`. */
export function isAbbreviation(word, lang = 'en') {
  const w = String(word || '').toLowerCase().replace(/^[^\p{L}\p{N}]+/u, '');
  if (!w) return false;
  if (/^\p{L}$/u.test(w)) return true; // an initial: "J. R. R. Tolkien"
  if (/^(\p{L}\.)+\p{L}$/u.test(w)) return true; // "U.S", "a.C"
  const set = ABBR_SETS[ttsLang(lang)] || ABBR_SETS.en;
  return set.has(w) || ABBR_COMMON.has(w);
}

/**
 * Sentences of a paragraph as `[{ start, end }]` ranges into `text`, trimmed
 * of the whitespace around them. A sentence ends at . ! ? … (plus closing
 * quotes and brackets) followed by a space and a capital, a digit or an
 * opening quote/dash, unless the word before the full stop is an
 * abbreviation or an initial. A lowercase word after "..." continues the
 * sentence. CJK full stops always end one.
 */
export function splitSentences(text, lang = 'en') {
  const s = String(text || '');
  const out = [];
  let start = 0;
  const push = (from, to) => {
    while (from < to && /\s/.test(s[from])) from += 1;
    while (to > from && /\s/.test(s[to - 1])) to -= 1;
    if (to > from) out.push({ start: from, end: to });
  };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (CJK_TERMINATORS.includes(c)) {
      let j = i + 1;
      while (j < s.length && (CJK_TERMINATORS.includes(s[j]) || CLOSERS.includes(s[j]) || s[j] === MASK)) j += 1;
      push(start, j);
      start = j;
      i = j - 1;
      continue;
    }
    if (!TERMINATORS.includes(c)) continue;
    let j = i;
    while (j < s.length && TERMINATORS.includes(s[j])) j += 1;
    const single = c === '.' && j - i === 1;
    // Closing quotes, and footnote markers masked out (MASK), sit between
    // the stop and the space.
    while (j < s.length && (CLOSERS.includes(s[j]) || s[j] === MASK)) j += 1;
    if (j < s.length && !/\s/.test(s[j])) { i = j - 1; continue; }
    let k = j;
    while (k < s.length && /\s/.test(s[k])) k += 1;
    if (k >= s.length) break; // the paragraph's end closes the last sentence
    const next = s[k];
    const startsNew = /\p{Lu}|\p{Lt}|\p{N}/u.test(next) || OPENERS.includes(next);
    if (!startsNew) { i = j - 1; continue; }
    if (single) {
      // A lone full stop: the word before it may be an abbreviation.
      let w = i;
      while (w > start && /[\p{L}\p{N}.°]/u.test(s[w - 1])) w -= 1;
      if (isAbbreviation(s.slice(w, i), lang)) { i = j - 1; continue; }
    }
    push(start, j);
    start = k;
    i = k - 1;
  }
  push(start, s.length);
  return out;
}

/** Split a sentence longer than `max` at a comma, colon or space: `[{ start, end }]` (relative). */
export function splitLong(text, max = TTS_MAX_CHARS) {
  const s = String(text || '');
  const out = [];
  let from = 0;
  while (s.length - from > max) {
    const window = s.slice(from, from + max + 1);
    let cut = -1;
    for (const re of [/[;:]\s/g, /[,)\]»”]\s/g, /\s[-–—]\s/g, /\s/g]) {
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(window))) if (m.index > max * 0.35) cut = m.index + 1;
      if (cut > 0) break;
    }
    if (cut <= 0) cut = max;
    let end = from + cut;
    while (end > from && /\s/.test(s[end - 1])) end -= 1;
    out.push({ start: from, end });
    from += cut;
    while (from < s.length && /\s/.test(s[from])) from += 1;
  }
  if (from < s.length) out.push({ start: from, end: s.length });
  return out;
}

/**
 * The text of `[start, end)` of a block with its skipped ranges (footnote
 * markers) taken out and its whitespace collapsed.
 */
function spoken(block, start, end) {
  let text = '';
  let at = start;
  for (const [a, b, say] of block.skip || []) {
    if (b <= at || a >= end) continue;
    text += block.text.slice(at - block.start, Math.max(at, a) - block.start);
    // A formula is said as its short spoken form, once, where it starts.
    if (say && a >= start) text += ` ${say} `;
    at = Math.min(end, b);
  }
  text += block.text.slice(at - block.start, end - block.start);
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Speech units of a chapter. `blocks` are its paragraphs in order:
 * `{ start, text, skip?, alt? }`, `start` the chapter offset of the block's
 * first character, `skip` the chapter ranges never spoken (footnote markers),
 * `alt` an image description spoken as it is (it has no characters in the
 * page: its unit is empty, `start === end`). Each unit is a sentence (or
 * a slice of an overlong one): `{ start, end, text, block }` with chapter
 * offsets, `text` what is said. Units with nothing to say are dropped.
 */
export function speechUnits(blocks, lang = 'en', { maxChars = TTS_MAX_CHARS } = {}) {
  const units = [];
  (blocks || []).forEach((block, bi) => {
    if (!block || !block.text) return;
    if (block.alt) {
      const text = block.text.replace(/\s+/g, ' ').trim();
      if (/[\p{L}\p{N}]/u.test(text)) units.push({ start: block.start, end: block.start, text: text.slice(0, maxChars), block: bi, alt: true, img: block.img ?? -1 });
      return;
    }
    // Footnote markers are masked so "end.[1] Next" still ends a sentence.
    let masked = block.text;
    for (const [a, b] of block.skip || []) {
      const from = Math.max(0, a - block.start);
      const to = Math.min(masked.length, b - block.start);
      if (to > from) masked = masked.slice(0, from) + MASK.repeat(to - from) + masked.slice(to);
    }
    for (const r of splitSentences(masked, lang)) {
      const start = block.start + r.start;
      const end = block.start + r.end;
      const text = spoken(block, start, end);
      if (!/[\p{L}\p{N}]/u.test(text)) continue;
      if (text.length <= maxChars) { units.push({ start, end, text, block: bi }); continue; }
      // Slice the page range, then speak each slice without its markers.
      for (const part of splitLong(block.text.slice(r.start, r.end), maxChars)) {
        const ps = start + part.start;
        const pe = start + part.end;
        const pt = spoken(block, ps, pe);
        if (/[\p{L}\p{N}]/u.test(pt)) units.push({ start: ps, end: pe, text: pt.slice(0, maxChars), block: bi });
      }
    }
  });
  return units;
}

/**
 * Group units into /api/tts requests: one sentence, or two when the first is
 * short (under `minChars`), both in the same paragraph and together within
 * `maxChars`. `[{ from, to, text, start, end }]`, `to` exclusive.
 */
export function chunkUnits(units, { maxChars = TTS_MAX_CHARS, minChars = TTS_MIN_CHARS, maxUnits = 2 } = {}) {
  const chunks = [];
  const list = units || [];
  let i = 0;
  while (i < list.length) {
    let to = i + 1;
    let text = list[i].text;
    while (to < list.length && to - i < maxUnits && text.length < minChars
      && list[to].block === list[i].block && !list[to].alt && !list[i].alt
      && text.length + 1 + list[to].text.length <= maxChars) {
      text = `${text} ${list[to].text}`;
      to += 1;
    }
    chunks.push({ from: i, to, text, start: list[i].start, end: list[to - 1].end });
    i = to;
  }
  return chunks;
}

/**
 * The unit to read from at a chapter offset: the one holding it, else the
 * first after it, else the last (-1 when there are none).
 */
export function unitAt(units, offset) {
  const list = units || [];
  if (!list.length) return -1;
  const o = Math.max(0, Number(offset) || 0);
  let lo = 0;
  let hi = list.length - 1;
  // First unit whose end is past the offset.
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].end <= o && !(list[mid].alt && list[mid].start >= o)) lo = mid + 1; else hi = mid;
  }
  if (list[lo].end <= o && !(list[lo].alt && list[lo].start >= o)) return list.length - 1;
  return lo;
}

/** The chunk holding unit `index` (-1 when none). */
export function chunkOf(chunks, index) {
  return (chunks || []).findIndex((c) => index >= c.from && index < c.to);
}

/** A unit as a saved location `chapter:offset` (its first character). */
export function unitLocation(chapter, unit) {
  return formatLocation(chapter, unit ? unit.start : 0);
}

/**
 * Where the voice is inside a chunk, from the share of its audio played
 * (`fraction`, 0..1): `{ unit, offset }`, the unit index being spoken and an
 * estimated chapter offset, both by the share of characters (speech runs at
 * a roughly even pace).
 */
export function voiceAt(chunk, units, fraction) {
  if (!chunk) return { unit: -1, offset: 0 };
  const f = Math.min(1, Math.max(0, Number(fraction) || 0));
  const parts = units.slice(chunk.from, chunk.to);
  const total = parts.reduce((n, u) => n + u.text.length + 1, 0) || 1;
  let at = f * total;
  for (let k = 0; k < parts.length; k += 1) {
    const share = parts[k].text.length + 1;
    if (at < share || k === parts.length - 1) {
      const u = parts[k];
      const local = Math.min(1, at / share);
      return { unit: chunk.from + k, offset: Math.round(u.start + (u.end - u.start) * local) };
    }
    at -= share;
  }
  return { unit: chunk.from, offset: chunk.start };
}

/** The audio's playback rate for a chosen speed over the speed it was synthesized at. */
export function playbackRate(chosen, synthesized = 1) {
  const base = Number(synthesized) > 0 ? Number(synthesized) : 1;
  const c = Number(chosen) > 0 ? Number(chosen) : base;
  return Math.min(2.5, Math.max(0.5, Math.round((c / base) * 100) / 100));
}

/** Player speed from an assistant value (number or "1.2x"), clamped to 0.5-2.5; null when not a number. */
export function parseSpeed(value) {
  const n = Number(String(value ?? '').trim().replace(/[x×]$/i, '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(2.5, Math.max(0.5, Math.round(n * 100) / 100));
}

/** The speeds the menu lists: the presets plus the user's own when missing. */
export function speedChoices(settingsSpeed) {
  const s = parseSpeed(settingsSpeed) || 1;
  return [...new Set([...TTS_SPEEDS, s])].sort((a, b) => a - b);
}

/** "1.2×" */
export function formatSpeed(speed) {
  const n = parseSpeed(speed) || 1;
  return `${Number.isInteger(n) ? n.toFixed(1) : String(n)}×`;
}

/** Whether an image description is worth saying (not empty, a file name or a bare "image"). */
export function meaningfulAlt(alt) {
  const a = String(alt || '').replace(/\s+/g, ' ').trim();
  if (a.length < 4 || !/\p{L}{2}/u.test(a)) return false;
  if (/\.(jpe?g|png|gif|svg|webp|bmp|tiff?)$/i.test(a) || /^[\w-]+\.\w{2,4}$/.test(a)) return false;
  if (/^(image|img|picture|figure|cover|immagine|figura|copertina|bild|abbildung|imagen|figure|illustration|illustrazione|photo|foto)[\s\d_.:-]*$/i.test(a)) return false;
  return true;
}

/* ── arXiv ──────────────────────────────────────────────────── */

/** arXiv categories and archives offered in Discover (names in i18n). */
export const ARXIV_CATEGORIES = [
  'cs.AI', 'cs.LG', 'cs.CL', 'cs.CV', 'cs.RO', 'cs.CR', 'cs.SE', 'cs.DS', 'cs.HC', 'cs',
  'stat.ML', 'stat', 'math', 'math.CO', 'math.NT', 'math.PR', 'math.OC', 'physics',
  'astro-ph', 'cond-mat', 'hep-th', 'quant-ph', 'gr-qc', 'q-bio', 'q-fin', 'econ', 'eess',
];

/** The i18n key part of a category (`cs.AI` → `cs_AI`, `astro-ph` → `astro_ph`). */
export function arxivCatKey(code) {
  return String(code || '').replace(/[.-]/g, '_');
}

/** Query string of an arXiv search or list. */
export function arxivParams({ query = '', field = 'all', category = '', sort = '', page = 1 } = {}) {
  const qs = new URLSearchParams();
  qs.set('source', 'arxiv');
  if (query.trim()) {
    qs.set('q', query.trim());
    if (field && field !== 'all') qs.set('field', field);
  }
  if (category) qs.set('category', category);
  if (sort) qs.set('sort', sort);
  if (page > 1) qs.set('page', String(page));
  return qs.toString();
}

/** "Ann Lee, Bo Chen et al." */
export function shortAuthors(authors, max = 2, etAl = 'et al.') {
  const list = (authors || []).filter(Boolean);
  if (list.length <= max + 1) return list.join(', ');
  return `${list.slice(0, max).join(', ')} ${etAl}`;
}

const GREEK = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ',
  iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
};
const TEX_SYMBOLS = {
  times: '×', cdot: '·', pm: '±', mp: '∓', leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', sim: '∼',
  simeq: '≃', equiv: '≡', propto: '∝', infty: '∞', partial: '∂', nabla: '∇', sum: '∑', prod: '∏', int: '∫', to: '→',
  rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', mapsto: '↦', in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', cup: '∪',
  cap: '∩', forall: '∀', exists: '∃', ell: 'ℓ', hbar: 'ℏ', ldots: '…', cdots: '⋯', dots: '…', circ: '∘', star: '⋆',
  langle: '⟨', rangle: '⟩', vert: '|', mid: '|', log: 'log', exp: 'exp', sin: 'sin', cos: 'cos', max: 'max', min: 'min',
  lim: 'lim', sqrt: '√', quad: ' ', qquad: ' ', ',': ' ', ';': ' ', '!': '', '%': '%', '&': '&', '_': '_', '#': '#', '{': '{', '}': '}',
};
const BLACKBOARD = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', E: '𝔼', P: 'ℙ' };
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ', i: 'ⁱ' };
const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋' };

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Read one TeX argument at `i` (a `{…}` group or one character): [text, next index]. */
function texArg(src, i) {
  while (src[i] === ' ') i += 1;
  if (src[i] !== '{') return [src[i] || '', i + 1];
  let depth = 0;
  for (let j = i; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}') { depth -= 1; if (depth === 0) return [src.slice(i + 1, j), j + 1]; }
  }
  return [src.slice(i + 1), src.length];
}

/**
 * A light rendering of TeX math (an arXiv abstract's `$…$`): Greek letters
 * and common symbols as characters, `\frac{a}{b}` as a/b, `\mathbb{R}` as ℝ,
 * superscripts and subscripts as `<sup>`/`<sub>` (`html`) or Unicode digits
 * (speech). Unknown commands keep their name. Everything is escaped first.
 */
export function texToText(tex, { html = false } = {}) {
  const src = String(tex || '');
  let out = '';
  let i = 0;
  const wrap = (tag, inner, map) => {
    if (html) return `<${tag}>${inner}</${tag}>`;
    const plain = inner.replace(/<[^>]+>/g, '');
    return [...plain].every((c) => map[c]) ? [...plain].map((c) => map[c]).join('') : (tag === 'sup' ? `^${plain}` : `_${plain}`);
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      const m = /^[A-Za-z]+|^./.exec(src.slice(i + 1));
      const name = m ? m[0] : '';
      i += 1 + name.length;
      if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
        const [a, j] = texArg(src, i);
        const [b, k] = texArg(src, j);
        i = k;
        const A = texToText(a, { html });
        const B = texToText(b, { html });
        out += `${/^[\w.]+$/.test(a) ? A : `(${A})`}/${/^[\w.]+$/.test(b) ? B : `(${B})`}`;
      } else if (name === 'mathbb') {
        const [a, j] = texArg(src, i);
        i = j;
        out += [...a].map((ch) => BLACKBOARD[ch] || ch).join('');
      } else if (/^(mathrm|mathbf|mathit|mathcal|mathsf|mathtt|text|textrm|textbf|textit|operatorname|boldsymbol|bm|emph|hat|bar|tilde|vec|widehat|overline)$/.test(name)) {
        const [a, j] = texArg(src, i);
        i = j;
        out += texToText(a, { html });
      } else if (name === 'sqrt') {
        const [a, j] = texArg(src, i);
        i = j;
        out += `√(${texToText(a, { html })})`;
      } else if (/^(left|right|big|Big|bigg|Bigg|displaystyle|limits|nolimits)$/.test(name)) {
        // Sizing only.
      } else if (GREEK[name]) {
        out += GREEK[name];
      } else if (name in TEX_SYMBOLS) {
        out += html ? escapeHtml(TEX_SYMBOLS[name]) : TEX_SYMBOLS[name];
      } else {
        out += html ? escapeHtml(name) : name;
      }
    } else if (c === '^' || c === '_') {
      const [a, j] = texArg(src, i + 1);
      i = j;
      out += wrap(c === '^' ? 'sup' : 'sub', texToText(a, { html }), c === '^' ? SUP : SUB);
    } else if (c === '{' || c === '}') {
      i += 1;
    } else if (c === '~') {
      out += ' ';
      i += 1;
    } else {
      out += html ? escapeHtml(c) : c;
      i += 1;
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** An abstract as safe HTML: text escaped, `$…$` math rendered lightly. */
export function abstractHtml(text) {
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  let out = '';
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('$', i);
    if (open < 0) { out += escapeHtml(src.slice(i)); break; }
    const display = src[open + 1] === '$';
    const close = src.indexOf(display ? '$$' : '$', open + (display ? 2 : 1));
    if (close < 0) { out += escapeHtml(src.slice(i)); break; }
    out += escapeHtml(src.slice(i, open));
    const tex = src.slice(open + (display ? 2 : 1), close);
    out += `<span class="reader-tex">${texToText(tex, { html: true })}</span>`;
    i = close + (display ? 2 : 1);
  }
  return out;
}

/**
 * What read aloud says for a formula (its TeX `alttext`): short ones as
 * characters (x², α, 512×512), longer ones nothing (they are skipped).
 */
export function mathSpeech(tex, max = 24) {
  const t = texToText(tex);
  if (!t || t.length > max || /[\\^_{}]/.test(t)) return '';
  return t;
}

