/**
 * view.js: one editor surface (a tab's text).
 *
 * A native <textarea> does the typing, selection, IME, clipboard and undo; it
 * is transparent, and under it a layer of rows draws the same text with syntax
 * colours, the current line, the matched bracket and search hits. A sticky
 * gutter on the left shows line numbers. The surface's own element (`main`)
 * is the scroller; the textarea never scrolls by itself (it is as tall and as
 * wide as its text).
 *
 * Speed on big files comes from three things:
 *   - rows on screen are the only ones in the DOM (without word wrap) and only
 *     they are highlighted; the tokenizer state is cached per line;
 *   - an edit only re-reads the lines it changed (`diffLines`);
 *   - above `BIG_LINES` lines or `BIG_CHARS` characters the textarea holds a
 *     window of the document (`WINDOW` lines around the viewport) instead of
 *     all of it, because a browser textarea slows down with its length. The
 *     document then lives in `lines`; the window moves as the view scrolls,
 *     a selection outside it is kept logically, and undo is the view's own
 *     (the textarea's history resets with each move). Word wrap is off there.
 *
 * Every edit made from code goes through `document.execCommand('insertText')`
 * (small mode) so it lands on the textarea's own undo stack.
 */

import {
  tokenizeLine, lineHtml, escapeHtml, diffLines, lineStarts, lineAt, matchBracket,
  indentBlock, outdentBlock, toggleCommentBlock, commentSyntax, autoIndent, lineMatches,
} from './core.js';

const OVERSCAN = 8;
/** Documents above these sizes use the windowed textarea. */
export const BIG_LINES = 4000;
export const BIG_CHARS = 250000;
const WINDOW = 1200;
const WINDOW_MARGIN = 150;
const UNDO_LIMIT = 300;

let viewSeq = 0;

