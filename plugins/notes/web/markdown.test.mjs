// Run: node plugins/notes/web/markdown.test.mjs
import assert from 'node:assert/strict';
import {
  renderMarkdown, renderInline, parseHashtags, cleanTag, toggleTaskLine, taskCounts,
  wrapSelection, toggleLinePrefix, continueList, indentLines, insertText, imageMarkdown,
  displayTitle, plainLine, safeLink, safeImage, snippetParts,
} from './markdown.js';

/* Hashtags: the same answers as src/text.rs parse_hashtags. */
assert.deepEqual(
  parseHashtags("# Heading\nBuy milk #shopping and #Idea-2.\nSee http://x.com/#frag and a&#39; `#notatag` ##double\n```\n#incode\n```\n(#paren) #1 #città"),
  ['shopping', 'idea-2', 'paren', 'città'],
);
assert.deepEqual(parseHashtags('## Title\n#\n# x'), []);
assert.equal(cleanTag('#Work'), 'work');
assert.equal(cleanTag('#12'), null);

/* Escaping: nothing from the source becomes markup. */
const evil = renderMarkdown('<script>alert(1)</script>\n<img src=x onerror=alert(1)>');
assert.ok(!evil.includes('<script'));
assert.ok(!evil.includes('<img'));
assert.ok(evil.includes('&lt;script&gt;'));
assert.ok(!renderInline('[x](javascript:alert(1))').includes('<a'));
assert.ok(!renderInline('![a](javascript:alert(1))').includes('<img'));
assert.ok(!renderInline('[a](https://x.com/" onclick="y)').includes('onclick="'));
assert.equal(safeLink('JAVASCRIPT:alert(1)'), '');
assert.equal(safeLink('www.example.com'), 'https://www.example.com');
assert.equal(safeImage('/api/notes/files/abc-123'), '/api/notes/files/abc-123');
assert.equal(safeImage('/api/notes/files/../x'), '');
assert.equal(safeImage('data:image/svg+xml;base64,AAA'), '');

/* Inline formatting. */
assert.equal(renderInline('**bold** and *it* and _it2_ ~~gone~~ `a*b*` ==hi=='),
  '<strong>bold</strong> and <em>it</em> and <em>it2</em> <del>gone</del> <code>a*b*</code> <mark>hi</mark>');
assert.equal(renderInline('snake_case_word stays'), 'snake_case_word stays');
assert.ok(renderInline('see https://a.com/x_y_z.').includes('<a href="https://a.com/x_y_z"'));
assert.ok(renderInline('[site](https://a.com/a_b) **x**').includes('href="https://a.com/a_b"'));
assert.ok(renderInline('![shot](/api/notes/files/abc)').startsWith('<img src="/api/notes/files/abc" alt="shot"'));
assert.ok(renderInline('tag #idea here').includes('<button type="button" class="notes-tag" data-tag="idea">#idea</button>'));
assert.ok(!renderInline("it's").includes('notes-tag'));
assert.ok(!renderInline('`#code`').includes('notes-tag'));

/* Blocks. */
const html = renderMarkdown([
  '# Title',
  'Line one',
  'line two',
  '',
  '- [ ] milk',
  '- [x] eggs',
  '  - nested',
  '1. first',
  '2. second',
  '',
  '> quoted',
  '> - [ ] in quote',
  '',
  '```js',
  'let a = "<b>";',
  '```',
  '---',
  '| a | b |',
  '|---|--:|',
  '| 1 | 2 |',
].join('\n'));
assert.ok(html.startsWith('<h1>Title</h1><p>Line one<br>line two</p>'));
assert.ok(html.includes('<input type="checkbox" data-line="4">'));
assert.ok(html.includes('<input type="checkbox" data-line="5" checked>'));
assert.ok(html.includes('<ul><li>nested</li></ul>'));
assert.ok(html.includes('<ol><li>first</li><li>second</li></ol>'));
assert.ok(html.includes('<blockquote><p>quoted</p>'));
assert.ok(html.includes('data-line="11"'), 'a checkbox in a quote keeps its source line');
assert.ok(html.includes('<pre data-lang="js"><code>let a = &quot;&lt;b&gt;&quot;;</code></pre>'));
assert.ok(html.includes('<hr>'));
assert.ok(html.includes('<th>a</th><th style="text-align:right">b</th>'));
assert.ok(html.includes('<td>1</td>'));
assert.ok(renderMarkdown('3. three\n4. four').includes('<ol start="3">'));
assert.equal(renderMarkdown(''), '');

