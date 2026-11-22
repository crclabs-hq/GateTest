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

describe('nPlusOne holdout — offline files (seed, migration, script) warn only where no request reaches them', () => {
  const loop = fn('  for (const r of rows) {\n    await prisma.recipient.create({ data: { name: r.name } });\n  }');
  it('quiet: conventional roots (prisma/seed, db/migrations, apps/<app>/scripts, packages/<pkg>/src/scripts, packages/prisma/seed.js)', async () => {
    for (const file of ['packages/prisma/seed/documents.ts', 'db/knex_migrations/2025-01-01-x.js', 'packages/prisma/seed.js', 'packages/billing/src/scripts/sync.ts', 'apps/web/scripts/migration/migrateToV2.js', 'packages/database/prisma/seed.ts', 'prisma/seed.ts', 'db/migrate/001.js', 'migrations/001.js']) {
      assert.deepStrictEqual(await sev(loop, file), ['warning'], file);
    }
  });
  it('FIRES: the same line in application code, a name that only CONTAINS seed, a singular script dir, a seed stem outside a db dir', async () => {
    for (const file of ['src/server/import.ts', 'src/seed.ts', 'src/medium-account-seed.ts', 'src/seeded-users.ts', 'src/reseed/run.ts', 'src/script/service.ts', 'src/lib/migrate.ts']) {
      assert.deepStrictEqual(await sev(loop, file), ['error'], file);
    }
  });
  it('FIRES: a migration/migrate/scripts/seed directory UNDER an api, app, pages, controllers or server path is a request handler', async () => {
    for (const file of ['src/api/migrate/route.ts', 'app/api/scripts/route.ts', 'apps/web/lib/api/controllers/migration/importFromX.ts', 'apps/web/pages/api/seed/index.ts', 'server/db/migrations/x.ts', 'app/scripts/page.tsx', 'db/seed/route.ts']) {
      assert.deepStrictEqual(await sev(loop, file), ['error'], file);
    }
  });
  it('FIRES: an offline-looking path whose file exports an HTTP handler', async () => {
    const handler = `export async function POST(req) {\n  for (const r of await req.json()) {\n    await prisma.recipient.create({ data: { name: r.name } });\n  }\n}\n`;
    assert.deepStrictEqual(await sev(handler, 'scripts/import.ts'), ['error']);
    const express = `router.post('/x', async (req, res) => {\n  for (const r of rows) {\n    await prisma.recipient.create({ data: { name: r.name } });\n  }\n});\n`;
    assert.deepStrictEqual(await sev(express, 'packages/prisma/seed/x.js'), ['error']);
  });
  it('quiet vs FIRES: a ledger model is offline only by path; a business model named like one fires everywhere', async () => {
    const ledger = fn('  for (const m of steps) {\n    await prisma.appMigration.update({ where: { name: m.name }, data: { done: true } });\n  }');
    assert.deepStrictEqual(await sev(ledger, 'apps/worker/migrations/run.ts'), ['warning']);
    assert.deepStrictEqual(await sev(ledger, 'src/workers/migrationWorker.ts'), ['error']);
    const business = fn('  for (const u of users) {\n    await prisma.accountMigration.findUnique({ where: { userId: u.id } });\n  }');
    assert.deepStrictEqual(await sev(business, 'src/x.ts'), ['error']);
  });
});

