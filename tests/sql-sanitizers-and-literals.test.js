// ccantynz/gatetest#17805 (Tallrig 559720d71): string literals are never
// identifiers or sinks, and one sanitizer table (src/core/sql-sanitizers.js)
// answers "is this safe to put in SQL" for security and crossFileTaint alike.
// Every exemption is paired with the real shape beside it that must still fire.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SecurityModule = require('../src/modules/security');
const CrossFileTaint = require('../src/modules/cross-file-taint');
const UndefinedRef = require('../src/modules/undefined-ref');
const { isSanitisedExpr, sanitisedSpans } = require('../src/core/sql-sanitizers');

function scan(Module, src, file = 'src/app.js', stub = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sqlsan-'));
  try {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), src);
    const checks = [];
    const mod = new Module();
    if (stub) mod[stub] = () => {};
    return Promise.resolve(mod.run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root }))
      .then(() => checks.filter((c) => !c.passed));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const sqlInj = async (src) => (await scan(SecurityModule, src, 'src/db.js', '_checkDependencies')).filter((c) => /sql-injection:/.test(c.rule));
const taint = async (src, sink) => (await scan(CrossFileTaint, src)).filter((c) => c.severity === 'error' && (!sink || c.rule.includes(`:sink:${sink}`)));
const undef = async (src) => (await scan(UndefinedRef, src)).map((c) => c.message || c.rule);
const handler = (body) => `app.post('/x', async (req, res) => {\n${body}\n});\n`;

describe('sql-sanitizers table', () => {
  it('recognises one whole sanitising call', () => {
    for (const e of ['escapeIdentifier(a)', 'client.escapeIdentifier(ext)', 'pool.escapeLiteral(v)', "format('%I.%L', a, b)", 'sql.identifier(n)']) {
      assert.ok(isSanitisedExpr(e), e);
    }
  });
  it('CONTROL: a bare name, a raw %s format and a call that is only part of the expression are not sanitised', () => {
    for (const e of ['a', "format('%s', a)", 'escapeIdentifier(a) + b', 'req.query.x', 'escape(a)']) {
      assert.ok(!isSanitisedExpr(e), e);
    }
    assert.strictEqual(sanitisedSpans('foo(a)').length, 0);
  });
});

