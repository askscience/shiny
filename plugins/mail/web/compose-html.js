/**
 * compose-html.js — the Mail compose's HTML helpers, kept free of the window
 * so they can be tested in node (compose-html.test.mjs).
 *
 * The compose is a small rich-text editor (bold, italic, underline, lists,
 * links, quote). What it sends is `multipart/alternative`: the cleaned HTML
 * (`sanitizeInto`) and a plain-text twin (`toPlainText`) where quotes become
 * `> ` lines and links keep their address.
 */

/** Tags the compose keeps; everything else is unwrapped (its text stays). */
export const ALLOWED_TAGS = new Set([
  'P', 'BR', 'DIV', 'SPAN', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'UL', 'OL', 'LI',
  'BLOCKQUOTE', 'A', 'PRE', 'CODE',
]);
/** Tags dropped together with what is inside them. */
export const DROP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH',
  'HEAD', 'TITLE', 'META', 'LINK', 'FORM', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'IMG', 'VIDEO', 'AUDIO',
]);
const RENAME = { B: 'STRONG', I: 'EM', STRIKE: 'S', DEL: 'S' };
const BLOCKS = new Set(['P', 'DIV', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE']);

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** A link target the compose accepts, or null. */
export function safeHref(url) {
  const u = String(url || '').trim();
  if (/^(https?:|mailto:)/i.test(u)) return u;
  // A bare domain typed in the link prompt.
  if (/^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(u)) return `https://${u}`;
  return null;
}

/** Plain text as compose HTML: one paragraph per blank-line block. */
export function textToHtml(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return '';
  return src
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/**
 * Copy `src`'s children into `dest` keeping only the allowed vocabulary.
 * Works on any DOM (the window's, or a parsed document): `doc` creates the
 * kept elements.
 */
export function sanitizeInto(src, dest, doc) {
  for (const child of Array.from(src.childNodes || [])) {
    if (child.nodeType === 3) {
      dest.appendChild(doc.createTextNode(child.nodeValue || ''));
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = String(child.tagName || '').toUpperCase();
    if (DROP_TAGS.has(tag)) continue;
    if (!ALLOWED_TAGS.has(tag)) {
      // Unknown wrappers (FONT, TABLE cells, H1…) keep their content.
      sanitizeInto(child, dest, doc);
      if (BLOCKS.has(tag) || /^(H[1-6]|TR|TABLE)$/.test(tag)) dest.appendChild(doc.createElement('br'));
      continue;
    }
    const out = doc.createElement((RENAME[tag] || tag).toLowerCase());
    if (tag === 'A') {
      const href = safeHref(child.getAttribute?.('href'));
      if (href) out.setAttribute('href', href);
    }
    if (tag === 'BLOCKQUOTE') out.setAttribute('type', 'cite');
    if (tag === 'DIV' && /\bmail-signature\b/.test(child.getAttribute?.('class') || '')) {
      out.setAttribute('class', 'mail-signature');
    }
    sanitizeInto(child, out, doc);
    dest.appendChild(out);
  }
  return dest;
}

/** Clean an HTML string with the browser's parser (window only). */
export function sanitizeHtml(html, parser = (s) => new DOMParser().parseFromString(s, 'text/html')) {
  const doc = parser(`<!doctype html><body>${String(html ?? '')}</body>`);
  const box = doc.createElement('div');
  sanitizeInto(doc.body, box, doc);
  return box.innerHTML;
}

/**
 * The plain-text twin of compose HTML, from a DOM node: blocks become lines,
 * list items get a bullet or number, quotes get `> `, a link keeps its
 * address when it differs from its text.
 */
export function toPlainText(node) {
  const lines = [];
  let line = '';
  const flush = (force = false) => {
    if (line || force) lines.push(line);
    line = '';
  };
  const walk = (n, prefix, list) => {
    for (const c of Array.from(n.childNodes || [])) {
      if (c.nodeType === 3) {
        line += String(c.nodeValue || '').replace(/\s+/g, ' ');
        continue;
      }
      if (c.nodeType !== 1) continue;
      const tag = String(c.tagName || '').toUpperCase();
      if (DROP_TAGS.has(tag)) continue;
      if (tag === 'BR') { lines.push(prefix + line); line = ''; continue; }
      if (tag === 'BLOCKQUOTE') {
        if (line) { lines.push(prefix + line); line = ''; }
        walk(c, `${prefix}> `, null);
        if (line) { lines.push(`${prefix}> ${line}`); line = ''; }
        continue;
      }
      if (tag === 'UL' || tag === 'OL') {
        if (line) { lines.push(prefix + line); line = ''; }
        walk(c, prefix, { ordered: tag === 'OL', n: 0 });
        continue;
      }
      if (tag === 'LI') {
        if (line) { lines.push(prefix + line); line = ''; }
        const marker = list?.ordered ? `${(list.n += 1)}. ` : '- ';
        line = marker;
        walk(c, prefix, null);
        lines.push(prefix + line.trimEnd());
        line = '';
        continue;
      }
      if (tag === 'A') {
        const before = line;
        walk(c, prefix, list);
        const text = line.slice(before.length).trim();
        const href = c.getAttribute?.('href') || '';
        const shown = href.replace(/^mailto:/i, '');
        if (href && shown && shown !== text) line += ` <${shown}>`;
        continue;
      }
      if (BLOCKS.has(tag) || /^H[1-6]$/.test(tag)) {
        if (line) { lines.push(prefix + line); line = ''; }
        walk(c, prefix, list);
        if (line) { lines.push(prefix + line); line = ''; }
        if (tag === 'P') lines.push(prefix.trimEnd());
        continue;
      }
      walk(c, prefix, list);
    }
  };
  walk(node, '', null);
  flush();
  // Trim trailing spaces and collapse runs of empty lines.
  const out = [];
  // The signature separator keeps its trailing space ("-- ").
  for (const l of lines.map((x) => (x === '-- ' ? x : x.replace(/[ \t]+$/g, '')))) {
    if (!l && out.length && !out[out.length - 1]) continue;
    // A quoted blank line right after another one, or closing a quote.
    if (/^(> ?)+$/.test(l) && out.length && /^(> ?)*$/.test(out[out.length - 1])) continue;
    out.push(l);
  }
  const blank = (l) => /^(> ?)*$/.test(l);
  while (out.length && blank(out[0])) out.shift();
  while (out.length && blank(out[out.length - 1])) out.pop();
  return out.join('\n');
}

/** The signature block a compose starts with (`-- ` is the usual separator). */
export function signatureHtml(text, html) {
  const inner = String(html || '').trim() || textToHtml(text);
  if (!inner) return '';
  return `<div class="mail-signature">-- <br>${inner}</div>`;
}

/** The quoted original under a reply. `header` is the localized "X wrote:". */
export function quoteHtml(header, original = {}) {
  const body = textToHtml(original.text || '') || '<p></p>';
  return `<p>${escapeHtml(header)}</p><blockquote type="cite">${body}</blockquote>`;
}

/** The forwarded original: a localized header block, then the message. */
export function forwardHtml(title, rows, original = {}) {
  const head = rows
    .filter(([, v]) => v)
    .map(([k, v]) => `${escapeHtml(k)}: ${escapeHtml(v)}`)
    .join('<br>');
  return `<p>${escapeHtml(title)}<br>${head}</p>${textToHtml(original.text || '')}`;
}

/** The compose's starting HTML: room to write, the signature, the quote. */
export function initialBody({ body = '', signature = '', quote = '' } = {}) {
  const top = body ? textToHtml(body) : '<p><br></p>';
  return [top, signature ? `<p><br></p>${signature}` : '', quote ? `<p><br></p>${quote}` : ''].join('');
}

/** Addresses typed in a field, split on commas and semicolons. */
export function parseAddresses(value) {
  return String(value || '')
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The bare address of `Name <a@b>` (lower-case), for comparisons. */
export function bareAddress(value) {
  const s = String(value || '').trim();
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim().toLowerCase();
}

/** Addresses once each (by bare address), minus the excluded ones. */
export function dedupeAddresses(list, exclude = []) {
  const skip = new Set(exclude.map(bareAddress));
  const seen = new Set();
  const out = [];
  for (const a of list || []) {
    const key = bareAddress(a);
    if (!key || skip.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(String(a).trim());
  }
  return out;
}

/** A draft worth keeping: anything typed beyond the starting content. */
export function draftSnapshot({ to = '', cc = '', bcc = '', subject = '', text = '' } = {}) {
  return JSON.stringify([to.trim(), cc.trim(), bcc.trim(), subject.trim(), text.trim()]);
}
