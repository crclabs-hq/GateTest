// Control pairs for the shapes `n-plus-one:query-in-loop` over-fired on in the
// 20-repo holdout (97 blocking, 0 judged true; documenso, linkwarden, papermark,
// rallly, seerr, uptime-kuma). For every shape: the real line that must stop
// blocking, and beside it the genuine N+1 that must still fire as an error.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const NPlusOneModule = require('../src/modules/n-plus-one');

async function run(body, file = 'src/x.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-n1-holdout-'));
  try {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
    const checks = [];
    await new NPlusOneModule().run({ addCheck(n, p, d = {}) { checks.push({ name: n, ...d }); } }, { projectRoot: root });
    return checks;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const sev = async (body, file) => (await run(body, file)).filter((c) => /query-in-loop/.test(c.name)).map((c) => c.severity);
const batchedOk = async (body, file) => (await run(body, file)).filter((c) => /batched-ok/.test(c.name)).length;
const fn = (inner) => `export async function f(rows) {\n${inner}\n}\n`;

describe('nPlusOne holdout — offline files (seed, migration, script) warn', () => {
  const loop = fn('  for (const r of rows) {\n    await prisma.recipient.create({ data: { name: r.name } });\n  }');
  it('quiet: prisma/seed/, migrations/, a seed-named stem, a nested scripts/ dir', async () => {
    for (const file of ['packages/prisma/seed/documents.ts', 'db/knex_migrations/2025-01-01-x.js', 'packages/prisma/seed.js', 'packages/billing/src/scripts/sync.ts', 'packages/prisma/seed/medium-account-seed.ts', 'packages/prisma/medium-account-seed.ts']) {
      assert.deepStrictEqual(await sev(loop, file), ['warning'], file);
    }
  });
  it('fires: the same line in application code, and in a name that only CONTAINS seed', async () => {
    for (const file of ['src/server/import.ts', 'src/seed.ts', 'src/medium-account-seed.ts', 'src/seeded-users.ts', 'src/reseed/run.ts', 'src/preseedings/x.ts']) {
      assert.deepStrictEqual(await sev(loop, file), ['error'], file);
    }
  });
});

describe('nPlusOne holdout — paging loops are the batching', () => {
  it('quiet: while(true) { findMany({ take }) … deleteMany({ id: { in: ids } }) }', async () => {
    const body = fn('  while (true) {\n    const batch = await prisma.poll.findMany({ where: { deleted: true }, select: { id: true }, take: 100 });\n    if (!batch.length) break;\n    const ids = batch.map((p) => p.id);\n    await prisma.poll.deleteMany({ where: { id: { in: ids } } });\n  }');
    assert.deepStrictEqual(await sev(body), []);
    assert.ok(await batchedOk(body) >= 2);
  });
  it('quiet: a count per page and a raw DELETE … LIMIT in a do/while', async () => {
    assert.deepStrictEqual(await sev(fn('  let n = 0;\n  do {\n    n = await prisma.$executeRaw`\n      DELETE FROM t WHERE ctid IN (\n        SELECT ctid FROM t WHERE a < ${cutoff}\n        LIMIT ${BATCH}\n      )\n    `;\n  } while (n >= BATCH);')), []);
  });
  it('quiet: a breadth-first frontier asked for as one `in` set per level', async () => {
    assert.deepStrictEqual(await sev(fn('  let frontier = [root];\n  while (frontier.length > 0) {\n    const kids = await prisma.collection.findMany({ where: { parentId: { in: frontier } } });\n    frontier = kids.map((k) => k.id);\n  }')), []);
  });
  it('fires: a queue drained one id at a time (no page, no set)', async () => {
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const id = queue.pop();\n    await prisma.user.findUnique({ where: { id } });\n  }')), ['error']);
  });
  it('fires: a per-row lookup INSIDE a paging loop (the inner for-of is the loop)', async () => {
    assert.deepStrictEqual(await sev(fn('  while (true) {\n    const page = await prisma.user.findMany({ take: 50 });\n    for (const u of page) {\n      await prisma.order.findMany({ where: { userId: u.id } });\n    }\n  }')), ['error']);
  });
});

describe('nPlusOne holdout — retries are a constant', () => {
  it('quiet: while (n <= MAX_RETRIES) and `attempt < 2 && !done`', async () => {
    assert.deepStrictEqual(await sev(fn('  let n = 0;\n  while (n <= MAX_RETRIES) {\n    const hit = await prisma.group.findFirst({ where: { name } });\n    if (!hit) break;\n    n += 1;\n  }')), []);
    assert.deepStrictEqual(await sev(fn('  let done = null;\n  for (let attempt = 0; attempt < 2 && done === null; attempt++) {\n    done = await prisma.link.findFirst({ where: { c: 1 } });\n  }')), []);
  });
  it('fires: a counter bounded by the data (`i < rows.length`) and a while over a data counter', async () => {
    assert.deepStrictEqual(await sev(fn('  for (let i = 0; i < rows.length; i++) {\n    await prisma.user.findFirst({ where: { id: rows[i].id } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  let i = 0;\n  while (i < rows.length) {\n    await prisma.user.findFirst({ where: { id: rows[i].id } });\n    i += 1;\n  }')), ['error']);
  });
});

