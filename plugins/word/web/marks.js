/**
 * marks.js — footnotes, endnotes, comments and find, for the Word window.
 *
 * The server keeps notes and comments in the .odt and hands the window HTML
 * with *markers* in its text (src/extras.rs): `N7` is note 7,
 * `C3` / `c3` the start / end of comment 3. The
 * window turns markers into elements while editing (`hydrate`) and back into
 * markers to save (`dehydrate`):
 *
 *   <sup class="word-note" data-note="7" contenteditable="false">1</sup>
 *   <span class="word-cmt" data-cid="3 5">covered text</span>   (one per text run)
 *   <span class="word-cmt word-cmt--point" data-cid="4" contenteditable="false"></span>
 *
 * Pure string helpers come first (tested by marks.test.mjs in node); the DOM
 * helpers take a `doc` (the document) so they run in a browser.
 */

export const OPEN = '';
export const CLOSE = '';

/** Marker text for a note (`N`), a comment start (`C`) or end (`c`). */
export const token = (kind, id) => `${OPEN}${kind}${id}${CLOSE}`;

const MARK_RE = /([NCc])(\d+)/g;

/** Every marker in `s`: `{ index, length, kind, id }`. */
export function parseMarks(s) {
  const out = [];
  for (const m of String(s).matchAll(MARK_RE)) out.push({ index: m.index, length: m[0].length, kind: m[1], id: Number(m[2]) });
  return out;
}

/** `s` without markers. */
export function stripMarks(s) {
  return String(s).replace(MARK_RE, '').replace(/[]/g, '');
}

/** A note's number as shown: 1, 2, 3 for footnotes, i, ii, iii for endnotes. */
export function noteLabel(kind, n) {
  if (kind !== 'endnote') return String(n);
  const table = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let out = '';
  let v = n;
  for (const [k, r] of table) while (v >= k) { out += r; v -= k; }
  return out;
}

/** Number notes in the order their ids appear: `Map(id → label)`, each kind counted on its own. */
export function numberNotes(order, notes) {
  const kinds = new Map(notes.map((n) => [n.id, n.kind === 'endnote' ? 'endnote' : 'footnote']));
  const count = { footnote: 0, endnote: 0 };
  const out = new Map();
  for (const id of order) {
    if (out.has(id) || !kinds.has(id)) continue;
    const kind = kinds.get(id);
    count[kind] += 1;
    out.set(id, noteLabel(kind, count[kind]));
  }
  return out;
}

const isWord = (c) => !!c && /[\p{L}\p{N}_]/u.test(c);

/**
 * Matches of `needle` in `hay`: `[{ start, end }]` (UTF-16 offsets),
 * non-overlapping. `matchCase` and `wholeWord` as in Word's Find.
 */
export function findMatches(hay, needle, { matchCase = false, wholeWord = false } = {}) {
  const out = [];
  if (!needle) return out;
  const h = matchCase ? hay : hay.toLocaleLowerCase();
  const n = matchCase ? needle : needle.toLocaleLowerCase();
  // Lower-casing must not shift offsets; when it would, fall back to the exact text.
  const sameLength = h.length === hay.length && n.length === needle.length;
  const H = sameLength ? h : hay;
  const N = sameLength ? n : needle;
  let i = 0;
  while (i <= H.length - N.length) {
    const at = H.indexOf(N, i);
    if (at < 0) break;
    const end = at + N.length;
    if (!wholeWord || (!isWord(hay[at - 1]) && !isWord(hay[end]))) {
      out.push({ start: at, end });
      i = end;
    } else {
      i = at + 1;
    }
  }
  return out;
}

/* ── DOM ───────────────────────────────────────────────────── */

/** Text nodes under `root`, in order, skipping notes and point comments. */
function textNodes(root) {
  const out = [];
  const walk = (node) => {
    for (let n = node.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) out.push(n);
      else if (n.nodeType === 1 && !n.classList.contains('word-note') && !n.classList.contains('word-cmt--point')) walk(n);
    }
  };
  walk(root);
  return out;
}

