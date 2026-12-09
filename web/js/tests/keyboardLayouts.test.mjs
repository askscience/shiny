/**
 * Unit checks for keyboardLayouts.js. Run:
 *   node web/js/tests/keyboardLayouts.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  LAYOUTS, SYMBOL_ROWS, SYMBOL_VARIANTS, findLayout, variantsFor, defaultLayouts, cleanLayouts,
} from '../keyboardLayouts.js';

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

const locales = JSON.parse(readFileSync(new URL('../../i18n/index.json', import.meta.url))).locales.map((l) => l.code);

check('every interface language has a layout', () => {
  for (const code of locales) assert.ok(findLayout(code), `no layout for ${code}`);
});
check('codes are unique', () => {
  assert.equal(new Set(LAYOUTS.map((l) => l.code)).size, LAYOUTS.length);
});
check('three letter rows of at most twelve keys, no repeats', () => {
  for (const l of LAYOUTS) {
    assert.equal(l.rows.length, 3, l.code);
    const keys = l.rows.flat();
    for (const r of l.rows) assert.ok(r.length >= 7 && r.length <= 12, `${l.code}: ${r.length}`);
    assert.equal(new Set(keys).size, keys.length, `${l.code} repeats a key`);
    assert.ok(l.label && l.dir, l.code);
  }
});
check('keys are lower case, so Shift has a capital to type', () => {
  for (const l of LAYOUTS) {
    for (const k of l.rows.flat()) assert.equal(k, k.toLowerCase(), `${l.code}: ${k}`);
  }
});
check('variants belong to a key on the layout and differ from it', () => {
  for (const l of LAYOUTS) {
    const keys = new Set(l.rows.flat());
    for (const [k, v] of Object.entries(l.variants || {})) {
      assert.ok(keys.has(k), `${l.code}: long press on missing key ${k}`);
      assert.ok(![...v].includes(k), `${l.code}: ${k} offers itself`);
      assert.equal(new Set(v).size, [...v].length, `${l.code}: ${k} repeats`);
    }
  }
});
check('the letters of each language are reachable', () => {
  const need = {
    it: 'àèéìòù', es: 'áéíñóúü', pt: 'ãáàâçéêíõóôú', fr: 'àâæçéèêëîïôœùûüÿ', de: 'äöüß',
    da: 'æøå', sv: 'åäö', fi: 'åäö', et: 'äöõüšž', pl: 'ąćęłńóśźż', cs: 'áčďéěíňóřšťúůýž',
    sk: 'áäčďéíĺľňóôŕšťúýž', hu: 'áéíóöőúüű', hr: 'čćđšž', sl: 'čšž', ro: 'ăâîșț',
    lt: 'ąčęėįšųūž', lv: 'āčēģīķļņšūž', ga: 'áéíóú', mt: 'àċèġħìòùż', el: 'άέήίϊΐόύϋΰώ',
    ru: 'ёъ', uk: 'ґєії', bg: 'ъьюя',
  };
  for (const [code, letters] of Object.entries(need)) {
    const l = findLayout(code);
    const reach = new Set([...l.rows.flat(), ...Object.values(l.variants || {}).flatMap((v) => [...v])]);
    for (const ch of letters) assert.ok(reach.has(ch), `${code}: ${ch} unreachable`);
  }
});
check('variantsFor', () => {
  assert.deepEqual(variantsFor(findLayout('it'), 'e'), ['è', 'é']);
  assert.deepEqual(variantsFor(findLayout('it'), 'q'), []);
  assert.deepEqual(variantsFor(findLayout('it'), '$', true), ['€', '£', '¥']);
  assert.deepEqual(variantsFor(null, 'e'), []);
});
check('symbol variants sit on symbol keys', () => {
  const keys = new Set(SYMBOL_ROWS.flat());
  for (const k of Object.keys(SYMBOL_VARIANTS)) assert.ok(keys.has(k), k);
});
check('default and cleaned layout lists', () => {
  assert.deepEqual(defaultLayouts('it'), ['it', 'en']);
  assert.deepEqual(defaultLayouts('en'), ['en']);
  assert.deepEqual(defaultLayouts('xx'), ['en']);
  assert.deepEqual(cleanLayouts(['ru', 'xx', 'ru', 'de'], 'it'), ['ru', 'de']);
  assert.deepEqual(cleanLayouts([], 'fr'), ['fr', 'en']);
  assert.deepEqual(cleanLayouts(null, 'it'), ['it', 'en']);
});

console.log(`\n${passed} checks passed`);
