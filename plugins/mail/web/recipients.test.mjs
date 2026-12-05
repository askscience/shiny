// Run: node plugins/mail/web/recipients.test.mjs
import assert from 'node:assert/strict';
import {
  fold, currentToken, splitList, formatAddress, replaceToken, addressesIn, matches, createAddressBook, mergeSuggestions,
} from './recipients.js';

assert.equal(fold('Ãndrea Bérgamo'), 'andrea bergamo');

// The token under the caret.
assert.deepEqual(currentToken('anna@x.it, mar'), { start: 10, end: 14, text: 'mar' });
assert.deepEqual(currentToken('anna@x.it, mar, luca', 13), { start: 10, end: 14, text: 'mar' });
assert.equal(currentToken('').text, '');
assert.equal(currentToken('a; b', 4).text, 'b');

// Addresses as `Name <email>`.
assert.equal(formatAddress({ name: 'Marco Rossi', email: 'marco@example.com' }), 'Marco Rossi <marco@example.com>');
assert.equal(formatAddress({ name: '', email: 'x@y.z' }), 'x@y.z');
assert.equal(formatAddress({ name: 'x@y.z', email: 'x@y.z' }), 'x@y.z');
assert.equal(formatAddress({ name: 'Rossi, Marco', email: 'm@e.it' }), 'Rossi Marco <m@e.it>', 'no separator survives in the name');
assert.deepEqual(splitList('"Rossi, Marco" <m@e.it>; b@c.d,'), ['"Rossi, Marco" <m@e.it>', 'b@c.d']);

// A pick replaces only the token being typed.
assert.deepEqual(replaceToken('mar', 3, 'Marco <m@e.it>'), { value: 'Marco <m@e.it>, ', caret: 16 });
const mid = replaceToken('anna@x.it, mar, luca@y.it', 13, 'Marco <m@e.it>');
assert.equal(mid.value, 'anna@x.it, Marco <m@e.it>, luca@y.it');
assert.equal(mid.value.slice(0, mid.caret), 'anna@x.it, Marco <m@e.it>, ');
assert.deepEqual(addressesIn('Anna <ANNA@x.it>, bob@y.it, mar'), ['anna@x.it', 'bob@y.it']);

assert.ok(matches('ros mar', 'Marco Rossi', 'm@e.it'));
assert.ok(matches('example', 'Marco', 'marco@example.com'));
assert.ok(!matches('luca', 'Marco', 'marco@example.com'));

// Seen addresses: deduplicated, most frequent first, names kept.
const book = createAddressBook();
book.addAny([{ name: 'Marco Rossi', email: 'marco@example.com' }]);
book.addAny('marco@example.com, "Bianchi, Anna" <anna@example.com>');
book.addAny(['Anna Bianchi <ANNA@example.com>', 'not an address']);
book.addAny('marco@example.com');
assert.equal(book.size, 2);
const found = book.search('example');
assert.deepEqual(found.map((e) => e.email), ['marco@example.com', 'anna@example.com']);
assert.equal(found[1].name, 'Bianchi, Anna');
assert.deepEqual(book.search('bianchi').map((e) => e.email), ['anna@example.com']);

// Contacts first, one row per address, nothing already in the field.
const merged = mergeSuggestions(
  [{ name: 'Marco Rossi', email: 'marco@example.com', label: 'work', photo_url: '/p', favorite: true },
    { name: 'Luca', email: 'luca@example.com' }],
  [{ name: 'Marco', email: 'MARCO@example.com' }, { name: 'Anna', email: 'anna@example.com' }],
  { exclude: ['luca@example.com'] },
);
assert.deepEqual(merged.map((m) => [m.email, m.source]), [['marco@example.com', 'contacts'], ['anna@example.com', 'mail']]);
assert.equal(merged[0].photo, '/p');
assert.equal(mergeSuggestions([], [], {}).length, 0);
assert.equal(mergeSuggestions(null, undefined).length, 0);
console.log('mail recipients: ok');
