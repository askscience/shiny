// node plugins/screenshot/web/i18n.test.mjs — every used key exists, every
// locale has every key, no long dashes.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(join(here, f), 'utf8');
const en = JSON.parse(read('i18n/en.json'));
const src = readdirSync(here).filter((f) => f.endsWith('.js')).map(read).join('\n');

const used = new Set();
for (const m of src.matchAll(/\btr\(\s*'([a-zA-Z.]+)'/g)) used.add(m[1]);
for (const m of src.matchAll(/plugin\.screenshot\.([a-zA-Z.]+)/g)) used.add(m[1]);
for (const m of src.matchAll(/\[\s*'ui\/[a-z-]+'\s*,\s*'([a-z]+\.[a-zA-Z]+)'/g)) used.add(m[1]);
for (const c of ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'black', 'white']) used.add(`color.${c}`);
for (const k of used) {
  if (k === 'list.count') { assert.ok(en['plugin.screenshot.list.count.other'], 'list.count.other'); continue; }
  assert.ok(`plugin.screenshot.${k}` in en, `missing in en.json: ${k}`);
}
// The Rust tools' step keys.
for (const m of read('../src/tools/mod.rs').matchAll(/ui\("(steps\.[a-z]+)"/g)) {
  assert.ok(`plugin.screenshot.${m[1]}` in en, `missing step key ${m[1]}`);
}

const base = (k) => k.replace(/\.(zero|one|two|few|many|other)$/, '');
const enKeys = new Set(Object.keys(en).map(base));
for (const f of readdirSync(join(here, 'i18n'))) {
  const cat = JSON.parse(read(`i18n/${f}`));
  const keys = new Set(Object.keys(cat).map(base));
  for (const k of enKeys) assert.ok(keys.has(k), `${f} lacks ${k}`);
  for (const k of keys) assert.ok(enKeys.has(k), `${f} has unknown ${k}`);
  assert.ok(cat['plugin.screenshot.list.count.other'], `${f} lacks list.count.other`);
  for (const [k, v] of Object.entries(cat)) {
    assert.ok(!v.includes('—') && !v.includes(' – '), `${f} ${k} has a long dash`);
    for (const ph of (en[k] || en[`${base(k)}.other`] || '').match(/\{\w+\}/g) || []) assert.ok(v.includes(ph), `${f} ${k} lacks ${ph}`);
  }
}
console.log('screenshot i18n: ok');
