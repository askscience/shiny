/**
 * The Terminal window's pure helpers (panes.js): the split layout tree, its
 * storage round trip, the window shortcuts, font sizes and palettes.
 *
 * The window itself was checked in a real Chromium with xterm (splits, focus,
 * search counts, font size, palettes, restoring a split after a remount).
 *
 * Run:  node plugins/terminal/web/panes.test.mjs
 */
import {
  leaves, splitLeaf, removeLeaf, neighbourLeaf, layoutToStored, storedToLayout, storedSessions,
  terminalShortcut, clampFontSize, paletteVars, normalizePalette, PALETTE_NAMES, PALETTES, runOutputText,
} from './panes.js';

let failures = 0;
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok  ${name}`);
  else {
    failures += 1;
    console.error(`FAIL  ${name}${detail ? ` (${detail})` : ''}`);
  }
}

const p1 = { id: 'p1', sessionId: 's1' };
const p2 = { id: 'p2', sessionId: 's2' };
const p3 = { id: 'p3', sessionId: 's3' };

let root = { pane: p1 };
root = splitLeaf(root, p1, p2, 'row');
check('split right makes a row of two', root.dir === 'row' && root.a.pane === p1 && root.b.pane === p2);
root = splitLeaf(root, p2, p3, 'col');
check('splitting the right pane down nests a column', root.b.dir === 'col' && root.b.b.pane === p3);
check('leaves read left to right, top to bottom', leaves(root).map((p) => p.id).join() === 'p1,p2,p3');
check('next pane wraps', neighbourLeaf(root, p3, 1) === p1 && neighbourLeaf(root, p1, -1) === p3);

const stored = layoutToStored(root);
check('stored layout uses session ids', JSON.stringify(stored) === '{"dir":"row","a":"s1","b":{"dir":"col","a":"s2","b":"s3"}}',
  JSON.stringify(stored));
check('stored sessions are listed', storedSessions(stored).join() === 's1,s2,s3');
const rebuilt = storedToLayout(stored, (id) => ({ id: `n${id}`, sessionId: id }));
check('a stored layout rebuilds', leaves(rebuilt).map((p) => p.sessionId).join() === 's1,s2,s3' && rebuilt.b.dir === 'col');
const partial = storedToLayout(stored, (id) => (id === 's2' ? null : { sessionId: id }));
check('a pane that cannot be rebuilt collapses its split', partial.b.pane?.sessionId === 's3', JSON.stringify(partial));
check('junk stored layouts give nothing', storedToLayout(42, () => ({})) === null && storedToLayout({ a: 1 }, () => ({})) === null);
check('an old single-session entry still rebuilds', storedToLayout('s9', (id) => ({ sessionId: id })).pane.sessionId === 's9');

root = removeLeaf(root, p2);
check('closing a pane promotes its sibling', root.dir === 'row' && root.b.pane === p3);
root = removeLeaf(root, p3);
check('closing down to one pane leaves a leaf', root.pane === p1);
check('closing the last pane empties the tree', removeLeaf(root, p1) === null);
check('a pane without a session is not stored', layoutToStored(splitLeaf({ pane: p1 }, p1, { id: 'x' }, 'row')) === 's1');

const key = (k, mods = {}) => terminalShortcut({ key: k, ctrlKey: true, ...mods });
check('Ctrl+= is bigger', key('=') === 'font-bigger');
check('Ctrl+- is smaller', key('-') === 'font-smaller');
check('Ctrl+0 resets', key('0') === 'font-reset');
check('Ctrl+Shift+F searches', key('F', { shiftKey: true }) === 'find');
check('Ctrl+Shift+E splits right', key('E', { shiftKey: true }) === 'split-right');
check('Ctrl+Shift+O splits down', key('O', { shiftKey: true }) === 'split-down');
check('Ctrl+Shift+W closes the pane', key('W', { shiftKey: true }) === 'close-pane');
check('Ctrl+Shift+Arrow moves focus', key('ArrowRight', { shiftKey: true }) === 'focus-next' && key('ArrowUp', { shiftKey: true }) === 'focus-previous');
check('plain Ctrl+F stays the shell\'s', key('f') === '');
check('Ctrl+C stays the shell\'s', key('c') === '');
check('Alt combos are left alone', key('=', { altKey: true }) === '');
check('no modifier, no shortcut', terminalShortcut({ key: '=' }) === '');

check('font sizes clamp', clampFontSize(2) === 8 && clampFontSize(99) === 32 && clampFontSize('15') === 15 && clampFontSize('x') === 13);

check('palette names include the theme and every fixed one', PALETTE_NAMES[0] === 'theme' && PALETTE_NAMES.length === 1 + Object.keys(PALETTES).length);
check('an unknown palette is the theme', normalizePalette('neon') === 'theme');
const themeVars = paletteVars('theme');
check('the theme palette clears every token', themeVars.length === 20 && themeVars.every(([, v]) => v === ''));
const dracula = Object.fromEntries(paletteVars('dracula'));
check('a fixed palette sets the paper and the ANSI colours', dracula['--terminal-bg'] === '#282a36' && dracula['--terminal-ansi-bright-white'] === '#ffffff');
check('every fixed palette has sixteen ANSI colours', Object.values(PALETTES).every((p) => p.ansi.length === 16));

// The Command widget's output: a fresh shell's prompt, the echoed command,
// colours and OSC marks, a progress line, and the prompt that came back.
const raw = '\x1b]133;A\x07\x1b[1;32muser@host\x1b[0m:~$ df -h /\r\n'
  + 'Filesystem  Size  Used\r\n\x1b[33m/dev/sda1\x1b[0m   50G   20G\r\n'
  + 'progress 10%\rprogress 100%\r\n'
  + '\x1b]133;D;0\x07user@host:~$ ';
check('run output: plain text without prompt, echo or escapes',
  runOutputText(raw, 'df -h /') === 'Filesystem  Size  Used\n/dev/sda1   50G   20G\nprogress 100%');
check('run output: still running (ends with a newline) keeps the last line',
  runOutputText('$ yes\r\ny\r\ny\r\n', 'yes') === 'y\ny');
check('run output: only the last lines', runOutputText(`$ seq\n${Array.from({ length: 60 }, (_, i) => i + 1).join('\n')}\n`, 'seq', { maxLines: 3 }) === '58\n59\n60');
check('run output: nothing printed', runOutputText('$ true\r\n$ ', 'true') === '');

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log('\nall terminal pane checks passed');
