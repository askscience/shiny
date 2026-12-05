/**
 * core.js: the Editor's pure logic, without DOM or network.
 *
 *   languages  → detection by file name, comment syntax, display name
 *   tokenizer  → one line at a time with a small carried state (block
 *                comments, multi-line strings, fenced code, HTML tags), so the
 *                window only highlights the rows on screen and can resume from
 *                any line
 *   editing    → indent/outdent, comment toggle, auto-indent, bracket matching
 *   search     → building the find regex and listing matches
 *
 * Kept free of imports so plain Node tests can load it (core.test.mjs).
 */

/* ── Languages ─────────────────────────────────────────────── */

const words = (s) => new Set(s.split(/\s+/).filter(Boolean));

const JS_KW = words(`break case catch class const continue debugger default delete do else export extends
  finally for from function if import in instanceof let new of return static super switch this throw try
  typeof var void while with yield async await get set`);
const TS_KW = words(`${[...JS_KW].join(' ')} type interface enum implements namespace declare abstract private
  protected public readonly as is keyof infer satisfies override module`);
const JS_CONST = words('true false null undefined NaN Infinity');
const JS_TYPES = words('string number boolean any unknown never object symbol bigint void Array Promise Map Set Record Partial');

const RUST_KW = words(`as async await break const continue crate dyn else enum extern fn for if impl in let loop
  match mod move mut pub ref return self Self static struct super trait type union unsafe use where while`);
const RUST_TYPES = words('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Option Result Box Rc Arc');
const RUST_CONST = words('true false None Some Ok Err');

const PY_KW = words(`and as assert async await break class continue def del elif else except finally for from
  global if import in is lambda nonlocal not or pass raise return try while with yield match case`);
const PY_CONST = words('True False None self cls');
const PY_TYPES = words('int float str bool list dict set tuple bytes object type range len print isinstance super');

const C_KW = words(`auto break case const continue default do else enum extern for goto if inline register
  restrict return sizeof static struct switch typedef union volatile while`);
const CPP_KW = words(`${[...C_KW].join(' ')} class namespace template typename public private protected virtual
  override new delete this throw try catch using operator friend constexpr noexcept nullptr explicit`);
const C_TYPES = words('void char short int long float double signed unsigned bool size_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t FILE');
const C_CONST = words('true false NULL nullptr');

const JAVA_KW = words(`abstract assert break case catch class continue default do else enum extends final finally
  for if implements import instanceof interface native new package private protected public return static super
  switch synchronized this throw throws transient try volatile while var record`);
const JAVA_TYPES = words('void boolean byte char short int long float double String Object List Map');

const GO_KW = words(`break case chan const continue default defer else fallthrough for func go goto if import
  interface map package range return select struct switch type var`);
const GO_TYPES = words('bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr');
const GO_CONST = words('true false nil iota');

const SH_KW = words(`if then else elif fi for while until do done case esac in function return local export
  readonly declare unset shift break continue exit source alias select time`);
const SH_BUILTIN = words('echo printf cd pwd test read set eval exec trap wait kill true false');

const SQL_KW = words(`select from where and or not insert into values update set delete create table drop alter
  add column index view join left right inner outer full on as group by order having limit offset union all
  distinct case when then else end is null like in between exists primary key foreign references default
  unique check constraint begin commit rollback transaction if returning with recursive asc desc pragma
  integer text real blob varchar char boolean date timestamp autoincrement`);

const CSS_KW = words('important media import supports keyframes font-face charset layer container');

/**
 * Language table. `line`: line comment tokens; `block`: block comment pair;
 * `strings`: delimiters, longest first; `multiline`: delimiters that may span
 * lines; `escape`: backslash escapes inside strings.
 */
