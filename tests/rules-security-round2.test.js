'use strict';
// Second review: an exemption must be earned by what the check DOES to the
// value that reaches the sink, never by the name or the presence of a call.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');
const DataIntegrityModule = require('../src/modules/data-integrity');

function run(Module, method, body) {
  const root = makeTempDir('gt-round2-');
  try {
    fs.writeFileSync(path.join(root, 'a.js'), body);
    const checks = [];
    new Module()[method](root, { addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } });
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const traversal = (body) => run(SecurityModule, '_checkPathTraversal', body);
const sql = (body) => run(DataIntegrityModule, '_checkSqlInjection', body);
const SINK = "  fs.readFile('/data/' + req.query.name, cb);";
const handler = (extra, body) => `${extra}\napp.get('/f', (req, res) => {\n${body}\n});\n`;

describe('a helper call is a guard only when the helper is PROVEN to check the path', () => {
  it('FIRES: isString / an identity helper / an always-true helper / an undefined helper', () => {
    for (const [extra, name] of [['', 'isString'], ['function ok(x) { return x; }', 'ok'], ['const ok = () => true;', 'ok'], ['function ok(p) { return typeof p === "string"; }', 'ok']]) {
      const f = traversal(handler(extra, `  if (!${name}(req.query.name)) { return res.sendStatus(400); }\n${SINK}`));
      assert.strictEqual(f.length, 1, name + extra);
    }
  });
  it('the finding says which helper could not be shown to validate the path', () => {
    const f = traversal(handler('', `  if (!isString(req.query.name)) { return res.sendStatus(400); }\n${SINK}`));
    assert.match(f[0].message, /the helper isString could not be shown to validate the path/);
  });
  it('QUIET: a same-file helper that really checks its own parameter', () => {
    const extra = 'function isInside(p) { return p.startsWith(root); }\nfunction clean(f) { return !f.includes("..") && !f.startsWith("/"); }';
    for (const name of ['isInside', 'clean']) {
      assert.strictEqual(traversal(handler(extra, `  if (!${name}(req.query.name)) { return res.sendStatus(400); }\n${SINK}`)).length, 0, name);
    }
  });
  it('QUIET / FIRES: `A || abort(res)` exits only if abort is a same-file function that throws or exits', () => {
    const guard = `  req.query.name.startsWith(root) || abort(res);\n${SINK}`;
    assert.strictEqual(traversal(handler('function abort(r) { r.sendStatus(400); throw new Error("stop"); }', guard)).length, 0);
    assert.strictEqual(traversal(handler('', guard)).length, 1);
    assert.strictEqual(traversal(handler('function abort(r) { r.sendStatus(400); }', guard)).length, 1);
  });
});

describe('a regex is a guard only if executing it keeps the dangerous strings out', () => {
  it('QUIET: the strict estate idiom /^deck-\\d+\\.png$/ and /^[\\w-]+$/', () => {
    for (const rx of ['/^deck-\\d+\\.png$/', '/^[\\w-]+$/', '/^[a-z0-9]{8}$/']) {
      assert.strictEqual(traversal(handler('', `  if (!${rx}.test(req.query.name)) { return res.sendStatus(400); }\n${SINK}`)).length, 0, rx);
    }
  });
  it('FIRES: regexes that let ../ through or are not anchored', () => {
    for (const rx of ['/^[\\w./-]+$/', '/\\.txt$/', '/^.+$/', '/^[\\s\\S]*$/', '/a|b/', '/^(?:\\w|\\.)+$/m']) {
      assert.strictEqual(traversal(handler('', `  if (!${rx}.test(req.query.name)) { return res.sendStatus(400); }\n${SINK}`)).length, 1, rx);
    }
  });
});

describe('.has(x) / x in LIST count only for a list whose members are visible and clean', () => {
  const pol = (body) => run(SecurityModule, '_checkPrototypePollution', `app.post('/s', (req, res) => {\n  const target = {};\n${body}\n});\n`);
  it('FIRES: an arbitrary Set, a non-literal list, and a list that contains a poison word', () => {
    const sink = '  target[req.body.key] = req.body.value;';
    assert.strictEqual(pol(`  if (!seen.has(req.body.key)) return;\n${sink}`).length, 1);
    assert.strictEqual(pol(`  if (!(req.body.key in other)) return;\n${sink}`).length, 1);
    assert.strictEqual(pol(`  const live = new Set();\n  if (!live.has(req.body.key)) return;\n${sink}`).length, 1);
    assert.strictEqual(pol(`  const names = new Set(['a', 'constructor']);\n  if (!names.has(req.body.key)) return;\n${sink}`).length, 1);
  });
  it('QUIET: a literal allow-list with visible clean members', () => {
    const sink = '  target[req.body.key] = req.body.value;';
    assert.strictEqual(pol(`  const names = new Set(['a', 'b']);\n  if (!names.has(req.body.key)) return;\n${sink}`).length, 0);
    assert.strictEqual(pol(`  const FIELDS = { a: 1, b: 2 };\n  if (!(req.body.key in FIELDS)) return;\n${sink}`).length, 0);
  });
  it('two levels deep needs constructor and prototype as well as __proto__', () => {
    const two = '  target[req.body.a][req.body.b] = req.body.value;';
    assert.strictEqual(pol(`  if (req.body.a === '__proto__' || req.body.b === '__proto__') return;\n${two}`).length, 1);
    assert.strictEqual(pol(`  const BAD = ['__proto__', 'constructor', 'prototype'];\n  if (BAD.includes(req.body.a) || BAD.includes(req.body.b)) return;\n${two}`).length, 0);
  });
});

describe('SQL: only provably numeric or escaping wrappers neutralise an operand', () => {
  const q = (extra, op) => sql(`const db = require('./db');\n${extra}\napp.get('/u', async (req, res) => {\n  const r = await db.query("SELECT * FROM u WHERE id=" + ${op});\n});\n`);
  it('FIRES: validate*/sanitize* by NAME, including identity helpers', () => {
    const id = 'function validateLater(x) { return x; }\nfunction sanitizeForLog(x) { return x; }';
    for (const op of ['validateLater(req.params.id)', 'sanitizeForLog(req.params.id)', 'sanitizeHtml(req.params.id)', 'validateId(req.params.id)']) {
      assert.strictEqual(q(id, op).length, 1, op);
    }
  });
  it('QUIET: a same-file helper whose body coerces to a number, and the real coercions', () => {
    assert.strictEqual(q('function toId(x) { return parseInt(x, 10); }', 'toId(req.params.id)').length, 0);
    for (const op of ['Number(req.params.id)', 'BigInt(req.params.id)', 'pg.escapeLiteral(req.params.id)']) {
      assert.strictEqual(q('', op).length, 0, op);
    }
  });
});
