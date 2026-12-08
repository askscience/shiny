/**
 * Unit checks for desktop/workspaceRules.js. Run:
 *   node web/js/tests/workspaceRules.test.mjs
 */
import assert from 'node:assert/strict';
import { BAR_DEFAULT, BAR_MAX, barSize, barWindow, workspaceStep } from '../desktop/workspaceRules.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

check('step: next and previous inside the list', () => {
  assert.deepEqual(workspaceStep(3, 0, 1, false), { to: 1, create: false });
  assert.deepEqual(workspaceStep(3, 2, -1, true), { to: 1, create: false });
});
check('step: past the last, windows there make one new workspace', () => {
  assert.deepEqual(workspaceStep(3, 2, 1, true), { to: 3, create: true });
  assert.deepEqual(workspaceStep(1, 0, 1, true), { to: 1, create: true });
});
check('step: an empty last workspace never makes another', () => {
  assert.deepEqual(workspaceStep(3, 2, 1, false), { to: 0, create: false });
  assert.equal(workspaceStep(1, 0, 1, false), null);
});
check('step: back from the first wraps, never creates', () => {
  assert.deepEqual(workspaceStep(3, 0, -1, true), { to: 2, create: false });
  assert.equal(workspaceStep(1, 0, -1, true), null);
});
check('step: nonsense in, null out', () => {
  assert.equal(workspaceStep(0, 0, 1, true), null);
  assert.equal(workspaceStep(3, 5, 1, true), null);
  assert.equal(workspaceStep(3, 1, 0, true), null);
});
check('bar size: default 3, clamped', () => {
  assert.equal(BAR_DEFAULT, 3);
  assert.equal(barSize(undefined), 3);
  assert.equal(barSize('x'), 3);
  assert.equal(barSize(0), 1);
  assert.equal(barSize(40), BAR_MAX);
  assert.equal(barSize(5), 5);
});
check('bar: fewer workspaces than the size shows them all, no arrows', () => {
  assert.deepEqual(barWindow(2, 1, 3), { start: 0, end: 2, before: false, after: false });
});
check('bar: following the active one, it sits last', () => {
  assert.deepEqual(barWindow(8, 0, 3), { start: 0, end: 3, before: false, after: true });
  assert.deepEqual(barWindow(8, 5, 3), { start: 3, end: 6, before: true, after: true });
  assert.deepEqual(barWindow(8, 7, 3), { start: 5, end: 8, before: true, after: false });
});
check('bar: a paged window is kept, clamped full', () => {
  assert.deepEqual(barWindow(8, 7, 3, 1), { start: 1, end: 4, before: true, after: true });
  assert.deepEqual(barWindow(8, 0, 3, 99), { start: 5, end: 8, before: true, after: false });
  assert.deepEqual(barWindow(8, 0, 3, -4), { start: 0, end: 3, before: false, after: true });
});
console.log(`\nall ${passed} workspaceRules checks passed`);
