// Control pairs: a query in a loop over a collection bounded IN THE LOOP'S OWN
// iterable expression is a warning, not a verdict; unknown or request-scaled
// sources stay blocking. (Tallrig main 8cf6e5ab5: 5 of 5 sampled blocking
// findings were small bounded sets.)
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const NPlusOneModule = require('../src/modules/n-plus-one');

async function sev(body, file = 'src/x.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-n1-bound-'));
  try {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
    const checks = [];
    await new NPlusOneModule().run({ addCheck(n, p, d = {}) { checks.push({ name: n, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => /query-in-loop/.test(c.name)).map((c) => c.severity);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const wrap = (loop, q = 'await db.query(`SELECT * FROM t WHERE id = $1`, [x]);') =>
  `export async function f(req) {\n  ${loop} {\n    ${q}\n  }\n}\n`;

describe('nPlusOne — bounded iterables are warnings', () => {
  it('warns: literal array', async () => {
    assert.deepStrictEqual(await sev(wrap("for (const lane of ['a','b','c'])")), ['warning']);
  });
  it('warns: literal limit(10) on the iterable', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const r of (await db.select().from(t).limit(10)))', 'await db.update(t).set({ a: 1 }).where(eq(t.id, r.id));')), ['warning']);
  });
  it('warns: slice(0, 5) on a callback receiver', async () => {
    assert.deepStrictEqual(await sev('export async function f(rows) {\n  rows.slice(0, 5).forEach(async (r) => {\n    await db.query(`SELECT a FROM t WHERE id = $1`, [r.id]);\n  });\n}\n'), ['warning']);
  });
  it('warns: loop in an offline script over an unknown list', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const id of ids)'), 'scripts/backfill.ts'), ['warning']);
  });
});

describe('nPlusOne — unbounded or unknown iterables still block', () => {
  it('fires: request body array', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const id of req.body.ids)')), ['error']);
  });
  it('fires: request body array even inside scripts/', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const id of req.body.ids)'), 'scripts/x.ts'), ['error']);
  });
  it('fires: database result with no limit', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const u of await db.select().from(users))', 'await db.query(`SELECT * FROM o WHERE u = $1`, [u.id]);')), ['error']);
  });
  it('fires: limit above 100', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const u of await db.select().from(users).limit(5000))')), ['error']);
  });
  it('fires: array with spread of unknown', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const u of [...users])')), ['error']);
  });
  it('fires: unknown identifier in src', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const u of users)')), ['error']);
  });
  it('fires: nested loop, bounded inner under an unbounded outer', async () => {
    assert.deepStrictEqual(await sev('export async function f(users) {\n  for (const u of users) {\n    for (const k of [1, 2, 3]) {\n      await db.query(`SELECT a FROM t WHERE id = $1`, [k]);\n    }\n  }\n}\n'), ['error']);
  });
  it('warns: nested loop, every iterable bounded', async () => {
    assert.deepStrictEqual(await sev('export async function f() {\n  for (const u of [1, 2]) {\n    for (const k of [1, 2, 3]) {\n      await db.query(`SELECT a FROM t WHERE id = $1`, [k]);\n    }\n  }\n}\n'), ['warning']);
  });
  it('fires: pagination while(true) around a sliced page', async () => {
    assert.deepStrictEqual(await sev('export async function f() {\n  while (true) {\n    const rows = await db.select().from(t).limit(100).offset(0);\n    for (const r of rows.slice(0, 100)) {\n      await db.query(`SELECT a FROM t WHERE id = $1`, [r.id]);\n    }\n  }\n}\n'), ['error', 'error']);
  });
  it('fires: object spread in Object.entries / Object.keys', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const [k] of Object.entries({ a: 1, ...all }))')), ['error']);
    assert.deepStrictEqual(await sev(wrap('for (const k of Object.keys({ ...inp }))')), ['error']);
  });
  it('fires: limit not on the final expression', async () => {
    assert.deepStrictEqual(await sev(wrap('for (const r of await db.select().from(t).limit(10).union(all))')), ['error']);
    assert.deepStrictEqual(await sev(wrap('for (const r of await db.select().from(t).limit(10).then(rowsOf))')), ['error']);
  });
});
