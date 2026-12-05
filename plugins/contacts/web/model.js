/**
 * model.js — the Contacts window's pure helpers (no DOM): accent folding and
 * matching (the same rules as the server's `text.rs`), filtering, the
 * alphabetical sections, birthday formatting and the photo crop geometry.
 * Tested by model.test.mjs.
 */

const SPECIAL = { 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ı': 'i' };

/** Lowercase, accent-free: "Émile Łukasz" → "emile lukasz". */
export function fold(s) {
  return String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[ßæœøłđðþı]/g, (c) => SPECIAL[c] || c);
}

export function tokens(q) {
  return fold(q).split(/\s+/).filter(Boolean);
}

/** Every token occurs in the (folded) haystack. */
export function matches(haystack, toks) {
  return toks.every((t) => haystack.includes(t));
}

/**
 * Contacts shown for a query and a filter (`all`, `favorites`, or
 * `group:<name>`). The list keeps the server's order.
 */
export function filterContacts(contacts, query, filter = 'all') {
  const toks = tokens(query);
  const groupName = filter.startsWith('group:') ? fold(filter.slice(6)) : null;
  return contacts.filter((c) => {
    if (filter === 'favorites' && !c.favorite) return false;
    if (groupName !== null && !(c.groups || []).some((g) => fold(g) === groupName)) return false;
    return !toks.length || matches(c.search || fold(c.display_name), toks);
  });
}

/** Groups in use with their counts, alphabetically. */
export function groupCounts(contacts) {
  const map = new Map();
  for (const c of contacts) {
    for (const g of c.groups || []) {
      const key = fold(g);
      const cur = map.get(key);
      if (cur) cur.count += 1;
      else map.set(key, { name: g, count: 1 });
    }
  }
  return [...map.values()].sort((a, b) => fold(a.name).localeCompare(fold(b.name)));
}

/**
 * Split into sections: favourites first (when `withFavorites` and no query),
 * then one section per index letter. Returns [{ key, letter, items }].
 */
export function sections(contacts, { withFavorites = false } = {}) {
  const out = [];
  if (withFavorites) {
    const favs = contacts.filter((c) => c.favorite);
    if (favs.length) out.push({ key: 'favorites', letter: '★', items: favs });
  }
  let cur = null;
  for (const c of contacts) {
    const letter = c.letter || '#';
    if (!cur || cur.letter !== letter) {
      cur = { key: `letter-${letter}`, letter, items: [] };
      out.push(cur);
    }
    cur.items.push(c);
  }
  // '#' (digits, symbols) goes last, after Z.
  const hash = out.findIndex((s) => s.letter === '#');
  if (hash >= 0 && hash < out.length - 1) out.push(out.splice(hash, 1)[0]);
  return out;
}

export const INDEX_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ#'.split('');

/** Two-letter initials for an avatar without a photo. */
export function initials(name) {
  const words = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  const first = [...words[0]][0] || '';
  const last = words.length > 1 ? [...words[words.length - 1]][0] || '' : '';
  return (first + last).toUpperCase();
}

/** "1985-03-07" / "--03-07" → { month, day, year|null }. */
export function birthdayParts(b) {
  const s = String(b || '');
  let m = s.match(/^--(\d{2})-(\d{2})$/);
  if (m) return { year: null, month: Number(m[1]), day: Number(m[2]) };
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  return null;
}

/** A birthday for display in the user's language ("7 March 1985", "7 March"). */
export function formatBirthday(b, locale) {
  const p = birthdayParts(b);
  if (!p) return '';
  const d = new Date(Date.UTC(p.year ?? 2000, p.month - 1, p.day));
  const opts = { day: 'numeric', month: 'long', timeZone: 'UTC' };
  if (p.year) opts.year = 'numeric';
  try { return new Intl.DateTimeFormat(locale || undefined, opts).format(d); } catch { return b; }
}

/** Build the stored birthday from a date input value and "year unknown". */
export function birthdayValue(dateValue, noYear) {
  const m = String(dateValue || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  return noYear ? `--${m[2]}-${m[3]}` : `${m[1]}-${m[2]}-${m[3]}`;
}

/** The date input value for a stored birthday (a leap year stands in). */
export function birthdayInput(b) {
  const p = birthdayParts(b);
  if (!p) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.year ?? 2000}-${pad(p.month)}-${pad(p.day)}`;
}

/** Local "YYYY-MM-DD" of a Date. */
export function isoDay(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Photo crop: the source rectangle (in image pixels) shown in a square
 * viewport of `view` px for an image `w`×`h`, a `zoom` ≥ 1 (1 = the short
 * side fills the square) and a pan offset in viewport px (clamped so the
 * square never shows past the image's edges).
 */
export function cropRect(w, h, view, zoom, panX, panY) {
  const scale = (view / Math.min(w, h)) * Math.max(1, zoom); // image px → view px
  const side = view / scale;                                   // square side in image px
  const maxX = Math.max(0, (w - side) / 2);
  const maxY = Math.max(0, (h - side) / 2);
  const dx = Math.min(maxX, Math.max(-maxX, -panX / scale));
  const dy = Math.min(maxY, Math.max(-maxY, -panY / scale));
  return {
    sx: (w - side) / 2 + dx,
    sy: (h - side) / 2 + dy,
    side,
    // The pan actually in force, in view px (after clamping).
    panX: -dx * scale,
    panY: -dy * scale,
    scale,
  };
}

/** Standard labels the window offers (the rest are custom). */
export const LABELS = {
  email: ['home', 'work', 'other'],
  phone: ['mobile', 'home', 'work', 'main', 'fax', 'other'],
  address: ['home', 'work', 'other'],
  url: ['home', 'work', 'other'],
};
