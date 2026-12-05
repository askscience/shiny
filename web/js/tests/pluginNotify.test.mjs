/**
 * Plugin push notifications: de-duplication by key and the text shown
 * (`web/js/pluginNotifyModel.js`, used by `pluginNotify.js`).
 *
 * Run:  node web/js/tests/pluginNotify.test.mjs
 */
import assert from 'node:assert/strict';
import { createDeduper, noticeText, presentation, NOTICE_KINDS } from '../pluginNotifyModel.js';

let clock = 1000;
const dedupe = createDeduper({ ttlMs: 60000, max: 3, now: () => clock });

// A key is shown once inside its window; no key is never a duplicate.
assert.equal(dedupe.seen('clock:ring:1'), false);
assert.equal(dedupe.seen('clock:ring:1'), true);
assert.equal(dedupe.seen(null), false);
assert.equal(dedupe.seen(null), false);
assert.equal(dedupe.seen(''), false);

// After the window the same key shows again.
clock += 60001;
assert.equal(dedupe.seen('clock:ring:1'), false);

// Bounded: the oldest key is forgotten past `max`.
for (const k of ['a', 'b', 'c']) assert.equal(dedupe.seen(k), false);
assert.ok(dedupe.size() <= 3);
assert.equal(dedupe.seen('clock:ring:1'), false, 'evicted, so new again');
assert.equal(dedupe.seen('c'), true);

// Text: catalogue keys win, the plain text is the fallback, counts use tp().
const calls = [];
const t = (key, params, fallback) => { calls.push(['t', key, params]); return key === 'plugin.x.known' ? `T(${params?.name ?? ''})` : fallback; };
const tp = (key, count, params, fallback) => { calls.push(['tp', key, count]); return `${params.name}:${count}`; };
assert.deepEqual(noticeText({ title: 'Plain', body: 'Body' }, { t, tp }), { title: 'Plain', body: 'Body' });
assert.deepEqual(
  noticeText({ title: 'Fallback', title_key: 'plugin.x.missing', body: 'B', body_key: 'plugin.x.known', params: { name: 'Ann' } }, { t, tp }),
  { title: 'Fallback', body: 'T(Ann)' },
);
assert.deepEqual(
  noticeText({ title: 'x', body: 'Ann turns 3', body_key: 'plugin.x.age', count: 3, params: { name: 'Ann' } }, { t, tp }),
  { title: 'x', body: 'Ann:3' },
);
assert.ok(calls.some((c) => c[0] === 'tp' && c[2] === 3));

// Alarms and timers stay and ring; reminders stay and chime; info fades.
assert.deepEqual(NOTICE_KINDS, ['alarm', 'timer', 'reminder', 'info']);
assert.equal(presentation('alarm').ring, true);
assert.equal(presentation('timer').timeout, 0);
assert.equal(presentation('reminder').chime, true);
assert.equal(presentation('info').ring, false);
assert.equal(presentation('info').timeout, null);

console.log('pluginNotify: ok');
