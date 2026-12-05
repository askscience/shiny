/**
 * markdown.js — the Notes window's markdown: a small, safe renderer and the
 * editing helpers behind the formatting row. No DOM: pure functions over
 * strings, tested in node (markdown.test.mjs).
 *
 * The renderer escapes every character of the source first and only emits
 * a fixed set of tags; link targets are limited to http(s), mailto and tel,
 * pictures to the note's own stored files, data: images and http(s). A
 * checklist item renders a checkbox carrying `data-line`, the source line it
 * came from, so the window can tick it in the source.
 *
 * Hashtag rules mirror `src/text.rs` (`parse_hashtags`).
 */

/* ── Escaping and URLs ──────────────────────────────────────── */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

function unescapeHtml(s) {
  return String(s).replace(/&(amp|lt|gt|quot|#39);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e]));
}

/** Where a stored picture is served (see src/store.rs ATTACHMENT_PATH). */
export const FILE_PATH = '/api/notes/files/';

/** A link target the preview may follow, or '' when it is not allowed. */
export function safeLink(raw) {
  const url = unescapeHtml(String(raw || '').trim());
  if (/^(https?:|mailto:|tel:)/i.test(url)) return url;
  if (/^www\./i.test(url)) return `https://${url}`;
  return '';
}

/** A picture source the preview may load, or ''. */
export function safeImage(raw) {
  const url = unescapeHtml(String(raw || '').trim());
  if (url.startsWith(FILE_PATH) && /^[\w-]+$/.test(url.slice(FILE_PATH.length))) return url;
  if (/^data:image\/(png|jpe?g|gif|webp|bmp|avif);base64,[a-z0-9+/=\s]+$/i.test(url)) return url;
  if (/^https?:\/\//i.test(url)) return url;
  return '';
}

/* ── Hashtags ───────────────────────────────────────────────── */

const TAG_CHAR = /[\p{L}\p{N}_-]/u;
const TAG_PREV_OK = /[\s([{,;:!?"'*_~>]/u;
const MAX_TAG = 40;

/** Normalise one tag (see clean_tag in src/text.rs); null when unusable. */
export function cleanTag(raw) {
  let t = String(raw || '').trim().replace(/^#+/, '');
  t = [...t].filter((c) => TAG_CHAR.test(c)).join('').toLowerCase();
  t = [...t].slice(0, MAX_TAG).join('').replace(/^-+|-+$/g, '');
  if (!t || !/\p{L}/u.test(t)) return null;
  return t;
}

/** Visit the hashtags of one line outside inline code: fn(start, end, tag). */
function eachTagInLine(line, fn) {
  const chars = [...line];
  let inCode = false;
  let offset = 0;            // UTF-16 offset of chars[i]
  const offsets = chars.map((c) => { const o = offset; offset += c.length; return o; });
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === '`') { inCode = !inCode; continue; }
    if (c !== '#' || inCode) continue;
    const prev = i === 0 ? null : chars[i - 1];
    if (prev !== null && !TAG_PREV_OK.test(prev)) continue;
    let j = i + 1;
    while (j < chars.length && TAG_CHAR.test(chars[j])) j++;
    if (j === i + 1) continue;
    const tag = cleanTag(chars.slice(i + 1, j).join(''));
    if (tag) fn(offsets[i], j < chars.length ? offsets[j] : line.length, tag);
    i = j - 1;
  }
}

/** The hashtags of a note body: lowercase, unique, in order. */
export function parseHashtags(body) {
  const out = [];
  let fence = false;
  for (const line of String(body || '').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    eachTagInLine(line, (_s, _e, tag) => { if (!out.includes(tag)) out.push(tag); });
  }
  return out;
}

/* ── Checklists ─────────────────────────────────────────────── */

const TASK_RE = /^(\s*[-*+]\s+)\[( |x|X)\](?=\s|$)/;

/** Tick/untick the checklist item on source line `index` (0-based). */
export function toggleTaskLine(body, index, done) {
  const lines = String(body ?? '').split('\n');
  const line = lines[index];
  if (line == null) return body;
  const m = line.match(TASK_RE);
  if (!m) return body;
  const now = done ?? m[2] === ' ';
  lines[index] = line.replace(TASK_RE, `$1[${now ? 'x' : ' '}]`);
  return lines.join('\n');
}

/** (done, total) checklist items. */
export function taskCounts(body) {
  let done = 0;
  let total = 0;
  for (const line of String(body || '').split('\n')) {
    const m = line.match(TASK_RE);
    if (!m) continue;
    total++;
    if (m[2] !== ' ') done++;
  }
  return { done, total };
}

/* ── Inline ─────────────────────────────────────────────────── */

/** Render inline markdown of one (unescaped) text run to safe HTML. */
export function renderInline(text) {
  const slots = [];
  const hold = (html) => `\u0000${slots.push(html) - 1}\u0000`;
  let s = String(text ?? '').replace(/\u0000/g, '');

  // Code spans first: nothing inside them is markdown.
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _t, code) => hold(`<code>${escapeHtml(code.trim())}</code>`));
  s = escapeHtml(s);

  // Pictures, then links (their text may hold emphasis, their URL may not).
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, alt, src) => {
    const url = safeImage(src);
    if (!url) return m;
    return hold(`<img src="${escapeHtml(url)}" alt="${alt}" loading="lazy">`);
  });
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (m, label, href) => {
    const url = safeLink(href);
    if (!url) return label;
    return hold(`<a href="${escapeHtml(url)}" rel="noopener noreferrer" target="_blank">${label}</a>`);
  });
  s = s.replace(/(^|[\s(])((?:https?:\/\/|www\.)[^\s<]+[^\s<.,;:!?)'"\]])/g, (m, pre, url) => {
    const href = safeLink(url);
    if (!href) return m;
    return `${pre}${hold(`<a href="${escapeHtml(href)}" rel="noopener noreferrer" target="_blank">${url}</a>`)}`;
  });

  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>');
  s = s.replace(/(^|[^*\w])\*(?=[^\s*])([\s\S]*?[^\s*])\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w])_(?=[^\s_])([\s\S]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  s = s.replace(/==(?=\S)([\s\S]*?\S)==/g, '<mark>$1</mark>');

  // Hashtags: same rule as parseHashtags (the escaped text keeps `&#39;`
  // whose `#` follows `&`, so it is never taken for a tag).
  let out = '';
  let last = 0;
  eachTagInLine(s, (start, end, tag) => {
    out += s.slice(last, start) + hold(`<button type="button" class="notes-tag" data-tag="${escapeHtml(tag)}">${s.slice(start, end)}</button>`);
    last = end;
  });
  s = out + s.slice(last);

  return s.replace(/\u0000(\d+)\u0000/g, (_m, i) => slots[Number(i)]);
}

/* ── Blocks ─────────────────────────────────────────────────── */

const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE_RE = /^\s*(```|~~~)\s*([\w+-]*)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function isBlockStart(line) {
  return FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || /^\s*>/.test(line) || LIST_RE.test(line);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

/** Render a nested list from `items` ({ indent, ordered, text, line }). */
function renderList(items, start, indent) {
  const ordered = items[start].ordered;
  const first = items[start].number;
  let html = ordered ? `<ol${first && first !== 1 ? ` start="${first}"` : ''}>` : '<ul>';
  let i = start;
  while (i < items.length && items[i].indent >= indent) {
    const it = items[i];
    if (it.indent > indent) {
      // A deeper item without a parent at this level: render it nested.
      const [sub, next] = renderList(items, i, it.indent);
      html += `<li class="notes-li-bare">${sub}</li>`;
      i = next;
      continue;
    }
    if (it.ordered !== ordered) break;
    const task = it.text.match(/^\[( |x|X)\](?:\s+|$)([\s\S]*)$/);
    let body;
    if (task) {
      const done = task[1] !== ' ';
      body = `<label class="notes-task${done ? ' is-done' : ''}"><input type="checkbox" data-line="${it.line}"${done ? ' checked' : ''}><span>${renderInline(task[2])}</span></label>`;
    } else {
      body = renderInline(it.text);
    }
    i++;
    if (i < items.length && items[i].indent > indent) {
      const [sub, next] = renderList(items, i, items[i].indent);
      body += sub;
      i = next;
    }
    html += `<li${task ? ' class="notes-li-task"' : ''}>${body}</li>`;
  }
  html += ordered ? '</ol>' : '</ul>';
  return [html, i];
}

/**
 * Render markdown to safe HTML. `lineBase` offsets the `data-line` of
 * checkboxes (used for quoted blocks rendered recursively).
 */
export function renderMarkdown(src, lineBase = 0, lineMap = null) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const at = (i) => (lineMap ? lineMap[i] : lineBase + i);
  let html = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    const fence = line.match(FENCE_RE);
    if (fence) {
      const close = fence[1];
      const code = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${close}\\s*$`).test(lines[i])) code.push(lines[i++]);
      i++;
      const lang = fence[2] ? ` data-lang="${escapeHtml(fence[2])}"` : '';
      html += `<pre${lang}><code>${escapeHtml(code.join('\n'))}</code></pre>`;
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      const level = heading[1].length;
      html += `<h${level}>${renderInline(heading[2])}</h${level}>`;
      i++;
      continue;
    }

    if (HR_RE.test(line)) { html += '<hr>'; i++; continue; }

    if (/^\s*>/.test(line)) {
      const inner = [];
      const map = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        inner.push(lines[i].replace(/^\s*>\s?/, ''));
        map.push(at(i));
        i++;
      }
      html += `<blockquote>${renderMarkdown(inner.join('\n'), 0, map)}</blockquote>`;
      continue;
    }

    if (LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(LIST_RE);
        if (m) {
          const marker = m[2];
          const ordered = /\d/.test(marker);
          items.push({
            indent: m[1].replace(/\t/g, '    ').length,
            ordered,
            number: ordered ? parseInt(marker, 10) : null,
            text: m[3],
            line: at(i),
          });
          i++;
          continue;
        }
        // A continuation line (indented text under an item).
        if (items.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && !isBlockStart(lines[i])) {
          items[items.length - 1].text += `\n${lines[i].trim()}`;
          i++;
          continue;
        }
        break;
      }
      const base = Math.min(...items.map((it) => it.indent));
      let k = 0;
      while (k < items.length) {
        const [part, next] = renderList(items, k, base);
        html += part;
        k = next > k ? next : k + 1;
      }
      continue;
    }

    // A table: a header row, a separator row, then body rows.
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      i += 2;
      const cell = (tag, text, k) => `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${renderInline(text)}</${tag}>`;
      let table = `<table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead><tbody>`;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const row = splitRow(lines[i]);
        table += `<tr>${head.map((_h, k) => cell('td', row[k] ?? '', k)).join('')}</tr>`;
        i++;
      }
      html += `<div class="notes-table">${table}</tbody></table></div>`;
      continue;
    }

    // Paragraph: consecutive plain lines; each line break is kept.
    const para = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])
      && !(lines[i].includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]) && lines[i + 1].includes('-'))) {
      para.push(lines[i]);
      i++;
    }
    if (!para.length) { html += `<p>${renderInline(line)}</p>`; i++; continue; }
    html += `<p>${para.map((l) => renderInline(l.trim())).join('<br>')}</p>`;
  }
  return html;
}

