/**
 * Editor core tests: language detection, the line tokenizer (with carried
 * state), rendering, editing helpers and search.
 *
 * Run: node plugins/editor/web/core.test.mjs
 */
import {
  detectLanguage, sniffLanguage, tokenizeLine, lineHtml, diffLines, lineStarts, lineAt,
  detectIndent, indentBlock, outdentBlock, toggleCommentBlock, commentSyntax, autoIndent,
  matchBracket, buildSearch, findAll, replacementFor, MAX_HIGHLIGHT_LINE, TEXT_EXTENSIONS,
} from './core.js';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`  ok  ${name}`);
  else { failures += 1; console.error(`  FAIL ${name}${detail ? `: ${detail}` : ''}`); }
}

/** Classes of the tokens covering `word` in `text`. */
function classOf(text, lang, word, state = '') {
  const { tokens } = tokenizeLine(text, lang, state);
  const at = text.indexOf(word);
  const t = tokens.find(([a, b]) => a <= at && b >= at + word.length);
  return t ? t[2] : null;
}

/** Tokenize a whole text, returning the state after each line. */
function states(text, lang) {
  let st = '';
  return text.split('\n').map((line) => { st = tokenizeLine(line, lang, st).state; return st; });
}

console.log('languages');
check('rs is rust', detectLanguage('src/main.rs') === 'rust');
check('tsx is ts', detectLanguage('App.tsx') === 'ts');
check('Makefile is shell', detectLanguage('Makefile') === 'shell');
check('unknown is plain', detectLanguage('photo.raw') === 'plain');
check('md is markdown', detectLanguage('README.md') === 'markdown');
check('shebang sniff', sniffLanguage('#!/usr/bin/env bash\necho') === 'shell');
check('extension list has the asked types', ['js', 'ts', 'rs', 'py', 'json', 'html', 'css', 'md', 'sh', 'toml', 'yaml', 'sql', 'c'].every((e) => TEXT_EXTENSIONS.includes(e)));

console.log('tokenizer');
check('js keyword', classOf('const x = 1;', 'js', 'const') === 'kw');
check('js number', classOf('const x = 42;', 'js', '42') === 'num');
check('js string', classOf('let s = "a // b";', 'js', '"a // b"') === 'str');
check('js comment after string', classOf('let s = "a"; // note', 'js', '// note') === 'com');
check('js function call', classOf('doThing(1)', 'js', 'doThing') === 'fn');
check('js regex literal', classOf('const r = /a"b/g;', 'js', '/a"b/g') === 'str');
check('js division is not regex', classOf('x = a / b / c', 'js', '/ b /') === null);
check('js template spans lines', states('const t = `one\ntwo`;\nx', 'js').join('|') === 's:`||');
check('block comment spans lines', states('/* a\nb\nc */ let', 'js').join('|') === 'bc|bc|');
check('after block comment keyword', classOf('c */ let x', 'js', 'let', 'bc') === 'kw');
check('rust lifetime vs char', classOf("fn f<'a>(c: char) -> char { 'x' }", 'rust', "'a") === 'type' && classOf("let c = 'x';", 'rust', "'x'") === 'str');
check('rust macro', classOf('println!("hi")', 'rust', 'println') === 'fn');
check('rust attribute', classOf('#[derive(Debug)]', 'rust', '#[derive(Debug)]') === 'meta');
check('rust raw string spans lines', states('let s = r#"a\nb"#;', 'rust').join('|') === 's:r#|');
check('python triple quotes', states('x = """doc\nmore\n"""\ny', 'python').join('|') === 's:"""|s:"""||');
check('python decorator', classOf('@app.route("/")', 'python', '@app.route') === 'meta');
check('python f-string prefix', classOf('x = f"hi {a}"', 'python', 'f"hi {a}"') === 'str');
check('json key vs value', classOf('{ "name": "x" }', 'json', '"name"') === 'key' && classOf('{ "name": "x" }', 'json', '"x"') === 'str');
check('shell variable', classOf('echo "$HOME" $USER', 'shell', '$USER') === 'var');
check('shell # inside word is not a comment', classOf('echo a#b # c', 'shell', '# c') === 'com' && classOf('echo a#b # c', 'shell', 'a#b') !== 'com');
check('sql caseless keyword', classOf('SELECT * from t', 'sql', 'SELECT') === 'kw' && classOf('SELECT * from t', 'sql', 'from') === 'kw');
check('sql comment', classOf('select 1 -- why', 'sql', '-- why') === 'com');
check('toml section and key', classOf('[package]', 'toml', '[package]') === 'head' && classOf('name = "x"', 'toml', 'name') === 'key');
check('yaml key', classOf('  image: nginx:1.2', 'yaml', 'image') === 'key');
check('yaml comment', classOf('a: 1 # note', 'yaml', '# note') === 'com');
check('c directive', classOf('#include <stdio.h>', 'c', '#include') === 'meta');
check('c type', classOf('int main(void)', 'c', 'int') === 'type');
check('css property and number', classOf('  margin: 4px 0;', 'css', 'margin') === 'key' && classOf('  margin: 4px 0;', 'css', '4px') === 'num');
check('css selector', classOf('.btn:hover {', 'css', '.btn') === 'type');
check('css colour', classOf('  color: #fff;', 'css', '#fff') === 'num');
check('html tag and attribute', classOf('<a href="x">y</a>', 'html', 'href') === 'attr' && classOf('<a href="x">y</a>', 'html', '"x"') === 'str');
check('html comment spans lines', states('<!-- a\nb -->', 'html').join('|') === 'hc|');
check('html embedded script', classOf('const a = 1;', 'html', 'const', 'emb:js:') === 'kw' && states('<script>\nlet a;\n</script>', 'html')[1].startsWith('emb:js'));
check('markdown heading', classOf('## Title', 'markdown', '## Title') === 'head');
check('markdown inline code and bold', classOf('use `x` and **y**', 'markdown', '`x`') === 'code' && classOf('use `x` and **y**', 'markdown', '**y**') === 'strong');
check('markdown link', classOf('see [docs](http://a.b)', 'markdown', '[docs](http://a.b)') === 'link');
check('markdown fenced code uses the language', states('```js\nconst a = 1;\n```\n# h', 'markdown').join('|') === 'fence:```:js:|fence:```:js:||'
  && classOf('const a = 1;', 'markdown', 'const', 'fence:```:js:') === 'kw');
