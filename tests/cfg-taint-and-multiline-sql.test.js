'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { analyzeJsTaint } = require('../src/core/cfg-taint');
const CrossFileTaintModule = require('../src/modules/cross-file-taint');
const PythonModule = require('../src/modules/python');
const JavaModule = require('../src/modules/java');
const { runLanguageChecks } = require('../src/core/universal-checker');

let tsCompiler = null;
try { tsCompiler = require('typescript'); } catch {
  try { tsCompiler = require('../website/node_modules/typescript'); } catch { tsCompiler = null; }
}

describe('AST CFG Dataflow Taint Engine (src/core/cfg-taint.js)', () => {
  it('catches multi-line JS SQLi across template literals, += accumulation, and nested destructuring', () => {
    const src = [
      'async function getUser(req, res, db) {',
      '  const { filter: { userId } } = req.body;',
      '  let sql = "SELECT * FROM users ";',
      '  sql += `WHERE id = ${userId}`;',
      '  return db.query(sql);',
      '}',
    ].join('\n');
    const out = analyzeJsTaint(src, '/app/src/users.js');
    assert.strictEqual(out.status, 'analyzed');
    assert.strictEqual(out.findings.length, 1);
    assert.strictEqual(out.findings[0].sink, 'sql-query');
    assert.strictEqual(out.findings[0].line, 5);
  });

  it('catches inter-procedural helper return & helper sink flows in TypeScript with exact line numbers', () => {
    const src = [
      'function buildQuery(id: string): string {',
      '  return "SELECT * FROM orders WHERE id = " + id;',
      '}',
      'function runQuery(db: any, queryText: string) {',
      '  return db.query(queryText);',
      '}',
      'export async function handler(req: any, res: any, db: any) {',
      '  const q = buildQuery(req.params.id);',
      '  return runQuery(db, q);',
      '}',
    ].join('\n');
    const out = analyzeJsTaint(src, '/app/src/orders.ts', { ts: tsCompiler });
    assert.strictEqual(out.status, 'analyzed');
    assert.ok(out.findings.some((f) => f.sink === 'sql-query' && f.line === 5), `expected sink finding at line 5, got ${JSON.stringify(out.findings)}`);
    assert.ok(out.summary.helperSummaries >= 2);
  });

  it('CFG guard narrowing: early-return regex/allowlist/startsWith guards clear taint; non-exiting if does NOT', () => {
    const safeRegex = [
      'function okRegex(req, res, db) {',
      '  const id = req.params.id;',
      '  if (!/^[a-z0-9_-]+$/i.test(id)) return res.status(400).end();',
      '  return db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeRegex, '/app/a.js').findings, []);

    const safeAllowlist = [
      'function okList(req, res, db) {',
      '  const col = req.query.sort;',
      '  if (!ALLOWED_COLS.includes(col)) throw new Error("bad");',
      '  return db.query(`SELECT * FROM users ORDER BY ${col}`);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeAllowlist, '/app/b.js').findings, []);

    const safePathContainment = [
      'function okPath(req, res) {',
      '  const resolved = path.resolve(BASE_DIR, req.query.file);',
      '  if (!resolved.startsWith(BASE_DIR)) return res.status(403).end();',
      '  return fs.readFileSync(resolved, "utf8");',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safePathContainment, '/app/c.js').findings, []);

    // Negative control: guard branch logs instead of returning/throwing — taint MUST persist!
    const nonExitingGuard = [
      'function badGuard(req, res, db) {',
      '  const id = req.params.id;',
      '  if (!/^[a-z0-9_-]+$/i.test(id)) console.warn("suspicious");',
      '  return db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '}',
    ].join('\n');
    const bad = analyzeJsTaint(nonExitingGuard, '/app/d.js');
    assert.strictEqual(bad.findings.length, 1);
    assert.strictEqual(bad.findings[0].sink, 'sql-query');
  });

  it('control negatives: parameterized SQL, tagged sql``, Number(), DOMPurify, RegExp.exec stay quiet', () => {
    const safe = [
      'async function safeHandler(req, res, db) {',
      '  const id = Number(req.params.id);',
      '  await db.query("SELECT * FROM users WHERE id = $1", [req.query.email]);',
      '  await db.query(sql`SELECT * FROM users WHERE email = ${req.query.email}`);',
      '  await db.query(`SELECT * FROM users WHERE id = ${id}`);',
      '  const m = /^[a-z]+$/.exec(req.query.name);',
      '  const clean = DOMPurify.sanitize(req.body.html);',
      '  el.innerHTML = clean;',
      '  res.redirect(`/orgs/${req.params.slug}`);',
      '  res.redirect("/user/" + req.params.user_id);',
      '  return m;',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safe, '/app/safe.js').findings, []);
  });

  it('assigned function expressions, module.exports handlers, and object methods (control pairs)', () => {
    const ev = 'ev' + 'al';
    const vulnThis = [
      'function ContributionsHandler() {',
      `  this.handleUpdate = (req, res) => { const x = ${ev}(req.body.preTax); return res.json(x); };`,
      '}',
    ].join('\n');
    const r1 = analyzeJsTaint(vulnThis, '/app/contributions.js');
    assert.strictEqual(r1.findings.length, 1);
    assert.strictEqual(r1.findings[0].sink, 'code-eval');

    const safeThis = [
      'function ContributionsHandler() {',
      '  this.handleUpdate = (req, res) => { const x = parseInt(req.body.preTax, 10); return res.json(x); };',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeThis, '/app/contributions-safe.js').findings, []);

    const vulnExport = 'module.exports = (req, res) => { return res.redirect(req.query.url); };\n';
    const r2 = analyzeJsTaint(vulnExport, '/app/redirect.js');
    assert.strictEqual(r2.findings.length, 1);
    assert.strictEqual(r2.findings[0].sink, 'open-redirect');

    const safeExport = 'module.exports = (req, res) => { return res.redirect("/profile/" + req.params.id); };\n';
    assert.deepStrictEqual(analyzeJsTaint(safeExport, '/app/redirect-safe.js').findings, []);

    const vulnObj = 'const handlers = { update: (req, res, db) => db.query("SELECT * FROM u WHERE id = " + req.body.id) };\n';
    const r3 = analyzeJsTaint(vulnObj, '/app/handlers.js');
    assert.strictEqual(r3.findings.length, 1);
    assert.strictEqual(r3.findings[0].sink, 'sql-query');

    const safeObj = 'const handlers = { update: (req, res, db) => db.query("SELECT * FROM u WHERE id = $1", [req.body.id]) };\n';
    assert.deepStrictEqual(analyzeJsTaint(safeObj, '/app/handlers-safe.js').findings, []);
  });

  it('HTTP Location header open-redirect sink with parseurl/url.format and leading-slash sanitizer (control pair)', () => {
    const vulnLoc = [
      'function serveDir(req, res) {',
      '  const parsed = parseurl.original(req);',
      '  parsed.pathname += "/";',
      '  const target = url.format(parsed);',
      '  res.setHeader("Location", target);',
      '}',
    ].join('\n');
    const rVuln = analyzeJsTaint(vulnLoc, '/app/serve-vuln.js');
    assert.strictEqual(rVuln.findings.length, 1);
    assert.strictEqual(rVuln.findings[0].sink, 'open-redirect');

    const safeLoc = [
      'function normalizeLeadingSlashes(str) {',
      '  return str.replace(/^\\/+/, "/");',
      '}',
      'function serveDirSafe(req, res) {',
      '  const parsed = parseurl.original(req);',
      '  parsed.pathname = normalizeLeadingSlashes(parsed.pathname + "/");',
      '  const target = url.format(parsed);',
      '  res.setHeader("Location", target);',
      '  res.setHeader("Content-Type", req.query.ct);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeLoc, '/app/serve-safe.js').findings, []);
  });

  it('three-state honesty: syntax error reports parse_error and unsupported language reports unsupported_language', () => {
    const badSyntax = analyzeJsTaint('function broken( { return ;', '/app/broken.js');
    assert.strictEqual(badSyntax.status, 'parse_error');
    assert.deepStrictEqual(badSyntax.findings, []);

    const unsupported = analyzeJsTaint('def f(): pass', '/app/main.py');
    assert.strictEqual(unsupported.status, 'unsupported_language');
    assert.deepStrictEqual(unsupported.findings, []);
  });

  it('CrossFileTaintModule surfaces inter-procedural helper flows via AST CFG pass without duplicates', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cfg-cft-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/orders.js'), [
        'function buildSql(id) {',
        '  return "SELECT * FROM orders WHERE id = " + id;',
        '}',
        'function route(req, res, db) {',
        '  const query = buildSql(req.params.id);',
        '  return db.query(query);',
        '}',
        'module.exports = { route };',
      ].join('\n'));
      const checks = [];
      await new CrossFileTaintModule().run(
        { addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); } },
        { projectRoot: tmp },
      );
      const sqlFails = checks.filter((c) => !c.passed && c.name.includes(':sql-query:'));
      assert.strictEqual(sqlFails.length, 1, `expected exactly 1 sql-query finding, got ${JSON.stringify(sqlFails)}`);
      assert.strictEqual(sqlFails[0].line, 6);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Multi-line SQLi variable-flow control pairs (Python, Java, Go)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ml-sql-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('Python: catches 2-line f-string, +, %, .format, += SQLi while staying quiet on parameterized & quote_name', async () => {
    fs.mkdirSync(path.join(tmp, 'app'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'app/db.py'), [
      'def bad_fstring(cursor, uid):',                              // 1
      '    q = f"SELECT * FROM users WHERE id = {uid}"',            // 2
      '    cursor.execute(q)',                                      // 3  FIRE
      'def bad_concat(cursor, name):',                              // 4
      '    q = "SELECT * FROM users WHERE name = " + name',         // 5
      '    cursor.execute(q)',                                      // 6  FIRE
      'def bad_percent(cursor, uid):',                              // 7
      '    q = "SELECT * FROM users WHERE id = %s" % uid',          // 8
      '    cursor.execute(q)',                                      // 9  FIRE
      'def bad_format(cursor, uid):',                               // 10
      '    q = "SELECT * FROM users WHERE id = {}".format(uid)',    // 11
      '    cursor.execute(q)',                                      // 12 FIRE
      'def bad_append(cursor, uid):',                               // 13
      '    q = "SELECT * FROM users WHERE id = "',                  // 14
      '    q += uid',                                               // 15
      '    cursor.execute(q)',                                      // 16 FIRE
      'def safe_param(cursor, uid):',                               // 17
      '    q = "SELECT * FROM users WHERE id = %s"',                // 18
      '    cursor.execute(q, (uid,))',                              // 19 QUIET
      'def safe_quoted(cursor, connection, tbl):',                  // 20
      '    t = connection.ops.quote_name(tbl)',                     // 21
      '    q = "DELETE FROM %s" % t',                               // 22
      '    cursor.execute(q)',                                      // 23 QUIET
      '',
    ].join('\n'));
    const checks = [];
    await new PythonModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp });
    const lines = checks
      .filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('python:sql-concat:'))
      .map((c) => c.line);
    assert.deepStrictEqual(lines, [2, 5, 8, 11, 15]);
  });

  it('Java: catches 2-line +, String.format, StringBuilder.append SQLi while staying quiet on PreparedStatement ? & constants', async () => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/UserDao.java'), [
      'public class UserDao {',                                                                  // 1
      '  public void badConcat(Statement stmt, String uid) throws Exception {',                  // 2
      '    String sql = "SELECT * FROM users WHERE id = " + uid;',                               // 3
      '    stmt.executeQuery(sql);',                                                             // 4  FIRE
      '  }',                                                                                     // 5
      '  public void badFormat(Statement stmt, String name) throws Exception {',                 // 6
      '    String sql = String.format("SELECT * FROM users WHERE name = \'%s\'", name);',        // 7
      '    stmt.executeQuery(sql);',                                                             // 8  FIRE
      '  }',                                                                                     // 9
      '  public void badBuilder(Statement stmt, String uid) throws Exception {',                 // 10
      '    StringBuilder sb = new StringBuilder("SELECT * FROM users WHERE id = ");',            // 11
      '    sb.append(uid);',                                                                     // 12
      '    stmt.executeQuery(sb.toString());',                                                   // 13 FIRE
      '  }',                                                                                     // 14
      '  public void safePrepared(Connection conn, String uid) throws Exception {',              // 15
      '    String sql = "SELECT * FROM users WHERE id = ?";',                                    // 16
      '    PreparedStatement ps = conn.prepareStatement(sql);',                                  // 17 QUIET
      '  }',                                                                                     // 18
      '  public void safeConstant(Statement stmt) throws Exception {',                           // 19
      '    String sql = "SELECT * FROM " + TABLE_NAME;',                                         // 20
      '    stmt.executeQuery(sql);',                                                             // 21 QUIET
      '  }',                                                                                     // 22
      '}',                                                                                       // 23
      '',
    ].join('\n'));
    const checks = [];
    await new JavaModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp });
    const lines = checks
      .filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('java:sql-concat:'))
      .map((c) => c.line);
    assert.deepStrictEqual(lines, [3, 7, 12]);
  });

  it('Go: catches inline and 2-line +/+= SQL concat while staying quiet on parameterized & constant-only queries', () => {
    fs.writeFileSync(path.join(tmp, 'dao.go'), [
      'package dao',                                                              // 1
      'func badInline(db *sql.DB, id string) {',                                  // 2
      '\tdb.Query("SELECT * FROM users WHERE id = " + id)',                       // 3  FIRE
      '}',                                                                        // 4
      'func badTwoLine(db *sql.DB, id string) {',                                 // 5
      '\tq := "SELECT * FROM users WHERE id = " + id',                            // 6
      '\tdb.Query(q)',                                                            // 7  FIRE
      '}',                                                                        // 8
      'func badAppend(db *sql.DB, id string) {',                                  // 9
      '\tq := "SELECT * FROM users WHERE id = "',                                 // 10
      '\tq += id',                                                                // 11
      '\tdb.ExecContext(ctx, q)',                                                 // 12 FIRE
      '}',                                                                        // 13
      'func safeParam(db *sql.DB, id string) {',                                  // 14
      '\tq := "SELECT * FROM users WHERE id = $1"',                               // 15
      '\tdb.Query(q, id)',                                                        // 16 QUIET
      '\tdb.Query("SELECT * FROM " + "users")',                                   // 17 QUIET
      '}',                                                                        // 18
      '',
    ].join('\n'));
    const checks = [];
    runLanguageChecks('go', tmp, { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } });
    const lines = checks
      .filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('go:sql-concat:'))
      .map((c) => c.line);
    assert.deepStrictEqual(lines, [3, 6, 11]);
  });
});