/* ── Plain text (list rows, titles) ─────────────────────────── */

/** One line without markdown markers (mirrors plain_line in src/text.rs). */
export function plainLine(line) {
  let s = String(line || '').trim().replace(/^#+\s*/, '').replace(/^>\s*/, '');
  s = s.replace(/^[-*+]\s+(\[( |x|X)\]\s+)?/, '');
  s = s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '');
  return s.trim();
}

/** The title shown for a note: its own, else its first line. */
export function displayTitle(title, body) {
  const t = String(title || '').trim();
  if (t) return t;
  for (const line of String(body || '').split('\n')) {
    const p = plainLine(line);
    if (p) return [...p].slice(0, 80).join('');
  }
  return '';
}

/* ── Editing helpers (textarea state in, textarea state out) ── */

/**
 * Wrap the selection in `before`/`after` (bold, italic, code...), or remove
 * the wrapping when it is already there. With no selection the markers are
 * inserted around a placeholder word, selected.
 */
export function wrapSelection({ value, start, end }, before, after = before, placeholder = '') {
  const sel = value.slice(start, end);
  if (sel.startsWith(before) && sel.endsWith(after) && sel.length >= before.length + after.length) {
    const inner = sel.slice(before.length, sel.length - after.length);
    return { value: value.slice(0, start) + inner + value.slice(end), start, end: start + inner.length };
  }
  if (value.slice(start - before.length, start) === before && value.slice(end, end + after.length) === after) {
    return {
      value: value.slice(0, start - before.length) + sel + value.slice(end + after.length),
      start: start - before.length,
      end: end - before.length,
    };
  }
  const text = sel || placeholder;
  const v = value.slice(0, start) + before + text + after + value.slice(end);
  return { value: v, start: start + before.length, end: start + before.length + text.length };
}