check('diff lines', classOf('+added', 'diff', '+added') === 'ins' && classOf('-gone', 'diff', '-gone') === 'del');
check('very long line stays plain', tokenizeLine('x'.repeat(MAX_HIGHLIGHT_LINE + 1), 'js').tokens.length === 0);
{
  const { tokens } = tokenizeLine('const a = "b" + 1; // c', 'js');
  let ok = true;
  for (let k = 1; k < tokens.length; k += 1) if (tokens[k][0] < tokens[k - 1][1]) ok = false;
  check('tokens are sorted and never overlap', ok);
}

console.log('rendering');
check('escapes html', lineHtml('<b>&', [], []) === '&lt;b&gt;&amp;');
check('wraps tokens', lineHtml('let x', [[0, 3, 'kw']], []) === '<span class="tk-kw">let</span> x');
check('decorations split tokens', lineHtml('abcd', [[0, 4, 'str']], [[1, 3, 'dc-match']])
  === '<span class="tk-str">a</span><span class="tk-str dc-match">bc</span><span class="tk-str">d</span>');
check('empty line renders empty', lineHtml('', [], []) === '');

console.log('lines');
{
  const d = diffLines(['a', 'b', 'c', 'd'], ['a', 'B', 'B2', 'c', 'd']);
  check('diff finds the changed block', d.start === 1 && d.oldEnd === 2 && d.newEnd === 3, JSON.stringify(d));
  const same = diffLines(['a'], ['a']);
  check('diff of equal arrays is empty', same.start === 1 && same.oldEnd === 1 && same.newEnd === 1);
  const starts = lineStarts(['ab', '', 'cde']);
  check('line starts', starts.join(',') === '0,3,4');
  check('line at offset', lineAt(starts, 0) === 0 && lineAt(starts, 3) === 1 && lineAt(starts, 5) === 2);
}

console.log('editing');
check('detects 2 spaces', detectIndent('a {\n  b\n  c {\n    d\n  }\n}') === '  ');
check('detects tabs', detectIndent('a\n\tb\n\tc\n\t\td') === '\t');
check('indent block', indentBlock('a\n\nb', '  ') === '  a\n\n  b');
check('outdent block', outdentBlock('    a\n  b\n\tc', '    ') === 'a\nb\nc');
check('comment lines', toggleCommentBlock('  a\n  b', commentSyntax('js')) === '  // a\n  // b');
check('uncomment lines', toggleCommentBlock('  // a\n  // b', commentSyntax('js')) === '  a\n  b');
check('mixed lines get commented', toggleCommentBlock('# a\nb', commentSyntax('python')) === '# # a\n# b');
check('block comment for css', toggleCommentBlock('a { }', commentSyntax('css')) === '/* a { } */');
check('block uncomment for html', toggleCommentBlock('<!-- x -->', commentSyntax('html')) === 'x');
{
  const ai = autoIndent('  if (x) {', '}', '  ', 'js');
  check('auto-indent after brace', ai.indent === '    ' && ai.closer === '  ');
  check('auto-indent python colon', autoIndent('def f():', '', '    ', 'python').indent === '    ');
  check('auto-indent keeps base', autoIndent('    x = 1', '', '    ', 'python').indent === '    ');
}
{
  const text = 'f(a[1], {b: 2})';
  const m = matchBracket(text, 1);
  check('bracket after caret', m && m.at === 1 && m.match === text.length - 1, JSON.stringify(m));
  const m2 = matchBracket(text, text.length);
  check('bracket before caret', m2 && m2.match === 1);
  check('unmatched bracket', matchBracket('(a', 1).match === -1);
  check('no bracket', matchBracket('abc', 1) === null);
}

console.log('search');
{
  const re = buildSearch('a.b', {});
  check('literal search escapes', findAll('a.b axb A.B', re).length === 2);
  const cs = buildSearch('a.b', { caseSensitive: true });
  check('case sensitive', findAll('a.b A.B', cs).length === 1);
  const rx = buildSearch('a.b', { regex: true });
  check('regex search', findAll('a.b axb', rx).length === 2);
  check('invalid regex is null', buildSearch('(', { regex: true }) === null);
  const ww = buildSearch('cat', { wholeWord: true });
  check('whole word', findAll('cat concat cat', ww).length === 2);
  check('regex replacement groups', replacementFor('let a', buildSearch('let (\\w)', { regex: true }), 'const $1', true) === 'const a');
  check('literal replacement keeps $', replacementFor('x', buildSearch('x', {}), '$1', false) === '$1');
  check('empty matches skipped', findAll('abc', buildSearch('x*', { regex: true })).length === 0);
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall editor core checks passed');
