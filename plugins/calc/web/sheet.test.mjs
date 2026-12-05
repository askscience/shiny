// Run: node plugins/calc/web/sheet.test.mjs
import assert from 'node:assert/strict';
import {
  separators, canonicalNumber, toStored, toEditable, cellText, localizePlain,
  formatNumber, shiftFormula, toTsv, parseTsv, parseDelimited, csvDelimiter,
  parseRef, parseRange, rangeText, quoteSheet, buildAxis, indexAt, serialToDate, dateToSerial,
  parseDateInput, formatWithNum, formattedText, plainText, matchCondition, hiddenRows, renameSheetRefs,
} from './sheet.js';

const it = separators('it');
const en = separators('en');
assert.deepEqual(it, { decimal: ',', group: '.' });
assert.equal(en.decimal, '.');

// Typing numbers in Italian.
const storedIt = [
  ['2,50', '2.50'], ['1.20', '1.20'], ['1.000', '1000'], ['1.000,50', '1000.50'],
  ['-3,5', '-3.5'], ['10%', '10%'], ['12,5%', '12.5%'], ['€ 5', '€ 5'], ['5,00 €', '5.00 €'],
  ['Pane', 'Pane'], ['15/03/2026', '15/03/2026'], ['333 1234567', '333 1234567'],
  ['1.2.3', '1.2.3'], ['02115', '02115'], ['  7 ', '7'], ['1 000', '1000'],
];
for (const [typed, stored] of storedIt) assert.equal(toStored(typed, it), stored, `it: ${typed}`);
// …and in English.
for (const [typed, stored] of [['1,000', '1000'], ['2.50', '2.50'], ['2,50', '2.50'], ['1,000.5', '1000.5']]) {
  assert.equal(toStored(typed, en), stored, `en: ${typed}`);
}
assert.equal(canonicalNumber('1.2.3', it), null);

// Formulas: the user's separators in, canonical stored, and back.
const formulas = [
  ['=ROUND(B5;1)', '=ROUND(B5,1)', '=ROUND(B5;1)'],
  ['=B2*1,22', '=B2*1.22', '=B2*1,22'],
  ['=SOMMA.SE(A1:A4;">2")', '=SOMMA.SE(A1:A4,">2")', '=SOMMA.SE(A1:A4;">2")'],
  ['=SE(A1>1;"a;b, c";0,5)', '=SE(A1>1,"a;b, c",0.5)', '=SE(A1>1;"a;b, c";0,5)'],
  ['=E1+1', '=E1+1', '=E1+1'],
];
for (const [typed, stored, shown] of formulas) {
  assert.equal(toStored(typed, it), stored, `formula in: ${typed}`);
  assert.equal(toEditable(stored, it), shown, `formula back: ${stored}`);
}
assert.equal(toStored('=ROUND(B5;1)', en), '=ROUND(B5,1)');
assert.equal(toEditable('=ROUND(B5,1.5)', en), '=ROUND(B5,1.5)');
assert.equal(toEditable('2.50', it), '2,50');
assert.equal(toEditable('€ 5.00', it), '€ 5,00');
assert.equal(toEditable('Pane', it), 'Pane');

// What a cell shows.
assert.equal(cellText('2.50', { t: 'n', v: 2.5 }, 'it', it), '2,50');
assert.equal(cellText('1000000', { t: 'n', v: 1e6 }, 'it', it), '1.000.000');
assert.equal(cellText('10%', { t: 'n', v: 0.1 }, 'it', it), '10%');
assert.equal(cellText('=0.1+0.2', { t: 'n', v: 0.3 }, 'it', it), '0,3');
assert.equal(cellText('=B5', { t: 'n', v: 6.8 }, 'en', en), '6.8');
assert.equal(cellText('=1/0', { t: 'e', v: '#DIV/0!' }, 'it', it), '#DIV/0!');
assert.equal(cellText('=A1>1', { t: 'b', v: true }, 'it', it, ['VERO', 'FALSO']), 'VERO');
assert.equal(cellText('=A1', undefined, 'it', it), '');
assert.equal(cellText('Pane', { t: 's', v: 'Pane' }, 'it', it), 'Pane');
assert.equal(localizePlain('02115', 'it', it), '02115');
assert.equal(localizePlain('2,50', 'it', it), '2,50'); // an older value
assert.equal(formatNumber(1 / 3, 'it'), '0,3333333333');
assert.equal(formatNumber(1.2e20, 'en'), '1.2E20');

// Pasting a formula elsewhere moves its relative refs.
assert.equal(shiftFormula('=SUM(B2:B4)*$C$1', 1, 1), '=SUM(C3:C5)*$C$1');
assert.equal(shiftFormula('=A$1+$A2', 2, 3), '=D$1+$A4');
assert.equal(shiftFormula('=A1&"A1"', 1, 0), '=A2&"A1"');
assert.equal(shiftFormula('=A1', -1, 0), '=#REF!');
assert.equal(shiftFormula('=LOG10(A1)', 1, 0), '=LOG10(A2)');
assert.equal(shiftFormula('plain A1', 1, 0), 'plain A1');

