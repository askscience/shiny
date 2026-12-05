/**
 * Photos window helpers: grouping, the virtual grid layout, clustering and
 * formatting. Run: node plugins/photos/web/model.test.mjs
 */
import assert from 'node:assert/strict';
import {
  groupKey, groupItems, columnsFor, layoutRows, visibleRows, firstRowAt, rowOfItem, parseWall,
  formatDuration, formatBytes, exposureLine, formatCoords, megapixels, clusterPoints, stepLevel,
  targetCell, rangeIds,
} from './model.js';

let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; } catch (e) { console.error(`FAIL ${name}`); throw e; }
}

const ts = (s) => parseWall(s);
const items = [
  [5, ts('2025-07-15 18:00:00'), 0, 1, 0, 'v'],
  [4, ts('2025-07-15 09:00:00'), 1, 0, 12, 'v'],
  [3, ts('2025-07-02 10:00:00'), 0, 0, 0, 'v'],
  [2, ts('2025-06-30 23:59:59'), 0, 0, 0, 'v'],
  [1, ts('2024-12-31 12:00:00'), 0, 0, 0, 'v'],
];

check('groupKey reads the wall clock', () => {
  assert.equal(groupKey(ts('2025-06-30 23:59:59'), 'day'), '2025-06-30');
  assert.equal(groupKey(ts('2025-06-30 23:59:59'), 'month'), '2025-06');
  assert.equal(groupKey(ts('2025-06-30 23:59:59'), 'year'), '2025');
});

check('groupItems', () => {
  assert.deepEqual(groupItems(items, 'day').map((g) => [g.key, g.start, g.end]),
    [['2025-07-15', 0, 2], ['2025-07-02', 2, 3], ['2025-06-30', 3, 4], ['2024-12-31', 4, 5]]);
  assert.deepEqual(groupItems(items, 'month').map((g) => g.key), ['2025-07', '2025-06', '2024-12']);
  assert.deepEqual(groupItems(items, 'year').map((g) => [g.key, g.end - g.start]), [['2025', 4], ['2024', 1]]);
  assert.deepEqual(groupItems(items, null), [{ key: '', start: 0, end: 5 }]);
  assert.deepEqual(groupItems([], 'day'), []);
});

check('layout and visibility', () => {
  assert.equal(columnsFor(600, 150), 4);
  assert.equal(columnsFor(100, 150), 3);
  const groups = groupItems(items, 'month');
  const lay = layoutRows(groups, { width: 300, cols: 3, gap: 0, header: 40 });
  assert.equal(lay.cell, 100);
  // month 07: header + 1 row (3 items); 06: header + 1; 12: header + 1.
  assert.deepEqual(lay.rows.map((r) => r.type), ['header', 'cells', 'header', 'cells', 'header', 'cells']);
  assert.equal(lay.height, 3 * 40 + 3 * 100);
  assert.equal(firstRowAt(lay.rows, 0), 0);
  assert.equal(firstRowAt(lay.rows, 139), 1);
  assert.equal(firstRowAt(lay.rows, 140), 2);
  const vis = visibleRows(lay.rows, 150, 50, 0);
  assert.deepEqual(vis.map((r) => r.top), [140, 180]);
  assert.equal(rowOfItem(lay.rows, 4).start, 4);
  const flat = layoutRows(groupItems(items, null), { width: 300, cols: 2, gap: 0 });
  assert.equal(flat.rows.length, 3);
  assert.equal(flat.rows[0].type, 'cells');
});

check('formatting', () => {
  assert.equal(formatDuration(5), '0:05');
  assert.equal(formatDuration(3725), '1:02:05');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 MB');
  assert.equal(exposureLine({ f_number: 1.8, exposure: '1/250', iso: 100, focal_mm: 26.2 }), 'f/1.8 · 1/250 s · ISO 100 · 26 mm');
  assert.equal(exposureLine({ f_number: 11 }), 'f/11');
  assert.equal(exposureLine({}), '');
  assert.equal(formatCoords(41.890212, 12.492311), '41.89021, 12.49231');
  assert.equal(formatCoords(null, 1), '');
  assert.equal(megapixels(4000, 3000), '12 MP');
  assert.equal(megapixels(0, 0), '');
});

check('clustering', () => {
  const c = clusterPoints([{ id: 1, x: 10, y: 10 }, { id: 2, x: 20, y: 30 }, { id: 3, x: 200, y: 10 }], 72);
  assert.equal(c.length, 2);
  const big = c.find((b) => b.ids.length === 2);
  assert.deepEqual(big.ids, [1, 2]);
  assert.equal(big.x, 15);
});

check('levels, cells, ranges', () => {
  assert.equal(stepLevel('day', -1), 'month');
  assert.equal(stepLevel('year', -1), 'year');
  assert.equal(stepLevel('month', 1), 'day');
  assert.ok(targetCell('year', false) < targetCell('day', false));
  assert.deepEqual(rangeIds(items, 3, 1), [4, 3, 2]);
});

console.log(`photos model: ${passed} checks passed`);
