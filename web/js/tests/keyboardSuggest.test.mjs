/**
 * Unit checks for keyboardSuggest.js. Run:
 *   node web/js/tests/keyboardSuggest.test.mjs
 */
import assert from 'node:assert/strict';
import { wordBefore, suggestsFor, stripOrder, SUGGEST_LANGS } from '../keyboardSuggest.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

check('the word before the caret', () => {
  assert.deepEqual(wordBefore('ciao cas', 8), { word: 'cas', start: 5 });
  assert.deepEqual(wordBefore('ciao cas', 4), { word: 'ciao', start: 0 });
  assert.deepEqual(wordBefore('ciao ', 5), { word: '', start: 5 });
  assert.deepEqual(wordBefore('', 0), { word: '', start: 0 });
});
check('accents are letters, an apostrophe ends the word', () => {
  assert.equal(wordBefore('perch', 5).word, 'perch');
  assert.equal(wordBefore('città', 5).word, 'città');
  assert.equal(wordBefore("dell'acq", 8).word, 'acq');
  assert.equal(wordBefore("dell'", 5).word, '');
  assert.equal(wordBefore('ok, bel', 7).word, 'bel');
});
const el = (tag, attrs = {}, editable = false) => ({
  nodeType: 1, tagName: tag, isContentEditable: editable,
  getAttribute: (k) => (k in attrs ? attrs[k] : null),
});
check('prose fields only', () => {
  assert.equal(suggestsFor(el('TEXTAREA')), true);
  assert.equal(suggestsFor(el('INPUT', { type: 'text' })), true);
  assert.equal(suggestsFor(el('INPUT')), true);
  assert.equal(suggestsFor(el('INPUT', { type: 'search' })), true);
  assert.equal(suggestsFor(el('INPUT', { type: 'password' })), false);
  assert.equal(suggestsFor(el('INPUT', { type: 'email' })), false);
  assert.equal(suggestsFor(el('INPUT', { type: 'url' })), false);
  assert.equal(suggestsFor(el('TEXTAREA', { spellcheck: 'false' })), false);
  assert.equal(suggestsFor(el('DIV', {}, true)), true);
  assert.equal(suggestsFor(el('DIV')), false);
  assert.equal(suggestsFor(null), false);
});
check('best suggestion in the middle', () => {
  assert.deepEqual(stripOrder(['casa', 'caso', 'casino']), ['caso', 'casa', 'casino']);
  assert.deepEqual(stripOrder(['casa']), ['', 'casa', '']);
  assert.deepEqual(stripOrder([]), ['', '', '']);
});
check('Italian has a word list', () => { assert.ok(SUGGEST_LANGS.has('it')); });
console.log(`\nall ${passed} keyboardSuggest checks passed`);