// Clipboard text.
assert.equal(toTsv([['a', 'b c'], ['1', 'x\ty']]), 'a\tb c\n1\t"x\ty"');
assert.deepEqual(parseTsv('a\tb\r\n1\t2\n'), [['a', 'b'], ['1', '2']]);
assert.deepEqual(parseTsv('"x\ty"\tz'), [['x\ty', 'z']]);
assert.deepEqual(parseDelimited('a;"b;c";1,5\n', ';'), [['a', 'b;c', '1,5']]);
assert.equal(csvDelimiter('Nome;Importo;"a,b"\nPane;2,50'), ';');
assert.equal(csvDelimiter('name,amount\nbread,2.5'), ',');

// Refs reach three letters and 10,000 rows; ranges are ordered.
assert.deepEqual(parseRef('GR10000'), { row: 10000, col: 199 });
assert.equal(parseRef('A0'), null);
assert.deepEqual(parseRange('C5:a1'), { r1: 1, r2: 5, c1: 0, c2: 2 });
assert.deepEqual(parseRange("'My tab'!B2"), { r1: 2, r2: 2, c1: 1, c2: 1 });
assert.deepEqual(parseRange('B:C', 100), { r1: 1, r2: 100, c1: 1, c2: 2 });
assert.equal(rangeText({ r1: 1, r2: 4, c1: 0, c2: 1 }), 'A1:B4');
assert.equal(quoteSheet('Data'), 'Data');
assert.equal(quoteSheet('My tab'), "'My tab'");
assert.equal(quoteSheet('A1'), "'A1'");

// Formulas across sheets move only their cell refs.
assert.equal(shiftFormula('=Data!A1+B2', 1, 0), '=Data!A2+B3');
assert.equal(shiftFormula("='Q1 data'!A1*2", 0, 1), "='Q1 data'!B1*2");
assert.equal(toEditable("='Year 2.5'!A1+1.5", it), "='Year 2.5'!A1+1,5");

// Renamed and deleted sheets.
assert.equal(renameSheetRefs('=Data!A1+data!B2:B3+"Data!A1"', 'Data', 'My tab'), "='My tab'!A1+'My tab'!B2:B3+\"Data!A1\"");
assert.equal(renameSheetRefs("='My tab'!A1*2", 'My tab', 'Costs'), '=Costs!A1*2');
assert.equal(renameSheetRefs('=SUM(Data!A:A)+OtherData!A1', 'Data', null), '=SUM(#REF!)+OtherData!A1');

// The virtual grid's axes: positions and the item under an offset.
const axis = buildAxis(4, (i) => (i === 2 ? 0 : 10));
assert.deepEqual([...axis], [0, 10, 20, 20, 30]);
assert.equal(indexAt(axis, 0), 0);
assert.equal(indexAt(axis, 15), 1);
assert.equal(indexAt(axis, 20), 3); // the hidden item is skipped
assert.equal(indexAt(axis, 99), 3);

// Dates are serials counted from 1899-12-30.
assert.equal(dateToSerial(2026, 3, 15), 46096);
assert.equal(serialToDate(46096).toISOString().slice(0, 10), '2026-03-15');
assert.equal(parseDateInput('15/03/2026', 'it'), 46096);
assert.equal(parseDateInput('03/15/2026', 'en-US'), 46096);
assert.equal(parseDateInput('2026-03-15 12:00'), 46096.5);
assert.equal(parseDateInput('12:00'), 0.5);
assert.equal(parseDateInput('31/02/2026', 'it'), null);
assert.equal(parseDateInput('hello'), null);

// Number formats.
assert.equal(formatWithNum(1234.5, { kind: 'number', decimals: 2, thousands: true }, 'it'), '1.234,50');
assert.equal(formatWithNum(0.256, { kind: 'percent', decimals: 1 }, 'en'), '25.6%');
assert.equal(formatWithNum(-5, { kind: 'currency', decimals: 2, symbol: '€' }, 'it'), '-5,00 €');
assert.equal(formatWithNum(5, { kind: 'currency', decimals: 0, symbol: '$' }, 'en'), '$5');
assert.equal(formatWithNum(46096, { kind: 'date' }, 'it'), '15/03/2026');
assert.equal(formatWithNum(5, { kind: 'text' }, 'en'), null);
assert.equal(formattedText('46096', { t: 'n', v: 46096 }, { kind: 'date' }, 'en-GB', en), '15/03/2026');
assert.equal(formattedText("'00123", { t: 's', v: '00123' }, null, 'en', en), '00123');
assert.equal(formattedText('007', { t: 'n', v: 7 }, { kind: 'text' }, 'en', en), '007');

// Filters compare the engine's plain text and conditions.
assert.equal(plainText({ t: 'n', v: 0.1 + 0.2 }), '0.3');
assert.equal(plainText({ t: 'b', v: true }), 'TRUE');
assert.ok(matchCondition('>100', { t: 'n', v: 150 }));
assert.ok(!matchCondition('>100', { t: 'n', v: 50 }));
assert.ok(matchCondition('ap*', { t: 's', v: 'Apple' }));
assert.ok(matchCondition('<>x', { t: 's', v: 'y' }));
assert.ok(matchCondition('=', { t: 'z' }));
const vals = { A2: { t: 's', v: 'pear' }, A3: { t: 's', v: 'fig' }, B2: { t: 'n', v: 5 }, B3: { t: 'n', v: 500 } };
const hide = hiddenRows({ range: 'A1:B3', columns: { A: { values: ['pear', 'fig'] }, B: { condition: '<100' } } }, (r) => vals[r]);
assert.deepEqual([...hide], [3]);
assert.equal(hiddenRows(null, () => null).size, 0);

console.log('calc sheet: all checks passed');
