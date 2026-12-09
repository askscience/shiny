/**
 * keyboardLayouts.js — the virtual keyboard's layouts, one per interface
 * language, and the accent variants a long press offers. Pure data and pure
 * helpers: keyboard.js draws the keys, Settings lists the layouts.
 *
 * Keys carry the lower-case letter; Shift types `toUpperCase()` of it, which
 * also covers Greek and Cyrillic. Each layout keeps three letter rows of at
 * most twelve keys, so a phone in portrait still fits them; the letters a row
 * has no room for sit behind a long press on their base letter.
 */

const row = (s) => s.split(' ');

const QWERTY = [
  row('q w e r t y u i o p'),
  row('a s d f g h j k l'),
  row('z x c v b n m'),
];

const QWERTZ = [
  row('q w e r t z u i o p'),
  row('a s d f g h j k l'),
  row('y x c v b n m'),
];

/** Rows built from a base with extra keys at the end of each row. */
function extend(base, extra) {
  return base.map((r, i) => (extra[i] ? [...r, ...row(extra[i])] : [...r]));
}

/**
 * Layout: `code` is the language (also the dictionary the server suggests
 * from), `label` the language key's caption, `variants` maps a key to the
 * letters its long press offers, in order.
 */
export const LAYOUTS = [
  {
    code: 'en', label: 'EN', dir: 'ltr', rows: QWERTY,
    variants: { a: 'àáâäã', e: 'éèêë', i: 'íìîï', o: 'óòôöõ', u: 'úùûü', c: 'ç', n: 'ñ' },
  },
  {
    code: 'it', label: 'IT', dir: 'ltr',
    rows: extend(QWERTY, ['', 'è', 'ù']),
    variants: { a: 'à', e: 'èé', i: 'ì', o: 'ò', u: 'ù', 'è': 'é' },
  },
  {
    code: 'es', label: 'ES', dir: 'ltr',
    rows: extend(QWERTY, ['', 'ñ']),
    variants: { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'úü', n: 'ñ' },
  },
  {
    code: 'pt', label: 'PT', dir: 'ltr',
    rows: extend(QWERTY, ['', 'ç']),
    variants: { a: 'ãáàâ', e: 'éê', i: 'í', o: 'õóô', u: 'úü', c: 'ç' },
  },
  {
    code: 'fr', label: 'FR', dir: 'ltr',
    rows: [
      row('a z e r t y u i o p'),
      row('q s d f g h j k l m'),
      row('w x c v b n é'),
    ],
    variants: { a: 'àâæ', e: 'éèêë', 'é': 'èêë', i: 'îï', o: 'ôœ', u: 'ùûü', c: 'ç', y: 'ÿ' },
  },
  {
    code: 'de', label: 'DE', dir: 'ltr',
    rows: extend(QWERTZ, ['ü', 'ö ä']),
    variants: { s: 'ß', a: 'ä', o: 'ö', u: 'ü', e: 'é' },
  },
  {
    code: 'nl', label: 'NL', dir: 'ltr', rows: QWERTY,
    variants: { a: 'áä', e: 'éëè', i: 'ïí', o: 'óö', u: 'üú' },
  },
  {
    code: 'da', label: 'DA', dir: 'ltr',
    rows: extend(QWERTY, ['å', 'æ ø']),
    variants: { a: 'åæ', o: 'øó', e: 'é' },
  },
  {
    code: 'sv', label: 'SV', dir: 'ltr',
    rows: extend(QWERTY, ['å', 'ö ä']),
    variants: { a: 'åä', o: 'ö', e: 'é' },
  },
  {
    code: 'fi', label: 'FI', dir: 'ltr',
    rows: extend(QWERTY, ['å', 'ö ä']),
    variants: { a: 'äå', o: 'ö', s: 'š', z: 'ž' },
  },
  {
    code: 'et', label: 'ET', dir: 'ltr',
    rows: extend(QWERTY, ['ü õ', 'ö ä']),
    variants: { a: 'ä', o: 'öõ', u: 'ü', s: 'š', z: 'ž' },
  },
  {
    code: 'pl', label: 'PL', dir: 'ltr', rows: QWERTY,
    variants: { a: 'ą', c: 'ć', e: 'ę', l: 'ł', n: 'ń', o: 'ó', s: 'ś', z: 'żź' },
  },
  {
    code: 'cs', label: 'CS', dir: 'ltr', rows: QWERTZ,
    variants: {
      a: 'á', c: 'č', d: 'ď', e: 'ěé', i: 'í', n: 'ň', o: 'ó',
      r: 'ř', s: 'š', t: 'ť', u: 'ůú', y: 'ý', z: 'ž',
    },
  },
  {
    code: 'sk', label: 'SK', dir: 'ltr', rows: QWERTZ,
    variants: {
      a: 'áä', c: 'č', d: 'ď', e: 'é', i: 'í', l: 'ľĺ', n: 'ň', o: 'ôó',
      r: 'ŕ', s: 'š', t: 'ť', u: 'ú', y: 'ý', z: 'ž',
    },
  },
  {
    code: 'hu', label: 'HU', dir: 'ltr',
    rows: extend(QWERTZ, ['ö ü', 'é á']),
    variants: { a: 'á', e: 'é', i: 'í', o: 'óöő', 'ö': 'ő', u: 'úüű', 'ü': 'ű' },
  },
  {
    code: 'hr', label: 'HR', dir: 'ltr', rows: QWERTZ,
    variants: { c: 'čć', d: 'đ', s: 'š', z: 'ž' },
  },
  {
    code: 'sl', label: 'SL', dir: 'ltr', rows: QWERTZ,
    variants: { c: 'čć', s: 'š', z: 'ž' },
  },
  {
    code: 'ro', label: 'RO', dir: 'ltr', rows: QWERTY,
    variants: { a: 'ăâ', i: 'î', s: 'ș', t: 'ț' },
  },
  {
    code: 'lt', label: 'LT', dir: 'ltr', rows: QWERTY,
    variants: { a: 'ą', c: 'č', e: 'ėę', i: 'į', s: 'š', u: 'ūų', z: 'ž' },
  },
  {
    code: 'lv', label: 'LV', dir: 'ltr', rows: QWERTY,
    variants: {
      a: 'ā', c: 'č', e: 'ē', g: 'ģ', i: 'ī', k: 'ķ', l: 'ļ', n: 'ņ',
      s: 'š', u: 'ū', z: 'ž',
    },
  },
  {
    code: 'ga', label: 'GA', dir: 'ltr', rows: QWERTY,
    variants: { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú' },
  },
  {
    code: 'mt', label: 'MT', dir: 'ltr',
    rows: extend(QWERTY, ['ġ ħ', 'ż', 'ċ']),
    variants: { a: 'à', c: 'ċ', e: 'è', g: 'ġ', h: 'ħ', i: 'ìî', o: 'ò', u: 'ù', z: 'ż' },
  },
  {
    code: 'el', label: 'ΕΛ', dir: 'ltr',
    rows: [
      row('ς ε ρ τ υ θ ι ο π'),
      row('α σ δ φ γ η ξ κ λ'),
      row('ζ χ ψ ω β ν μ'),
    ],
    variants: { 'α': 'ά', 'ε': 'έ', 'η': 'ή', 'ι': 'ίϊΐ', 'ο': 'ό', 'υ': 'ύϋΰ', 'ω': 'ώ' },
  },
  {
    code: 'ru', label: 'RU', dir: 'ltr',
    rows: [
      row('й ц у к е н г ш щ з х'),
      row('ф ы в а п р о л д ж э'),
      row('я ч с м и т ь б ю'),
    ],
    variants: { 'е': 'ё', 'ь': 'ъ' },
  },
  {
    code: 'uk', label: 'УК', dir: 'ltr',
    rows: [
      row('й ц у к е н г ш щ з х ї'),
      row('ф і в а п р о л д ж є'),
      row('я ч с м и т ь б ю'),
    ],
    variants: { 'г': 'ґ', 'і': 'ї', 'е': 'є' },
  },
  {
    // Phonetic, the layout Bulgarian phones and PCs use by default.
    code: 'bg', label: 'БГ', dir: 'ltr',
    rows: [
      row('я в е р т ъ у и о п ч'),
      row('а с д ф г х й к л ш щ'),
      row('з ь ц ж б н м ю'),
    ],
    variants: { 'и': 'ѝ' },
  },
  {
    code: 'ar', label: 'ع', dir: 'rtl', noShift: true,
    rows: [
      row('ض ص ث ق ف غ ع ه خ ح ج د'),
      row('ش س ي ب ل ا ت ن م ك ط'),
      row('ئ ء ؤ ر لا ى ة و ز ظ'),
    ],
    variants: { 'ا': 'أإآ', 'ي': 'ى', 'ه': 'ة' },
  },
];

/** Symbols page (123), the same in every language. */
export const SYMBOL_ROWS = [
  row('1 2 3 4 5 6 7 8 9 0'),
  row('- / : ; ( ) $ & @ "'),
  row('# = + . , ? ! \''),
];

/** Long press on the symbols page. */
export const SYMBOL_VARIANTS = {
  '$': '€£¥', '-': '–_', '?': '¿', '!': '¡', '"': '«»„“”', "'": '’‘', '.': '…',
  '/': '\\|', '(': '[{<', ')': ']}>', '=': '≠≈', '+': '±', '#': '%‰', '0': '°',
};

export function findLayout(code) {
  return LAYOUTS.find((l) => l.code === code) || null;
}

/** The letters a long press on `key` offers ([] when it has none). */
export function variantsFor(layout, key, symbols = false) {
  const map = symbols ? SYMBOL_VARIANTS : layout?.variants;
  const v = map?.[key];
  return v ? [...v] : [];
}

/**
 * The layouts a new user starts with: the interface language's, then
 * English for addresses and code, without repeats.
 */
export function defaultLayouts(locale) {
  const codes = [];
  if (findLayout(locale)) codes.push(locale);
  if (!codes.includes('en')) codes.push('en');
  return codes;
}

/** Only codes that have a layout, in the order given, without repeats. */
export function cleanLayouts(codes, locale) {
  const out = [];
  for (const c of Array.isArray(codes) ? codes : []) {
    if (findLayout(c) && !out.includes(c)) out.push(c);
  }
  return out.length ? out : defaultLayouts(locale);
}
