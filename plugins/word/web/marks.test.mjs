/**
 * Word's markers, note numbering and Find matching (the string half of
 * marks.js; the DOM half is exercised in a browser).
 *
 * Run:  node plugins/word/web/marks.test.mjs
 */
import { parseMarks, stripMarks, token, noteLabel, numberNotes, findMatches } from './marks.js';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok  ${name}`);
  else { failures += 1; console.error(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}

const s = `Water${token('N', 4)} boils ${token('C', 2)}fast${token('c', 2)}.`;
const marks = parseMarks(s);
check('markers parse', marks.length === 3 && marks[0].kind === 'N' && marks[0].id === 4 && marks[2].kind === 'c', JSON.stringify(marks));
check('markers strip', stripMarks(s) === 'Water boils fast.', stripMarks(s));
check('stray marker characters strip', stripMarks('abc') === 'abc');

check('footnotes count in arabic', noteLabel('footnote', 12) === '12');
check('endnotes count in roman', noteLabel('endnote', 9) === 'ix' && noteLabel('endnote', 14) === 'xiv');
const labels = numberNotes([5, 2, 7, 5], [{ id: 2, kind: 'footnote' }, { id: 5, kind: 'footnote' }, { id: 7, kind: 'endnote' }]);
check('notes number in document order per kind', labels.get(5) === '1' && labels.get(2) === '2' && labels.get(7) === 'i', JSON.stringify([...labels]));

const hay = 'Cat, cat, concat and CAT.';
check('find ignores case by default', findMatches(hay, 'cat').length === 4);
check('match case', findMatches(hay, 'cat', { matchCase: true }).length === 2);
check('whole word', findMatches(hay, 'cat', { wholeWord: true }).length === 3);
check('match case and whole word', findMatches(hay, 'CAT', { matchCase: true, wholeWord: true }).length === 1);
check('whole word knows accented letters', findMatches('caffè caffèlatte', 'caffè', { wholeWord: true }).length === 1);
check('matches do not overlap', findMatches('aaaa', 'aa').length === 2);
check('empty needle finds nothing', findMatches('abc', '').length === 0);
const m = findMatches('Hello World', 'world')[0];
check('offsets point at the text', m && m.start === 6 && m.end === 11);

if (failures) { console.error(`${failures} failing`); process.exit(1); }
console.log('marks: all good');
