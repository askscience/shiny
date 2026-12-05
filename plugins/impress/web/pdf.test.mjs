/**
 * The small PDF writer (pdf.js `buildPdf`): header, one page per slide,
 * every xref offset pointing at its object, a valid trailer.
 *
 * Run:  node plugins/impress/web/pdf.test.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'pdf.js'), 'utf8').replace(/^export\s+/gm, '');
const ctx = { TextEncoder, Uint8Array };
vm.runInNewContext(`${source}\nthis.buildPdf = buildPdf;`, ctx);
const { buildPdf } = ctx;

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${detail ? `: ${detail}` : ''}`); }
}

const fakeJpeg = (n) => Uint8Array.from([0xff, 0xd8, ...Array(n).fill(7), 0xff, 0xd9]);
const pages = [fakeJpeg(10), fakeJpeg(30), fakeJpeg(5)].map((jpeg) => ({ jpeg, width: 1920, height: 1080 }));
const bytes = buildPdf(pages, { title: 'Città 🎉' });
const text = Buffer.from(bytes).toString('latin1');

check('starts with a PDF header', text.startsWith('%PDF-1.4\n'));
check('ends with %%EOF', text.trimEnd().endsWith('%%EOF'));
check('page count', /\/Type \/Pages \/Kids \[[^\]]+\] \/Count 3/.test(text));
check('three pages', (text.match(/\/Type \/Page /g) || []).length === 3);
check('pages are 960 x 540 pt', (text.match(/\/MediaBox \[0 0 960 540\]/g) || []).length === 3);
check('JPEG images', (text.match(/\/Filter \/DCTDecode/g) || []).length === 3);
check('title is UTF-16 with a surrogate pair', text.includes('/Title <FEFF0043006900740074' ) && text.includes('D83CDF89'));

const startxref = Number(/startxref\n(\d+)\n/.exec(text)?.[1]);
check('startxref points at the xref table', text.slice(startxref, startxref + 4) === 'xref');
const rows = text.slice(startxref).split('\n').slice(3).filter((r) => / 00000 n $/.test(r));
check('xref lists every object', rows.length === 3 + 3 * 3, String(rows.length));
const bad = rows.map((r, i) => [i + 1, Number(r.slice(0, 10))]).filter(([n, off]) => !text.startsWith(`${n} 0 obj`, off));
check('every xref offset starts its object', bad.length === 0, JSON.stringify(bad));
const lengths = [...text.matchAll(/\/Length (\d+) >>\nstream\n/g)];
const badLen = lengths.filter((m) => text.slice(m.index + m[0].length + Number(m[1]), m.index + m[0].length + Number(m[1]) + 10) !== '\nendstream');
check('stream lengths match', lengths.length === 6 && badLen.length === 0);

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall pdf checks passed');