describe('security SQL injection — sanitised splices', () => {
  it('escapeIdentifier inline in a template', async () => {
    assert.deepStrictEqual(await sqlInj('async function f(c, ext) {\n  await c.query(`CREATE EXTENSION IF NOT EXISTS ${c.escapeIdentifier(ext)}`);\n}\n'), []);
  });
  it('escapeIdentifier bound to a const above the query', async () => {
    assert.deepStrictEqual(await sqlInj('async function f(c, t) {\n  const q = c.escapeIdentifier(t);\n  await c.query(`DROP TABLE ${q}`);\n}\n'), []);
  });
  it('escapeIdentifier in a concatenation', async () => {
    assert.deepStrictEqual(await sqlInj('async function f(c, t) {\n  await c.query("DROP TABLE " + c.escapeIdentifier(t));\n}\n'), []);
  });
  it('quote-doubled identifier between double quotes (tenant-manager.ts:362)', async () => {
    assert.deepStrictEqual(await sqlInj('async function f(pool, name) {\n  await pool.query(`select * from "${name.replace(/"/g, \'""\')}"`);\n}\n'), []);
  });
  it('clause list + accumulator built from fixed fragments (sqlite-store.ts:161, storage.ts:206)', async () => {
    const src = [
      'function recent(db, q) {',
      '  const clauses = [];',
      '  const params = [];',
      '  if (q.since) {',
      '    clauses.push("ts >= ?");',
      '    params.push(q.since);',
      '  }',
      '  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";',
      '  const sql = `SELECT * FROM events ${where} LIMIT ?`;',
      '  return db.query(sql, params);',
      '}',
      'function list(db, o) {',
      '  let where = "1=1";',
      '  if (o.cursor) {',
      '    where = o.rev ? `${where} AND k < ?` : `${where} AND k > ?`;',
      '  }',
      '  const order = o.rev ? "DESC" : "ASC";',
      '  const sql = `SELECT k FROM kv WHERE ${where} ORDER BY k ${order}`;',
      '  return db.query(sql);',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await sqlInj(src), []);
  });

  // ── FIRES controls: every exemption above has its real shape beside it ──
  it('FIRES: string concatenation of req.query.x into SQL', async () => {
    assert.strictEqual((await sqlInj('function f(db, req) {\n  return db.query("SELECT * FROM t WHERE id = " + req.query.x);\n}\n')).length, 1);
  });
  it('FIRES: template literal with ${req.body.y} in SQL', async () => {
    assert.strictEqual((await sqlInj('function f(db, req) {\n  return db.query(`SELECT * FROM t WHERE n = \'${req.body.y}\'`);\n}\n')).length, 1);
  });
  it('FIRES: escapeIdentifier applied to a DIFFERENT variable than the one interpolated', async () => {
    assert.strictEqual((await sqlInj('async function f(c, a, b) {\n  await c.query(`DROP TABLE ${c.escapeIdentifier(a)} CASCADE; DROP TABLE ${b}`);\n}\n')).length, 1);
    assert.strictEqual((await sqlInj('async function f(c, a, b) {\n  const q = c.escapeIdentifier(a);\n  await c.query(`DROP TABLE ${b}`);\n}\n')).length, 1);
    assert.strictEqual((await sqlInj('async function f(c, a, b) {\n  await c.query("DROP TABLE " + c.escapeIdentifier(a) + b);\n}\n')).length, 1);
  });
  it('FIRES: an un-doubled quoted identifier, and a doubled one outside quotes', async () => {
    assert.strictEqual((await sqlInj('async function f(pool, name) {\n  await pool.query(`select * from "${name}"`);\n}\n')).length, 1);
    assert.strictEqual((await sqlInj('async function f(pool, name) {\n  await pool.query(`select * from ${name.replace(/"/g, \'""\')}`);\n}\n')).length, 1);
  });
  it('FIRES: a clause list that also receives input, and an accumulator fed input', async () => {
    const list = 'function f(db, req) {\n  const clauses = [];\n  clauses.push("a = ?");\n  clauses.push(req.query.extra);\n  const where = `WHERE ${clauses.join(" AND ")}`;\n  return db.query(`SELECT * FROM t ${where}`);\n}\n';
    assert.strictEqual((await sqlInj(list)).length, 1);
    const acc = 'function f(db, req) {\n  let where = "1=1";\n  where += req.query.f;\n  return db.query(`SELECT * FROM t WHERE ${where}`);\n}\n';
    assert.strictEqual((await sqlInj(acc)).length, 1);
  });
});

describe('crossFileTaint — bound values and sanitisers at the SQL sink', () => {
  it('request value only in the bound values array ($1, ?)', async () => {
    assert.deepStrictEqual(await taint(handler('  const id = req.params.id;\n  await db.query("SELECT * FROM t WHERE id = $1", [id]);\n  await pool.query("SELECT 1 WHERE x = ?", [req.query.q, id]);')), []);
  });
  it('escapeIdentifier / quote-doubling around the request value', async () => {
    assert.deepStrictEqual(await taint(handler('  const t = req.body.t;\n  await db.query(`DROP TABLE ${db.escapeIdentifier(t)}`);\n  await db.query(`select * from "${t.replace(/"/g, \'""\')}"`);')), []);
  });
  it('knex raw with bindings', async () => {
    assert.deepStrictEqual(await taint(handler('  const id = req.params.id;\n  await knex.raw("select * from t where id = ?", [id]);')), []);
  });

  it('FIRES: concatenation and template interpolation into the SQL text', async () => {
    assert.deepStrictEqual((await taint(handler('  const id = req.params.id;\n  await db.query("SELECT * FROM t WHERE id = " + id);'), 'sql-query')).length, 1);
    assert.deepStrictEqual((await taint(handler('  const id = req.params.id;\n  await db.query(`SELECT * FROM t WHERE id = ${id}`, [1]);'), 'sql-query')).length, 1);
  });
  it('FIRES: escapeIdentifier on a different variable than the interpolated one', async () => {
    assert.strictEqual((await taint(handler('  const a = req.body.a;\n  const b = req.body.b;\n  await db.query(`DROP TABLE ${db.escapeIdentifier(a)}, ${b}`);'), 'sql-query')).length, 1);
  });
  it('FIRES: tainted name beside bound values still reaching the text through a variable', async () => {
    assert.strictEqual((await taint(handler('  const id = req.params.id;\n  const sql = `SELECT * FROM t WHERE id = ${id}`;\n  await db.query(sql, [id]);'), 'sql-query')).length, 1);
  });
});