export const LANGUAGES = {
  plain: { name: 'Plain text', kind: 'plain' },
  js: { name: 'JavaScript', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['`', '"', "'"], multiline: ['`'], keywords: JS_KW, consts: JS_CONST, types: new Set(), regex: true, capsTypes: true },
  ts: { name: 'TypeScript', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['`', '"', "'"], multiline: ['`'], keywords: TS_KW, consts: JS_CONST, types: JS_TYPES, regex: true, capsTypes: true },
  json: { name: 'JSON', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['"'], keywords: new Set(), consts: words('true false null'), keyColon: true },
  rust: { name: 'Rust', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['"'], multiline: ['"'], keywords: RUST_KW, consts: RUST_CONST, types: RUST_TYPES, capsTypes: true, rust: true },
  python: { name: 'Python', kind: 'c', line: ['#'], strings: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], keywords: PY_KW, consts: PY_CONST, types: PY_TYPES, decorators: true },
  c: { name: 'C', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['"', "'"], keywords: C_KW, consts: C_CONST, types: C_TYPES, directives: true },
  cpp: { name: 'C++', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['"', "'"], keywords: CPP_KW, consts: C_CONST, types: C_TYPES, directives: true, capsTypes: true },
  java: { name: 'Java', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['"', "'"], keywords: JAVA_KW, consts: JS_CONST, types: JAVA_TYPES, decorators: true, capsTypes: true },
  go: { name: 'Go', kind: 'c', line: ['//'], block: ['/*', '*/'], strings: ['`', '"', "'"], multiline: ['`'], keywords: GO_KW, consts: GO_CONST, types: GO_TYPES },
  shell: { name: 'Shell', kind: 'c', line: ['#'], strings: ['"', "'"], multiline: ['"', "'"], keywords: SH_KW, consts: new Set(), types: SH_BUILTIN, shell: true },
  sql: { name: 'SQL', kind: 'c', line: ['--'], block: ['/*', '*/'], strings: ["'", '"'], keywords: SQL_KW, consts: words('true false null'), types: new Set(), caseless: true },
  toml: { name: 'TOML', kind: 'c', line: ['#'], strings: ['"""', "'''", '"', "'"], multiline: ['"""', "'''"], keywords: new Set(), consts: words('true false inf nan'), types: new Set(), toml: true },
  yaml: { name: 'YAML', kind: 'c', line: ['#'], strings: ['"', "'"], keywords: new Set(), consts: words('true false null yes no on off True False Null'), types: new Set(), yaml: true },
  css: { name: 'CSS', kind: 'css', block: ['/*', '*/'], strings: ['"', "'"], keywords: CSS_KW },
  html: { name: 'HTML', kind: 'html', block: ['<!--', '-->'] },
  xml: { name: 'XML', kind: 'html', block: ['<!--', '-->'] },
  markdown: { name: 'Markdown', kind: 'markdown', block: ['<!--', '-->'] },
  diff: { name: 'Diff', kind: 'diff' },
};

const EXT = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js',
  ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'ts',
  json: 'json', jsonc: 'json', json5: 'json', webmanifest: 'json', ipynb: 'json', lock: 'plain',
  rs: 'rust',
  py: 'python', pyw: 'python', pyi: 'python',
  c: 'c', h: 'c',
  cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  java: 'java', kt: 'java', kts: 'java',
  go: 'go',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ksh: 'shell', env: 'shell',
  sql: 'sql',
  toml: 'toml', ini: 'toml', cfg: 'toml', conf: 'toml', desktop: 'toml', service: 'toml',
  yaml: 'yaml', yml: 'yaml',
  css: 'css', scss: 'css', less: 'css',
  html: 'html', htm: 'html', xhtml: 'html', vue: 'html', svelte: 'html',
  xml: 'xml', svg: 'xml', plist: 'xml', xsl: 'xml', rss: 'xml', atom: 'xml',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  diff: 'diff', patch: 'diff',
  txt: 'plain', text: 'plain', log: 'plain', csv: 'plain', tsv: 'plain',
};

const NAMES = {
  makefile: 'shell', gnumakefile: 'shell', dockerfile: 'shell', containerfile: 'shell',
  '.bashrc': 'shell', '.zshrc': 'shell', '.profile': 'shell', '.bash_profile': 'shell', '.zprofile': 'shell',
  '.env': 'shell', pkgbuild: 'shell', 'cargo.lock': 'toml', '.gitconfig': 'toml', '.editorconfig': 'toml',
};

/** Extensions the editor opens (the Files "open with" list is built from it). */
export const TEXT_EXTENSIONS = Object.keys(EXT);

/** The language id for a file name. */
export function detectLanguage(name = '') {
  const base = String(name).split('/').pop().toLowerCase();
  if (NAMES[base]) return NAMES[base];
  const dot = base.lastIndexOf('.');
  if (dot < 0) return 'plain';
  return EXT[base.slice(dot + 1)] || 'plain';
}

