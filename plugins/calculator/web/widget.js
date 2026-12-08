/**
 * widget.js: the Calculator desktop widget (see web/js/widgets/widgetHost.js
 * for the contract and widgets.json for its sizes).
 *
 *   calculator  2x2  a pocket calculator: the display over a 4x5 keypad
 *               2x3  the same, with roomier keys
 *               4x3  a tape of this session's results beside a 5-column
 *                    keypad that adds ( ) ^ √ and π
 *
 * It answers at once with the small safe evaluator in evaluate.js (no round
 * trip, nothing written to the history); `%` is the remainder and ^ the
 * power, as in the window. The expression text is the window's (`* / -`,
 * `pi`, `sqrt(`), shown with expr.js `prettyExpr`; ± is expr.js
 * `toggleSign`, and brackets left open are closed on `=`. A tap on the
 * display opens the Calculator window with what is on it (`plugin:focus`
 * with `{ expression }`, taken by plugin.js). With the card focused (a click
 * on a key, or Tab) the keyboard types: digits, + - * / % ^ ( ) . , Enter or
 * = for the result, Backspace, Delete (or Escape while something shows) to
 * clear.
 */
import { icon, widgetStylesheet } from '../../ui/index.js';
import { t } from '../../js/i18n.js';
import { closeParens, errorKind, prettyExpr, toggleSign } from './expr.js';
import { evaluate, formatResult } from './evaluate.js';

const TAPE_MAX = 12;
const T = (key, vars, fallback) => t(`plugin.calculator.widget.${key}`, vars, fallback);

const ERROR_TEXT = {
  divideByZero: "You can't divide by zero",
  incomplete: 'The expression is not finished',
  domain: 'Not defined for this value',
  tooLarge: 'The result is too large',
  tooLong: 'The expression is too long',
  invalid: 'Check the expression',
};