export function createEditorView(options = {}) {
  const {
    onChange = () => {},
    onCursor = () => {},
    onKey = () => false,
    onScroll = () => {},
    label = '',
  } = options;

  const id = ++viewSeq;
  const el = document.createElement('div');
  el.className = 'editor-view';
  const main = document.createElement('div');
  main.className = 'editor-main';
  const content = document.createElement('div');
  content.className = 'editor-content';
  const gutter = document.createElement('div');
  gutter.className = 'editor-gutter';
  gutter.setAttribute('aria-hidden', 'true');
  const area = document.createElement('div');
  area.className = 'editor-area';
  const layer = document.createElement('div');
  layer.className = 'editor-layer';
  layer.setAttribute('aria-hidden', 'true');
  const rows = document.createElement('div');
  rows.className = 'editor-rows';
  layer.appendChild(rows);
  const measure = document.createElement('span');
  measure.className = 'editor-measure';
  measure.textContent = 'MMMMMMMMMM';
  layer.appendChild(measure);

  // A real textarea is the editing surface. Not the shared ui textarea on
  // purpose: this is editor content (docs/core/ui-components.md).
  const ta = document.createElement('textarea');
  ta.className = 'editor-input';
  ta.spellcheck = false;
  ta.setAttribute('autocomplete', 'off');
  ta.setAttribute('autocorrect', 'off');
  ta.setAttribute('autocapitalize', 'off');
  ta.setAttribute('data-gramm', 'false');
  ta.id = `editor-input-${id}`;
  if (label) ta.setAttribute('aria-label', label);
  area.append(layer, ta);
  content.append(gutter, area);
  main.appendChild(content);
  el.appendChild(main);

  let lines = [''];
  let joined = '';
  let joinedVersion = -1;
  let version = 0;
  let starts = [0];
  let startsValid = 1;
  let states = [''];
  let lang = 'plain';
  let wrapPref = false;
  let wrap = false;
  let big = false;
  let ws = 0;
  let we = 1;
  let lsel = [0, 0];           // the logical selection, document offsets
  let detached = false;        // big mode: the selection lies outside the window
  let fontSize = 14;
  let lh = 22;
  let pad = 10;
  let unit = '    ';
  let search = null;
  let searchVersion = 0;
  let current = null;
  let bracket = null;
  let curLine = 0;
  let frame = 0;
  let rewindowTimer = 0;
  let flashTimer = 0;
  let flashSet = new Set();
  let destroyed = false;
  let charWidth = 8;
  let maxLen = 0;
  let undoStack = [];
  let redoStack = [];
  // Wrap mode keeps every row in the DOM (row heights vary).
  let rowEls = [];
  let rowSig = [];
  let curRowEl = null;
  let lastPaintKey = '';

  /* ── document helpers ─────────────────────────────────────── */

  function text() {
    if (!big) return ta.value;
    if (joinedVersion !== version) { joined = lines.join('\n'); joinedVersion = version; }
    return joined;
  }

  function ensureStarts() {
    if (startsValid >= lines.length) return;
    if (startsValid <= 1) { starts = lineStarts(lines); startsValid = lines.length; return; }
    starts.length = lines.length;
    for (let i = startsValid; i < lines.length; i += 1) starts[i] = starts[i - 1] + lines[i - 1].length + 1;
    startsValid = lines.length;
  }

  function docLength() {
    ensureStarts();
    const last = lines.length - 1;
    return starts[last] + lines[last].length;
  }

  function invalidateFrom(line) {
    states.length = Math.min(states.length, line + 1);
    startsValid = Math.min(startsValid, line + 1);
    version += 1;
  }

  function lineLen(l) {
    let n = l.length;
    for (let i = 0; i < l.length; i += 1) if (l.charCodeAt(i) === 9) n += 3;
    return n;
  }

  function recomputeMaxLen() {
    let m = 0;
    for (const l of lines) { const n = lineLen(l); if (n > m) m = n; }
    maxLen = m;
  }

  function ensureStates(upTo) {
    if (lang === 'plain') return;
    for (let k = states.length - 1; k < upTo && k < lines.length; k += 1) {
      states[k + 1] = tokenizeLine(lines[k], lang, states[k]).state;
    }
  }

  /** Window offsets ↔ document offsets (identity outside big mode). */
  function winBase() {
    if (!big) return 0;
    ensureStarts();
    return starts[ws];
  }
  function winEnd() {
    if (!big) return ta.value.length;
    ensureStarts();
    return starts[we - 1] + lines[we - 1].length;
  }

  function readSelection() {
    if (big && detached) return lsel;
    const b = winBase();
    return [b + ta.selectionStart, b + ta.selectionEnd];
  }

  /* ── layout ───────────────────────────────────────────────── */

  function setGutterWidth() {
    const digits = Math.max(2, String(lines.length).length);
    el.style.setProperty('--editor-digits', String(digits));
  }

  function areaWidth() {
    return Math.max(0, main.clientWidth - gutter.offsetWidth);
  }

  function layout() {
    const aw = areaWidth();
    if (wrap) {
      area.style.width = `${aw}px`;
      ta.style.width = `${aw}px`;
      rows.style.width = `${aw}px`;
      ta.style.top = `${pad}px`;
      const h = rows.offsetHeight;
      ta.style.height = `${Math.max(lh, h)}px`;
      area.style.height = `${h + pad + main.clientHeight * 0.5}px`;
    } else {
      const w = Math.max(aw, Math.ceil(maxLen * charWidth + pad * 2 + charWidth * 4));
      area.style.width = `${w}px`;
      ta.style.width = `${w}px`;
      rows.style.width = `${w}px`;
      const first = big ? ws : 0;
      const count = big ? we - ws : lines.length;
      ta.style.top = `${pad + first * lh}px`;
      ta.style.height = `${count * lh}px`;
      area.style.height = `${pad + lines.length * lh + main.clientHeight * 0.5}px`;
    }
  }

  /** The textarea must never scroll by itself: widen it instead. */
  function onTextareaScroll() {
    if (ta.scrollLeft || ta.scrollTop) {
      if (ta.scrollLeft) maxLen = Math.max(maxLen, Math.ceil((ta.scrollWidth - pad * 2) / charWidth) + 4);
      ta.scrollLeft = 0;
      ta.scrollTop = 0;
      layout();
      schedule();
    }
  }

  /* ── rows ─────────────────────────────────────────────────── */

  function decorationsFor(i) {
    const decos = [];
    let key = '';
    if (search && lines[i].length) {
      for (const [a, b] of lineMatches(lines[i], search)) decos.push([a, b, 'dc-match']);
      key += `s${searchVersion}`;
    }
    ensureStarts();
    const base = starts[i];
    const end = base + lines[i].length;
    if (current && current[0] < end + 1 && current[1] > base) {
      decos.push([Math.max(0, current[0] - base), Math.min(lines[i].length, current[1] - base), 'dc-current']);
      key += `c${current[0]}-${current[1]}`;
    }
    if (bracket) {
      for (const at of [bracket.at, bracket.match]) {
        if (at >= base && at < end) {
          decos.push([at - base, at - base + 1, bracket.match < 0 ? 'dc-unmatched' : 'dc-bracket']);
          key += `b${at}`;
        }
      }
    }
    return { decos, key };
  }

  function rowInner(i, decos) {
    if (lang === 'plain') return decos.length ? lineHtml(lines[i], [], decos) : escapeHtml(lines[i]);
    ensureStates(i);
    const { tokens } = tokenizeLine(lines[i], lang, states[i] || '');
    return lineHtml(lines[i], tokens, decos);
  }

  function rowClass(i) {
    let cls = '';
    if (i === curLine) cls += ' is-current';
    if (flashSet.has(i)) cls += ' is-flash';
    return cls ? ` class="${cls.trim()}"` : '';
  }

  /* Wrap mode: all rows exist; a row is redrawn when its state or decorations change. */
  function renderAllPlain() {
    let html = '';
    for (let i = 0; i < lines.length; i += 1) html += `<div>${escapeHtml(lines[i])}</div>`;
    rows.innerHTML = html;
    rowEls = Array.from(rows.children);
    rowSig = new Array(lines.length).fill(null);
    curRowEl = null;
  }

  function drawWrappedRow(i) {
    const r = rowEls[i];
    if (!r) return;
    const { decos, key } = decorationsFor(i);
    if (lang !== 'plain') ensureStates(i);
    const sig = `${states[i] || ''}\u0001${key}\u0001${flashSet.has(i) ? 'f' : ''}`;
    if (rowSig[i] === sig) return;
    rowSig[i] = sig;
    r.innerHTML = rowInner(i, decos);
    r.classList.toggle('is-flash', flashSet.has(i));
  }

  function spliceWrappedRows(d) {
    const removed = d.oldEnd - d.start;
    const added = d.newEnd - d.start;
    if (removed + added > 3000) { renderAllPlain(); return; }
    for (let k = d.start; k < d.oldEnd; k += 1) {
      if (rowEls[k] === curRowEl) curRowEl = null;
      rowEls[k].remove();
    }
    const before = rowEls[d.oldEnd] || null;
    const tpl = document.createElement('template');
    let html = '';
    for (let i = d.start; i < d.newEnd; i += 1) html += `<div>${escapeHtml(lines[i])}</div>`;
    tpl.innerHTML = html;
    const fresh = Array.from(tpl.content.children);
    rows.insertBefore(tpl.content, before);
    rowEls.splice(d.start, removed, ...fresh);
    rowSig.splice(d.start, removed, ...new Array(added).fill(null));
  }

  function rowTop(i) {
    if (!wrap) return pad + i * lh;
    return rowEls[i] ? pad + rowEls[i].offsetTop : pad + i * lh;
  }

  function rowHeight(i) {
    if (!wrap) return lh;
    return rowEls[i] ? rowEls[i].offsetHeight : lh;
  }

  function rowAtY(y) {
    if (!wrap) return Math.max(0, Math.min(lines.length - 1, Math.floor((y - pad) / lh)));
    let lo = 0;
    let hi = rowEls.length - 1;
    const yy = y - pad;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const r = rowEls[mid];
      if (r.offsetTop + r.offsetHeight <= yy) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  function visibleRange() {
    const st = main.scrollTop;
    const h = main.clientHeight || 400;
    return [rowAtY(st), rowAtY(st + h)];
  }

  function paint() {
    frame = 0;
    if (destroyed) return;
    const [vf, vl] = visibleRange();
    const first = Math.max(0, vf - OVERSCAN);
    const last = Math.min(lines.length - 1, vl + OVERSCAN);
    if (wrap) {
      for (let i = first; i <= last; i += 1) drawWrappedRow(i);
      const row = rowEls[curLine] || null;
      if (row !== curRowEl) {
        curRowEl?.classList.remove('is-current');
        row?.classList.add('is-current');
        curRowEl = row;
      }
      rows.style.transform = `translateY(${pad}px)`;
    } else {
      const key = `${first}:${last}:${version}:${curLine}:${searchVersion}:${current}:${bracket?.at}:${bracket?.match}:${lang}:${flashSet.size}`;
      if (key !== lastPaintKey) {
        lastPaintKey = key;
        let html = '';
        for (let i = first; i <= last; i += 1) {
          const { decos } = decorationsFor(i);
          html += `<div${rowClass(i)}>${rowInner(i, decos)}</div>`;
        }
        rows.innerHTML = html;
        rows.style.transform = `translateY(${pad + first * lh}px)`;
      }
    }
    let g = '';
    for (let i = first; i <= last; i += 1) {
      const cls = i === curLine ? ' class="is-current"' : '';
      g += `<div${cls} style="top:${rowTop(i)}px;height:${rowHeight(i)}px">${i + 1}</div>`;
    }
    gutter.innerHTML = g;
    if (big) checkWindow(vf, vl);
    onScroll();
  }

  function schedule() {
    if (!frame && !destroyed) frame = requestAnimationFrame(paint);
  }

  /* ── big mode: the moving window ──────────────────────────── */

  function setWindow(center, sel = readSelection()) {
    const half = WINDOW >> 1;
    let s = Math.max(0, center - half);
    const e = Math.min(lines.length, s + WINDOW);
    s = Math.max(0, e - WINDOW);
    ws = s;
    we = e;
    ta.value = lines.slice(ws, we).join('\n');
    lsel = sel;
    attachSelection();
    layout();
    schedule();
  }

  /** Put the logical selection into the textarea when the window holds it. */
  function attachSelection() {
    const b = winBase();
    const end = winEnd();
    if (lsel[0] >= b && lsel[1] <= end) {
      detached = false;
      const keep = main.scrollTop;
      ta.setSelectionRange(lsel[0] - b, lsel[1] - b);
      main.scrollTop = keep;
    } else {
      detached = true;
    }
  }

  function checkWindow(vf, vl) {
    if (!big) return;
    const needLow = vf < ws + WINDOW_MARGIN && ws > 0;
    const needHigh = vl > we - WINDOW_MARGIN && we < lines.length;
    if (!needLow && !needHigh) return;
    const center = (vf + vl) >> 1;
    const outside = vl < ws || vf >= we;
    window.clearTimeout(rewindowTimer);
    if (outside) setWindow(center);
    else rewindowTimer = window.setTimeout(() => setWindow(((visibleRange()[0] + visibleRange()[1]) >> 1)), 80);
  }

  /** Big mode: bring the window to the caret before a key acts on it. */
  function ensureCaretInWindow() {
    if (!big || !detached) return;
    ensureStarts();
    const line = lineAt(starts, lsel[1]);
    setWindow(line, lsel);
    revealOffset(lsel[1]);
  }

  /* ── text changes ─────────────────────────────────────────── */

  function afterChange(fromLine) {
    invalidateFrom(fromLine);
    setGutterWidth();
    if (wrap) layout();
    else if (!big && lines.length * lh + pad !== parseFloat(ta.style.height)) layout();
    updateCursor();
    schedule();
    onChange();
  }

  function pushUndo(entry) {
    const prev = undoStack[undoStack.length - 1];
    const now = Date.now();
    if (prev && !entry.forceNew && now - prev.time < 1500 && prev.at === entry.at
      && prev.added.length === 1 && entry.removed.length === 1 && entry.added.length === 1) {
      prev.added = entry.added;
      prev.selAfter = entry.selAfter;
      prev.time = now;
    } else {
      entry.time = now;
      undoStack.push(entry);
      if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    }
    redoStack = [];
  }

  function onInput() {
    if (!big) {
      const next = ta.value;
      const nextLines = next.split('\n');
      const d = diffLines(lines, nextLines);
      for (let i = d.start; i < d.newEnd; i += 1) { const n = lineLen(nextLines[i]); if (n > maxLen) maxLen = n; }
      lines = nextLines;
      if (wrap) spliceWrappedRows(d);
      afterChange(d.start);
      return;
    }
    const before = lsel;
    const winLines = ta.value.split('\n');
    const old = lines.slice(ws, we);
    const d = diffLines(old, winLines);
    const removed = old.slice(d.start, d.oldEnd);
    const added = winLines.slice(d.start, d.newEnd);
    lines.splice(ws + d.start, removed.length, ...added);
    we = ws + winLines.length;
    for (const l of added) { const n = lineLen(l); if (n > maxLen) maxLen = n; }
    invalidateFrom(ws + d.start);
    const b = winBase();
    lsel = [b + ta.selectionStart, b + ta.selectionEnd];
    pushUndo({ at: ws + d.start, removed, added, selBefore: before, selAfter: lsel });
    version -= 1; // afterChange bumps it again
    afterChange(ws + d.start);
    layout();
  }

  /** Model-level replace (big mode, or a range outside the window). */
  function replaceModel(start, end, str, selStart, selEnd) {
    ensureStarts();
    const a = lineAt(starts, start);
    const b = lineAt(starts, end);
    const head = lines[a].slice(0, start - starts[a]);
    const tail = lines[b].slice(end - starts[b]);
    const removed = lines.slice(a, b + 1);
    const added = `${head}${str}${tail}`.split('\n');
    const before = readSelection();
    lines.splice(a, removed.length, ...added);
    for (const l of added) { const n = lineLen(l); if (n > maxLen) maxLen = n; }
    invalidateFrom(a);
    version -= 1;
    const s = selStart ?? start + str.length;
    lsel = [s, selEnd ?? s];
    pushUndo({ at: a, removed, added, selBefore: before, selAfter: lsel, forceNew: true });
    setGutterWidth();
    ensureStarts();
    setWindow(lineAt(starts, lsel[1]), lsel);
    afterChange(a);
  }

  function applyHistory(from, to) {
    const entry = from.pop();
    if (!entry) return false;
    lines.splice(entry.at, entry.added.length, ...entry.removed);
    [entry.added, entry.removed] = [entry.removed, entry.added];
    [entry.selBefore, entry.selAfter] = [entry.selAfter, entry.selBefore];
    to.push(entry);
    invalidateFrom(entry.at);
    version -= 1;
    lsel = entry.selAfter;
    setGutterWidth();
    ensureStarts();
    setWindow(lineAt(starts, lsel[1]), lsel);
    revealOffset(lsel[1]);
    afterChange(entry.at);
    return true;
  }

  function undo() {
    if (big) { applyHistory(undoStack, redoStack); return; }
    ta.focus({ preventScroll: true });
    document.execCommand('undo');
  }

  function redo() {
    if (big) { applyHistory(redoStack, undoStack); return; }
    ta.focus({ preventScroll: true });
    document.execCommand('redo');
  }

  function setText(str) {
    const t = String(str ?? '');
    lines = t.split('\n');
    version += 1;
    states = [''];
    startsValid = 1;
    ensureStarts();
    recomputeMaxLen();
    undoStack = [];
    redoStack = [];
    big = lines.length > BIG_LINES || t.length > BIG_CHARS;
    el.classList.toggle('is-big', big);
    wrap = wrapPref && !big;
    el.classList.toggle('is-wrap', wrap);
    ta.setAttribute('wrap', wrap ? 'soft' : 'off');
    lsel = [0, 0];
    detached = false;
    lastPaintKey = '';
    if (big) {
      ws = 0;
      we = Math.min(lines.length, WINDOW);
      ta.value = lines.slice(ws, we).join('\n');
    } else {
      ta.value = t;
    }
    if (wrap) renderAllPlain(); else { rowEls = []; rowSig = []; curRowEl = null; }
    setGutterWidth();
    layout();
    if (wrap) layout();
    main.scrollTop = 0;
    main.scrollLeft = 0;
    updateCursor();
    schedule();
  }

  /* ── cursor, brackets ─────────────────────────────────────── */

  function cursorInfo() {
    ensureStarts();
    const [s, e] = readSelection();
    const line = lineAt(starts, e);
    return { line: line + 1, column: e - starts[line] + 1, selected: Math.abs(e - s), lines: lines.length };
  }

  function updateCursor() {
    if (big && !detached) {
      const b = winBase();
      lsel = [b + ta.selectionStart, b + ta.selectionEnd];
    }
    ensureStarts();
    const [s, e] = readSelection();
    curLine = lineAt(starts, e);
    if (s === e) {
      // Bracket matching scans the window's text (enough for any block on screen).
      const base = winBase();
      const local = big ? ta.value : text();
      const m = matchBracket(local, e - base, 50000);
      bracket = m ? { at: m.at + base, match: m.match < 0 ? -1 : m.match + base } : null;
    } else {
      bracket = null;
    }
    schedule();
    onCursor(cursorInfo());
  }

  /* ── edits ────────────────────────────────────────────────── */

  /** Replace `[start, end)` (document offsets) with `str`; select after. */
  function replaceRange(start, end, str, selStart = null, selEnd = null) {
    if (big) {
      const b = winBase();
      const inWindow = start >= b && end <= winEnd() && str.length < 200000;
      if (!inWindow) { replaceModel(start, end, str, selStart, selEnd); return; }
      detached = false;
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(start - b, end - b);
      let ok = false;
      try {
        ok = str === '' ? (start === end ? true : document.execCommand('delete', false)) : document.execCommand('insertText', false, str);
      } catch (_) { ok = false; }
      if (!ok) { ta.setRangeText(str, start - b, end - b, 'end'); onInput(); }
      if (selStart != null) { const b2 = winBase(); ta.setSelectionRange(selStart - b2, (selEnd ?? selStart) - b2); }
      updateCursor();
      return;
    }
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(start, end);
    const beforeLen = ta.value.length;
    let ok = false;
    try {
      ok = str === '' ? (start === end ? true : document.execCommand('delete', false)) : document.execCommand('insertText', false, str);
    } catch (_) { ok = false; }
    if (!ok || (ta.value.length === beforeLen && str.length !== end - start)) {
      ta.setRangeText(str, start, end, 'end');
      onInput();
    }
    if (selStart != null) ta.setSelectionRange(selStart, selEnd ?? selStart);
    updateCursor();
  }

  /** Whole lines touched by the selection: `[from, to)` document offsets. */
  function selectedLines() {
    ensureStarts();
    const [s, e] = readSelection();
    const first = lineAt(starts, s);
    let last = lineAt(starts, e);
    if (e > s && last > first && e === starts[last]) last -= 1;
    return { from: starts[first], to: starts[last] + lines[last].length };
  }

  function transformLines(fn) {
    ensureCaretInWindow();
    const { from, to } = selectedLines();
    const block = text().slice(from, to);
    const next = fn(block);
    if (next === block) return;
    const [s, e] = readSelection();
    if (!block.includes('\n') && s === e) {
      const delta = next.length - block.length;
      const lead = Math.max(0, Math.min(next.length, s - from + delta));
      replaceRange(from, to, next, from + lead);
    } else {
      replaceRange(from, to, next, from, from + next.length);
    }
  }

  function indent() { transformLines((b) => indentBlock(b, unit)); }
  function outdent() { transformLines((b) => outdentBlock(b, unit)); }
  function toggleComment() {
    const syntax = commentSyntax(lang);
    if (syntax) transformLines((b) => toggleCommentBlock(b, syntax));
  }

  function newline() {
    ensureStarts();
    const [s, e] = readSelection();
    const line = lineAt(starts, s);
    const before = lines[line].slice(0, s - starts[line]);
    const endLine = lineAt(starts, e);
    const after = lines[endLine].slice(e - starts[endLine]);
    const { indent: ind, closer } = autoIndent(before, after, unit, lang);
    if (closer != null) replaceRange(s, e, `\n${ind}\n${closer}`, s + 1 + ind.length);
    else replaceRange(s, e, `\n${ind}`);
    revealOffset(readSelection()[1], { center: false });
  }

  function smartHome(extend) {
    ensureStarts();
    const [s, e] = readSelection();
    const line = lineAt(starts, e);
    const lead = /^[ \t]*/.exec(lines[line])[0].length;
    const target = e - starts[line] === lead ? starts[line] : starts[line] + lead;
    if (extend) select(Math.min(s, target), Math.max(s, target), { reveal: false });
    else select(target, target, { reveal: false });
  }

  function pageMove(dir, extend) {
    ensureStarts();
    const [s, e] = readSelection();
    const line = lineAt(starts, e);
    const col = e - starts[line];
    const page = Math.max(1, Math.floor(main.clientHeight / lh) - 2);
    const target = Math.max(0, Math.min(lines.length - 1, line + dir * page));
    const off = starts[target] + Math.min(col, lines[target].length);
    main.scrollTop += dir * page * lh;
    select(extend ? s : off, off, { reveal: true, center: false });
  }

  const EDIT_KEYS = new Set(['Backspace', 'Delete', 'Enter', 'Tab']);

  function onKeyDown(e) {
    if (onKey(e)) { e.preventDefault(); return; }
    if (e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    if (big) {
      if (mod && !e.altKey && (key === 'z' || key === 'Z' || key === 'y')) {
        e.preventDefault();
        if (key === 'y' || e.shiftKey) redo(); else undo();
        return;
      }
      if (mod && !e.altKey && (key === 'a' || key === 'A')) {
        e.preventDefault();
        select(0, docLength(), { reveal: false });
        return;
      }
      if (mod && (key === 'Home' || key === 'End')) {
        e.preventDefault();
        const to = key === 'Home' ? 0 : docLength();
        select(e.shiftKey ? readSelection()[0] : to, to);
        return;
      }
      if ((key === 'PageDown' || key === 'PageUp') && !mod) {
        e.preventDefault();
        pageMove(key === 'PageDown' ? 1 : -1, e.shiftKey);
        return;
      }
      const [s, en] = readSelection();
      const spans = s < winBase() || en > winEnd();
      const editing = EDIT_KEYS.has(key) || (key.length === 1 && !mod);
      if (spans && editing) {
        // The selection reaches outside the window: edit the model directly.
        if (key === 'Backspace' || key === 'Delete') { e.preventDefault(); replaceModel(s, en, '', s); return; }
        replaceModel(s, en, '', s);
      } else if (detached && (editing || key.startsWith('Arrow') || key === 'Home' || key === 'End')) {
        ensureCaretInWindow();
      }
    }
    if (key === 'Tab' && !mod && !e.altKey) {
      e.preventDefault();
      const [s, en] = readSelection();
      const multi = text().slice(s, en).includes('\n');
      if (e.shiftKey) outdent();
      else if (multi) indent();
      else replaceRange(s, en, unit);
      return;
    }
    if (key === 'Enter' && !mod && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      newline();
      return;
    }
    if (mod && !e.altKey && (key === '/' || e.code === 'Slash')) {
      e.preventDefault();
      toggleComment();
      return;
    }
    if (mod && !e.shiftKey && (key === ']' || key === '[')) {
      e.preventDefault();
      if (key === ']') indent(); else outdent();
      return;
    }
    if (key === 'Home' && !mod && !e.altKey) {
      e.preventDefault();
      smartHome(e.shiftKey);
    }
  }

  function onBeforeInput(e) {
    if (!big) return;
    if (e.inputType === 'historyUndo') { e.preventDefault(); undo(); }
    else if (e.inputType === 'historyRedo') { e.preventDefault(); redo(); }
  }

  /** Copy/cut of a selection that reaches outside the window (big mode). */
  function onClipboard(e) {
    if (!big) return;
    const [s, en] = readSelection();
    if (s >= winBase() && en <= winEnd()) return;
    e.preventDefault();
    e.clipboardData?.setData('text/plain', text().slice(s, en));
    if (e.type === 'cut') replaceModel(s, en, '', s);
  }

  /** A press on the area outside the textarea (past the end, or a row the window does not cover yet). */
  function onAreaPointer(e) {
    if (e.target === ta || e.button !== 0) return;
    const r = area.getBoundingClientRect();
    const y = e.clientY - r.top;
    const x = e.clientX - r.left;
    ensureStarts();
    const line = Math.min(lines.length - 1, rowAtY(y));
    const col = Math.max(0, Math.round((x - pad) / charWidth));
    const off = y > rowTop(lines.length - 1) + rowHeight(lines.length - 1) ? docLength() : starts[line] + Math.min(col, lines[line].length);
    e.preventDefault();
    select(off, off, { reveal: false });
  }

  /* ── navigation ───────────────────────────────────────────── */

  function revealOffset(offset, { center = true } = {}) {
    ensureStarts();
    const line = lineAt(starts, Math.max(0, offset));
    const top = rowTop(line);
    const h = main.clientHeight;
    if (top < main.scrollTop || top + rowHeight(line) > main.scrollTop + h) {
      main.scrollTop = Math.max(0, center ? top - h / 3 : top + rowHeight(line) - h + lh);
    }
    if (!wrap) {
      const x = (offset - starts[line]) * charWidth + pad;
      const w = areaWidth();
      if (x < main.scrollLeft + 20 || x > main.scrollLeft + w - 40) main.scrollLeft = Math.max(0, x - w / 2);
    }
    schedule();
  }

  function select(start, end = start, { reveal = true, focus = true, center = true } = {}) {
    const max = docLength();
    const s = Math.max(0, Math.min(max, start));
    const e = Math.max(0, Math.min(max, end));
    if (focus) ta.focus({ preventScroll: true });
    if (big) {
      lsel = [s, e];
      ensureStarts();
      const line = lineAt(starts, e);
      if (line < ws || line >= we || lineAt(starts, s) < ws) setWindow(line, lsel);
      else attachSelection();
      if (detached && s >= winBase() && e <= winEnd()) attachSelection();
      if (detached) {
        // Show as much of a long selection as the window holds.
        const b = winBase();
        ta.setSelectionRange(Math.max(0, s - b), Math.min(ta.value.length, e - b));
      }
    } else {
      const keep = main.scrollTop;
      ta.setSelectionRange(s, e);
      main.scrollTop = keep;
    }
    if (reveal) revealOffset(e, { center });
    updateCursor();
  }

  function goToLine(line, column = 1, { selectLine = false } = {}) {
    ensureStarts();
    const i = Math.max(0, Math.min(lines.length - 1, (line | 0) - 1));
    if (selectLine) { select(starts[i], starts[i] + lines[i].length); return; }
    select(starts[i] + Math.max(0, Math.min(lines[i].length, column - 1)));
  }

  function offsetOf(line, column = 1) {
    ensureStarts();
    const i = Math.max(0, Math.min(lines.length - 1, line - 1));
    return starts[i] + Math.max(0, Math.min(lines[i].length, column - 1));
  }

  /** Briefly mark rows (1-based inclusive ranges) after an outside change. */
  function flash(ranges = []) {
    window.clearTimeout(flashTimer);
    flashSet = new Set();
    for (const r of ranges) {
      for (let i = Math.max(1, r.start_line); i <= Math.min(lines.length, r.end_line); i += 1) flashSet.add(i - 1);
    }
    lastPaintKey = '';
    if (wrap) rowSig.fill(null);
    schedule();
    flashTimer = window.setTimeout(() => {
      flashSet = new Set();
      lastPaintKey = '';
      if (wrap) rowSig.fill(null);
      schedule();
    }, 2400);
  }

  /* ── settings ─────────────────────────────────────────────── */

  function measureChar() {
    const w = measure.getBoundingClientRect().width;
    if (w > 0) charWidth = w / 10;
  }

  function setLanguage(next) {
    lang = next || 'plain';
    states = [''];
    rowSig.fill(null);
    lastPaintKey = '';
    schedule();
  }

  function setWrap(on) {
    wrapPref = !!on;
    const next = wrapPref && !big;
    if (next === wrap) return;
    const sel = readSelection();
    wrap = next;
    el.classList.toggle('is-wrap', wrap);
    ta.setAttribute('wrap', wrap ? 'soft' : 'off');
    lastPaintKey = '';
    if (wrap) renderAllPlain(); else { rowEls = []; rowSig = []; curRowEl = null; rows.innerHTML = ''; }
    layout();
    if (wrap) layout();
    main.scrollLeft = 0;
    select(sel[0], sel[1], { focus: false });
  }

  function setFontSize(px) {
    fontSize = px;
    lh = Math.round(px * 1.55);
    pad = Math.round(px * 0.7);
    el.style.setProperty('--editor-font-size', `${px}px`);
    el.style.setProperty('--editor-lh', `${lh}px`);
    el.style.setProperty('--editor-pad', `${pad}px`);
    lastPaintKey = '';
    measureChar();
    layout();
    schedule();
  }

  function setSearch(re, cur = null) {
    search = re || null;
    current = cur;
    searchVersion += 1;
    schedule();
  }

  function refresh() {
    measureChar();
    lastPaintKey = '';
    rowSig.fill(null);
    layout();
    if (wrap) layout();
    schedule();
  }

  /* ── wiring ───────────────────────────────────────────────── */

  const onSelect = () => updateCursor();
  ta.addEventListener('input', onInput);
  ta.addEventListener('beforeinput', onBeforeInput);
  ta.addEventListener('keydown', onKeyDown);
  ta.addEventListener('keyup', onSelect);
  ta.addEventListener('pointerup', onSelect);
  ta.addEventListener('select', onSelect);
  ta.addEventListener('focus', onSelect);
  ta.addEventListener('scroll', onTextareaScroll);
  ta.addEventListener('copy', onClipboard);
  ta.addEventListener('cut', onClipboard);
  main.addEventListener('scroll', schedule, { passive: true });
  area.addEventListener('pointerdown', onAreaPointer);
  let lastWidth = 0;
  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
      const w = main.clientWidth;
      if (w !== lastWidth) { lastWidth = w; measureChar(); }
      layout();
      if (wrap) { rowSig.fill(null); layout(); }
      lastPaintKey = '';
      schedule();
    })
    : null;
  ro?.observe(main);

  setFontSize(fontSize);
  setText('');

  return {
    el,
    input: ta,
    getText: text,
    setText,
    setLanguage,
    setWrap,
    setFontSize,
    setIndentUnit: (u) => { unit = u || '    '; },
    setSearch,
    focus: () => ta.focus({ preventScroll: true }),
    select,
    selection: readSelection,
    goToLine,
    offsetOf,
    revealOffset,
    replaceRange,
    indent,
    outdent,
    toggleComment,
    undo,
    redo,
    flash,
    cursorInfo,
    refresh,
    isBig: () => big,
    lineCount: () => lines.length,
    get scrollTop() { return main.scrollTop; },
    set scrollTop(v) { main.scrollTop = v; schedule(); },
    scrollRatio: () => {
      const max = main.scrollHeight - main.clientHeight;
      return max > 0 ? main.scrollTop / max : 0;
    },
    destroy() {
      destroyed = true;
      if (frame) cancelAnimationFrame(frame);
      window.clearTimeout(flashTimer);
      window.clearTimeout(rewindowTimer);
      ro?.disconnect();
      ta.removeEventListener('input', onInput);
      el.remove();
    },
  };
}
