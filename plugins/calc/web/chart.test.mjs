// Run: node plugins/calc/web/chart.test.mjs
import assert from 'node:assert/strict';
import { chartData, chartSvg, niceScale, PALETTE } from './chart.js';

const cells = {
  A1: 'Fruit', B1: 'Kg', C1: 'Price',
  A2: 'Pears', B2: 12, C2: 2.5,
  A3: 'Figs', B3: 4, C3: 7,
  A4: 'Plums', B4: '', C4: 3,
};
const cell = (ref) => {
  const v = cells[ref];
  return { text: v == null ? '' : String(v), num: typeof v === 'number' ? v : null };
};

const data = chartData({ range: 'A1:C4', header: true, labels: true }, cell);
assert.deepEqual(data.categories, ['Pears', 'Figs', 'Plums']);
assert.deepEqual(data.series.map((s) => s.name), ['Kg', 'Price']);
assert.deepEqual(data.series[0].values, [12, 4, null]);

// Without a header and labels every cell is data.
const raw = chartData({ range: 'B2:B3', header: false, labels: false }, cell);
assert.deepEqual(raw.categories, ['1', '2']);
assert.deepEqual(raw.series[0].values, [12, 4]);
assert.deepEqual(chartData({ range: 'nonsense' }, cell), { categories: [], series: [] });

// A tidy axis.
assert.deepEqual(niceScale(0, 12), { min: 0, max: 12.5, step: 2.5 });
assert.deepEqual(niceScale(-3, 9), { min: -5, max: 10, step: 2.5 });
assert.equal(niceScale(0, 0).max, 1);

for (const kind of ['column', 'bar', 'line', 'area', 'pie']) {
  const svg = chartSvg({ kind, title: 'Fruit <&>', width: 400, height: 260 }, data, { mode: 'light' });
  assert.ok(svg.startsWith('<svg'), kind);
  assert.ok(svg.includes('Fruit &lt;&amp;&gt;'), `${kind}: the title is escaped`);
  assert.ok(svg.includes(PALETTE.light[0]), `${kind}: series 1 has the first colour`);
  assert.ok(svg.includes('<title>'), `${kind}: marks carry a tooltip`);
}
// Two series: a legend names both; series 2 keeps its fixed colour.
const col = chartSvg({ kind: 'column' }, data, { mode: 'dark' });
assert.ok(col.includes('>Kg<') && col.includes('>Price<'));
assert.ok(col.includes(PALETTE.dark[1]));
// The empty state reads as text, not a broken chart.
assert.ok(chartSvg({ kind: 'line' }, { categories: [], series: [] }, { emptyText: 'Nothing' }).includes('Nothing'));

console.log('chart.test.mjs ok');
