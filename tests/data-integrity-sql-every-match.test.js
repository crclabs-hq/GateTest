const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DataIntegrityModule = require('../src/modules/data-integrity');
const NPlusOneModule = require('../src/modules/n-plus-one');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

// KI 192: data:sql-injection reported only the first match per file, so a second and third injectable
// query were never reported once the first was fixed or suppressed. Every line is its own finding, and
// `// sql-ok: <reason>` (same line, or a comment line directly above) suppresses exactly that line.
describe('data-integrity sql-injection: every match, one finding per line', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-di-sqli-all-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/db.js'), source);
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    const result = makeResult();
    await new DataIntegrityModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.name.startsWith('data:sql-injection'));
  }
  const THREE = [
    'async function a(db, req) {',
    '  const x = await db.query(`SELECT * FROM users WHERE id = ${req.query.id}`);',
    '  const y = await db.query(`SELECT * FROM orders WHERE id = ${req.query.oid}`);',
    '  const z = await db.execute(`DELETE FROM carts WHERE id = ${req.query.cid}`);',
    '  return [x, y, z];',
    '}',
    'module.exports = { a };',
  ];

  it('FIRES: three injectable queries give three findings, one per line, distinct identities', async () => {
    const found = await scan(THREE.join('\n'));
    assert.deepStrictEqual(found.map((f) => f.line), [2, 3, 4]);
    assert.strictEqual(new Set(found.map((f) => f.name)).size, 3);
  });

  it('QUIET: a parameterised query beside them adds nothing', async () => {
    const withSafe = [...THREE];
    withSafe.splice(4, 0, '  await db.query("SELECT * FROM t WHERE id = $1", [req.query.id]);');
    const found = await scan(withSafe.join('\n'));
    assert.deepStrictEqual(found.map((f) => f.line), [2, 3, 4]);
  });

  it('FIRES once per line when a line matches the template form and the concatenation form', async () => {
    const found = await scan([
      'async function a(db, req) {',
      '  await db.query(`SELECT * FROM u WHERE id = ${req.query.id}`, "SELECT 1 FROM t WHERE k = " + req.query.k);',
      '}',
      'module.exports = { a };',
    ].join('\n'));
    assert.deepStrictEqual(found.map((f) => f.line), [2]);
  });

  it('FIRES on the concatenation form on every line too', async () => {
    const found = await scan([
      'async function a(db, req) {',
      '  await db.query("SELECT * FROM u WHERE id = " + req.query.id);',
      '  await db.query("SELECT * FROM o WHERE id = " + req.query.oid);',
      '}',
      'module.exports = { a };',
    ].join('\n'));
    assert.deepStrictEqual(found.map((f) => f.line), [2, 3]);
  });

  it('QUIET: `sql-ok: reason` on the same line; the next line still fires', async () => {
    const src = THREE.slice();
    src[1] += ' // sql-ok: id is validated upstream';
    const found = await scan(src.join('\n'));
    assert.deepStrictEqual(found.map((f) => f.line), [3, 4]);
  });

  it('QUIET: `sql-ok: reason` on a comment line directly above covers only the next line', async () => {
    const src = THREE.slice();
    src.splice(1, 0, '  // sql-ok: id is validated upstream');
    const found = await scan(src.join('\n'));
    assert.deepStrictEqual(found.map((f) => f.line), [4, 5]);
  });

  it('FIRES: a trailing marker on another statement does not vouch for the line below it', async () => {
    const src = THREE.slice();
    src.splice(1, 0, '  const k = 1; // sql-ok: constant');
    const found = await scan(src.join('\n'));
    assert.deepStrictEqual(found.map((f) => f.line), [3, 4, 5]);
  });

  const Q = 'await db.query(`SELECT * FROM users WHERE id = ${req.query.id}`);';
  const one = (line) => ['async function a(db, req) {', `  ${line}`, '}', 'module.exports = { a };'].join('\n');

  it('FIRES: marker text inside a string on the same line is not a comment', async () => {
    assert.deepStrictEqual((await scan(one(`const m = "// sql-ok: x"; ${Q}`))).map((f) => f.line), [2]);
  });

  it('FIRES: marker text inside the query template itself is not a comment', async () => {
    const found = await scan(one('await db.query(`SELECT * FROM u WHERE id = ${req.query.id} // sql-ok: x`);'));
    assert.deepStrictEqual(found.map((f) => f.line), [2]);
  });

  it('FIRES: `sql-ok` inside a URL string is not a comment', async () => {
    assert.deepStrictEqual((await scan(one(`const u = "http://sql-ok: x"; ${Q}`))).map((f) => f.line), [2]);
  });

  it('QUIET: a block comment marker with a reason is accepted', async () => {
    assert.deepStrictEqual(await scan(one(`${Q} /* sql-ok: id validated upstream */`)), []);
  });

  it('FIRES: a bare `sql-ok` does not suppress, and is reported as a warning', async () => {
    const src = THREE.slice();
    src[1] += ' // sql-ok';
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/db.js'), src.join('\n'));
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    const result = makeResult();
    await new DataIntegrityModule().run(result, { projectRoot: tmp });
    const errors = result.checks.filter((c) => !c.passed && c.name.startsWith('data:sql-injection'));
    assert.deepStrictEqual(errors.map((f) => f.line), [2, 3, 4]);
    const warn = result.checks.filter((c) => !c.passed && c.name.startsWith('data:sql-ok-no-reason'));
    assert.strictEqual(warn.length, 1);
    assert.strictEqual(warn[0].severity, 'warning');
    assert.strictEqual(warn[0].line, 2);
  });
});

describe('n-plus-one: `n-plus-one-ok: <reason>` marker', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-npo-ok-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(lines) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/loop.js'), lines.join('\n'));
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    const result = makeResult();
    await new NPlusOneModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => !c.passed && c.name.startsWith('n-plus-one:'));
  }
  const body = (mark1, mark2) => [
    'async function f(prisma, users) {',
    '  for (const u of users) {',
    `    const a = await prisma.order.findMany({ where: { userId: u.id } });${mark1}`,
    `    const b = await prisma.invoice.findMany({ where: { userId: u.id } });${mark2}`,
    '  }',
    '}',
    'module.exports = { f };',
  ];

  it('FIRES: two queries in a loop give two findings (control)', async () => {
    const found = await scan(body('', ''));
    assert.deepStrictEqual(found.map((f) => f.line), [3, 4]);
  });

  it('QUIET: a reasoned marker silences its line; the other still fires', async () => {
    const found = await scan(body(' // n-plus-one-ok: users is capped at 3 upstream', ''));
    assert.deepStrictEqual(found.map((f) => f.line), [4]);
  });

  it('FIRES: a bare marker does not suppress and is reported as a warning', async () => {
    const found = await scan(body(' // n-plus-one-ok', ''));
    assert.deepStrictEqual(found.filter((f) => f.name.startsWith('n-plus-one:query-in-loop')).map((f) => f.line), [3, 4]);
    const warn = found.filter((f) => f.name.startsWith('n-plus-one:ok-no-reason'));
    assert.strictEqual(warn.length, 1);
    assert.strictEqual(warn[0].severity, 'warning');
  });
});
