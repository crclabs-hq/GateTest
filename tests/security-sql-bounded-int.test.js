// =============================================================================
// SECURITY — a number in a SQL splice is not an injection
// =============================================================================
// jarvis-platform @ 3847e556, src/memory-server.js:667:
//   const limit = clampLimit(req.query.limit, 20, 100);        // src/lib/guardrail.js
//   const where = ['archived_at IS NULL'];  ... where.push('kind = @kind');
//   db.prepare(`SELECT ... WHERE ${where.join(' AND ')} ... LIMIT ${limit}`).all(params)
// was reported as a blocking SQL injection: the WHERE text is fixed fragments,
// every value is bound, and LIMIT holds a number. The rule now clears a value
// that is provably a number (src/core/numeric-binding.js) and a clause list of
// fixed fragments with initial elements. Every exemption has its FIRES control.
// =============================================================================
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-sec-int-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function scan(files) {
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), text);
  }
  const mod = new SecurityModule();
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  mod._checkSqlInjectionPatterns(tmp, result);
  return result.checks.filter((c) => !c.passed && /^security:sql-injection:/.test(c.name)).map((c) => c.name);
}

const handler = (body) => `app.get('/n', (req, res) => {\n${body}\n});\n`;
const GUARDRAIL = `export function clampLimit(raw, dflt = 50, max = 500) {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return dflt;
  return Math.min(n, max);
}
`;
const IMPORT = "import { clampLimit } from './lib/guardrail.js';\n";

describe('security SQL splice — a provable number is quiet', () => {
  it('inline parseInt + clamp in a const', () => {
    const out = scan({ 'src/a.js': handler(`  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  db.query(\`SELECT id FROM notes ORDER BY id DESC LIMIT \${limit}\`);`) });
    assert.deepStrictEqual(out, []);
  });
  it('parseInt with NO check is also a number (NaN is a syntax error, never SQL text)', () => {
    const out = scan({ 'src/a.js': handler(`  const n = parseInt(req.query.limit, 10);
  db.query(\`SELECT id FROM notes LIMIT \${n}\`);`) });
    assert.deepStrictEqual(out, []);
  });
  it('an inline Number(...) in the hole', () => {
    const out = scan({ 'src/a.js': handler('  db.query(`SELECT id FROM notes LIMIT ${Number(req.query.limit)}`);') });
    assert.deepStrictEqual(out, []);
  });
  it('a helper imported from a relative file whose returns are all numbers (the jarvis shape)', () => {
    const out = scan({
      'src/lib/guardrail.js': GUARDRAIL,
      'src/m.js': `${IMPORT}${handler(`  const limit = clampLimit(req.query.limit, 20, 100);
  const where = ['archived_at IS NULL'];
  const params = {};
  if (q) { where.push('(text LIKE @q OR tags LIKE @q)'); params.q = q; }
  if (k) { where.push('kind = @kind'); params.kind = k; }
  const rows = db.prepare(\`SELECT id FROM notes WHERE \${where.join(' AND ')} ORDER BY id DESC LIMIT \${limit}\`).all(params);`)}` });
    assert.deepStrictEqual(out, []);
  });
  it('a helper in the same file', () => {
    const out = scan({ 'src/a.js': `${GUARDRAIL}${handler(`  const limit = clampLimit(req.query.limit, 20, 100);
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`)}` });
    assert.deepStrictEqual(out, []);
  });
});

describe('security SQL splice — the nearest real defects still fire', () => {
  it('the raw request value', () => {
    const out = scan({ 'src/a.js': handler('  db.query(`SELECT id FROM notes LIMIT ${req.query.limit}`);') });
    assert.strictEqual(out.length, 1);
  });
  it('a const bound to the raw request value', () => {
    const out = scan({ 'src/a.js': handler(`  const limit = req.query.limit;
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`) });
    assert.strictEqual(out.length, 1);
  });
  it('a clamped number concatenated with raw input', () => {
    const out = scan({ 'src/a.js': handler(`  const limit = Math.min(parseInt(req.query.limit, 10), 100);
  db.query(\`SELECT id FROM notes LIMIT \${limit + req.query.tail}\`);`) });
    assert.strictEqual(out.length, 1);
  });
  it('a number string-concatenated with raw input into one const', () => {
    const out = scan({ 'src/a.js': handler(`  const limit = Math.min(parseInt(req.query.limit, 10), 100) + req.query.tail;
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`) });
    assert.strictEqual(out.length, 1);
  });
  it('String(n) is text again', () => {
    const out = scan({ 'src/a.js': handler(`  const limit = String(req.query.limit);
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`) });
    assert.strictEqual(out.length, 1);
  });
  it('a helper that can return the raw input', () => {
    const out = scan({
      'src/lib/guardrail.js': 'export function clampLimit(raw) {\n  const n = parseInt(raw, 10);\n  if (n > 0) return Math.min(n, 100);\n  return raw;\n}\n',
      'src/m.js': `${IMPORT}${handler(`  const limit = clampLimit(req.query.limit);
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`)}` });
    assert.strictEqual(out.length, 1);
  });
  it('a helper whose default is a caller-supplied raw value', () => {
    const out = scan({
      'src/lib/guardrail.js': GUARDRAIL,
      'src/m.js': `${IMPORT}${handler(`  const limit = clampLimit(req.query.limit, req.query.dflt, 100);
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`)}` });
    assert.strictEqual(out.length, 1);
  });
  it('a helper that reassigns its default parameter', () => {
    const out = scan({
      'src/lib/guardrail.js': 'export function clampLimit(raw, dflt) {\n  dflt = raw;\n  return dflt;\n}\n',
      'src/m.js': `${IMPORT}${handler(`  const limit = clampLimit(req.query.limit, 20);
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`)}` });
    assert.strictEqual(out.length, 1);
  });
  it('an async helper (a Promise is not a number)', () => {
    const out = scan({
      'src/lib/guardrail.js': 'export async function clampLimit(raw) {\n  return Math.min(parseInt(raw, 10), 100);\n}\n',
      'src/m.js': `${IMPORT}${handler(`  const limit = clampLimit(req.query.limit);
  db.query(\`SELECT id FROM notes LIMIT \${limit}\`);`)}` });
    assert.strictEqual(out.length, 1);
  });
  it('a clause list that also takes a request value', () => {
    const out = scan({ 'src/a.js': handler(`  const where = ['archived_at IS NULL'];
  where.push(req.query.filter);
  db.query(\`SELECT id FROM notes WHERE \${where.join(' AND ')}\`);`) });
    assert.strictEqual(out.length, 1);
  });
  it('a clause list whose initial element is request data', () => {
    const out = scan({ 'src/a.js': handler(`  const where = [req.query.filter];
  db.query(\`SELECT id FROM notes WHERE \${where.join(' AND ')}\`);`) });
    assert.strictEqual(out.length, 1);
  });
});
