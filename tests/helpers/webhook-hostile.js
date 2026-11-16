'use strict';
// Hostile handler bodies for the webhook verification analysis: each maps a repeat count to source text.
// Shared by tests/rules-webhook-budget.test.js (counted steps) and by anyone measuring CPU.
const HEAD = "app.post('/webhook', async (req, res) => {\n";
const TAIL = '\n  res.sendStatus(200);\n});\n';
const rep = (unit, n) => unit.repeat(n);

const SHAPES = {
  'unbalanced open': (n) => rep('{(', n),
  'unbalanced close': (n) => rep('})', n),
  'nested braced ifs': (n) => rep('if (a) { ', n) + rep('}', n),
  'nested braceless ifs': (n) => `${rep('if (a) ', n)}x();`,
  'one-line comma ifs': (n) => rep('if(a)b,', n),
  'else chain': (n) => `${rep('if (a) x(); else ', n)}y();`,
  'unterminated string': (n) => rep("'x ", n),
  'unterminated template': (n) => rep('`${', n),
  'regex-like': (n) => rep('/(', n),
  'nested arrows': (n) => rep('() => { ', n) + rep('}', n),
  'verify exit-ifs': (n) => rep('if (!verifySig(x)) return;\n', n),
  'positive blocks': (n) => rep('if (verifySig(x)) { use(req.body.v); }\n', n),
  'header reads': (n) => rep("const s = req.headers['x-hub-signature'];\n", n),
  'verified assigns': (n) => rep('const ok = verifySig(req.rawBody, x);\n', n),
  'body uses': (n) => rep('use(req.body.id);\n', n),
  'deep parens': (n) => rep('(', n) + rep(')', n),
  'else ladder exits': (n) => `${rep('if (!verifySig(x)) { return; } else ', n)}y();`,
  'sequential trys': (n) => rep('try { verifySig(x); } catch (e) { return; }\n', n),
  'nested trys': (n) => rep('try { ', n) + rep('} catch (e) { return; }', n),
  'compare ifs': (n) => rep('if (sig !== exp || a && b || !c) return;\n', n),
  'long disjunction': (n) => `if (${rep('a || ', n)}b) return;`,
  'ASI continuation': (n) => rep('x = a +\n', n),
  'else-if verifiers': (n) => rep('if (a) x(); else if (!verifySig(x)) return; ', n),
  'body aliases': (n) => rep('const { a } = req.body; use(a);\n', n),
  'many helpers': (n) => Array.from({ length: n }, (_, i) => `function h${i}(a) { return a === sig; }\nif (!h${i}(sig)) return;\n`).join(''),
};

const wrap = (body) => HEAD + body + TAIL;

module.exports = { SHAPES, wrap };