function lineBounds(value, start, end) {
  const ls = value.lastIndexOf('\n', start - 1) + 1;
  let le = value.indexOf('\n', end > start && value[end - 1] === '\n' ? end - 1 : end);
  if (le < 0) le = value.length;
  return [ls, le];
}

const PREFIXES = {
  h1: '# ', h2: '## ', h3: '### ', quote: '> ', bullet: '- ', number: '1. ', task: '- [ ] ',
};
const ANY_PREFIX = /^(\s*)(#{1,6}\s+|>\s?|[-*+]\s+\[( |x|X)\]\s+|[-*+]\s+|\d+[.)]\s+)/;

/**
 * Give every selected line the block prefix `kind` (h1, h2, h3, quote,
 * bullet, number, task); when they all have it already, remove it.
 */
export function toggleLinePrefix({ value, start, end }, kind) {
  const prefix = PREFIXES[kind];
  const [ls, le] = lineBounds(value, start, end);
  const lines = value.slice(ls, le).split('\n');
  const has = (l) => {
    const m = l.match(ANY_PREFIX);
    if (!m) return false;
    const p = m[2];
    if (kind === 'number') return /^\d+[.)]/.test(p);
    if (kind === 'task') return /\[( |x|X)\]/.test(p);
    if (kind === 'bullet') return /^[-*+]\s+$/.test(p);
    return p.trimEnd() === prefix.trimEnd();
  };
  const all = lines.filter((l) => l.trim()).every(has);
  let n = 0;
  const out = lines.map((l) => {
    if (!l.trim() && lines.length > 1) return l;
    const m = l.match(ANY_PREFIX);
    const indent = m ? m[1] : (l.match(/^\s*/) || [''])[0];
    const rest = m ? l.slice(m[0].length) : l.slice(indent.length);
    if (all) return indent + rest;
    n++;
    const p = kind === 'number' ? `${n}. ` : prefix;
    return indent + p + rest;
  });
  const block = out.join('\n');
  const v = value.slice(0, ls) + block + value.slice(le);
  if (start === end && lines.length === 1) {
    const caret = Math.max(ls, start + (block.length - (le - ls)));
    return { value: v, start: caret, end: caret };
  }
  return { value: v, start: ls, end: ls + block.length };
}

