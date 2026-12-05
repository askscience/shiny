/**
 * Slide objects (elements.js): normalisation mirrors the server's
 * `model::canonical_element`, picture layouts and side boxes match
 * `model::side_box` / `placement_box`, resize and snap geometry, table
 * colours.
 *
 * Run:  node plugins/impress/web/elements.test.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'elements.js'), 'utf8')
  .replace(/^import\s+[\s\S]*?;[ \t]*\n?/gm, '')
  .replace(/^export\s+/gm, '');
const names = ['normalizeElement', 'makeElement', 'sideBox', 'placementBox', 'placementOf', 'containBox',
  'mix', 'resolveColor', 'tableColors', 'bounds', 'resizeGeometry', 'snap', 'mediaUrl', 'isLine'];
const ctx = { SPEC: { fonts: { text: 'Inter', fallback: 'Inter' } }, crypto: globalThis.crypto, Math, JSON };
vm.runInNewContext(`${source}\n${names.map((n) => `this.${n} = ${n};`).join('\n')}`, ctx);
const E = ctx;

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok  ${name}`);
  else { failures++; console.log(`FAIL  ${name}${detail ? `: ${detail}` : ''}`); }
}
const near = (a, b) => Math.abs(a - b) < 1e-9;

// normalisation
check('unknown kind is dropped', E.normalizeElement({ kind: 'video' }) === null);
const t = E.normalizeElement({ kind: 'text', id: 'ab_1', text: 'Hi', size: 999, align: 'justify', color: '#AbCdEf' });
check('text keeps its id', t.id === 'ab_1');
check('text size is clamped', t.size === 160);
check('unknown alignment falls back', t.align === 'left');
check('hex colours are kept', /^#abcdef$/i.test(t.color), t.color);
const bad = E.normalizeElement({ kind: 'text', id: 'no spaces allowed' });
check('a bad id is replaced', bad.id !== 'no spaces allowed' && /^[A-Za-z0-9_-]+$/.test(bad.id));
const img = E.normalizeElement({ kind: 'image', src: 'https://evil.example/x.png' });
check('only media: pictures are kept', img.src === '');
check('media src survives', E.normalizeElement({ kind: 'image', src: 'media:1234-abcd' }).src === 'media:1234-abcd');
const tb = E.normalizeElement({ kind: 'table', rows: [['a', 'b', 'c'], ['d']] });
check('ragged table rows are padded', tb.rows[1].length === 3 && tb.rows[1][2] === '');
check('header row defaults on', tb.header === true);
check('header row can be off', E.normalizeElement({ kind: 'table', rows: [['a']], header: false }).header === false);
const big = E.normalizeElement({ kind: 'table', rows: Array.from({ length: 50 }, () => Array(20).fill('x')) });
check('table size is capped at 30 x 12', big.rows.length === 30 && big.rows[0].length === 12);
const line = E.normalizeElement({ kind: 'shape', shape: 'arrow', x: 10, y: 10, w: -80, h: 0 });
check('a line may point backwards', line.w === -80 && E.isLine(line));
check('a line has a stroke and no fill', line.stroke === 'accent' && line.fill === 'none');
check('a rect is filled', E.makeElement('rect').fill === 'accent');
check('an empty shape label is not stored', !('text' in E.makeElement('ellipse')));
check('a degenerate line gets a length', E.normalizeElement({ kind: 'shape', shape: 'line', w: 0, h: 0 }).w === 120);

// picture layouts (numbers shared with model.rs tests)
let b = E.sideBox('left', 52, 536);
check('left picture: text in the right half', near(b.x, 348) && near(b.x + b.w, 612), JSON.stringify(b));
b = E.sideBox('right', 52, 536);
check('right picture: text in the left half', near(b.x, 28) && near(b.x + b.w, 292));
check('no side leaves the box alone', JSON.stringify(E.sideBox('none', 52, 536)) === '{"x":52,"w":536}');
check('a rule keeps its width', E.sideBox('left', 52, 46, true).w === 46);
check('full picture is behind the text', E.placementBox('full').behind === true && E.placementBox('full').w === 640);
check('left picture sets the side', E.placementBox('left').side === 'left');
check('unknown placement', E.placementBox('diagonal') === null);
check('placementOf finds a preset', E.placementOf({ x: 320, y: 0, w: 320, h: 360 }) === 'right');
check('placementOf of a free box', E.placementOf({ x: 10, y: 10, w: 50, h: 50 }) === '');
const c = E.containBox(0, 0, 400, 200, 100, 100);
check('contain centres a square in a wide box', c.x === 100 && c.w === 200 && c.h === 200);

// geometry
const start = { x: 100, y: 100, w: 200, h: 100 };
let g = E.resizeGeometry(start, 'se', 20, 10);
check('se handle grows', g.w === 220 && g.h === 110 && g.x === 100);
g = E.resizeGeometry(start, 'nw', 20, 10);
check('nw handle moves the origin', g.x === 120 && g.y === 110 && g.w === 180 && g.h === 90);
g = E.resizeGeometry(start, 'w', 500, 0);
check('never smaller than 8 px', g.w === 8 && g.x === 292);
g = E.resizeGeometry(start, 'e', 100, 0, { ratio: true });
check('ratio keeps the aspect', g.w === 300 && g.h === 150);
g = E.resizeGeometry({ x: 0, y: 0, w: 100, h: 0 }, 'p1', 10, 20);
check('dragging a line end', g.x === 10 && g.y === 20 && g.w === 90 && g.h === -20);
const lb = E.bounds({ kind: 'shape', shape: 'line', x: 100, y: 50, w: -40, h: 30 });
check('line bounds are positive', lb.x === 60 && lb.w === 40 && lb.h === 30);
check('snap to the left edge', E.snap(3, 100) === 0);
check('snap to the centre', E.snap(268, 100) === 270);
check('snap to the right edge', E.snap(538, 100) === 540);
check('no snap far away', E.snap(200, 100) === 200);

// colours
check('mix halfway', E.mix('#ffffff', '#000000', 0.5) === '#808080');
const pal = { accent: '#ff0000', ink: '#111111', body: '#555555', light: '#ffffff', onDark: '#eeeeee', darkA: '#000000', darkB: '#222222' };
const tc = E.tableColors(pal, false);
check('table header uses the accent', tc.headFill === '#ff0000' && tc.headText === '#ffffff');
check('table banding is a light accent tint', tc.band === E.mix('#ff0000', '#ffffff', 0.07));
check('dark table text', E.tableColors(pal, true).text === '#eeeeee');
check('none resolves to null', E.resolveColor('none', pal, false) === null);
check('media url', E.mediaUrl('media:abc') === '/api/presentation-media/abc');

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall elements checks passed');
