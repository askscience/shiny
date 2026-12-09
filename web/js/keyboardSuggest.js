/**
 * keyboardSuggest.js — the pure half of the virtual keyboard's suggestion
 * strip: which word is being typed, which fields get suggestions, and where
 * each suggestion sits on the strip. keyboard.js owns the DOM and the calls
 * to the keyboard plugin (`GET /api/keyboard/suggest`, `POST /api/keyboard/learn`).
 */

/** Layouts that have a word list on the server. */
export const SUGGEST_LANGS = new Set(['it']);

/**
 * The word right before the caret: the letters back to the last non-letter.
 * An apostrophe ends a word ("dell'" then "acqua"), so it is never part of
 * the word being typed.
 *
 * @returns {{ word: string, start: number }}
 */
export function wordBefore(text, caret) {
  const before = String(text ?? '').slice(0, Math.max(0, caret ?? 0));
  const m = /\p{L}+$/u.exec(before);
  return m ? { word: m[0], start: before.length - m[0].length } : { word: '', start: before.length };
}

/**
 * Whether a field is prose worth suggesting words for. Passwords, addresses,
 * numbers and fields that opt out of spelling help (code editors, the
 * terminal) get no strip and teach the keyboard nothing.
 */
export function suggestsFor(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.getAttribute('spellcheck') === 'false' || el.getAttribute('autocorrect') === 'off') return false;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') return ['text', 'search', ''].includes((el.getAttribute('type') || '').toLowerCase());
  return el.isContentEditable === true;
}

/**
 * Strip order, as on a phone: the best suggestion in the middle, the second
 * on the left, the third on the right.
 *
 * @param {string[]} items best first
 * @returns {string[]} [left, middle, right], '' for an empty slot
 */
export function stripOrder(items) {
  const [best = '', second = '', third = ''] = items || [];
  return [second, best, third];
}
