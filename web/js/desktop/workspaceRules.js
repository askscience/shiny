/**
 * workspaceRules.js — pure rules for moving between workspaces and showing
 * them, kept apart from the DOM so web/js/tests/workspaceRules.test.mjs can
 * check them on their own.
 */

/** How many workspace numbers the bar shows by default, and the range a
 *  user can pick in Settings → Desktop. */
export const BAR_DEFAULT = 3;
export const BAR_MIN = 1;
export const BAR_MAX = 9;

/** A stored bar size, clamped to the range (anything else: the default). */
export function barSize(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return BAR_DEFAULT;
  return Math.min(BAR_MAX, Math.max(BAR_MIN, n));
}

/**
 * Where a step `dir` (+1 next, −1 previous) from workspace `from` goes, out
 * of `count`. Past the last one a workspace holding windows leads to a new,
 * empty one (`create`); an empty last workspace never makes another, it wraps
 * to the first like a step back from the first wraps to the last. Null when
 * there is nowhere to go.
 *
 * @returns {{ to: number, create: boolean } | null}
 */
export function workspaceStep(count, from, dir, fromHasWindows) {
  const n = Math.max(0, count | 0);
  const sign = Math.sign(dir);
  if (!n || !sign || from < 0 || from >= n) return null;
  if (sign > 0 && from === n - 1) {
    if (fromHasWindows) return { to: n, create: true };
    return n > 1 ? { to: 0, create: false } : null;
  }
  if (sign < 0 && from === 0) return n > 1 ? { to: n - 1, create: false } : null;
  return { to: from + sign, create: false };
}

/**
 * Which workspace numbers the bar shows: a window of `size` out of `count`.
 * With no `start` it follows `active` (the window moves just enough to hold
 * it); a `start` (the user paged with the arrows) is kept as given, clamped
 * so the window stays full.
 *
 * @returns {{ start: number, end: number, before: boolean, after: boolean }}
 *   `end` exclusive; `before`/`after` say whether the arrows have anywhere to go.
 */
export function barWindow(count, active, size, start = null) {
  const n = Math.max(0, count | 0);
  const k = Math.min(n, barSize(size));
  let s;
  if (Number.isFinite(start)) {
    s = Math.round(start);
  } else {
    // Following: the active one sits last when it can, so the numbers before
    // it (where you came from) stay in view.
    s = Number.isFinite(active) ? active - k + 1 : 0;
  }
  s = Math.max(0, Math.min(Math.max(0, n - k), s));
  return { start: s, end: s + k, before: s > 0, after: s + k < n };
}
