/**
 * pluginNotifyModel.js — the pure parts of plugin push notifications
 * (`pluginNotify.js`): de-duplication by key and the text a notice shows.
 * No DOM, no imports, so the Node tests drive it directly.
 */

/** Notice kinds the server accepts, and which of them ring. */
export const NOTICE_KINDS = ['alarm', 'timer', 'reminder', 'info'];

/**
 * Remembers recently shown keys: `seen(key)` is `true` for a key shown in the
 * last `ttlMs` (the notice is a duplicate) and records it otherwise. A notice
 * with no key is never a duplicate. At most `max` keys are kept.
 */
export function createDeduper({ ttlMs = 10 * 60 * 1000, max = 200, now = () => Date.now() } = {}) {
  const keys = new Map(); // key -> time shown
  return {
    seen(key) {
      if (key == null || key === '') return false;
      const at = now();
      for (const [k, t] of keys) {
        if (at - t < ttlMs) break; // insertion order: the rest are newer
        keys.delete(k);
      }
      if (keys.has(key) && at - keys.get(key) < ttlMs) return true;
      keys.delete(key);
      keys.set(key, at);
      while (keys.size > max) keys.delete(keys.keys().next().value);
      return false;
    },
    size() {
      return keys.size;
    },
  };
}

/**
 * The title and body to show: the plugin's catalogue keys when the page has
 * them (`t`/`tp` fall back to the plain text the plugin sent), else the text.
 */
export function noticeText(notice, { t, tp }) {
  const params = notice?.params && typeof notice.params === 'object' ? notice.params : null;
  const title = notice?.title_key ? t(notice.title_key, params, notice.title || '') : (notice?.title || '');
  let body = notice?.body || '';
  if (notice?.body_key) {
    body = Number.isFinite(notice.count)
      ? tp(notice.body_key, notice.count, params, body)
      : t(notice.body_key, params, body);
  }
  return { title, body };
}

/** How the banner behaves for a kind: alarms and timers stay and ring. */
export function presentation(kind) {
  switch (kind) {
    case 'alarm': return { urgency: 'critical', timeout: 0, ring: true };
    case 'timer': return { urgency: 'critical', timeout: 0, ring: true };
    case 'reminder': return { urgency: 'normal', timeout: 0, ring: false, chime: true };
    default: return { urgency: 'normal', timeout: null, ring: false };
  }
}