/**
 * Turn the markers in `root` (the editor, just filled from the server) into
 * note and comment elements. `labels` maps note id → shown number.
 */
export function hydrate(root, labels = new Map()) {
  const doc = root.ownerDocument;
  // 1. Split text nodes at markers; notes become <sup>, comment ends anchors.
  for (const node of textNodes(root)) {
    const s = node.nodeValue;
    if (!s.includes(OPEN)) continue;
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const m of parseMarks(s)) {
      if (m.index > last) frag.appendChild(doc.createTextNode(s.slice(last, m.index)));
      last = m.index + m.length;
      if (m.kind === 'N') frag.appendChild(noteElement(doc, m.id, labels.get(m.id) || '?'));
      else {
        const a = doc.createElement('span');
        a.className = 'word-anchor';
        a.dataset[m.kind === 'C' ? 'start' : 'end'] = String(m.id);
        frag.appendChild(a);
      }
    }
    if (last < s.length) frag.appendChild(doc.createTextNode(s.slice(last)));
    node.replaceWith(frag);
  }
  // 2. Wrap the text between each start and end anchor.
  const starts = [...root.querySelectorAll('.word-anchor[data-start]')];
  for (const start of starts) {
    const id = start.dataset.start;
    const end = root.querySelector(`.word-anchor[data-end="${id}"]`);
    const covered = end ? textBetween(root, start, end) : [];
    if (!covered.some((t) => t.nodeValue.length)) {
      const point = doc.createElement('span');
      point.className = 'word-cmt word-cmt--point';
      point.dataset.cid = id;
      point.contentEditable = 'false';
      start.replaceWith(point);
      continue;
    }
    for (const t of covered) {
      if (!t.nodeValue.length) continue;
      const parent = t.parentNode;
      if (parent.classList?.contains('word-cmt') && parent.childNodes.length === 1) {
        parent.dataset.cid = `${parent.dataset.cid} ${id}`;
        continue;
      }
      const span = doc.createElement('span');
      span.className = 'word-cmt';
      span.dataset.cid = id;
      parent.insertBefore(span, t);
      span.appendChild(t);
    }
  }
  root.querySelectorAll('.word-anchor').forEach((a) => a.remove());
}

/** Text nodes after `a` and before `b` in document order. */
function textBetween(root, a, b) {
  const r = root.ownerDocument.createRange();
  r.setStartAfter(a);
  r.setEndBefore(b);
  return textNodes(root).filter((t) => r.intersectsNode(t));
}

/** A note reference element. */
export function noteElement(doc, id, label) {
  const sup = doc.createElement('sup');
  sup.className = 'word-note';
  sup.dataset.note = String(id);
  sup.contentEditable = 'false';
  sup.textContent = label;
  return sup;
}

/** The editor's HTML with notes and comments back as markers (for saving). */
export function dehydrate(root) {
  const clone = root.cloneNode(true);
  const doc = root.ownerDocument;
  clone.querySelectorAll('sup.word-note').forEach((sup) => sup.replaceWith(doc.createTextNode(token('N', sup.dataset.note))));
  const spans = [...clone.querySelectorAll('.word-cmt')];
  const first = new Map();
  const last = new Map();
  for (const el of spans) {
    for (const id of String(el.dataset.cid || '').split(/\s+/).filter(Boolean)) {
      if (!first.has(id)) first.set(id, el);
      last.set(id, el);
    }
  }
  for (const [id, el] of first) el.before(doc.createTextNode(token('C', id)));
  for (const [id, el] of last) el.after(doc.createTextNode(token('c', id)));
  for (const el of spans) el.replaceWith(...el.childNodes);
  clone.normalize();
  return clone.innerHTML;
}

/** Note ids in document order. */
export function noteOrder(root) {
  return [...root.querySelectorAll('sup.word-note')].map((s) => Number(s.dataset.note));
}