describe('crossFileTaint — hash-bound redirect (tracking.ts:350 shape)', () => {
  const body = (guard, target = 'targetUrl') => handler([
    '  const encoded = req.query.u;',
    '  const targetUrl = decodeURIComponent(encoded);',
    '  const looked = await lookupToken(db, req.query.t);',
    '  const targetHash = await sha256Hex(targetUrl);',
    guard,
    `  return res.redirect(${target});`,
  ].join('\n'));
  it('stored hash compared in constant time with the target hash', async () => {
    assert.deepStrictEqual(await taint(body('  if (!looked.targetHash || !constantTimeEqual(looked.targetHash, targetHash)) {\n    return res.status(403).end();\n  }'), 'redirect'), []);
  });
  it('FIRES: res.redirect(req.query.next), read into a name first (the module tracks names)', async () => {
    assert.strictEqual((await taint(handler('  const next = req.query.next;\n  res.redirect(next);'), 'redirect')).length, 1);
  });
  it('FIRES: no guard, a guard that does not exit, a hash of a different value, a compare against itself', async () => {
    assert.strictEqual((await taint(body(''), 'redirect')).length, 1);
    assert.strictEqual((await taint(body('  if (!constantTimeEqual(looked.targetHash, targetHash)) {\n    console.log("bad");\n  }'), 'redirect')).length, 1);
    const other = handler([
      '  const targetUrl = req.query.u;',
      '  const looked = await lookupToken(db, req.query.t);',
      '  const otherHash = await sha256Hex(looked.id);',
      '  if (!constantTimeEqual(looked.targetHash, otherHash)) { return res.status(403).end(); }',
      '  return res.redirect(targetUrl);',
    ].join('\n'));
    assert.strictEqual((await taint(other, 'redirect')).length, 1);
    assert.strictEqual((await taint(body('  if (!constantTimeEqual(targetHash, targetHash)) { return res.status(403).end(); }'), 'redirect')).length, 1);
  });
});

describe('undefinedRef — one masker', () => {
  it('identifier-shaped text inside string, template and regex literals and comments is not a use', async () => {
    const src = [
      'const handlers = {',
      '  a: "vite:preloadError",',
      '  b: `minio: completeMultipartUpload failed`,',
      '  c: /error: unknownHandlerName/,',
      '};',
      '// note: unknownHandlerName',
      "throw new Error('minio: completeMultipart returned nothing');",
      '',
    ].join('\n');
    assert.deepStrictEqual(await undef(src), []);
  });
  it('a parameter declared after a doc comment is declared', async () => {
    const src = 'function run(\n  // TRUE by default, because every zone measured was "ready", and none safe\n  /** the id the client echoed back: no severity, no fingerprint */\n  acknowledgedDeclineId = null,\n) {\n  return load({\n    id: acknowledgedDeclineId,\n  });\n}\n';
    assert.deepStrictEqual(await undef(src), []);
  });
  it('FIRES: an undefined identifier in real code next to a string holding the same word', async () => {
    const f = await undef('const label = "lookup: resolveMissingHandler";\nconst cfg = { handler: resolveMissingHandler };\n');
    assert.strictEqual(f.length, 1, JSON.stringify(f));
    assert.match(f[0], /resolveMissingHandler/);
  });
  it('FIRES: a hole in a template is code, so an undefined name there is still found', async () => {
    const f = await undef('const s = `x ${ {k: undefinedHelperName}.k }`;\n');
    assert.strictEqual(f.length, 1, JSON.stringify(f));
  });
});