/* Checklists. */
const list = 'x\n- [ ] milk\n  * [x] eggs\n- [] no';
assert.deepEqual(taskCounts(list), { done: 1, total: 2 });
assert.equal(toggleTaskLine(list, 1), 'x\n- [x] milk\n  * [x] eggs\n- [] no');
assert.equal(toggleTaskLine(list, 2, false), 'x\n- [ ] milk\n  * [ ] eggs\n- [] no');
assert.equal(toggleTaskLine(list, 0), list);
assert.equal(toggleTaskLine(list, 99), list);

/* Editing helpers. */
assert.deepEqual(wrapSelection({ value: 'say hi now', start: 4, end: 6 }, '**'), { value: 'say **hi** now', start: 6, end: 8 });
assert.deepEqual(wrapSelection({ value: 'say **hi** now', start: 6, end: 8 }, '**'), { value: 'say hi now', start: 4, end: 6 });
assert.deepEqual(wrapSelection({ value: 'ab', start: 1, end: 1 }, '*', '*', 'text'), { value: 'a*text*b', start: 2, end: 6 });

assert.equal(toggleLinePrefix({ value: 'one\ntwo', start: 0, end: 7 }, 'bullet').value, '- one\n- two');
assert.equal(toggleLinePrefix({ value: '- one\n- two', start: 0, end: 11 }, 'bullet').value, 'one\ntwo');
assert.equal(toggleLinePrefix({ value: 'a\nb', start: 0, end: 3 }, 'number').value, '1. a\n2. b');
assert.equal(toggleLinePrefix({ value: '- a', start: 3, end: 3 }, 'task').value, '- [ ] a');
assert.equal(toggleLinePrefix({ value: '## a', start: 2, end: 2 }, 'h1').value, '# a');
assert.equal(toggleLinePrefix({ value: '# a', start: 2, end: 2 }, 'h1').value, 'a');
assert.deepEqual(toggleLinePrefix({ value: 'abc', start: 3, end: 3 }, 'quote'), { value: '> abc', start: 5, end: 5 });

assert.deepEqual(continueList({ value: '- [x] milk', start: 10, end: 10 }), { value: '- [x] milk\n- [ ] ', start: 17, end: 17 });
assert.deepEqual(continueList({ value: '  3. c', start: 6, end: 6 }), { value: '  3. c\n  4. ', start: 12, end: 12 });
assert.deepEqual(continueList({ value: 'a\n- ', start: 4, end: 4 }), { value: 'a\n', start: 2, end: 2 });
assert.equal(continueList({ value: 'plain', start: 5, end: 5 }), null);

assert.deepEqual(indentLines({ value: '- a', start: 3, end: 3 }), { value: '  - a', start: 5, end: 5 });
assert.deepEqual(indentLines({ value: '  - a', start: 5, end: 5 }, true), { value: '- a', start: 3, end: 3 });
assert.equal(indentLines({ value: 'text', start: 0, end: 0 }), null);
assert.deepEqual(insertText({ value: 'ab', start: 1, end: 1 }, 'X'), { value: 'aXb', start: 2, end: 2 });
assert.equal(imageMarkdown('Screen [1].png', '/api/notes/files/x'), '![Screen  1](/api/notes/files/x)');

/* Titles and snippets. */
assert.equal(displayTitle('', '\n## Groceries\n- milk'), 'Groceries');
assert.equal(displayTitle(' Mine ', 'x'), 'Mine');
assert.equal(plainLine('- [ ] **buy** [milk](http://x)'), 'buy milk');
assert.deepEqual(snippetParts('a \u0002hit\u0003 b'), [
  { text: 'a ', hit: false }, { text: 'hit', hit: true }, { text: ' b', hit: false },
]);

console.log('notes markdown: ok');