/**
 * Enter inside a list item: continue the list (next number, a fresh
 * unticked box); Enter on an empty item ends the list. Returns the new
 * state, or null when the caret is not in a list item.
 */
export function continueList({ value, start, end }) {
  if (start !== end) return null;
  const ls = value.lastIndexOf('\n', start - 1) + 1;
  const line = value.slice(ls, start);
  const m = line.match(/^(\s*)([-*+]\s+\[( |x|X)\]\s+|[-*+]\s+|(\d+)([.)])\s+|>\s?)(.*)$/);
  if (!m) return null;
  const [, indent, marker, , num, delim, rest] = m;
  if (!rest.trim()) {
    // An empty item: leave the list (drop the marker).
    const v = value.slice(0, ls) + value.slice(start);
    return { value: v, start: ls, end: ls };
  }
  let next;
  if (num) next = `${Number(num) + 1}${delim} `;
  else if (/\[( |x|X)\]/.test(marker)) next = `${marker.trim()[0]} [ ] `;
  else next = marker;
  const insert = `\n${indent}${next}`;
  const v = value.slice(0, start) + insert + value.slice(end);
  const caret = start + insert.length;
  return { value: v, start: caret, end: caret };
}

/** Tab / Shift+Tab on list lines: indent or outdent them by two spaces. */
export function indentLines({ value, start, end }, out = false) {
  const [ls, le] = lineBounds(value, start, end);
  const lines = value.slice(ls, le).split('\n');
  if (!lines.every((l) => !l.trim() || LIST_RE.test(l))) return null;
  let delta0 = 0;
  const moved = lines.map((l, k) => {
    if (out) {
      const cut = l.startsWith('  ') ? 2 : l.startsWith(' ') || l.startsWith('\t') ? 1 : 0;
      if (k === 0) delta0 = -cut;
      return l.slice(cut);
    }
    if (k === 0) delta0 = 2;
    return `  ${l}`;
  });
  const block = moved.join('\n');
  const v = value.slice(0, ls) + block + value.slice(le);
  if (start === end) {
    const caret = Math.max(ls, start + delta0);
    return { value: v, start: caret, end: caret };
  }
  return { value: v, start: ls, end: ls + block.length };
}

/** Insert text at the selection (replacing it); caret after it. */
export function insertText({ value, start, end }, text) {
  const v = value.slice(0, start) + text + value.slice(end);
  const caret = start + text.length;
  return { value: v, start: caret, end: caret };
}

/** Markdown for a stored picture. */
export function imageMarkdown(name, url) {
  const alt = String(name || 'picture').replace(/\.[a-z0-9]+$/i, '').replace(/[[\]\n]/g, ' ').trim() || 'picture';
  return `![${alt}](${url})`;
}

/** Split a search snippet (hits between \u0002 and \u0003) into parts. */
export function snippetParts(snippet) {
  const parts = [];
  const re = /\u0002([\s\S]*?)\u0003/g;
  let last = 0;
  let m;
  const s = String(snippet || '');
  while ((m = re.exec(s))) {
    if (m.index > last) parts.push({ text: s.slice(last, m.index), hit: false });
    parts.push({ text: m[1], hit: true });
    last = re.lastIndex;
  }
  if (last < s.length) parts.push({ text: s.slice(last), hit: false });
  return parts.map((p) => ({ ...p, text: p.text.replace(/[\u0002\u0003]/g, '') }));
}