// Review of the first head (e0544db6): both sides of the compare, the binding
// to the redirected value, and the quote slot a sanitised hole sits in.
describe('crossFileTaint — hash-bound redirect must stay bound', () => {
  const rd = (lines) => handler(lines.join('\n') + '\n  return res.redirect(t);');
  const head = ['  const t = req.query.u;', '  const h = await sha256Hex(t);'];
  const stored = '  if (!constantTimeEqual(row.hash, h)) { return res.status(400).end(); }';
  it('quiet: hash of the target against a looked-up row', async () => {
    assert.deepStrictEqual(await taint(rd([...head, '  const row = await findToken(db, req.query.t);', stored]), 'redirect'), []);
  });
  it('FIRES: the attacker supplies both sides (req.query.h against sha256(t))', async () => {
    assert.strictEqual((await taint(rd([...head, '  if (!constantTimeEqual(req.query.h, h)) { return res.status(400).end(); }']), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd([...head, '  const given = decodeURIComponent(req.query.h);', '  if (!constantTimeEqual(given, h)) { return res.status(400).end(); }']), 'redirect')).length, 1);
  });
  it('FIRES: two hashes of the same target, or a self-compare through an alias', async () => {
    assert.strictEqual((await taint(rd([...head, '  const g = await sha256Hex(t);', '  if (!constantTimeEqual(g, h)) { return res.status(400).end(); }']), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd([...head, '  const g = h.toString();', '  if (!constantTimeEqual(g, h)) { return res.status(400).end(); }']), 'redirect')).length, 1);
  });
  it('FIRES: the target is reassigned after the guard', async () => {
    const src = handler(['  let t = req.query.u;', '  const h = await sha256Hex(t);', stored, '  t = req.query.v;', '  return res.redirect(t);'].join('\n'));
    assert.strictEqual((await taint(src, 'redirect')).length, 1);
  });
  it('FIRES: the hash was declared in a block that is out of scope at the compare', async () => {
    const src = rd(['  const t0 = 1;', '  const t = req.query.u;', '  if (t0) { const h = await sha256Hex(t); }', stored]);
    assert.strictEqual((await taint(src, 'redirect')).length, 1);
  });
  it('FIRES: the guard sits in a block that closed before the redirect', async () => {
    const src = rd([...head, '  if (flag) {', stored, '  }']);
    assert.strictEqual((await taint(src, 'redirect')).length, 1);
  });
});

describe('quote slot of a sanitised SQL hole', () => {
  it('quiet: identifier escaper unquoted or in double quotes; literal escaper unquoted', async () => {
    assert.deepStrictEqual(await sqlInj('async function f(c, a) {\n  await c.query(`SELECT * FROM ${c.escapeIdentifier(a)}`);\n  await c.query(`SELECT * FROM "${c.escapeIdentifier(a)}"`);\n  await c.query(`SELECT * FROM t WHERE n = ${c.escapeLiteral(a)}`);\n}\n'), []);
  });
  it('FIRES: escapeLiteral inside quotes (it adds its own)', async () => {
    assert.strictEqual((await sqlInj("async function f(c, a) {\n  await c.query(`SELECT * FROM t WHERE n = '${c.escapeLiteral(a)}'`);\n}\n")).length, 1);
  });
  it('FIRES: escapeIdentifier inside single quotes', async () => {
    assert.strictEqual((await sqlInj("async function f(c, a) {\n  await c.query(`SELECT * FROM t WHERE n = '${c.escapeIdentifier(a)}'`);\n}\n")).length, 1);
  });
  it('FIRES: quote-doubled name wrapped in single quotes', async () => {
    assert.strictEqual((await sqlInj("async function f(c, a) {\n  await c.query(`SELECT * FROM t WHERE n = '\"${a.replace(/\"/g, '\"\"')}\"'`);\n}\n")).length, 1);
  });
  it('FIRES: the same slots through a const binding and through concatenation', async () => {
    assert.strictEqual((await sqlInj("async function f(c, a) {\n  const q = c.escapeLiteral(a);\n  await c.query(`SELECT * FROM t WHERE n = '${q}'`);\n}\n")).length, 1);
    assert.strictEqual((await sqlInj('async function f(c, a) {\n  await c.query("SELECT * FROM t WHERE n = \'" + c.escapeLiteral(a) + "\'");\n}\n')).length, 1);
  });
  it('crossFileTaint FIRES: a sanitised value in a quote slot its kind does not allow', async () => {
    assert.strictEqual((await taint(handler("  const a = req.body.a;\n  await db.query(`SELECT * FROM t WHERE n = '${db.escapeLiteral(a)}'`);"), 'sql-query')).length, 1);
    assert.strictEqual((await taint(handler("  const q = db.escapeIdentifier(req.body.a);\n  await db.query(`SELECT * FROM t WHERE n = '${q}'`);"), 'sql-query')).length, 1);
    assert.strictEqual((await taint(handler("  let q = db.escapeIdentifier(req.body.a);\n  q = req.body.b;\n  await db.query('SELECT * FROM ' + q);"), 'sql-query')).length, 1);
  });
});