/** Guess a language from the first line when the name says nothing. */
export function sniffLanguage(text = '') {
  const first = String(text).slice(0, 200).split('\n', 1)[0];
  if (/^#!.*\b(ba|z|k|da)?sh\b/.test(first)) return 'shell';
  if (/^#!.*\bpython/.test(first)) return 'python';
  if (/^#!.*\bnode\b/.test(first)) return 'js';
  if (/^<\?xml/.test(first)) return 'xml';
  if (/^<!doctype html/i.test(first)) return 'html';
  return null;
}

export function languageName(id) {
  return (LANGUAGES[id] || LANGUAGES.plain).name;
}

/** Comment syntax used by the comment toggle. */
export function commentSyntax(id) {
  const lang = LANGUAGES[id] || LANGUAGES.plain;
  if (lang.line?.length) return { line: lang.line[0] };
  if (lang.block) return { block: lang.block };
  return null;
}

/* ── Tokenizer ─────────────────────────────────────────────── */

/** Longest line that is still highlighted (minified files stay plain). */
export const MAX_HIGHLIGHT_LINE = 4000;

const NUM_RE = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?)[a-zA-Z\d]*/y;
const IDENT_RE = /[A-Za-z_$][\w$]*/y;
const SH_IDENT_RE = /[A-Za-z_][\w-]*/y;
const WS_RE = /\s*/y;

function sticky(re, text, at) {
  re.lastIndex = at;
  const m = re.exec(text);
  return m && m.index === at ? m[0] : null;
}

function isWord(ch) {
  return !!ch && /[\w$]/.test(ch);
}

/** Find the end of a string starting after its opening delimiter. */
function scanString(text, from, delim, escape) {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (escape && ch === '\\') { i += 2; continue; }
    if (text.startsWith(delim, i)) return i + delim.length;
    i += 1;
  }
  return -1;
}

/** Do backslash escapes apply inside this kind of string? */
function stringEscapes(lang, delim) {
  if (lang.shell && delim === "'") return false;
  if (lang.toml && delim.startsWith("'")) return false;
  if (lang === LANGUAGES.go && delim === '`') return false;
  return true;
}

/**
 * Tokenize a C-family-like line (most languages). Returns tokens as
 * `[from, to, class]` and the state the next line starts in.
 */
function tokenizeC(text, lang, state, tokens) {
  let i = 0;
  const n = text.length;
  const push = (from, to, cls) => { if (to > from) tokens.push([from, to, cls]); };
  let prevSignificant = '';

  if (state.startsWith('bc')) {
    const end = text.indexOf(lang.block[1]);
    if (end < 0) { push(0, n, 'com'); return state; }
    push(0, end + lang.block[1].length, 'com');
    i = end + lang.block[1].length;
    state = '';
  } else if (state.startsWith('s:')) {
    const delim = state.slice(2);
    const raw = delim.startsWith('r');
    const close = raw ? `"${delim.slice(1)}` : delim;
    const end = scanString(text, 0, close, !raw && stringEscapes(lang, delim));
    if (end < 0) { push(0, n, 'str'); return state; }
    push(0, end, 'str');
    i = end;
    state = '';
  }

  // Line-level shapes.
  if (i === 0) {
    if (lang.yaml) {
      const m = /^(\s*(?:-\s+)?)([^\s#'"][^:#]*?|"[^"]*"|'[^']*')(\s*:)(?=\s|$)/.exec(text);
      if (m) { push(m[1].length, m[1].length + m[2].length, 'key'); i = m[1].length + m[2].length; }
      else if (/^(---|\.\.\.)\s*$/.test(text)) { push(0, n, 'meta'); return state; }
    } else if (lang.toml) {
      const sec = /^\s*\[\[?[^\]]*\]\]?/.exec(text);
      if (sec) { push(0, sec[0].length, 'head'); i = sec[0].length; }
      else {
        const m = /^(\s*)([\w.\-"']+)(\s*=)/.exec(text);
        if (m) { push(m[1].length, m[1].length + m[2].length, 'key'); i = m[1].length + m[2].length; }
      }
    } else if (lang.directives) {
      const m = /^\s*#\s*\w+/.exec(text);
      if (m) {
        push(m.index, m[0].length, 'meta');
        i = m[0].length;
      }
    }
  }

  while (i < n) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') { i += 1; continue; }

    // Comments.
    if (lang.line && lang.line.some((t) => text.startsWith(t, i))) {
      if (!lang.shell || i === 0 || /\s/.test(text[i - 1])) { push(i, n, 'com'); return state; }
    }
    if (lang.block && text.startsWith(lang.block[0], i)) {
      const end = text.indexOf(lang.block[1], i + lang.block[0].length);
      if (end < 0) { push(i, n, 'com'); return 'bc'; }
      push(i, end + lang.block[1].length, 'com');
      i = end + lang.block[1].length;
      continue;
    }

    // Rust specials: raw strings, attributes, char literals vs lifetimes.
    if (lang.rust) {
      const raw = /^b?r(#*)"/.exec(text.slice(i, i + 12));
      if (raw && !isWord(text[i - 1])) {
        const hashes = raw[1];
        const close = `"${hashes}`;
        const end = text.indexOf(close, i + raw[0].length);
        if (end < 0) { push(i, n, 'str'); return `s:r${hashes}`; }
        push(i, end + close.length, 'str');
        i = end + close.length;
        continue;
      }
      if (ch === '#' && (text[i + 1] === '[' || (text[i + 1] === '!' && text[i + 2] === '['))) {
        const end = text.indexOf(']', i);
        const to = end < 0 ? n : end + 1;
        push(i, to, 'meta');
        i = to;
        continue;
      }
      if (ch === "'") {
        const m = /^'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F]+\}|.)|[^\\'])'/.exec(text.slice(i, i + 14));
        if (m) { push(i, i + m[0].length, 'str'); i += m[0].length; continue; }
        const life = /^'[A-Za-z_]\w*/.exec(text.slice(i));
        if (life) { push(i, i + life[0].length, 'type'); i += life[0].length; continue; }
      }
    }

    // Strings.
    const delim = lang.strings && lang.strings.find((d) => text.startsWith(d, i));
    if (delim && !(lang.rust && delim === "'")) {
      let start = i;
      // Python string prefixes (f"", r'', b"") are part of the token.
      if (lang.decorators && /[rRbBfFuU]/.test(text[i - 1] || '') && !isWord(text[i - 2])) start = i - 1;
      const end = scanString(text, i + delim.length, delim, stringEscapes(lang, delim));
      if (end < 0) {
        push(start, n, 'str');
        if (lang.multiline && lang.multiline.includes(delim)) return `s:${delim}`;
        return state;
      }
      let cls = 'str';
      if (lang.keyColon) {
        WS_RE.lastIndex = end;
        WS_RE.exec(text);
        if (text[WS_RE.lastIndex] === ':') cls = 'key';
      }
      push(start, end, cls);
      i = end;
      prevSignificant = '"';
      continue;
    }

    // JavaScript regex literals.
    if (lang.regex && ch === '/' && (prevSignificant === '' || /[(,=:[!&|?{};+\-*%<>~^]$/.test(prevSignificant) || prevSignificant === 'return' || prevSignificant === 'typeof')) {
      let j = i + 1;
      let inClass = false;
      let ok = false;
      while (j < n) {
        const c = text[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { ok = true; break; }
        j += 1;
      }
      if (ok && j > i + 1) {
        let end = j + 1;
        while (end < n && /[a-z]/.test(text[end])) end += 1;
        push(i, end, 'str');
        i = end;
        prevSignificant = '"';
        continue;
      }
    }

    // Shell variables.
    if (lang.shell && ch === '$') {
      const m = /^\$(?:\{[^}]*\}|[A-Za-z_]\w*|[0-9@#?*!$-])/.exec(text.slice(i));
      if (m) { push(i, i + m[0].length, 'var'); i += m[0].length; continue; }
    }

    // Decorators / annotations.
    if (lang.decorators && ch === '@') {
      const m = /^@[\w.]+/.exec(text.slice(i));
      if (m) { push(i, i + m[0].length, 'meta'); i += m[0].length; continue; }
    }

    // Numbers.
    if (/[\d.]/.test(ch) && !isWord(text[i - 1])) {
      const m = sticky(NUM_RE, text, i);
      if (m && /\d/.test(m)) { push(i, i + m.length, 'num'); i += m.length; prevSignificant = '0'; continue; }
    }

    // Identifiers.
    const id = sticky(lang.shell ? SH_IDENT_RE : IDENT_RE, text, i);
    if (id) {
      const key = lang.caseless ? id.toLowerCase() : id;
      let cls = null;
      if (lang.keywords?.has(key)) cls = 'kw';
      else if (lang.consts?.has(key)) cls = 'const';
      else if (lang.types?.has(key)) cls = 'type';
      else if (lang.rust && text[i + id.length] === '!') cls = 'fn';
      else {
        WS_RE.lastIndex = i + id.length;
        WS_RE.exec(text);
        const next = text[WS_RE.lastIndex];
        if (next === '(' && !lang.yaml && !lang.toml) cls = 'fn';
        else if (lang.capsTypes && /^[A-Z][a-z]/.test(id)) cls = 'type';
      }
      if (cls) push(i, i + id.length, cls);
      i += id.length;
      prevSignificant = cls === 'kw' ? key : 'a';
      continue;
    }

    prevSignificant = ch;
    i += 1;
  }
  return state;
}

function tokenizeCss(text, lang, state, tokens) {
  const push = (from, to, cls) => { if (to > from) tokens.push([from, to, cls]); };
  let i = 0;
  const n = text.length;
  if (state === 'bc') {
    const end = text.indexOf('*/');
    if (end < 0) { push(0, n, 'com'); return 'bc'; }
    push(0, end + 2, 'com');
    i = end + 2;
  }
  const declLine = !text.includes('{') && /^\s*[-\w]+\s*:/.test(text);
  let seenColon = false;
  while (i < n) {
    const ch = text[i];
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) { push(i, n, 'com'); return 'bc'; }
      push(i, end + 2, 'com');
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanString(text, i + 1, ch, true);
      const to = end < 0 ? n : end;
      push(i, to, 'str');
      i = to;
      continue;
    }
    if (ch === '@') {
      const m = /^@[\w-]+/.exec(text.slice(i));
      if (m) { push(i, i + m[0].length, 'kw'); i += m[0].length; continue; }
    }
    if (ch === '#' && seenColon) {
      const m = /^#[\da-fA-F]{3,8}\b/.exec(text.slice(i));
      if (m) { push(i, i + m[0].length, 'num'); i += m[0].length; continue; }
    }
    if ((ch === '.' || ch === '#') && !seenColon && !declLine) {
      const m = /^[.#][\w-]+/.exec(text.slice(i));
      if (m && !/^\.\d/.test(m[0])) { push(i, i + m[0].length, 'type'); i += m[0].length; continue; }
    }
    if (/[\d.-]/.test(ch) && !/[\w-]/.test(text[i - 1] || '')) {
      const m = /^-?(?:\d+\.?\d*|\.\d+)(?:%|[a-zA-Z]+)?/.exec(text.slice(i));
      if (m && /\d/.test(m[0])) { push(i, i + m[0].length, 'num'); i += m[0].length; continue; }
    }
    const id = /^-{0,2}[A-Za-z_][\w-]*/.exec(text.slice(i));
    if (id) {
      const after = text.slice(i + id[0].length);
      if (declLine && !seenColon && /^\s*:/.test(after)) push(i, i + id[0].length, 'key');
      else if (/^\(/.test(after)) push(i, i + id[0].length, 'fn');
      else if (id[0] === 'important' && text[i - 1] === '!') push(i - 1, i + id[0].length, 'kw');
      else if (!declLine && !seenColon) push(i, i + id[0].length, 'tag');
      i += id[0].length;
      continue;
    }
    if (ch === ':' && declLine) seenColon = true;
    if (ch === ';' || ch === '{' || ch === '}') seenColon = false;
    i += 1;
  }
  return '';
}

/** HTML/XML, with embedded <script> and <style> highlighted as JS/CSS. */
function tokenizeHtml(text, lang, state, tokens) {
  const push = (from, to, cls) => { if (to > from) tokens.push([from, to, cls]); };
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (state.startsWith('emb:')) {
      const [, kind, ...rest] = state.split(':');
      const inner = rest.join(':');
      const closeTag = kind === 'css' ? '</style' : '</script';
      const close = text.toLowerCase().indexOf(closeTag, i);
      const part = text.slice(i, close < 0 ? n : close);
      const innerTokens = [];
      const next = tokenizeWith(part, kind, inner, innerTokens);
      for (const [a, b, c] of innerTokens) push(a + i, b + i, c);
      if (close < 0) return `emb:${kind}:${next}`;
      i = close;
      state = '';
      continue;
    }
    if (state === 'hc') {
      const end = text.indexOf('-->', i);
      if (end < 0) { push(i, n, 'com'); return 'hc'; }
      push(i, end + 3, 'com');
      i = end + 3;
      state = '';
      continue;
    }
    if (state.startsWith('tag')) {
      // Inside a tag: attributes until '>'.
      const embed = state.slice(4);
      const ch = text[i];
      if (ch === '>' || text.startsWith('/>', i)) {
        const len = ch === '>' ? 1 : 2;
        push(i, i + len, 'tag');
        i += len;
        state = embed && len === 1 ? `emb:${embed}:` : '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        const end = text.indexOf(ch, i + 1);
        const to = end < 0 ? n : end + 1;
        push(i, to, 'str');
        i = to;
        continue;
      }
      const attr = /^[^\s=>/"']+/.exec(text.slice(i));
      if (attr) { push(i, i + attr[0].length, 'attr'); i += attr[0].length; continue; }
      i += 1;
      continue;
    }
    if (text.startsWith('<!--', i)) { state = 'hc'; continue; }
    if (text[i] === '<') {
      const m = /^<\/?[A-Za-z!?][\w:.-]*/.exec(text.slice(i));
      if (m) {
        push(i, i + m[0].length, 'tag');
        const name = m[0].replace(/^<\/?/, '').toLowerCase();
        const closing = m[0].startsWith('</');
        let embed = '';
        if (!closing && lang === LANGUAGES.html) embed = name === 'script' ? 'js' : name === 'style' ? 'css' : '';
        i += m[0].length;
        state = `tag:${embed}`;
        continue;
      }
    }
    if (text[i] === '&') {
      const m = /^&#?\w+;/.exec(text.slice(i));
      if (m) { push(i, i + m[0].length, 'const'); i += m[0].length; continue; }
    }
    i += 1;
  }
  return state;
}

function tokenizeInlineMarkdown(text, from, tokens) {
  const push = (a, b, c) => { if (b > a) tokens.push([a, b, c]); };
  const re = /(`+)([^`]|[^`].*?[^`])\1|\*\*[^*\s](?:.*?[^*\s])?\*\*|__[^_\s](?:.*?[^_\s])?__|(?<![\w*])\*[^*\s](?:[^*]*?[^*\s])?\*(?!\w)|(?<![\w_])_[^_\s](?:[^_]*?[^_\s])?_(?!\w)|!?\[[^\]]*\]\([^)]*\)|<https?:\/\/[^>]+>|https?:\/\/[^\s<>)]+/g;
  re.lastIndex = from;
  let m;
  while ((m = re.exec(text))) {
    const s = m[0];
    const cls = s.startsWith('`') ? 'code'
      : s.startsWith('**') || s.startsWith('__') ? 'strong'
        : s.startsWith('*') || s.startsWith('_') ? 'em'
          : 'link';
    push(m.index, m.index + s.length, cls);
  }
}

function tokenizeMarkdown(text, lang, state, tokens) {
  const push = (a, b, c) => { if (b > a) tokens.push([a, b, c]); };
  const n = text.length;
  if (state.startsWith('fence:')) {
    const [, fence, inner, ...rest] = state.split(':');
    const innerState = rest.join(':');
    const close = new RegExp(`^\\s{0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`);
    if (close.test(text)) { push(0, n, 'code'); return ''; }
    if (inner && LANGUAGES[inner] && inner !== 'markdown') {
      const next = tokenizeWith(text, inner, innerState, tokens);
      return `fence:${fence}:${inner}:${next}`;
    }
    push(0, n, 'code');
    return state;
  }
  if (state === 'hc') {
    const end = text.indexOf('-->');
    if (end < 0) { push(0, n, 'com'); return 'hc'; }
    push(0, end + 3, 'com');
    tokenizeInlineMarkdown(text, end + 3, tokens);
    return '';
  }
  const fence = /^\s{0,3}(`{3,}|~{3,})\s*([\w+-]*)/.exec(text);
  if (fence) {
    push(0, n, 'code');
    const id = fence[2] ? (EXT[fence[2].toLowerCase()] || (LANGUAGES[fence[2].toLowerCase()] ? fence[2].toLowerCase() : '')) : '';
    return `fence:${fence[1]}:${id}:`;
  }
  const head = /^\s{0,3}#{1,6}(\s|$)/.exec(text);
  if (head) { push(0, n, 'head'); return ''; }
  if (/^\s{0,3}(?:[-*_]\s*){3,}$/.test(text)) { push(0, n, 'meta'); return ''; }
  if (/^\s{0,3}>/.test(text)) {
    const m = /^\s{0,3}>+/.exec(text);
    push(0, m[0].length, 'kw');
  }
  const list = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s)?/.exec(text);
  let from = 0;
  if (list) {
    push(list[1].length, list[1].length + list[2].length, 'kw');
    from = list[0].length;
    if (list[4]) push(from - list[4].length, from - 1, 'const');
  }
  const comment = text.indexOf('<!--', from);
  if (comment >= 0) {
    const end = text.indexOf('-->', comment + 4);
    if (end < 0) {
      tokenizeInlineMarkdown(text.slice(0, comment), from, tokens);
      push(comment, n, 'com');
      return 'hc';
    }
  }
  tokenizeInlineMarkdown(text, from, tokens);
  return '';
}

function tokenizeDiff(text, tokens) {
  const n = text.length;
  if (/^(\+\+\+|---)\s/.test(text) || text.startsWith('diff ') || text.startsWith('index ')) tokens.push([0, n, 'head']);
  else if (text.startsWith('@@')) tokens.push([0, n, 'meta']);
  else if (text.startsWith('+')) tokens.push([0, n, 'ins']);
  else if (text.startsWith('-')) tokens.push([0, n, 'del']);
  return '';
}

function tokenizeWith(text, id, state, tokens) {
  const lang = LANGUAGES[id] || LANGUAGES.plain;
  switch (lang.kind) {
    case 'c': return tokenizeC(text, lang, state, tokens);
    case 'css': return tokenizeCss(text, lang, state, tokens);
    case 'html': return tokenizeHtml(text, lang, state, tokens);
    case 'markdown': return tokenizeMarkdown(text, lang, state, tokens);
    case 'diff': return tokenizeDiff(text, tokens);
    default: return '';
  }
}

/**
 * Tokenize one line. `state` is what the previous line returned ('' for the
 * first). Returns `{ tokens: [[from, to, cls]], state }`; tokens are sorted
 * and never overlap.
 */
export function tokenizeLine(text, langId, state = '') {
  const tokens = [];
  if (text.length > MAX_HIGHLIGHT_LINE) return { tokens, state };
  const next = tokenizeWith(text, langId, state || '', tokens);
  tokens.sort((a, b) => a[0] - b[0]);
  // Drop overlaps (an inner token wins over nothing, the first one wins over a later one).
  const clean = [];
  let edge = 0;
  for (const t of tokens) {
    if (t[0] < edge) continue;
    clean.push(t);
    edge = t[1];
  }
  return { tokens: clean, state: next || '' };
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ESC[c]);
}

/**
 * Render a line as HTML: syntax tokens plus decorations (`[from, to, cls]`
 * ranges such as search matches or a matched bracket), which may overlap
 * tokens freely.
 */
export function lineHtml(text, tokens = [], decorations = []) {
  if (!text.length) return '';
  if (!tokens.length && !decorations.length) return escapeHtml(text);
  const cuts = new Set([0, text.length]);
  for (const [a, b] of tokens) { cuts.add(a); cuts.add(b); }
  for (const [a, b] of decorations) { cuts.add(Math.max(0, a)); cuts.add(Math.min(text.length, b)); }
  const points = [...cuts].filter((p) => p >= 0 && p <= text.length).sort((a, b) => a - b);
  let out = '';
  let ti = 0;
  for (let k = 0; k < points.length - 1; k += 1) {
    const a = points[k];
    const b = points[k + 1];
    if (b <= a) continue;
    while (ti < tokens.length && tokens[ti][1] <= a) ti += 1;
    const classes = [];
    if (ti < tokens.length && tokens[ti][0] <= a && tokens[ti][1] >= b) classes.push(`tk-${tokens[ti][2]}`);
    for (const d of decorations) if (d[0] <= a && d[1] >= b) classes.push(d[2]);
    const chunk = escapeHtml(text.slice(a, b));
    out += classes.length ? `<span class="${classes.join(' ')}">${chunk}</span>` : chunk;
  }
  // Zero-width decorations (an empty match) are ignored on purpose.
  return out;
}

/* ── Lines and positions ───────────────────────────────────── */

/**
 * Where two line arrays differ: lines `[start, oldEnd)` of `a` became
 * `[start, newEnd)` of `b`.
 */
export function diffLines(a, b) {
  let start = 0;
  const min = Math.min(a.length, b.length);
  while (start < min && a[start] === b[start]) start += 1;
  let ea = a.length;
  let eb = b.length;
  while (ea > start && eb > start && a[ea - 1] === b[eb - 1]) { ea -= 1; eb -= 1; }
  return { start, oldEnd: ea, newEnd: eb };
}

/** Offsets of each line start (`starts[i]` is where line i begins). */
export function lineStarts(lines) {
  const out = new Array(lines.length);
  let at = 0;
  for (let i = 0; i < lines.length; i += 1) {
    out[i] = at;
    at += lines[i].length + 1;
  }
  return out;
}

/** The 0-based line containing `offset`, by binary search over `starts`. */
export function lineAt(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/* ── Editing helpers ───────────────────────────────────────── */

/** The indent unit a file uses: a tab, or 2/4 spaces. */
export function detectIndent(text, fallback = '    ') {
  const sample = String(text).slice(0, 200000).split('\n', 2000);
  let tabs = 0;
  const widths = new Map();
  let prev = 0;
  for (const line of sample) {
    if (!line.trim()) continue;
    if (line[0] === '\t') { tabs += 1; continue; }
    const w = /^ */.exec(line)[0].length;
    const delta = Math.abs(w - prev);
    if (delta === 2 || delta === 4 || delta === 8) widths.set(delta, (widths.get(delta) || 0) + 1);
    prev = w;
  }
  const spaced = [...widths.values()].reduce((a, b) => a + b, 0);
  if (tabs > spaced && tabs > 0) return '\t';
  if (!spaced) return fallback;
  const best = [...widths.entries()].sort((a, b) => b[1] - a[1])[0][0];
  return ' '.repeat(best === 8 ? 4 : best);
}

/** Indent every line of `block` by `unit` (empty lines stay empty). */
export function indentBlock(block, unit) {
  return block.split('\n').map((l) => (l.length ? unit + l : l)).join('\n');
}

/** Remove one indent unit (or up to its width in spaces) from each line. */
export function outdentBlock(block, unit) {
  const width = unit === '\t' ? 4 : unit.length;
  return block.split('\n').map((l) => {
    if (l.startsWith('\t')) return l.slice(1);
    const m = /^ */.exec(l)[0].length;
    return l.slice(Math.min(m, width));
  }).join('\n');
}

/** Comment or uncomment a block of whole lines. */
export function toggleCommentBlock(block, syntax) {
  if (!syntax) return block;
  const lines = block.split('\n');
  if (syntax.line) {
    const tok = syntax.line;
    const filled = lines.filter((l) => l.trim());
    if (!filled.length) return block;
    const all = filled.every((l) => l.trimStart().startsWith(tok));
    if (all) {
      return lines.map((l) => {
        const at = l.indexOf(tok);
        if (at < 0 || l.slice(0, at).trim()) return l;
        const after = l.slice(at + tok.length);
        return l.slice(0, at) + (after.startsWith(' ') ? after.slice(1) : after);
      }).join('\n');
    }
    const indent = Math.min(...filled.map((l) => /^\s*/.exec(l)[0].length));
    return lines.map((l) => (l.trim() ? `${l.slice(0, indent)}${tok} ${l.slice(indent)}` : l)).join('\n');
  }
  const [open, close] = syntax.block;
  const trimmed = block.trim();
  if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
    const lead = block.indexOf(open);
    const tail = block.lastIndexOf(close);
    let inner = block.slice(lead + open.length, tail);
    if (inner.startsWith(' ')) inner = inner.slice(1);
    if (inner.endsWith(' ')) inner = inner.slice(0, -1);
    return block.slice(0, lead) + inner + block.slice(tail + close.length);
  }
  const indent = /^\s*/.exec(block)[0];
  return `${indent}${open} ${block.slice(indent.length)} ${close}`;
}

const OPENERS = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = { ')': '(', ']': '[', '}': '{' };

/** Indentation for a new line typed after `before` (the text left of the caret on its line). */
export function autoIndent(before, after, unit, langId) {
  const base = /^[ \t]*/.exec(before)[0];
  const trimmed = before.trimEnd();
  const last = trimmed[trimmed.length - 1];
  let extra = '';
  if (last && OPENERS[last]) extra = unit;
  else if (last === ':' && (langId === 'python' || langId === 'yaml')) extra = unit;
  else if ((langId === 'html' || langId === 'xml') && /<([A-Za-z][\w:-]*)(?:\s[^>]*)?>$/.test(trimmed) && !/<\/|\/>$/.test(trimmed)) extra = unit;
  const between = extra && last && OPENERS[last] && after.trimStart()[0] === OPENERS[last];
  return { indent: base + extra, closer: between ? base : null };
}

/**
 * The bracket matching the one at or just before `pos`, as
 * `{ at, match }` offsets, or null. Scans at most `limit` characters.
 */
export function matchBracket(text, pos, limit = 200000) {
  const tryAt = (at) => {
    const ch = text[at];
    if (OPENERS[ch]) {
      const close = OPENERS[ch];
      let depth = 0;
      const end = Math.min(text.length, at + limit);
      for (let i = at; i < end; i += 1) {
        if (text[i] === ch) depth += 1;
        else if (text[i] === close) { depth -= 1; if (depth === 0) return { at, match: i }; }
      }
      return { at, match: -1 };
    }
    if (CLOSERS[ch]) {
      const open = CLOSERS[ch];
      let depth = 0;
      const end = Math.max(0, at - limit);
      for (let i = at; i >= end; i -= 1) {
        if (text[i] === ch) depth += 1;
        else if (text[i] === open) { depth -= 1; if (depth === 0) return { at, match: i }; }
      }
      return { at, match: -1 };
    }
    return null;
  };
  return tryAt(pos - 1) || tryAt(pos);
}

/* ── Search ────────────────────────────────────────────────── */

/** A global RegExp for the find bar, or null for an empty or invalid query. */
export function buildSearch(query, { regex = false, caseSensitive = false, wholeWord = false } = {}) {
  if (!query) return null;
  let source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (wholeWord) source = `\\b(?:${source})\\b`;
  try {
    return new RegExp(source, `g${caseSensitive ? '' : 'i'}m`);
  } catch (_) {
    return null;
  }
}

/** All matches as `[start, end]` offsets (empty matches skipped), capped. */
export function findAll(text, re, cap = 20000) {
  const out = [];
  if (!re) return out;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) && out.length < cap) {
    if (m[0].length === 0) { re.lastIndex += 1; continue; }
    out.push([m.index, m.index + m[0].length]);
  }
  return out;
}

/** Matches inside one line (for decorating visible rows). */
export function lineMatches(line, re, cap = 200) {
  return findAll(line, re, cap);
}

/** The replacement text for one match (regex `$1` groups expanded). */
export function replacementFor(matchText, re, replacement, regex) {
  if (!regex) return replacement;
  const single = new RegExp(re.source, re.flags.replace('g', ''));
  return matchText.replace(single, replacement);
}

/** Human file size. */
export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The last path segment. */
export function baseName(path = '') {
  const parts = String(path).split('/');
  return parts[parts.length - 1] || path;
}

/** The folder part of a home-relative path ('' for the home itself). */
export function dirName(path = '') {
  const at = String(path).lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
}
