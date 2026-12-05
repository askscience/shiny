// Run: node plugins/feeds/web/model.test.mjs
import assert from 'node:assert/strict';
import {
  VIEWS, SPEEDS, formatDuration, durationParts, ageParts, formatWhen, formatFullDate, groupFeeds, stepIndex,
  nextSpeed, speedLabel, progressOf, scrolledPast, initial, imageSrc, mergeItems, groupByFeed,
} from './model.js';

// Durations.
assert.equal(formatDuration(0), '0:00');
assert.equal(formatDuration(65), '1:05');
assert.equal(formatDuration(3725), '1:02:05');
assert.equal(formatDuration(-5), '0:00');
assert.deepEqual(durationParts(2700), { h: 0, m: 45, total: 45 });
assert.deepEqual(durationParts(3900), { h: 1, m: 5, total: 65 });
assert.deepEqual(durationParts(null), { h: 0, m: 0, total: 0 });

// Ages and dates.
const now = Date.parse('2026-12-05T12:00:00Z');
assert.deepEqual(ageParts('2026-12-05T11:59:30Z', now), { unit: 'minute', n: 0 });
assert.deepEqual(ageParts('2026-12-05T11:15:00Z', now), { unit: 'minute', n: 45 });
assert.deepEqual(ageParts('2026-12-05T07:00:00Z', now), { unit: 'hour', n: 5 });
assert.deepEqual(ageParts('2026-12-02T12:00:00Z', now), { unit: 'day', n: 3 });
assert.equal(ageParts('2026-11-01T12:00:00Z', now), null);
assert.equal(ageParts('nope', now), null);
assert.ok(formatWhen('2026-12-05T07:00:00Z', 'en', now).includes('5'));
assert.ok(/Nov/.test(formatWhen('2026-11-01T12:00:00Z', 'en', now)));
assert.ok(/2025/.test(formatWhen('2025-11-01T12:00:00Z', 'en', now)));
assert.equal(formatWhen('', 'en', now), '');
assert.equal(formatFullDate('bad', 'en'), '');
assert.ok(formatFullDate('2026-12-05T12:00:00Z', 'it').length > 5);

// Sidebar grouping.
const folders = [{ folder_id: 'f1', name: 'News' }, { folder_id: 'f2', name: 'Tech' }];
const feeds = [
  { feed_id: 'a', folder_id: 'f1', unread: 3 },
  { feed_id: 'b', folder_id: 'f1', unread: 2 },
  { feed_id: 'c', folder_id: null, unread: 1 },
  { feed_id: 'd', folder_id: 'gone', unread: 4 },
];
const { groups, loose } = groupFeeds(feeds, folders);
assert.equal(groups[0].unread, 5);
assert.equal(groups[0].feeds.length, 2);
assert.equal(groups[1].feeds.length, 0);
assert.deepEqual(loose.map((f) => f.feed_id), ['c', 'd']);

// Keyboard steps.
assert.equal(stepIndex(-1, 1, 5), 0);
assert.equal(stepIndex(-1, -1, 5), 4);
assert.equal(stepIndex(4, 1, 5), 4);
assert.equal(stepIndex(0, -1, 5), 0);
assert.equal(stepIndex(2, 1, 0), -1);

// Speeds.
assert.equal(nextSpeed(1), 1.25);
assert.equal(nextSpeed(SPEEDS[SPEEDS.length - 1]), SPEEDS[0]);
assert.equal(nextSpeed(1.1), SPEEDS[0]);
assert.equal(speedLabel(1), '1×');
assert.equal(speedLabel(1.5), '1.5×');
assert.equal(speedLabel(1.25), '1.25×');

// Progress and scroll-to-read.
assert.equal(progressOf({ position: 30, duration: 120 }), 0.25);
assert.equal(progressOf({ played: true }), 1);
assert.equal(progressOf({ position: 30, duration: 0 }), 0);
assert.equal(progressOf(null), 0);
assert.equal(scrolledPast({ bottom: 90, height: 60 }, { top: 100, height: 500 }), true);
assert.equal(scrolledPast({ bottom: 150, height: 60 }, { top: 100, height: 500 }), false);
assert.equal(scrolledPast({ bottom: 0, height: 0 }, { top: 0, height: 0 }), false);
assert.equal(scrolledPast(null, { top: 0 }), false);

// Misc.
assert.equal(initial('  il Post'), 'I');
assert.equal(initial('«Ñandú»'), 'Ñ');
assert.equal(initial(''), '#');
assert.equal(imageSrc('https://ex.com/a b.jpg'), '/api/feeds/img?u=https%3A%2F%2Fex.com%2Fa%20b.jpg');
assert.equal(imageSrc('https://ex.com/a.jpg', false), 'https://ex.com/a.jpg');
assert.equal(imageSrc('data:image/png;base64,xx'), 'data:image/png;base64,xx');
assert.equal(imageSrc(''), '');
assert.deepEqual(mergeItems([{ item_id: '1' }], [{ item_id: '1' }, { item_id: '2' }]).map((i) => i.item_id), ['1', '2']);
assert.ok(VIEWS.every((v) => v.icon.startsWith('ui/')));

// Notifications: one per feed, newest first as sent.
const grouped = groupByFeed([
  { item_id: '1', feed_id: 'a', feed_title: 'A', title: 'x' },
  { item_id: '2', feed_id: 'b', feed_title: 'B', title: 'y' },
  { item_id: '3', feed_id: 'a', feed_title: 'A', title: 'z' },
]);
assert.equal(grouped.length, 2);
assert.deepEqual(grouped[0].items.map((i) => i.item_id), ['1', '3']);

console.log('feeds model: ok');
