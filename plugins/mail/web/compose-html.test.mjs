/**
 * The Mail compose's HTML helpers (compose-html.js): the sanitizer keeps only
 * the compose vocabulary and safe links, the plain-text twin quotes and lists
 * correctly, reply-all addresses are deduplicated without the user's own.
 *
 * Run:  node plugins/mail/web/compose-html.test.mjs
 */
import {
  escapeHtml, safeHref, textToHtml, sanitizeInto, toPlainText, signatureHtml,
  quoteHtml, initialBody, parseAddresses, bareAddress, dedupeAddresses, draftSnapshot,
} from './compose-html.js';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  ok  ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? `: ${detail}` : ''}`);
  }
}

/* A tiny DOM: enough for sanitizeInto and toPlainText. */
function text(value) { return { nodeType: 3, nodeValue: value, childNodes: [] }; }
function el(tag, attrs = {}, ...children) {
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    childNodes: children.map((c) => (typeof c === 'string' ? text(c) : c)),
    getAttribute(name) { return this.attrs[name] ?? null; },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    appendChild(node) { this.childNodes.push(node); return node; },
  };
}
const doc = { createElement: (tag) => el(tag), createTextNode: (v) => text(v) };
function serialize(node) {
  if (node.nodeType === 3) return escapeHtml(node.nodeValue);
  const attrs = Object.entries(node.attrs).map(([k, v]) => ` ${k}="${escapeHtml(v)}"`).join('');
  const inner = node.childNodes.map(serialize).join('');
  const tag = node.tagName.toLowerCase();
  return tag === 'br' ? '<br>' : `<${tag}${attrs}>${inner}</${tag}>`;
}
function clean(root) { return sanitizeInto(root, el('div'), doc).childNodes.map(serialize).join(''); }

check('escapeHtml escapes markup', escapeHtml('<a href="x">&') === '&lt;a href=&quot;x&quot;&gt;&amp;');
check('safeHref keeps web and mailto links', safeHref('https://a.b/c') === 'https://a.b/c' && safeHref('mailto:x@y.z') === 'mailto:x@y.z');
check('safeHref refuses script links', safeHref('javascript:alert(1)') === null && safeHref('data:text/html,x') === null);
check('safeHref completes a bare domain', safeHref('example.com/path') === 'https://example.com/path');
check('textToHtml makes paragraphs and line breaks', textToHtml('a\nb\n\nc<') === '<p>a<br>b</p><p>c&lt;</p>');
check('textToHtml of nothing is empty', textToHtml('  \n') === '');

{
  const root = el('div', {},
    el('script', {}, 'alert(1)'),
    el('b', { onclick: 'x()' }, 'bold'),
    el('a', { href: 'javascript:alert(1)' }, 'bad'),
    el('a', { href: 'https://ok.example', style: 'color:red' }, 'good'),
    el('font', { color: 'red' }, 'kept text'),
    el('img', { src: 'https://tracker' }),
    el('blockquote', {}, 'q'),
  );
  const out = clean(root);
  check('sanitizer drops scripts and images', !out.includes('alert') && !out.includes('img') && !out.includes('tracker'), out);
  check('sanitizer renames b to strong and drops handlers', out.includes('<strong>bold</strong>') && !out.includes('onclick'), out);
  check('sanitizer drops unsafe hrefs but keeps the text', out.includes('<a>bad</a>'), out);
  check('sanitizer keeps safe links without styles', out.includes('<a href="https://ok.example">good</a>') && !out.includes('style'), out);
  check('sanitizer unwraps unknown tags', out.includes('kept text') && !out.includes('font'), out);
  check('sanitizer marks quotes as cite', out.includes('<blockquote type="cite">q</blockquote>'), out);
}

{
  const root = el('div', {},
    el('p', {}, 'Hello ', el('strong', {}, 'Ann'), ','),
    el('ul', {}, el('li', {}, 'one'), el('li', {}, 'two')),
    el('ol', {}, el('li', {}, 'first'), el('li', {}, 'second')),
    el('p', {}, 'See ', el('a', { href: 'https://x.example' }, 'the site')),
    el('p', {}, 'On Monday, Bob wrote:'),
    el('blockquote', {}, el('p', {}, 'line 1', el('br'), 'line 2')),
  );
  const plain = toPlainText(root);
  check('plain text keeps paragraphs', plain.startsWith('Hello Ann,\n\n'), JSON.stringify(plain));
  check('plain text bullets lists', plain.includes('- one\n- two'), JSON.stringify(plain));
  check('plain text numbers ordered lists', plain.includes('1. first\n2. second'), JSON.stringify(plain));
  check('plain text keeps the link address', plain.includes('See the site <https://x.example>'), JSON.stringify(plain));
  check('plain text quotes with "> "', plain.includes('> line 1\n> line 2'), JSON.stringify(plain));
  check('plain text has no trailing blank lines', !plain.endsWith('\n'), JSON.stringify(plain));
}

{
  const root = el('div', {},
    el('p', {}, 'Thanks!'),
    el('div', { class: 'mail-signature' }, '-- ', el('br'), el('p', {}, 'Ann')),
    el('p', {}, 'Bob wrote:'),
    el('blockquote', {}, el('p', {}, 'hi')),
  );
  const plain = toPlainText(root);
  check('plain text keeps the "-- " signature separator and drops a closing quoted blank',
    plain === 'Thanks!\n\n-- \nAnn\n\nBob wrote:\n\n> hi', JSON.stringify(plain));
}

{
  const root = el('div', {}, el('a', { href: 'mailto:ann@example.com' }, 'ann@example.com'));
  check('a mailto link whose text is the address is not repeated', toPlainText(root) === 'ann@example.com', toPlainText(root));
}

check('signature from plain text', signatureHtml('Ann\nACME', '') === '<div class="mail-signature">-- <br><p>Ann<br>ACME</p></div>');
check('rich signature wins over plain', signatureHtml('Ann', '<b>Ann</b>').includes('<b>Ann</b>'));
check('no signature, no block', signatureHtml('', '') === '');
check('quote puts the header above a cite blockquote',
  quoteHtml('Bob <b@x> wrote:', { text: 'hi\nthere' }) === '<p>Bob &lt;b@x&gt; wrote:</p><blockquote type="cite"><p>hi<br>there</p></blockquote>');
check('initial body leaves room to write before signature and quote',
  initialBody({ signature: 'SIG', quote: 'Q' }) === '<p><br></p><p><br></p>SIG<p><br></p>Q');
check('parseAddresses splits commas and semicolons', JSON.stringify(parseAddresses('a@x, b@y; ;c@z')) === '["a@x","b@y","c@z"]');
check('bareAddress reads angle addresses', bareAddress('Ann <ANN@x.com>') === 'ann@x.com');
check('dedupeAddresses keeps the first spelling and drops own addresses',
  JSON.stringify(dedupeAddresses(['Ann <ann@x.com>', 'ann@x.com', 'me@y.com', 'bob@z.com'], ['ME@y.com'])) === '["Ann <ann@x.com>","bob@z.com"]');
check('draft snapshots ignore surrounding blanks', draftSnapshot({ to: ' a ', text: 'hi\n' }) === draftSnapshot({ to: 'a', text: 'hi' }));

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log('compose-html: all checks passed');