describe('nPlusOne holdout — Promise.all family', () => {
  it('quiet: Promise.allSettled(rows.map(…)), a comment between, and a map assigned then awaited', async () => {
    assert.deepStrictEqual(await sev(fn('  await Promise.allSettled(\n    rows.map(async (r) => {\n      await prisma.domain.update({ where: { id: r.id }, data: { ok: true } });\n    })\n  );')), []);
    assert.deepStrictEqual(await sev(fn('  const out = await Promise.all(\n    // one per field\n    // eslint-disable-next-line x\n    rows.map(async (r) => {\n      return await prisma.field.upsert({ where: { id: r.id }, create: r, update: r });\n    }),\n  );')), []);
    assert.deepStrictEqual(await sev(fn('  const jobs = rows.map(async (r) => {\n    await knex("m").where({ id: r.id }).update({ cron: 1 });\n  });\n  await Promise.all(jobs);')), []);
  });
  it('fires: a map whose promises are never gathered, and an earlier statement\'s Promise.all', async () => {
    assert.deepStrictEqual(await sev(fn('  rows.map(async (r) => {\n    await prisma.user.findUnique({ where: { id: r.id } });\n  });')), ['error']);
    assert.deepStrictEqual(await sev(fn('  await Promise.all(other);\n  rows.map(async (r) => {\n    await prisma.user.findUnique({ where: { id: r.id } });\n  });')), ['error']);
  });
});

describe('nPlusOne holdout — migration ledger, parent chain, polling, row-dependent writes', () => {
  it('quiet (warning): a write to a migrations table, once per migration step', async () => {
    assert.deepStrictEqual(await sev(fn('  for (const m of steps) {\n    await prisma.appMigration.update({ where: { name: m.name }, data: { done: true } });\n  }')), ['warning']);
  });
  it('quiet (warning): walking up a parent chain; fires: a read of a variable that is not the chain', async () => {
    assert.deepStrictEqual(await sev(fn('  let cur = id;\n  while (cur) {\n    const f = await prisma.folder.findUnique({ where: { id: cur } });\n    cur = f?.parentId ?? null;\n  }')), ['warning']);
    assert.deepStrictEqual(await sev(fn('  let cur = id;\n  while (cur) {\n    const f = await prisma.folder.findUnique({ where: { id: other } });\n    cur = f?.parentId ?? null;\n  }')), ['error']);
  });
  it('quiet (warning): a daemon loop that sleeps between passes; fires: the same loop without a timer', async () => {
    assert.deepStrictEqual(await sev(fn('  while (true) {\n    const subs = await prisma.rssSubscription.findMany({ where: { a: 1 } });\n    await delay(5000);\n  }')), ['warning']);
    assert.deepStrictEqual(await sev(fn('  while (more) {\n    const subs = await prisma.rssSubscription.findMany({ where: { a: 1 } });\n    more = subs.length > 0;\n  }')), ['error']);
  });
  it('quiet (warning): update whose values come from the row; fires: constant data over many ids (updateMany) and per-row reads', async () => {
    assert.deepStrictEqual(await sev(fn('  for (const t of rows) {\n    await prisma.tag.update({ where: { id: t.id }, data: { name: t.name } });\n  }')), ['warning']);
    assert.deepStrictEqual(await sev(fn('  for (const l of rows) {\n    await prisma.link.update({ where: { id: l.id }, data: { image: null, pdf: null } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const l of rows) {\n    await prisma.link.deleteMany({ where: { collectionId: l.id } });\n  }')), ['error']);
  });
});

describe('nPlusOne holdout — the genuine N+1 shapes keep blocking (fire controls)', () => {
  it('ORM call in a for-of over query results', async () => {
    assert.deepStrictEqual(await sev(fn('  const users = await prisma.user.findMany();\n  for (const u of users) {\n    const orders = await prisma.order.findMany({ where: { userId: u.id } });\n  }')), ['error']);
  });
  it('`await db.query` in forEach / map without Promise.all', async () => {
    assert.deepStrictEqual(await sev(fn('  rows.forEach(async (r) => {\n    await db.query(`SELECT * FROM t WHERE id = $1`, [r.id]);\n  });')), ['error']);
    assert.deepStrictEqual(await sev(fn('  const out = rows.map(async (r) => {\n    return await db.query(`SELECT * FROM t WHERE id = $1`, [r.id]);\n  });')), ['error']);
  });
  it('nested relation fetch per row; Mongoose/Sequelize model call per row; knex per row', async () => {
    assert.deepStrictEqual(await sev(fn('  for (const post of posts) {\n    for (const c of post.comments) {\n      await prisma.user.findUnique({ where: { id: c.authorId } });\n    }\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const r of rows) {\n    const u = await User.findOne({ _id: r.userId });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn("  for (const r of rows) {\n    const u = await db('users').where({ id: r.userId }).first();\n  }")), ['error']);
  });
  it('a per-row lookup from the status-page shape (redbean R.findOne is a client; Model-cased call) fires', async () => {
    assert.deepStrictEqual(await sev(fn('  for (const m of monitors) {\n    const hb = await Heartbeat.findOne({ where: { monitorId: m.id } });\n  }')), ['error']);
  });
});
