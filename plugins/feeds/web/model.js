/**
 * model.js — the Feeds window's pure helpers (no DOM, no network), so they
 * can be tested with plain Node: time and duration formatting, the smart
 * views, sidebar grouping, keyboard navigation and the playback speeds.
 */

/** Smart views shown above the subscriptions, in order. */
export const VIEWS = [
  { id: 'unread', icon: 'ui/eye', count: 'unread' },
  { id: 'all', icon: 'ui/list', count: null },
  { id: 'starred', icon: 'ui/star', count: 'starred' },
  { id: 'podcasts', icon: 'ui/broadcast', count: 'podcasts' },
  { id: 'queue', icon: 'ui/list-ordered', count: 'queue' },
  { id: 'downloads', icon: 'ui/download', count: 'downloads' },
];

export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
export const REFRESH_CHOICES = [15, 30, 60, 120, 360, 720, 1440];
export const KEEP_DAY_CHOICES = [3, 7, 14, 30, 60, 90, 180, 365];
export const KEEP_ITEM_CHOICES = [50, 100, 200, 300, 500, 1000];

/** `h:mm:ss` or `m:ss` from seconds. */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Hours and minutes of a length, for "45 min" / "1 h 05" labels. */
export function durationParts(seconds) {
  const m = Math.round(Math.max(0, Number(seconds) || 0) / 60);
  return { h: Math.floor(m / 60), m: m % 60, total: m };
}

/**
 * A compact age: { unit, n } for Intl.RelativeTimeFormat, or null when the
 * date is old enough to show as a date.
 */
export function ageParts(iso, now = Date.now()) {
  const t = Date.parse(iso || '');
  if (Number.isNaN(t)) return null;
  const diff = Math.max(0, now - t) / 1000;
  if (diff < 60) return { unit: 'minute', n: 0 };
  if (diff < 3600) return { unit: 'minute', n: Math.floor(diff / 60) };
  if (diff < 86400) return { unit: 'hour', n: Math.floor(diff / 3600) };
  if (diff < 7 * 86400) return { unit: 'day', n: Math.floor(diff / 86400) };
  return null;
}

/** Localised short date/age for a row. */
export function formatWhen(iso, locale, now = Date.now()) {
  const parts = ageParts(iso, now);
  try {
    if (parts) {
      if (parts.n === 0) return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'minute');
      return new Intl.RelativeTimeFormat(locale, { numeric: 'always', style: 'narrow' }).format(-parts.n, parts.unit);
    }
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const sameYear = d.getFullYear() === new Date(now).getFullYear();
    return new Intl.DateTimeFormat(locale, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' }).format(d);
  } catch (_) {
    return String(iso || '').slice(0, 10);
  }
}

/** Long date and time for the article header. */
export function formatFullDate(iso, locale) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
  } catch (_) {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

/**
 * The sidebar's tree: folders (sorted as the server sent them) with their
 * feeds and unread sums, then the feeds without a folder.
 */
export function groupFeeds(feeds = [], folders = []) {
  const known = new Set(folders.map((f) => f.folder_id));
  const groups = folders.map((f) => ({ ...f, feeds: [], unread: 0 }));
  const byId = new Map(groups.map((g) => [g.folder_id, g]));
  const loose = [];
  for (const feed of feeds) {
    const g = feed.folder_id && known.has(feed.folder_id) ? byId.get(feed.folder_id) : null;
    if (g) {
      g.feeds.push(feed);
      g.unread += feed.unread || 0;
    } else {
      loose.push(feed);
    }
  }
  return { groups, loose };
}

/** The index `step` away from `current` in a list of `length`, clamped. */
export function stepIndex(current, step, length) {
  if (!length) return -1;
  if (current < 0) return step > 0 ? 0 : length - 1;
  return Math.min(length - 1, Math.max(0, current + step));
}

/** The next speed in the cycle after `speed`. */
export function nextSpeed(speed) {
  const i = SPEEDS.findIndex((s) => Math.abs(s - speed) < 0.01);
  return SPEEDS[(i + 1) % SPEEDS.length] || 1;
}

/** "1.5×" */
export function speedLabel(speed) {
  const n = Number(speed) || 1;
  return `${Number.isInteger(n) ? n : n.toFixed(2).replace(/0$/, '')}×`;
}

/** Progress 0..1 of an episode. */
export function progressOf(media) {
  if (!media) return 0;
  if (media.played) return 1;
  const d = Number(media.duration) || 0;
  return d > 0 ? Math.min(1, Math.max(0, (Number(media.position) || 0) / d)) : 0;
}

/** True when a row scrolled out above the top of its scroller (read). */
export function scrolledPast(rowRect, rootRect) {
  // A hidden pane measures zero: that is not scrolling.
  if (!rowRect || !rootRect || !(rowRect.height > 0) || !(rootRect.height > 0)) return false;
  return rowRect.bottom <= rootRect.top + 1;
}

/** First letter for a feed without an icon. */
export function initial(title) {
  const m = String(title || '').trim().match(/[\p{L}\p{N}]/u);
  return m ? m[0].toUpperCase() : '#';
}

/** The proxied address of a remote image (or the address itself). */
export function imageSrc(url, proxy = true) {
  if (!url) return '';
  if (!proxy || !/^https?:\/\//i.test(url)) return url;
  return `/api/feeds/img?u=${encodeURIComponent(url)}`;
}

/** Merge a page of items into a list, dropping duplicates. */
export function mergeItems(list, page) {
  const seen = new Set(list.map((i) => i.item_id));
  return list.concat(page.filter((i) => !seen.has(i.item_id)));
}

/** Group the new items by feed: one notification each. */
export function groupByFeed(items = []) {
  const map = new Map();
  for (const it of items) {
    const g = map.get(it.feed_id) || { feed_id: it.feed_id, feed_title: it.feed_title, items: [] };
    g.items.push(it);
    map.set(it.feed_id, g);
  }
  return [...map.values()];
}
