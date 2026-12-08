/**
 * Unit checks for notificationCenterModel.js. Run:
 *   node web/js/tests/notificationCenterModel.test.mjs
 */
import assert from 'node:assert/strict';
import {
  MAX_ENTRIES, addEntry, canOpen, groupByDay, makeEntry, notificationFor, parseHistory, unreadCount,
} from '../notificationCenterModel.js';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const now = new Date(2026, 11, 8, 15, 0, 0).getTime();

check('makeEntry keeps text, targets and the caller\'s own fields', () => {
  const e = makeEntry({
    id: 'n1', title: 'Reminder', body: 'Call Ada', app: 'Tasks', icon: 'ui/check',
    urgency: 'critical', plugin: 'tasks', open: { task_id: 't1' }, action: 'x:open',
    core: 'plugins', section: 'updates', tasksTaskId: 't1', onOpen() {}, actions: [{ label: 'Done' }],
  }, now);
  assert.equal(e.id, 'n1');
  assert.equal(e.at, now);
  assert.equal(e.title, 'Reminder');
  assert.equal(e.urgency, 'critical');
  assert.deepEqual(e.open, { task_id: 't1' });
  assert.equal(e.action, 'x:open');
  assert.equal(e.core, 'plugins');
  assert.equal(e.section, 'updates');
  assert.deepEqual(e.extra, { tasksTaskId: 't1' });
  assert.equal(e.read, false);
  assert.equal('onOpen' in e, false);
});

check('makeEntry skips opted-out and empty notices', () => {
  assert.equal(makeEntry({ title: 'x', history: false }), null);
  assert.equal(makeEntry({ icon: 'ui/bell' }), null);
  assert.equal(makeEntry(null), null);
});

check('makeEntry drops what cannot be stored', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const e = makeEntry({ title: 't', icon: {}, weird: cyclic, fn: () => 1, n: 3 }, now);
  assert.equal(e.icon, '');
  assert.deepEqual(e.extra, { n: 3 });
});

check('addEntry puts the newest first, replaces by id and caps', () => {
  let list = [];
  for (let i = 0; i < MAX_ENTRIES + 5; i += 1) list = addEntry(list, { id: `n${i}`, at: i });
  assert.equal(list.length, MAX_ENTRIES);
  assert.equal(list[0].id, `n${MAX_ENTRIES + 4}`);
  list = addEntry(list, { id: 'n50', at: 999 });
  assert.equal(list[0].at, 999);
  assert.equal(list.filter((e) => e.id === 'n50').length, 1);
});

check('parseHistory tolerates junk', () => {
  assert.deepEqual(parseHistory('nope'), []);
  assert.deepEqual(parseHistory('{"a":1}'), []);
  assert.deepEqual(parseHistory('[{"id":"a","at":1},{"id":2},null]'), [{ id: 'a', at: 1 }]);
});

check('unreadCount and canOpen', () => {
  assert.equal(unreadCount([{ read: true }, { read: false }, {}]), 2);
  assert.equal(canOpen({}), false);
  assert.equal(canOpen({ plugin: 'mail' }), true);
  assert.equal(canOpen({ core: 'plugins' }), true);
  assert.equal(canOpen({}, { onOpen() {} }), true);
});

check('groupByDay splits at local midnight', () => {
  const midnight = new Date(2026, 11, 8).getTime();
  const { today, earlier } = groupByDay([
    { id: 'a', at: now }, { id: 'b', at: midnight }, { id: 'c', at: midnight - 1 },
  ], now);
  assert.deepEqual(today.map((e) => e.id), ['a', 'b']);
  assert.deepEqual(earlier.map((e) => e.id), ['c']);
});

check('notificationFor restores what action handlers read', () => {
  const e = makeEntry({ id: 'n', title: 'Feed', action: 'feeds:open', feedsItem: 'i9' }, now);
  const n = notificationFor(e);
  assert.equal(n.feedsItem, 'i9');
  assert.equal(n.action, 'feeds:open');
  assert.equal(n.id, 'n');
});

console.log(`\nall ${passed} notificationCenterModel checks passed`);
