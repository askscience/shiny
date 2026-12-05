/**
 * The editor's command history and autosave delta (deck-state.js).
 *
 * Run:  node plugins/impress/web/deck-state.test.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'deck-state.js'), 'utf8').replace(/^export\s+/gm, '');
const ctx = {};
vm.runInNewContext(`${source}\nthis.createHistory = createHistory; this.slideDelta = slideDelta;`, ctx);
const { createHistory, slideDelta } = ctx;

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${detail ? `: ${detail}` : ''}`); }
}
const snap = (json, sel = null) => ({ json, sel });

{
  const h = createHistory();
  h.reset(snap('a'));
  check('fresh history cannot undo', !h.canUndo(snap('a')) && !h.canRedo());
  check('commit of a change records a step', h.commit(snap('b')) === true);
  check('commit without a change records nothing', h.commit(snap('b', 'x')) === false);
  h.commit(snap('c'));
  check('undo returns the previous state', h.undo(snap('c'))?.json === 'b');
  check('undo again', h.undo(snap('b'))?.json === 'a');
  check('nothing more to undo', h.undo(snap('a')) === null);
  check('redo walks forward', h.redo()?.json === 'b' && h.redo()?.json === 'c' && h.redo() === null);
  h.undo(snap('c'));
  h.commit(snap('d'));
  check('a new command clears redo', !h.canRedo());
}
{
  const h = createHistory();
  h.reset(snap('a'));
  check('uncommitted edits count as undoable', h.canUndo(snap('typed')));
  check('undo of uncommitted edits restores the base', h.undo(snap('typed'))?.json === 'a');
  check('and they become the redo step', h.redo()?.json === 'typed');
}
{
  const h = createHistory({ limit: 3 });
  h.reset(snap('0'));
  for (let i = 1; i <= 6; i++) h.commit(snap(String(i)));
  check('history is capped', h.size.undo === 3);
}
{
  check('same slides: no changes', JSON.stringify(slideDelta(['a', 'b', 'c'], ['a', 'b', 'c'])) === '{"full":false,"changes":[]}');
  check('one changed slide is a delta', JSON.stringify(slideDelta(['a', 'b', 'c'], ['a', 'B', 'c']).changes) === '[1]');
  check('a slide added sends the whole deck', slideDelta(['a'], ['a', 'b']).full === true);
  check('no saved state sends the whole deck', slideDelta(null, ['a']).full === true);
  check('a reorder sends the whole deck', slideDelta(['a', 'b', 'c', 'd'], ['b', 'a', 'd', 'c']).full === true);
}

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall deck-state checks passed');
