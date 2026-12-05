/**
 * The Reader window's pure logic (model.js): settings merge and clamping,
 * page geometry, locations, text-node offsets, book progress, tap zones.
 *
 * Run:  node plugins/reader/web/model.test.mjs
 */
import * as m from './model.js';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok  ${name}`);
  else { failures += 1; console.log(`FAIL  ${name}${detail ? ` (${detail})` : ''}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Settings
const s = m.mergeSettings(null, { theme: 'sepia', size: 500, line_height: 0.2, font: 'comic', justify: true });
check('valid theme kept', s.theme === 'sepia');
check('size clamped to 200', s.size === 200);
check('line height clamped to 1', s.line_height === 1);
check('unknown font ignored', s.font === 'book');
check('boolean applied', s.justify === true);
check('empty patch gives defaults', eq(m.mergeSettings({}, {}), { ...m.DEFAULT_SETTINGS }));
check('null size ignored', m.mergeSettings({ size: 120 }, { size: null }).size === 120);
const style = m.settingsStyle({ margins: 'wide', justify: true }, 1000);
check('wide margin padding', style['--reader-pad-x'] === '140px', style['--reader-pad-x']);
check('justify alignment', style['--reader-align'] === 'justify');
check('padFor mirrors settingsStyle', m.padFor({ margins: 'narrow' }, 100) === 16);

// Geometry
const wide = m.columns(1000, 600, 40);
check('wide page is a spread', wide.spread && wide.colWidth === 480 && wide.step === 1040);
check('narrow page is one column', !m.columns(500, 800, 40).spread);
check('page count', m.pageCount(3080, 1040, 40) === 3);
check('page count never below 1', m.pageCount(0, 0, 40) === 1);
check('page at position', m.pageAt(2080, 1040) === 2 && m.pageAt(2078, 1040) === 1);

// Locations
check('parse location', eq(m.parseLocation(' 3 : 42 '), { chapter: 3, offset: 42 }));
check('malformed location is null', m.parseLocation('x:1') === null);
check('format location', m.formatLocation(-1, 7.9) === '0:7');

// Offsets in text nodes
check('offset inside a node', eq(m.locateOffset([5, 5], 7), { index: 1, local: 2 }));
check('offset at a node boundary moves on', eq(m.locateOffset([5, 5], 5), { index: 1, local: 0 }));
check('offset at the very end', eq(m.locateOffset([5, 5], 10), { index: 1, local: 5 }));
check('offset past the end', eq(m.locateOffset([5, 5], 99), { index: 1, local: 5 }));
check('no nodes', m.locateOffset([], 3).index === -1);
check('segments across nodes', eq(m.segments([4, 4, 4], 2, 9), [
  { index: 0, from: 2, to: 4 }, { index: 1, from: 0, to: 4 }, { index: 2, from: 0, to: 1 },
]));

// Progress
check('book progress', m.bookProgress([100, 300], 1, 0.5) === 0.625);
check('progress round trip', eq(m.locateProgress([100, 300], 0.625), { chapter: 1, fraction: 0.5 }));
check('progress at the end', m.locateProgress([100, 300], 1).chapter === 1);
check('percent', m.percent(0.996) === 100 && m.percent('x') === 0);

// Misc
check('nth match', m.nthIndex('a b A b a', 'a', 2) === 8);
check('no match', m.nthIndex('abc', 'z') === -1);
check('tap zones', m.tapZone(10, 100) === 'prev' && m.tapZone(50, 100) === 'menu' && m.tapZone(90, 100) === 'next');
check('initials', m.initials('il nome della rosa') === 'IN' && m.initials('') === '?');
check('stable hue', m.hueFor('Dune') === m.hueFor('Dune') && m.hueFor('Dune') < 360);

// Discover
check('discover language from locale', m.discoverLang('it-IT') === 'it' && m.discoverLang('ja') === 'en' && m.discoverLang('') === 'en');
check('26 desktop languages', m.DISCOVER_LANGS.length === 26 && m.DISCOVER_LANGS.includes('uk'));
check('discover params, list', m.discoverParams({ list: 'poetry', lang: 'it' }) === 'source=gutenberg&list=poetry&lang=it');
check('discover params, search wins over list', m.discoverParams({ list: 'poetry', query: ' verga ', lang: '' }) === 'source=gutenberg&q=verga&lang=all');
check('discover params, catalog page', m.discoverParams({ source: 'catalog', catalog: 'c1', page: 2, url: 'http://h/x?a=1' }) === 'source=catalog&catalog=c1&lang=all&page=2&url=http%3A%2F%2Fh%2Fx%3Fa%3D1');
check('parse source', eq(m.parseSource('catalog:abc'), { source: 'catalog', catalog: 'abc' }) && m.parseSource('standard').source === 'standard' && m.parseSource('x').source === 'gutenberg');
check('job percent', m.jobPercent({ received: 50, total: 200 }) === 25 && m.jobPercent({ received: 5 }) === null && m.jobPercent({ state: 'done' }) === 100);
check('merge pages', eq(m.mergeItems([{ id: 'a' }], [{ id: 'a' }, { id: 'b' }, null]).map((i) => i.id), ['a', 'b']));
check('language names', m.languageName('it', 'en') === 'Italian' && m.languageName('it', 'it') === 'Italiano' && m.languageName('', 'en') === '' && m.languageName('it', 'it', { inSentence: true }) === 'italiano');

if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nall model checks passed');
