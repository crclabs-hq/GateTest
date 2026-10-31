// Control pairs: a query is "in a loop" only when it is lexically inside the
// body of a loop (or an iteration callback) in the SAME function. Synthetic
// fixtures reproducing idioms measured on a large TypeScript repo (5 of 7
// blocking hits were wrong: a braceless `for` borrowed the next `{`, which
// was a `try {` or a different function).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const NPlusOneModule = require('../src/modules/n-plus-one');

async function findings(body, file = 'src/x.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-n1-scope-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, file), body);
    const checks = [];
    await new NPlusOneModule().run({ addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => /query-in-loop/.test(c.name)).map((c) => ({ line: c.line, loopStart: c.loopStart, severity: c.severity }));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const src = (...l) => l.join('\n');

describe('nPlusOne — loop scope', () => {
  it('fires: per-row SELECT inside a real for-of', async () => {
    const f = await findings(src(
      'export async function load(users) {',
      '  for (const u of users) {',
      '    const rows = await db.select().from(orders).where(eq(orders.userId, u.id));',
      '  }',
      '}'));
    assert.deepStrictEqual(f, [{ line: 3, loopStart: 2, severity: 'error' }]);
  });

  it('fires: per-row query inside for await', async () => {
    const f = await findings(src(
      'export async function load(stream) {',
      '  for await (const u of stream) {',
      '    await db.select().from(orders).where(eq(orders.userId, u.id));',
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('fires: per-row query inside .map(async ...)', async () => {
    const f = await findings(src(
      'export async function load(users) {',
      '  return users.map(async (u) => {',
      '    return await prisma.order.findMany({ where: { userId: u.id } });',
      '  });',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('fires: braceless for whose single statement is the query', async () => {
    const f = await findings(src(
      'export async function load(users) {',
      '  for (const u of users)',
      '    await prisma.order.findMany({ where: { userId: u.id } });',
      '}'));
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].loopStart, 2);
  });

  it('quiet: query inside try/catch after a braceless for, no loop around it', async () => {
    assert.deepStrictEqual(await findings(src(
      'export async function run(items) {',
      '  for (const i of items) total += i.n;',
      '  try {',
      '    const r = await prisma.order.findMany({ where: { open: true } });',
      '  } catch (err) {',
      '    await prisma.log.create({ data: { err: String(err) } });',
      '  }',
      '}')), []);
  });

  it('quiet: braceless for over a multi-line header does not borrow the next block', async () => {
    assert.deepStrictEqual(await findings(src(
      'export async function run(items) {',
      '  for (const i of items.filter(',
      '    (x) => x.ok))',
      '    count++;',
      '  try {',
      '    await prisma.order.findMany({ where: { open: true } });',
      '  } catch (err) {',
      '    throw err;',
      '  }',
      '}')), []);
  });

  it('quiet: do { } while (cond); leaves the code after it outside the loop', async () => {
    assert.deepStrictEqual(await findings(src(
      'export async function run() {',
      '  let n = 0;',
      '  do { n += 1; } while (n < 3);',
      '  await prisma.order.findMany({ where: { open: true } });',
      '}')), []);
  });

  it('quiet: query in function B while the loop is in function A', async () => {
    assert.deepStrictEqual(await findings(src(
      'export function a(items) {',
      '  for (const i of items) total += i.n;',
      '  return total;',
      '}',
      'export async function b() {',
      '  return await prisma.order.findMany({ where: { open: true } });',
      '}')), []);
  });

  it('quiet: chunked bulk insert, numeric step', async () => {
    assert.deepStrictEqual(await findings(src(
      'export async function save(rows) {',
      '  for (let i = 0; i < rows.length; i += 500) {',
      '    await db.insert(events).values(rows.slice(i, i + 500));',
      '  }',
      '}')), []);
  });

  it('quiet: loop over a chunks array, one set-based insert per chunk', async () => {
    assert.deepStrictEqual(await findings(src(
      'export async function save(rows) {',
      '  const chunks = splitRows(rows);',
      '  for (const part of chunks) {',
      '    await db.insert(events).values(part);',
      '  }',
      '}')), []);
  });

  it('quiet: bounded batch delete, one IN-list statement per pass', async () => {
    assert.deepStrictEqual(await findings(src(
      'export async function purge() {',
      '  while (true) {',
      '    const r = await pool.query(`DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE done LIMIT 1000)`);',
      '    if (r.rowCount === 0) break;',
      '  }',
      '}')), []);
  });

  it('fires: destructuring in the loop header does not end the loop early', async () => {
    const f = await findings(src(
      'export async function load(rows) {',
      '  for (const { id, name } of rows) {',
      '    await prisma.order.findMany({ where: { userId: id } });',
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('quiet: query inside a deferred test callback registered in a for loop', async () => {
    assert.deepStrictEqual(await findings(src(
      'for (const { label } of fixtures) {',
      '  describe(label, () => {',
      '    it("creates", async () => {',
      '      await prisma.order.create({ data: { id: 1 } });',
      '    });',
      '  });',
      '}'), 'src/x.test.ts'), []);
  });

  it('fires (pair): a non-deferred callback inside a for loop is still per-iteration', async () => {
    const f = await findings(src(
      'export async function load(rows) {',
      '  for (const r of rows) {',
      '    await withTx(async (tx) => {',
      '      await prisma.order.create({ data: { id: r.id } });',
      '    });',
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('fires (pair): a numeric step is not chunking when the query is still per-row', async () => {
    const f = await findings(src(
      'export async function load(rows) {',
      '  for (let i = 0; i < rows.length; i += 10) {',
      "    await db.query('SELECT * FROM users WHERE id = $1', [rows[i].id]);",
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('quiet (pair): the same numeric step with a slice passed to an ANY() statement', async () => {
    assert.deepStrictEqual(await findings(src(
      'export async function load(rows) {',
      '  for (let i = 0; i < rows.length; i += 10) {',
      "    await db.query('SELECT * FROM users WHERE id = ANY($1)', [rows.slice(i, i + 10)]);",
      '  }',
      '}')), []);
  });

  it('fires (pair): a function declared in the loop AND called in it is per-iteration', async () => {
    const f = await findings(src(
      'export async function load(rows) {',
      '  for (const r of rows) {',
      '    async function q() {',
      "      await db.query('SELECT * FROM users WHERE id = $1', [r.id]);",
      '    }',
      '    await q();',
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('quiet (pair): a function declared in the loop and never called there is deferred', async () => {
    // pushed, so the loop names it again: reported
    assert.strictEqual((await findings(src(
      'export function make(rows) {',
      '  const out = [];',
      '  for (const r of rows) {',
      '    async function q() {',
      "      await db.query('SELECT * FROM users WHERE id = $1', [r.id]);",
      '    }',
      '    out.push(q);',
      '  }',
      '  return out;',
      '}'))).length, 1);
    assert.deepStrictEqual(await findings(src(
      'export function make(rows) {',
      '  for (const r of rows) {',
      '    async function q() {',
      "      await db.query('SELECT * FROM users WHERE id = $1', [1]);",
      '    }',
      '  }',
      '}')), []);
  });

  it('fires (pair): test(async …) in a loop in production code is just a call', async () => {
    const f = await findings(src(
      'export async function load(rows) {',
      '  for (const r of rows) {',
      '    test(async () => {',
      "      await db.query('SELECT * FROM users WHERE id = $1', [r.id]);",
      '    });',
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('quiet (pair): the same test(async …) in a test file is deferred', async () => {
    assert.deepStrictEqual(await findings(src(
      'for (const r of rows) {',
      '  test("x", async () => {',
      "    await db.query('SELECT * FROM users WHERE id = $1', [r.id]);",
      '  });',
      '}'), 'src/x.test.ts'), []);
  });

  it('fires (pair): per-row query over a chunks array without a set-based statement', async () => {
    const f = await findings(src(
      'export async function load(chunks) {',
      '  for (const part of chunks) {',
      '    await db.select().from(orders).where(eq(orders.id, part.id));',
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });

  it('fires (pair): per-row delete in a while loop, no set-based statement', async () => {
    const f = await findings(src(
      'export async function purge(queue) {',
      '  while (queue.length) {',
      '    const id = queue.pop();',
      '    await pool.query(`DELETE FROM jobs WHERE id = $1`, [id]);',
      '  }',
      '}'));
    assert.strictEqual(f.length, 1);
  });
});
