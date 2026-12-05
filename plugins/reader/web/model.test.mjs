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

// Read aloud: sentences
const pieces = (text, lang) => m.splitSentences(text, lang).map((r) => text.slice(r.start, r.end));
const it1 = 'Il Sig. Rossi arrivò alle 10. Disse: «Ciao!» Poi andò via... e tornò. Il dott. Bianchi e la sig.ra Neri, cfr. pag. 12. Fine.';
check('italian sentences and abbreviations', eq(pieces(it1, 'it'), [
  'Il Sig. Rossi arrivò alle 10.', 'Disse: «Ciao!»', 'Poi andò via... e tornò.', 'Il dott. Bianchi e la sig.ra Neri, cfr. pag. 12.', 'Fine.',
]), JSON.stringify(pieces(it1, 'it')));
const en1 = 'Mr. Smith met Dr. J. R. R. Tolkien in the U.S. last year. "Really?" she asked. Yes! See e.g. chapter 3. The end';
check('english sentences, initials and abbreviations', eq(pieces(en1, 'en'), [
  'Mr. Smith met Dr. J. R. R. Tolkien in the U.S. last year.', '"Really?" she asked.', 'Yes!', 'See e.g. chapter 3.', 'The end',
]), JSON.stringify(pieces(en1, 'en')));
check('italian dialogue dash starts a sentence', eq(pieces('Tacque. — Andiamo, disse lui.', 'it'), ['Tacque.', '— Andiamo, disse lui.']));
check('lowercase after a stop continues', pieces('Era la fine. ma non del tutto.', 'en').length === 1);
check('CJK full stops split', pieces('今日は晴れ。明日は雨。', 'ja').length === 2);
check('whitespace trimmed, ranges point into the text', eq(m.splitSentences('  One.  Two.  ', 'en'), [{ start: 2, end: 6 }, { start: 8, end: 12 }]));
check('empty text has no sentences', m.splitSentences('', 'en').length === 0 && m.splitSentences('   ', 'it').length === 0);
check('abbreviation per language', m.isAbbreviation('Sig', 'it') && m.isAbbreviation('dott.ssa', 'it') && m.isAbbreviation('Mrs', 'en') && !m.isAbbreviation('casa', 'it') && m.isAbbreviation('J', 'fr'));
check('tts language: book, then UI, then English', m.ttsLang('it-IT', 'en') === 'it' && m.ttsLang('', 'de-DE') === 'de' && m.ttsLang('', '') === 'en');

// Read aloud: units and chunks
const long = `${'parola '.repeat(12).trim()}, ${'altra '.repeat(40).trim()}.`;
const parts = m.splitLong(long, 120);
check('overlong sentence split under the cap', parts.length >= 2 && parts.every((p) => p.end - p.start <= 120), JSON.stringify(parts));
check('overlong split prefers the comma', long.slice(parts[0].start, parts[0].end).endsWith(','));
const blocks = [
  { start: 0, text: 'Hi. A much longer second sentence that goes on for a while to pass the minimum.[1] Third one here.', skip: [[79, 82]] },
  { start: 120, text: 'A new paragraph.' },
  { start: 140, text: 'A map of the old town', alt: true },
  { start: 140, text: '***' },
];
const units = m.speechUnits(blocks, 'en');
check('units per sentence with chapter offsets', units.length === 5 && units[0].start === 0 && units[0].end === 3 && units[3].start === 120, JSON.stringify(units));
check('footnote marker not spoken', units[1].text.endsWith('minimum.') && !units[1].text.includes('[1]'), units[1].text);
check('marker kept in the page range', units[1].end === 82, String(units[1].end));
check('image description is an empty-range unit', units[4].alt && units[4].start === units[4].end && units[4].text === 'A map of the old town');
check('symbols only are skipped', !units.some((u) => u.text === '***'));
const capped = m.speechUnits([{ start: 10, text: long }], 'it', { maxChars: 120 });
check('every unit within the cap', capped.length >= 2 && capped.every((u) => u.text.length <= 120 && u.start >= 10));
const chunks = m.chunkUnits(units);
check('short sentence joins the next', chunks[0].from === 0 && chunks[0].to === 2 && chunks[0].text.startsWith('Hi. A much'), JSON.stringify(chunks[0]));
check('chunks stay in their paragraph', chunks.every((c) => units.slice(c.from, c.to).every((u) => u.block === units[c.from].block)));
check('chunks cover every unit once', chunks.reduce((n, c) => n + c.to - c.from, 0) === units.length);
check('chunk length capped', m.chunkUnits(capped, { maxChars: 120 }).every((c) => c.text.length <= 120));
check('at most two sentences per chunk', m.chunkUnits([{ text: 'A.', block: 0 }, { text: 'B.', block: 0 }, { text: 'C.', block: 0 }], { minChars: 80 })[0].to === 2);

