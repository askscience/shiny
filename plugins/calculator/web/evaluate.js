/**
 * evaluate.js: a small, safe arithmetic evaluator for the desktop widget
 * (widget.js), so its keypad answers at once without a round trip. The
 * window keeps using the plugin's Rust evaluator (`POST
 * /api/calculator/eval`) for everything scientific.
 *
 * It reads the same plain text the window types (`* / - % ^`, `pi`, `e`,
 * `sqrt(`): numbers with an optional exponent, + - * / % (remainder, as in
 * the Rust evaluator) and ^ (right associative, above unary minus, so
 * -2^2 is -4), brackets, and a number or bracket right before a bracket or
 * a constant multiplies (`2pi`, `3(1+1)`). No names other than those, no
 * `eval`, no Function: anything else is an error.
 */

/** Evaluator errors carry the same words as the Rust evaluator's, so
 *  expr.js `errorKind()` names them. */
function fail(message) {
  throw new Error(message);
}

function tokenize(src) {
  const out = [];
  const s = String(src ?? '').replace(/\s+/g, '');
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    // `2e3` is a number; a lone `e` is the constant (matched below).
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/.exec(rest);
    if (num) {
      const text = num[0];
      out.push({ kind: 'num', value: Number(text) });
      i += text.length;
      continue;
    }
    if (rest.startsWith('sqrt(')) { out.push({ kind: 'fn', name: 'sqrt' }); i += 4; continue; }
    if (rest.startsWith('pi')) { out.push({ kind: 'num', value: Math.PI }); i += 2; continue; }
    if (rest[0] === 'e') { out.push({ kind: 'num', value: Math.E }); i += 1; continue; }
    if ('+-*/%^()'.includes(rest[0])) { out.push({ kind: 'op', op: rest[0] }); i += 1; continue; }
    fail(`unexpected character '${rest[0]}'`);
  }
  return out;
}

/** Evaluate `src`; returns a finite number or throws. */
export function evaluate(src) {
  const tokens = tokenize(src);
  if (!tokens.length) fail('expression required');
  if (tokens.length > 400) fail('expression too long');
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (tok, op) => tok?.kind === 'op' && tok.op === op;

  function expr() {
    let v = term();
    while (isOp(peek(), '+') || isOp(peek(), '-')) {
      const op = tokens[pos++].op;
      const r = term();
      v = op === '+' ? v + r : v - r;
    }
    return v;
  }

  // A primary right after a primary multiplies: 2pi, 3(4), (1)(2).
  const startsPrimary = (tok) => tok && (tok.kind === 'num' || tok.kind === 'fn' || isOp(tok, '('));

  function term() {
    let v = unary();
    for (;;) {
      const tok = peek();
      if (isOp(tok, '*') || isOp(tok, '/') || isOp(tok, '%')) {
        pos += 1;
        const r = unary();
        if (tok.op === '*') v *= r;
        else if (r === 0) fail('division by zero');
        else v = tok.op === '/' ? v / r : v % r;
      } else if (startsPrimary(tok)) {
        v *= unary();
      } else return v;
    }
  }

  function unary() {
    if (isOp(peek(), '-')) { pos += 1; return -unary(); }
    if (isOp(peek(), '+')) { pos += 1; return unary(); }
    return power();
  }

  function power() {
    const base = primary();
    if (isOp(peek(), '^')) {
      pos += 1;
      const exp = unary(); // right associative: 2^3^2 = 2^9
      const v = base ** exp;
      if (Number.isNaN(v)) fail('not defined for this value');
      return v;
    }
    return base;
  }

  function primary() {
    const tok = tokens[pos++];
    if (!tok) fail('unexpected end of expression');
    if (tok.kind === 'num') return tok.value;
    if (tok.kind === 'fn') {
      if (!isOp(tokens[pos++], '(')) fail('expected (');
      const v = expr();
      if (!isOp(tokens[pos++], ')')) fail("expected ')'");
      if (v < 0) fail('sqrt of a negative number');
      return Math.sqrt(v);
    }
    if (isOp(tok, '(')) {
      const v = expr();
      if (!isOp(tokens[pos++], ')')) fail("expected ')'");
      return v;
    }
    fail('unexpected end of expression');
    return 0;
  }

  const v = expr();
  if (pos < tokens.length) fail(`unexpected '${tokens[pos].op ?? tokens[pos].value}'`);
  if (!Number.isFinite(v)) fail('result too large');
  return v;
}

/** A result as the display shows it: up to 12 significant digits, no float
 *  noise (0.1+0.2 is 0.3), the exponent form only for huge or tiny values. */
export function formatResult(v) {
  if (!Number.isFinite(v)) return '';
  if (v === 0) return '0';
  const abs = Math.abs(v);
  if (abs >= 1e15 || abs < 1e-9) return v.toExponential(8).replace(/\.?0+e/, 'e').replace('e+', 'e');
  return String(Number(v.toPrecision(12)));
}