/** Keys typed on the keyboard → the text they add. */
const KEY_TEXT = { '+': '+', '-': '-', '*': '*', x: '*', '/': '/', '%': '%', '^': '^', '(': '(', ')': ')', '.': '.', ',': '.' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const calculator = {
  mount(root, ctx) {
    widgetStylesheet(import.meta.url, 'calculator-widget-css');
    root.classList.add('calculator-w');
    root.tabIndex = 0;
    root.setAttribute('role', 'group');
    root.setAttribute('aria-label', T('calculator.name', null, 'Calculator'));
    let size = ctx.size;

    // State survives a resize (draw rebuilds the DOM from it).
    let expression = '';   // what is being typed, plain evaluator text
    let shownExpr = '';    // after `=`: the expression that gave the result
    let result = null;     // after `=`: the answer's text ("Ans")
    let preview = '';      // the live answer while typing
    let error = '';        // an error kind after a failed `=`
    const tape = [];       // { expr, result }, newest first

    let exprEl = null;
    let resultEl = null;
    let tapeEl = null;

    /* ── Typing ───────────────────────────────────────────── */

    function refreshPreview() {
      const src = expression.trim();
      if (!src) { preview = ''; return; }
      try {
        preview = formatResult(evaluate(closeParens(src)));
      } catch (_) { /* unfinished: keep the last preview that worked */ }
    }

    function changed() {
      error = '';
      shownExpr = '';
      refreshPreview();
      paint();
    }

    /** After `=`, an operator continues from the answer; anything else
     *  starts afresh (like a pocket calculator). */
    function input(text) {
      if (result != null && expression === '') {
        if (/^[+\-*/%^]/.test(text)) expression = result;
        result = null;
      }
      expression += text;
      changed();
    }

    function backspace() {
      if (result != null && expression === '') { clearAll(); return; }
      const m = expression.match(/([a-z]+\(|pi)$/);
      expression = m ? expression.slice(0, m.index) : expression.slice(0, -1);
      changed();
    }

    function clearAll() {
      expression = '';
      result = null;
      preview = '';
      changed();
    }

    function plusMinus() {
      if (expression === '' && result != null) {
        expression = result.startsWith('-') ? result.slice(1) : `-${result}`;
        result = null;
      } else {
        expression = toggleSign(expression);
      }
      changed();
    }

    function equals() {
      const src = closeParens(expression.trim());
      if (!src) return;
      try {
        const text = formatResult(evaluate(src));
        result = text;
        shownExpr = src;
        expression = '';
        preview = '';
        error = '';
        tape.unshift({ expr: src, result: text });
        if (tape.length > TAPE_MAX) tape.length = TAPE_MAX;
        paintTape();
      } catch (err) {
        error = errorKind(err?.message);
      }
      paint();
    }

    /** What the display holds, for the window. */
    function current() {
      return expression || result || '';
    }

    /* ── Drawing ──────────────────────────────────────────── */

    function paint() {
      if (!exprEl || !resultEl) return;
      exprEl.textContent = prettyExpr(expression || shownExpr) || '​';
      resultEl.classList.remove('is-preview', 'is-empty', 'is-error');
      if (error) {
        resultEl.textContent = T('error', null, 'Error');
        resultEl.title = T(`error.${error}`, null, ERROR_TEXT[error] || ERROR_TEXT.invalid);
        resultEl.classList.add('is-error');
        return;
      }
      resultEl.title = '';
      const text = result ?? (expression ? preview : '');
      resultEl.textContent = text || '0';
      if (!result) resultEl.classList.add(text ? 'is-preview' : 'is-empty');
      resultEl.classList.toggle('is-long', (text || '').length > 10);
    }

    function paintTape() {
      if (!tapeEl) return;
      tapeEl.textContent = '';
      for (const row of tape) {
        const b = el('button', 'calculator-w-tape-row');
        b.type = 'button';
        b.title = T('reuse', null, 'Reuse this result');
        b.append(el('span', 'calculator-w-tape-expr', prettyExpr(row.expr)), el('span', 'calculator-w-tape-result', row.result));
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          expression = '';
          result = row.result;
          shownExpr = row.expr;
          preview = '';
          error = '';
          paint();
          root.focus?.();
        });
        tapeEl.append(b);
      }
    }

    function key(label, act, cls = '', iconName = '', name = '') {
      const b = el('button', `calculator-w-key ${cls}`.trim());
      b.type = 'button';
      if (iconName) b.append(icon(iconName, { size: 16 }));
      else b.textContent = label;
      if (name) {
        b.setAttribute('aria-label', name);
        b.title = name;
      }
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        act();
      });
      return b;
    }

    function keypad(wide) {
      const pad = el('div', 'calculator-w-keys');
      const add = (text) => () => input(text);
      const op = 'is-op';
      const rows = [
        [key('C', clearAll, 'is-clear', '', T('clear', null, 'Clear all')), key('', backspace, '', 'ui/arrow-left', T('backspace', null, 'Backspace')), key('%', add('%'), op), key('÷', add('/'), op)],
        [key('7', add('7')), key('8', add('8')), key('9', add('9')), key('×', add('*'), op)],
        [key('4', add('4')), key('5', add('5')), key('6', add('6')), key('−', add('-'), op)],
        [key('1', add('1')), key('2', add('2')), key('3', add('3')), key('+', add('+'), op)],
        [key('±', plusMinus), key('0', add('0')), key('.', add('.')), key('=', equals, 'is-equals', '', T('equals', null, 'Equals'))],
      ];
      if (wide) {
        const extra = [
          key('(', add('('), 'is-fn'), key(')', () => { expression += ')'; changed(); }, 'is-fn'),
          key('^', add('^'), 'is-fn'), key('√', add('sqrt('), 'is-fn'), key('π', add('pi'), 'is-fn'),
        ];
        rows.forEach((r, i) => r.unshift(extra[i]));
      }
      pad.style.gridTemplateColumns = `repeat(${wide ? 5 : 4}, minmax(0, 1fr))`;
      for (const r of rows) pad.append(...r);
      return pad;
    }

    function draw() {
      root.textContent = '';
      root.dataset.size = `${size.w}x${size.h}`;
      const wide = size.w >= 4;
      const display = el('button', 'calculator-w-display');
      display.type = 'button';
      display.title = T('open', null, 'Open in Calculator');
      display.setAttribute('aria-label', T('open', null, 'Open in Calculator'));
      exprEl = el('span', 'calculator-w-expr');
      resultEl = el('span', 'calculator-w-result');
      resultEl.setAttribute('aria-live', 'polite');
      display.append(exprEl, resultEl);
      display.addEventListener('click', (e) => {
        e.stopPropagation();
        const text = current();
        ctx.open(text ? { expression: text } : {});
      });
      const main = el('div', 'calculator-w-main');
      main.append(display, keypad(wide));
      if (wide) {
        tapeEl = el('div', 'calculator-w-tape');
        root.append(tapeEl, main);
        paintTape();
      } else {
        tapeEl = null;
        root.append(main);
      }
      paint();
    }

    /* ── Keyboard (while the card has the focus) ──────────── */

    function onKeydown(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      let handled = true;
      if (/^[0-9]$/.test(k)) input(k);
      else if (k in KEY_TEXT) {
        if (k === ')') { expression += ')'; changed(); } else input(KEY_TEXT[k]);
      } else if (k === 'Enter' || k === '=') equals();
      else if (k === 'Backspace') backspace();
      else if (k === 'Delete' || (k === 'Escape' && (expression || result != null || error))) clearAll();
      else handled = false;
      if (handled) {
        // Enter on a focused key must not also click it, and the desktop's
        // own shortcuts must not see the digits.
        e.preventDefault();
        e.stopPropagation();
      }
    }
    root.addEventListener('keydown', onKeydown);

    draw();

    return {
      resize(next) {
        size = next;
        draw();
      },
      unmount() {
        root.removeEventListener('keydown', onKeydown);
        exprEl = resultEl = tapeEl = null;
      },
    };
  },
};

export default { calculator };