describe('nPlusOne holdout — paging loops are proven by structure, never by `take:` alone', () => {
  it('quiet: cursor read from a variable the loop advances, set-based delete of the fetched batch', async () => {
    const body = fn('  let lastId = null;\n  while (true) {\n    const batch = await prisma.poll.findMany({ where: { id: { gt: lastId } }, take: 100 });\n    if (!batch.length) break;\n    lastId = batch[batch.length - 1].id;\n    await prisma.poll.deleteMany({ where: { id: { in: batch.map((p) => p.id) } } });\n  }');
    assert.deepStrictEqual(await sev(body), []);
    assert.ok(await batchedOk(body) >= 2);
  });
  it('quiet: skip advanced by the loop; batch ending the loop (`hasMore`); raw DELETE … LIMIT that ends on its own count', async () => {
    assert.deepStrictEqual(await sev(fn('  let skip = 0;\n  while (true) {\n    const teams = await prisma.team.findMany({ skip, take: 50 });\n    if (teams.length === 0) break;\n    skip += 50;\n  }')), []);
    assert.deepStrictEqual(await sev(fn('  let hasMore = true;\n  while (hasMore) {\n    const b = await prisma.poll.findMany({ take: 100 });\n    hasMore = b.length === 100;\n    await prisma.poll.deleteMany({ where: { id: { in: b.map((x) => x.id) } } });\n  }')), []);
    assert.deepStrictEqual(await sev(fn('  let n = 0;\n  do {\n    n = await prisma.$executeRaw`\n      DELETE FROM t WHERE ctid IN (\n        SELECT ctid FROM t WHERE a < ${cutoff}\n        LIMIT ${BATCH}\n      )\n    `;\n  } while (n >= BATCH);')), []);
  });
  it('quiet: a breadth-first frontier fed from the batch fetched in the loop', async () => {
    assert.deepStrictEqual(await sev(fn('  let frontier = [root];\n  while (frontier.length > 0) {\n    const kids = await prisma.collection.findMany({ where: { parentId: { in: frontier } } });\n    frontier = [];\n    for (const k of kids) {\n      frontier.push(k.id);\n    }\n  }')), []);
  });
  it('FIRES (item 1): `take: 1` / LIMIT 1 on a query that reads the item taken from rows[i], a queue, or a for-of variable', async () => {
    assert.deepStrictEqual(await sev(fn('  let n = 0;\n  while (n < rows.length) {\n    const r = rows[n++];\n    await prisma.user.findUnique({ where: { id: r.userId }, take: 1 });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const x = queue.pop();\n    await prisma.user.findFirst({ where: { id: x.id }, take: 1 });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const x = queue.shift();\n    await prisma.comment.count({ where: { postId: x.id }, take: 1 });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (rows.length) {\n    const r = rows.pop();\n    await db.query("SELECT * FROM b WHERE id = $1 LIMIT 1", [r.id]);\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const r of rows) {\n    for (;;) {\n      await prisma.user.findUnique({ where: { id: r.id }, take: 1 });\n      break;\n    }\n  }')), ['error']);
  });
  it('FIRES: a page marker with no cursor advance and no end on the batch, and page size one', async () => {
    assert.deepStrictEqual(await sev(fn('  while (true) {\n    const b = await prisma.job.findMany({ take: 50 });\n    work(b);\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  let skip = 0;\n  while (true) {\n    const b = await prisma.job.findMany({ take: 1, skip });\n    if (!b.length) break;\n    skip += 1;\n  }')), ['error']);
  });
  it('FIRES (item 2): `in:` of a per-item property, or of a variable derived from the queue element', async () => {
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const x = queue.pop();\n    await prisma.post.deleteMany({ where: { id: { in: x.ids } } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const x = queue.pop();\n    const ids = x.children;\n    await prisma.post.deleteMany({ where: { id: { in: ids } } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const x = queue.pop();\n    const rows = await prisma.post.findMany({ where: { parentId: x.id } });\n    await prisma.post.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });\n  }')), ['error', 'error']);
  });
  it('FIRES: a per-row lookup INSIDE a paging loop (the inner for-of is the loop); a paging loop inside a per-row loop', async () => {
    assert.deepStrictEqual(await sev(fn('  let skip = 0;\n  while (true) {\n    const page = await prisma.user.findMany({ take: 50, skip });\n    if (!page.length) break;\n    skip += 50;\n    for (const u of page) {\n      await prisma.order.findMany({ where: { userId: u.id } });\n    }\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const r of rows) {\n    let skip = 0;\n    while (true) {\n      const b = await prisma.order.findMany({ where: { userId: r.id }, take: 50, skip });\n      if (!b.length) break;\n      skip += 50;\n    }\n  }')), ['error']);
  });
  it('FIRES: a work-queue drain with no page', async () => {
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const id = queue.pop();\n    await prisma.user.findUnique({ where: { id } });\n  }')), ['error']);
  });
});

describe('nPlusOne holdout — a retry bound exempts the retry loop ALONE', () => {
  it('quiet: while (n <= MAX_RETRIES), `attempt < 2 && !done`, for (i < MAX_ATTEMPTS)', async () => {
    assert.deepStrictEqual(await sev(fn('  let n = 0;\n  while (n <= MAX_RETRIES) {\n    const hit = await prisma.group.findFirst({ where: { name } });\n    if (!hit) break;\n    n += 1;\n  }')), []);
    assert.deepStrictEqual(await sev(fn('  let done = null;\n  for (let attempt = 0; attempt < 2 && done === null; attempt++) {\n    done = await prisma.link.findFirst({ where: { c: 1 } });\n  }')), []);
    assert.deepStrictEqual(await sev(fn('  for (let i = 0; i < MAX_ATTEMPTS; i++) {\n    await prisma.user.findFirst({ where: { name } });\n  }')), []);
  });
  it('FIRES (item 3): a retry loop nested in a per-row loop, both loop forms; and a retry bound that also walks the data', async () => {
    assert.deepStrictEqual(await sev(fn('  for (const r of rows) {\n    let retries = 0;\n    while (retries < MAX_RETRIES) {\n      await prisma.user.findUnique({ where: { id: r.id } });\n      retries += 1;\n    }\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const r of rows) {\n    for (let i = 0; i < MAX_ATTEMPTS; i++) {\n      await prisma.user.findUnique({ where: { id: r.id } });\n    }\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (let i = 0; i < MAX_RETRIES && rows[i]; i++) {\n    await prisma.user.findUnique({ where: { id: rows[i].id } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (let i = 0; i < rows.length; i++) {\n    await prisma.user.findFirst({ where: { id: rows[i].id } });\n  }')), ['error']);
  });
});

