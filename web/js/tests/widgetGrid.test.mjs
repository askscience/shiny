/**
 * Pure-unit checks for widgets/widgetGrid.js. Run:
 *   node web/js/tests/widgetGrid.test.mjs
 */

import {
  allowedSizes, arrange, cellsIn, defaultSize, firstFree, fits, itemsIn, maxSize, nearestSize,
  normalizeStore, parseSize, slotFor, withItems, withMode,
} from '../widgets/widgetGrid.js';

let failures = 0;
function check(name, condition) {
  if (condition) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.error(`FAIL  ${name}`);
  }
}

check('parses 4x2 and 4×2', parseSize('4x2')?.w === 4 && parseSize('4×2')?.h === 2);
check('rejects nonsense sizes', parseSize('0x2') === null && parseSize('abc') === null && parseSize('13x1') === null);
const music = { sizes: ['4x4', '1x1', '4x2', '2x2', '2x2'], default: '4x2' };
check('allowed sizes sorted by area, deduplicated',
  allowedSizes(music).map((s) => `${s.w}x${s.h}`).join(',') === '1x1,2x2,4x2,4x4');
check('no sizes → 2x2', allowedSizes({}).length === 1 && allowedSizes({})[0].w === 2);
check('default size honoured', defaultSize(music).w === 4 && defaultSize(music).h === 2);
check('default not allowed → smallest', defaultSize({ sizes: ['2x2'], default: '9x9' }).w === 2);
check('max size is the largest', maxSize(music).w === 4 && maxSize(music).h === 4);
check('resize snaps to the nearest allowed size', nearestSize(music, 3, 2).w === 4 && nearestSize(music, 3, 2).h === 2);
check('resize never exceeds the maximum', nearestSize(music, 9, 9).w === 4 && nearestSize(music, 9, 9).h === 4);

const items = [{ id: 'a', x: 0, y: 0, w: 2, h: 2 }, { id: 'b', x: 2, y: 0, w: 4, h: 2 }];
check('a free spot fits', fits(items, { x: 0, y: 2, w: 2, h: 2 }, 6, 5));
check('an overlap does not fit', !fits(items, { x: 1, y: 1, w: 2, h: 2 }, 6, 5));
check('the moving widget does not block itself', fits(items, { x: 1, y: 0, w: 2, h: 2 }, 6, 5, 'a') === false
  && fits(items, { x: 0, y: 1, w: 2, h: 2 }, 6, 5, 'a'));
check('outside the grid does not fit', !fits(items, { x: 5, y: 3, w: 2, h: 1 }, 6, 5) && !fits(items, { x: 0, y: 4, w: 1, h: 2 }, 6, 5));
check('first free spot is row by row', JSON.stringify(firstFree(items, 2, 2, 6, 5)) === '{"x":0,"y":2}');
check('full grid → null', firstFree(items, 6, 4, 6, 5) === null);
check('phone grid grows downwards', JSON.stringify(firstFree(items, 4, 2, 4, Infinity)) === '{"x":0,"y":2}');

const narrow = arrange(items, 4, 6);
check('arrange keeps what fits and moves the rest', narrow.length === 2
  && narrow.find((i) => i.id === 'a').x === 0 && narrow.find((i) => i.id === 'b').y === 2);
check('arrange narrows wider widgets to the grid', arrange([{ id: 'w', x: 0, y: 0, w: 6, h: 1 }], 4, 3)[0].w === 4);
check('arrange leaves out what has no room', arrange(items, 2, 2).length === 1);
check('cells in a length', cellsIn(1000, 92, 14) === 9 && cellsIn(10, 92, 14) === 1);

const store = normalizeStore({
  mode: 'bogus',
  shared: [{ id: 'x', plugin: 'music', widget: 'now-playing', x: 1, y: 2, w: 4, h: 2 }, { id: 'x', plugin: 'dup', widget: 'w' }, { plugin: 'no-id' }],
  ws: { 2: [{ id: 'y', plugin: 'core', widget: 'clock', w: 2, h: 2 }], bad: [] },
  phone: 'nope',
});
check('unknown mode → shared', store.mode === 'shared');
check('invalid and duplicate items are dropped', store.shared.length === 1 && store.shared[0].config && store.shared[0].x === 1);
check('workspace keys must be numbers', Object.keys(store.ws).join(',') === '2');
check('phone list defaults to empty', Array.isArray(store.phone) && store.phone.length === 0);
check('shared mode reads the shared list on every workspace', slotFor(store, { workspace: 3 }) === 'shared');
check('the phone has its own list', slotFor(store, { phone: true }) === 'phone');
const per = withMode(store, 'workspace', 3);
check('per-workspace mode reads by number', slotFor(per, { workspace: 3 }) === 'ws:3');
check('switching to per-workspace copies the shared layout into empty workspaces',
  itemsIn(per, 'ws:1').length === 1 && itemsIn(per, 'ws:3').length === 1 && itemsIn(per, 'ws:2')[0].id === 'y');
check('copied ids are distinct per workspace', itemsIn(per, 'ws:1')[0].id !== itemsIn(per, 'ws:3')[0].id);
const edited = withItems(per, 'ws:3', []);
check('withItems replaces one list only', itemsIn(edited, 'ws:3').length === 0 && itemsIn(edited, 'ws:1').length === 1);
check('back to shared keeps the shared list', withMode(edited, 'shared').shared.length === 1 && withMode(edited, 'shared').ws['3'].length === 0);

if (failures) {
  console.error(`\n${failures} widgetGrid check(s) failed`);
  process.exit(1);
}
console.log('\nall widgetGrid checks passed');
