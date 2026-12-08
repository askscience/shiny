/**
 * notificationCenterModel.js — pure rules for the notification history.
 *
 * Kept apart from the DOM so web/js/tests/notificationCenterModel.test.mjs can
 * exercise them on their own. The center (notificationCenter.js) records each
 * `notify()` call as an entry, keeps the newest MAX_ENTRIES in localStorage
 * and groups them by day for the panel.
 */

export const MAX_ENTRIES = 100;

/** Fields `notify()` itself understands; anything else is a caller's own
 *  data (a task id, a feed item) that action handlers read back. */
const KNOWN = new Set([
  'id', 'title', 'body', 'urgency', 'icon', 'app', 'actions', 'timeout',
  'plugin', 'open', 'action', 'onOpen', 'core', 'section', 'history',
]);

/** A JSON-safe copy of `value`, or undefined when it cannot be stored. */
function jsonSafe(value) {
  if (value === undefined || typeof value === 'function') return undefined;
  if (typeof Node !== 'undefined' && value instanceof Node) return undefined;
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text);
  } catch (_) {
    return undefined;
  }
}

/**
 * Turn a `notify()` options object into a history entry, or null when it
 * opts out (`history: false`) or has nothing to show.
 */
export function makeEntry(opts, now = Date.now()) {
  if (!opts || typeof opts !== 'object' || opts.history === false) return null;
  const title = typeof opts.title === 'string' ? opts.title : '';
  const body = typeof opts.body === 'string' ? opts.body : '';
  if (!title && !body) return null;
  const extra = {};
  for (const [key, value] of Object.entries(opts)) {
    if (KNOWN.has(key) || key.startsWith('_')) continue;
    const safe = jsonSafe(value);
    if (safe !== undefined) extra[key] = safe;
  }
  const entry = {
    id: String(opts.id || `notif-${now}`),
    at: now,
    title,
    body,
    app: typeof opts.app === 'string' ? opts.app : '',
    icon: typeof opts.icon === 'string' ? opts.icon : '',
    urgency: ['low', 'normal', 'critical'].includes(opts.urgency) ? opts.urgency : 'normal',
    read: false,
  };
  if (typeof opts.plugin === 'string' && opts.plugin) entry.plugin = opts.plugin;
  const open = jsonSafe(opts.open);
  if (open && typeof open === 'object') entry.open = open;
  if (typeof opts.action === 'string' && opts.action) entry.action = opts.action;
  if (typeof opts.core === 'string' && opts.core) entry.core = opts.core;
  if (typeof opts.section === 'string' && opts.section) entry.section = opts.section;
  if (Object.keys(extra).length) entry.extra = extra;
  return entry;
}

/** Newest first, one entry per id, at most `max`. */
export function addEntry(list, entry, max = MAX_ENTRIES) {
  if (!entry) return list;
  const rest = list.filter((e) => e.id !== entry.id);
  return [entry, ...rest].slice(0, max);
}

/** Parse what localStorage holds; anything malformed is dropped. */
export function parseHistory(text) {
  let data;
  try { data = JSON.parse(text || '[]'); } catch (_) { return []; }
  if (!Array.isArray(data)) return [];
  return data
    .filter((e) => e && typeof e === 'object' && typeof e.id === 'string' && Number.isFinite(e.at))
    .slice(0, MAX_ENTRIES);
}

export function unreadCount(list) {
  return list.reduce((n, e) => n + (e.read ? 0 : 1), 0);
}

/** Does an entry point at something the center can open? */
export function canOpen(entry, live) {
  return !!(typeof live?.onOpen === 'function' || entry?.action || entry?.plugin || entry?.core);
}

/** Split into `today` and `earlier` (local days), keeping the order. */
export function groupByDay(list, now = Date.now()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const today = [];
  const earlier = [];
  for (const e of list) (e.at >= start.getTime() ? today : earlier).push(e);
  return { today, earlier };
}

/** The options an action handler sees again for a history entry. */
export function notificationFor(entry) {
  const out = { ...(entry.extra || {}) };
  for (const key of ['id', 'title', 'body', 'app', 'icon', 'urgency', 'plugin', 'open', 'action', 'core', 'section']) {
    if (entry[key] !== undefined && entry[key] !== '') out[key] = entry[key];
  }
  return out;
}