// Second review (2eaa1d17): the stored side is judged by data flow, and SQL
// comments do not count as quotes.
describe('stored side of the hash compare, by data flow', () => {
  const rd = (pre, other) => handler([pre, '  const t = req.query.u;', '  const h = await sha256Hex(t);',
    `  if (!constantTimeEqual(${other}, h)) { return res.status(400).end(); }`, '  return res.redirect(t);'].join('\n'));
  it('quiet: a property of a query result selected by a request id', async () => {
    assert.deepStrictEqual(await taint(rd('  const row = await db.find(req.query.id);', 'row.hash'), 'redirect'), []);
  });
  it('FIRES: the call\'s own return value is request-derived (getParam, readHeader, fetchFromQuery)', async () => {
    assert.strictEqual((await taint(rd("  const given = getParam(req, 'h');", 'given'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const given = readHeader(req);', 'given'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const given = await fetchFromQuery(req.query);', 'given'), 'redirect')).length, 1);
  });
  it('FIRES: a property of a lookup-named call handed the whole request', async () => {
    assert.strictEqual((await taint(rd('  const got = await fetchFromQuery(req.query);', 'got.h'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const got = getParam(req);', 'got.h'), 'redirect')).length, 1);
  });
});

describe('SQL comments do not change quote parity', () => {
  it('FIRES: an apostrophe in a block comment before a quoted escapeLiteral hole', async () => {
    assert.strictEqual((await sqlInj("async function f(c, a) {\n  await c.query(`SELECT 1 /* ' */ WHERE n = '${c.escapeLiteral(a)}'`);\n}\n")).length, 1);
  });
  it('quiet: the same comment before an UNQUOTED escapeLiteral hole', async () => {
    assert.deepStrictEqual(await sqlInj("async function f(c, a) {\n  await c.query(`SELECT 1 /* ' */ WHERE n = ${c.escapeLiteral(a)}`);\n}\n"), []);
  });
  it('FIRES: a hole inside an unterminated comment is ambiguous, so unsafe', async () => {
    assert.strictEqual((await sqlInj('async function f(c, a) {\n  await c.query(`SELECT 1 /* ${c.escapeIdentifier(a)}`);\n}\n')).length, 1);
  });
});

// Third review (e49c56ae): the stored row must be untouched and its lookup
// arguments must only select, never filter on the hash field.
describe('stored row: untouched, and selected (not filtered) by the request', () => {
  const rd = (pre, other = 'row.hash') => handler([pre, '  const t = req.query.u;', '  const h = await sha256Hex(t);',
    `  if (!constantTimeEqual(${other}, h)) { return res.status(400).end(); }`, '  return res.redirect(t);'].join('\n'));
  it('quiet: the request only selects the row by id/slug, row untouched', async () => {
    assert.deepStrictEqual(await taint(rd('  const row = await db.find({ id: req.query.id, slug: req.params.slug });'), 'redirect'), []);
    assert.deepStrictEqual(await taint(rd('  const row = await db.find(req.query.id);\n  log(row.owner);'), 'redirect'), []);
  });
  it('FIRES: the row is mutated after a clean lookup', async () => {
    assert.strictEqual((await taint(rd('  const row = await find(id);\n  row.hash = req.query.h;'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  let row = await find(id);\n  row = { hash: req.query.h };'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const row = await find(id);\n  Object.assign(row, req.query);'), 'redirect')).length, 1);
  });
  it('FIRES: the row is aliased, spread or handed to a function before the compare', async () => {
    assert.strictEqual((await taint(rd('  const row = await find(id);\n  const copy = row;\n  copy.hash = req.query.h;'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const row = await find(id);\n  const merged = { ...row, hash: req.query.h };'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const row = await find(id);\n  applyPatch(row, req.body);'), 'redirect')).length, 1);
  });
  it('FIRES: a request-controlled lookup argument (alias, spread, hash-keyed filter)', async () => {
    assert.strictEqual((await taint(rd('  const q = req.query;\n  const row = await db.find(q);'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const row = await db.find({...req.query});'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const row = await db.find({ id: req.query.id, hash: req.query.h });'), 'redirect')).length, 1);
    assert.strictEqual((await taint(rd('  const given = req.query.h;\n  const row = await db.find({ id: req.query.id, token: given });'), 'redirect')).length, 1);
  });
});
