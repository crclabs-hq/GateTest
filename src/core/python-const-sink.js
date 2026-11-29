'use strict';
/**
 * Proof for the Python code-execution and deserialisation rules (eval, exec,
 * pickle-load, yaml-unsafe-load): the sink's first argument is provably a
 * CONSTANT at that line, so no input reaches it. The proof is the concrete
 * constant flow at THIS sink (src/core/const-flow-python.js), never the
 * file's name, path or look:
 *
 *   bar = map['keyB'] ... bar = map['keyA']   (a dict's other key is not read)
 *   if 7 * 42 - num > 200: bar = 'x' else: bar = param   (num = 86, decidable)
 *   copy = s; s += param; copy += 'ok'        (strings are values, not aliases)
 *
 * and, for eval/exec only, the quoted-literal guard (`allowGuard`): the
 * argument was admitted by `if not x.startswith("'") or not x.endswith("'")
 * or "'" in x[1:-1]: return`, so it is one plain string literal.
 *
 * Everything the walker cannot read is UNKNOWN and the rule still fires.
 */

const F = require('./const-flow');
const { parseExpr } = require('./const-flow-parse');
const { stateBefore, plainKey, sourceLines } = require('./const-flow-python');

// Pure decoders of their one argument: a constant in, a constant out.
const PURE_DECODERS = new Set(['base64.b64decode', 'base64.urlsafe_b64decode', 'base64.standard_b64decode']);

/** Raw text of the first argument of the call whose `(` follows column `col` on line `i`, or null. */
function firstArgument(content, i, col) {
  const { raw, masked } = sourceLines(content);
  let depth = 0;
  let out = '';
  let started = false;
  for (let k = i; k < raw.length && k < i + 20; k += 1) {
    const mLine = masked[k] || '';
    for (let c = k === i ? col : 0; c < mLine.length; c += 1) {
      const ch = mLine[c];
      if (!started) { if (ch === '(') { started = true; depth = 1; } continue; }
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) { depth -= 1; if (depth === 0) return out.trim(); }
      else if (ch === ',' && depth === 1) return out.trim();
      out += raw[k][c];
    }
    out += ' ';
  }
  return null;
}

function unwrap(ast) {
  let cur = ast;
  while (cur && cur.t === 'call' && cur.args.length === 1 && !Object.keys(cur.kw || {}).length
    && cur.f.t === 'attr' && cur.f.o.t === 'name' && PURE_DECODERS.has(`${cur.f.o.n}.${cur.f.n}`)) cur = cur.args[0];
  return cur;
}

/**
 * Is the first argument of the sink call at column `col` of line `i` (0-based) a constant there?
 * `allowGuard`: also accept a name the quoted-literal guard admitted.
 */
function sinkArgumentIsConstant(content, i, col, allowGuard) {
  const text = firstArgument(content, i, col);
  if (!text) return false;
  const ast = unwrap(parseExpr(text, 'py'));
  // Only a NAME is judged: a name rebound to a constant is the flow this proves. A literal argument is left to the rule as before.
  if (!ast || ast.t !== 'name') return false;
  const before = stateBefore(content, i);
  if (!before) return false;
  if (before.unreachable) return true;
  const { state, forced } = before;
  if (ast.t === 'name' && forced.has(ast.n)) return false;
  if (allowGuard && ast.t === 'name' && state.vars.has(plainKey(ast.n))) return true;
  const v = F.scalar(F.evalNode(ast, state));
  return Boolean(v) && v.k === 'c';
}

/** Build an `exempt(line, lines, i, match, content)` hook for one rule. */
function constantSinkProof({ allowGuard }) {
  return (line, lines, i, m, content) => {
    if (!m || typeof content !== 'string') return false;
    return sinkArgumentIsConstant(content, i, m.index, allowGuard);
  };
}

module.exports = { constantSinkProof, sinkArgumentIsConstant };
