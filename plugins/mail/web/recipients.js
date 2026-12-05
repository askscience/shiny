/**
 * recipients.js: the compose's recipient completion, without DOM: which
 * address the caret is in, how a pick replaces it, and the suggestion list
 * (Contacts first, then addresses this window has seen in mail). Covered by
 * `recipients.test.mjs` in Node.
 */

/** Lower case without accents, for matching. */
export function fold(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** The address being typed: the text between the separators around the caret. */
export function currentToken(value, caret = String(value || '').length) {
  const s = String(value || '');
  const at = Math.max(0, Math.min(caret ?? s.length, s.length));
  let start = at;
  while (start > 0 && !/[,;]/.test(s[start - 1])) start -= 1;
  let end = at;
  while (end < s.length && !/[,;]/.test(s[end])) end += 1;
  return { start, end, text: s.slice(start, end).trim() };
}

/** `Name <email>`. The compose splits a field at commas and semicolons
 *  (`parseAddresses`), so the name drops those, quotes and brackets. */
export function formatAddress({ name = '', email = '' } = {}) {
  const addr = String(email || '').trim();
  const n = String(name || '').replace(/[\r\n<>",;\\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!n || fold(n) === fold(addr)) return addr;
  return `${n} <${addr}>`;
}

/** A header-style address list split at commas and semicolons outside quotes. */
export function splitList(value) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (const ch of String(value || '')) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === ',' || ch === ';')) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** The field after a pick: the token under the caret becomes `address, `.
 *  Returns `{ value, caret }`. */
export function replaceToken(value, caret, address) {
  const s = String(value || '');
  const { start, end } = currentToken(s, caret);
  const before = s.slice(0, start).replace(/\s+$/, '');
  const after = s.slice(end).replace(/^[,;]\s*/, '').trim();
  const head = before ? `${before} ` : '';
  const inserted = `${head}${address}, `;
  return { value: `${inserted}${after}`, caret: inserted.length };
}

/** The bare, lower-case addresses already in a field. */
export function addressesIn(value) {
  return String(value || '').split(/[,;]/).map((part) => {
    const m = part.match(/<([^>]+)>/);
    return (m ? m[1] : part).trim().toLowerCase();
  }).filter((a) => a.includes('@'));
}

/** Every query word appears in the name or the address. */
export function matches(query, name, email) {
  const hay = `${fold(name)} ${fold(email)}`;
  return fold(query).split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

/**
 * Addresses seen in this window's mail (senders of loaded rows, recipients
 * of opened messages and of sent mail), most frequent first. Kept per page
 * session, so it costs no request.
 */
export function createAddressBook(max = 2000) {
  const book = new Map();
  const add = (name, email, weight = 1) => {
    const addr = String(email || '').trim();
    if (!/^[^\s@<>]+@[^\s@<>]+$/.test(addr)) return;
    const k = addr.toLowerCase();
    const prev = book.get(k);
    if (prev) {
      prev.count += weight;
      if (!prev.name && name) prev.name = String(name).trim();
      return;
    }
    if (book.size >= max) return;
    book.set(k, { name: String(name || '').trim(), email: addr, count: weight });
  };
  return {
    add,
    /** `Name <email>`, `email`, or `{ name, email }`, one or a list. */
    addAny(value, weight = 1) {
      const list = Array.isArray(value) ? value : [value];
      for (const v of list) {
        if (!v) continue;
        if (typeof v === 'object') { add(v.name, v.email, weight); continue; }
        for (const part of splitList(v)) {
          const m = part.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
          if (m) add(m[1], m[2], weight);
          else add('', part.trim(), weight);
        }
      }
    },
    search(query, limit = 8) {
      return [...book.values()]
        .filter((e) => matches(query, e.name, e.email))
        .sort((a, b) => b.count - a.count || a.email.localeCompare(b.email))
        .slice(0, limit);
    },
    get size() { return book.size; },
  };
}

/**
 * The suggestion list: Contacts' rows (`{ name, email, label, photo_url,
 * favorite }`) first, then seen addresses; one row per address, minus those
 * already in the field.
 */
export function mergeSuggestions(contacts, seen, { exclude = [], limit = 8 } = {}) {
  const skip = new Set(exclude.map((a) => String(a).toLowerCase()));
  const out = [];
  const push = (row, source) => {
    const email = String(row?.email || '').trim();
    const k = email.toLowerCase();
    if (!email || skip.has(k)) return;
    skip.add(k);
    out.push({
      name: String(row.name || '').trim(),
      email,
      label: row.label || '',
      photo: row.photo_url || '',
      favorite: !!row.favorite,
      source,
    });
  };
  for (const row of contacts || []) push(row, 'contacts');
  for (const row of seen || []) push(row, 'mail');
  return out.slice(0, limit);
}