/** Comment ids in document order (first appearance). */
export function commentOrder(root) {
  const seen = new Set();
  for (const el of root.querySelectorAll('.word-cmt')) {
    for (const id of String(el.dataset.cid || '').split(/\s+/).filter(Boolean)) seen.add(Number(id));
  }
  return [...seen];
}

/** The elements carrying comment `id`. */
export function commentSpans(root, id) {
  return [...root.querySelectorAll('.word-cmt')].filter((el) => String(el.dataset.cid || '').split(/\s+/).includes(String(id)));
}

/** Wrap the text of `range` (inside `root`) in comment `id`'s spans. False when it holds no text. */
export function wrapRange(root, range, id) {
  const doc = root.ownerDocument;
  // Split the boundary text nodes so whole nodes lie inside.
  let { startContainer: sc, startOffset: so, endContainer: ec, endOffset: eo } = range;
  if (ec.nodeType === 3 && eo < ec.nodeValue.length && eo > 0) ec.splitText(eo);
  if (sc.nodeType === 3 && so > 0 && so < sc.nodeValue.length) {
    const rest = sc.splitText(so);
    if (ec === sc) { ec = rest; eo -= so; }
    sc = rest; so = 0;
  }
  const r = doc.createRange();
  r.setStart(sc, so);
  r.setEnd(ec, ec.nodeType === 3 ? Math.min(eo, ec.nodeValue.length) : eo);
  const nodes = textNodes(root).filter((t) => t.nodeValue.length && r.intersectsNode(t));
  const inside = nodes.filter((t) => {
    if (t === sc && so >= t.nodeValue.length) return false;
    if (t === ec && eo === 0) return false;
    return true;
  });
  if (!inside.some((t) => t.nodeValue.length)) return false;
  for (const t of inside) {
    const parent = t.parentNode;
    if (parent.classList?.contains('word-cmt') && parent.childNodes.length === 1) {
      parent.dataset.cid = `${parent.dataset.cid} ${id}`;
      continue;
    }
    const span = doc.createElement('span');
    span.className = 'word-cmt';
    span.dataset.cid = String(id);
    parent.insertBefore(span, t);
    span.appendChild(t);
  }
  return true;
}

/** Remove comment `id`'s spans (keeping their text). */
export function unwrapComment(root, id) {
  for (const el of commentSpans(root, id)) {
    const rest = String(el.dataset.cid).split(/\s+/).filter((x) => x && x !== String(id));
    if (rest.length) el.dataset.cid = rest.join(' ');
    else el.replaceWith(...el.childNodes);
  }
}

/**
 * Text runs for Find: one per block (paragraph, heading, list item, cell),
 * each `{ text, nodes: [{ node, start }] }` so a match maps back to a Range.
 * Notes and point comments are skipped.
 */
export function textRuns(root) {
  const BLOCK = /^(P|H[1-6]|LI|TD|TH|BLOCKQUOTE|PRE|DIV)$/;
  const runs = new Map();
  for (const node of textNodes(root)) {
    let b = node.parentNode;
    while (b && b !== root && !BLOCK.test(b.tagName)) b = b.parentNode;
    const key = b || root;
    let run = runs.get(key);
    if (!run) { run = { text: '', nodes: [] }; runs.set(key, run); }
    run.nodes.push({ node, start: run.text.length });
    run.text += node.nodeValue;
  }
  return [...runs.values()];
}

/** A Range over `[start, end)` of a text run. */
export function runRange(doc, run, start, end) {
  const at = (off, isEnd) => {
    for (let i = run.nodes.length - 1; i >= 0; i--) {
      const n = run.nodes[i];
      if (isEnd ? off > n.start : off >= n.start) return [n.node, off - n.start];
    }
    return [run.nodes[0].node, 0];
  };
  const r = doc.createRange();
  const [sn, so] = at(start, false);
  const [en, eo] = at(end, true);
  r.setStart(sn, Math.min(so, sn.nodeValue.length));
  r.setEnd(en, Math.min(eo, en.nodeValue.length));
  return r;
}