// Read aloud: positions
check('unit at an offset inside it', m.unitAt(units, 50) === 1);
check('unit at an offset between units', m.unitAt(units, 118) === 3);
check('unit at an offset past the end is the last', m.unitAt(units, 9999) === units.length - 1);
check('unit at with no units', m.unitAt([], 5) === -1);
check('chunk of a unit', m.chunkOf(chunks, 1) === 0 && m.chunkOf(chunks, 2) === 1 && m.chunkOf(chunks, 99) === -1);
check('unit location', m.unitLocation(4, units[3]) === '4:120' && m.unitLocation(0, null) === '0:0');
const v0 = m.voiceAt(chunks[0], units, 0);
const v1 = m.voiceAt(chunks[0], units, 0.9);
check('voice position follows the audio share', v0.unit === 0 && v0.offset === 0 && v1.unit === 1 && v1.offset > units[1].start && v1.offset <= units[1].end, JSON.stringify(v1));
check('playback rate from the chosen speed', m.playbackRate(1.5, 1) === 1.5 && m.playbackRate(1.2, 1.2) === 1 && m.playbackRate(9, 1) === 2.5);
check('parse speed', m.parseSpeed('1.2x') === 1.2 && m.parseSpeed('1,5') === 1.5 && m.parseSpeed('fast') === null && m.parseSpeed(7) === 2.5);
check('speed choices include the settings speed', m.speedChoices(1.15).includes(1.15) && m.speedChoices(1).length === m.TTS_SPEEDS.length);
check('format speed', m.formatSpeed(1) === '1.0×' && m.formatSpeed(1.25) === '1.25×');
check('meaningful image descriptions', m.meaningfulAlt('A map of the old town') && !m.meaningfulAlt('cover.jpg') && !m.meaningfulAlt('image 3') && !m.meaningfulAlt('') && !m.meaningfulAlt('Copertina'));

// arXiv
check('arxiv params: latest in a category', m.arxivParams({ category: 'cs.LG', sort: 'latest' }) === 'source=arxiv&category=cs.LG&sort=latest');
check('arxiv params: a search in titles', m.arxivParams({ query: ' diffusion ', field: 'ti', page: 2 }) === 'source=arxiv&q=diffusion&field=ti&page=2');
check('arxiv category keys', m.arxivCatKey('cs.AI') === 'cs_AI' && m.arxivCatKey('astro-ph') === 'astro_ph');
check('short authors', m.shortAuthors(['A', 'B', 'C', 'D']) === 'A, B et al.' && m.shortAuthors(['A', 'B', 'C']) === 'A, B, C' && m.shortAuthors([]) === '');
check('tex: greek, symbols, sup', m.texToText('\\alpha^{2} \\leq \\beta_i') === 'α² ≤ β_i', m.texToText('\\alpha^{2} \\leq \\beta_i'));
check('tex: frac and blackboard', m.texToText('\\frac{1}{n} \\in \\mathbb{R}', { html: true }) === '1/n ∈ ℝ');
check('tex html escapes', m.texToText('a<b', { html: true }) === 'a&lt;b');
const abs = m.abstractHtml('Bound $O(n^{2})$ for <script>x</script> & $$\\sum_i x_i$$ done $ open');
check('abstract html escapes text and renders math', abs.includes('<span class="reader-tex">O(n<sup>2</sup>)</span>') && abs.includes('&lt;script&gt;') && !abs.includes('<script') && abs.includes('∑<sub>i</sub>') && abs.endsWith('done $ open'), abs);
check('math speech short only', m.mathSpeech('512{\\times}512') === '512×512' && m.mathSpeech('x^{2}') === 'x²' && m.mathSpeech('\\sum_{i=1}^{n} \\frac{a_i}{b_i} + \\int_0^1 f(x) dx') === '');
const mathBlocks = [{ start: 0, text: 'We use NN steps.', skip: [[7, 8, 'N'], [8, 9]] }];
const mu = m.speechUnits(mathBlocks, 'en');
check('a formula is said once, its glyphs and annotation not', mu.length === 1 && mu[0].text === 'We use N steps.', JSON.stringify(mu));

if (failures) { console.log(`\n${failures} failure(s)`); process.exit(1); }
console.log('\nall model checks passed');