describe('nPlusOne holdout — Promise.all family', () => {
  it('quiet: Promise.allSettled(rows.map(…)), a comment between, and a map assigned then awaited', async () => {
    assert.deepStrictEqual(await sev(fn('  await Promise.allSettled(\n    rows.map(async (r) => {\n      await prisma.domain.update({ where: { id: r.id }, data: { ok: true } });\n    })\n  );')), []);
    assert.deepStrictEqual(await sev(fn('  const out = await Promise.all(\n    // one per field\n    // eslint-disable-next-line x\n    rows.map(async (r) => {\n      return await prisma.field.upsert({ where: { id: r.id }, create: r, update: r });\n    }),\n  );')), []);
    assert.deepStrictEqual(await sev(fn('  const jobs = rows.map(async (r) => {\n    await knex("m").where({ id: r.id }).update({ cron: 1 });\n  });\n  await Promise.all(jobs);')), []);
  });
  it('FIRES: a map whose promises are never gathered, and an earlier statement\'s Promise.all', async () => {
    assert.deepStrictEqual(await sev(fn('  rows.map(async (r) => {\n    await prisma.user.findUnique({ where: { id: r.id } });\n  });')), ['error']);
    assert.deepStrictEqual(await sev(fn('  await Promise.all(other);\n  rows.map(async (r) => {\n    await prisma.user.findUnique({ where: { id: r.id } });\n  });')), ['error']);
  });
});

describe('nPlusOne holdout — parent chain, polling, row-valued writes', () => {
  it('quiet (warning): walking up a parent chain; FIRES: another variable, and the walk nested in a per-row loop (item 6)', async () => {
    const walk = (extra) => fn(`${extra[0]}  let cur = id;\n  while (cur) {\n    const f = await prisma.folder.findUnique({ where: { id: ${extra[2]} } });\n    cur = f?.parentId ?? null;\n  }\n${extra[1]}`);
    assert.deepStrictEqual(await sev(walk(['', '', 'cur'])), ['warning']);
    assert.deepStrictEqual(await sev(walk(['', '', 'other'])), ['error']);
    assert.deepStrictEqual(await sev(walk(['  for (const id of ids) {\n', '  }\n', 'cur'])), ['error']);
  });
  it('quiet (warning): a daemon loop that sleeps and reads no item; FIRES: with no timer, taking an item per pass even with a sleep, nested in a row loop (item 6)', async () => {
    assert.deepStrictEqual(await sev(fn('  while (true) {\n    const subs = await prisma.rssSubscription.findMany({ where: { a: 1 } });\n    await delay(5000);\n  }')), ['warning']);
    assert.deepStrictEqual(await sev(fn('  while (more) {\n    const subs = await prisma.rssSubscription.findMany({ where: { a: 1 } });\n    more = subs.length > 0;\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    const x = queue.shift();\n    await prisma.user.findUnique({ where: { id: x.id } });\n    await sleep(10);\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (queue.length) {\n    queue.shift();\n    await prisma.audit.count();\n    await sleep(10);\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const r of rows) {\n    while (true) {\n      await prisma.rssSubscription.findMany({ where: { a: 1 } });\n      await delay(5);\n    }\n  }')), ['error']);
  });
  it('quiet (warning): update whose values come from the row; FIRES: constant data (updateMany), deleteMany per row, and a `where` that runs another query (item 6)', async () => {
    assert.deepStrictEqual(await sev(fn('  for (const t of rows) {\n    await prisma.tag.update({ where: { id: t.id }, data: { name: t.name } });\n  }')), ['warning']);
    assert.deepStrictEqual(await sev(fn('  for (const l of rows) {\n    await prisma.link.update({ where: { id: l.id }, data: { image: null, pdf: null } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const l of rows) {\n    await prisma.link.deleteMany({ where: { collectionId: l.id } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (const t of rows) {\n    await prisma.tag.update({ where: { id: (await prisma.tag.findFirst({ where: { n: t.name } })).id }, data: { name: t.name } });\n  }')), ['error']);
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
});
