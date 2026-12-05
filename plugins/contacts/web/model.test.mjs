/**
 * Contacts window helpers: folding/matching (same rules as the server),
 * filters, sections, birthdays and the crop geometry.
 * Run: node plugins/contacts/web/model.test.mjs
 */
import assert from 'node:assert/strict';
import {
  fold, tokens, matches, filterContacts, groupCounts, sections, initials,
  birthdayParts, birthdayValue, birthdayInput, formatBirthday, cropRect,
} from './model.js';

let passed = 0;
function check(name, fn) {
  try { fn(); passed += 1; } catch (e) { console.error(`FAIL ${name}`); throw e; }
}

check('fold', () => {
  assert.equal(fold('Émile Zoë'), 'emile zoe');
  assert.equal(fold('Łukasz Straße'), 'lukasz strasse');
  assert.equal(fold('NIÑO Ærø'), 'nino aero');
});

check('matches', () => {
  const hay = fold('Mário Rossi mario@example.com');
  assert.ok(matches(hay, tokens('mario ROSSI')));
  assert.ok(matches(hay, tokens('rossí')));
  assert.ok(!matches(hay, tokens('mario bianchi')));
});

const list = [
  { contact_id: '1', display_name: 'Anna Bianchi', letter: 'B', favorite: true, groups: ['Work'], search: fold('anna bianchi work') },
  { contact_id: '2', display_name: 'Mário Rossi', letter: 'R', favorite: false, groups: ['Família', 'work'], search: fold('mário rossi família') },
  { contact_id: '3', display_name: '42 Pizza', letter: '#', favorite: false, groups: [], search: '42 pizza' },
  { contact_id: '4', display_name: 'Zoe Zeta', letter: 'Z', favorite: false, groups: [], search: 'zoe zeta' },
];

check('filters', () => {
  assert.deepEqual(filterContacts(list, 'mario').map((c) => c.contact_id), ['2']);
  assert.deepEqual(filterContacts(list, '', 'favorites').map((c) => c.contact_id), ['1']);
  assert.deepEqual(filterContacts(list, '', 'group:WORK').map((c) => c.contact_id), ['1', '2']);
  assert.deepEqual(filterContacts(list, 'familia', 'group:familia').map((c) => c.contact_id), ['2']);
});

check('groups', () => {
  assert.deepEqual(groupCounts(list), [{ name: 'Família', count: 1 }, { name: 'Work', count: 2 }]);
});

check('sections', () => {
  const s = sections([list[2], list[0], list[1], list[3]], { withFavorites: true });
  assert.deepEqual(s.map((x) => x.letter), ['★', 'B', 'R', 'Z', '#']);
  assert.equal(sections(list).length, 4);
});

check('initials', () => {
  assert.equal(initials('mario de rossi'), 'MR');
  assert.equal(initials('Émile'), 'É');
  assert.equal(initials(''), '?');
});

check('birthdays', () => {
  assert.deepEqual(birthdayParts('--03-07'), { year: null, month: 3, day: 7 });
  assert.deepEqual(birthdayParts('1985-03-07'), { year: 1985, month: 3, day: 7 });
  assert.equal(birthdayParts('x'), null);
  assert.equal(birthdayValue('1985-03-07', false), '1985-03-07');
  assert.equal(birthdayValue('1985-03-07', true), '--03-07');
  assert.equal(birthdayValue('', false), '');
  assert.equal(birthdayInput('--02-29'), '2000-02-29');
  assert.match(formatBirthday('1985-03-07', 'en-GB'), /7 March 1985/);
  assert.match(formatBirthday('--03-07', 'en-GB'), /^7 March$/);
});

check('crop', () => {
  // A landscape 400×200 image in a 100 px square: the short side fills it.
  let r = cropRect(400, 200, 100, 1, 0, 0);
  assert.equal(r.side, 200);
  assert.equal(r.sx, 100);
  assert.equal(r.sy, 0);
  // Panning right shows the left part, clamped at the edge.
  r = cropRect(400, 200, 100, 1, 1000, 0);
  assert.equal(r.sx, 0);
  assert.equal(r.panX, 50);
  // Zoom 2 halves the side.
  r = cropRect(400, 200, 100, 2, 0, 0);
  assert.equal(r.side, 100);
  assert.equal(r.sy, 50);
});

console.log(`contacts model: ${passed} checks passed`);
