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
const { assertNotSuperlinear } = require('./helpers/bounded-work');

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

describe('nPlusOne holdout — unknown means per-item (second review)', () => {
  // Each pair: the paging loop whose item comes from a source the module has no name for (must fire), and
  // the same loop fed only by the fetched batch / a literal / a loop-invariant (must stay quiet).
  const paged = (pre, fetchWhere, tail) => fn(`${pre}  let skip = 0;\n  while (true) {\n    ${tail[0]}\n    const b = await prisma.t.findMany({ where: ${fetchWhere}, take: 20, skip });\n    if (b.length < 20) break;\n    skip += 20;\n  }`);
  it('FIRES: the item comes from a helper, an iterator, dequeue, slice()[0], a destructuring, or a multi-hop alias', async () => {
    const sources = [
      'const u = await nextUser();',
      'const u = it.next().value;',
      'const u = q.dequeue();',
      'const u = rows.slice(n, n + 1)[0];',
      'const { value: u } = await gen.next();',
      'const a = it.next().value; const b = a; const c = b; const u = c;',
      'const {\n      id: uid,\n      name\n    } = it.next().value; const u = { id: uid };',
    ];
    for (const src of sources) {
      assert.deepStrictEqual(await sev(paged('', '{ userId: u.id }', [src])), ['error'], src);
    }
  });
  it('quiet twins: the same fetch reading a literal, a loop-invariant, or nothing per-item', async () => {
    assert.deepStrictEqual(await sev(paged('', '{ userId: 7 }', [''])), []);
    assert.deepStrictEqual(await sev(paged('', '{ userId: tenantId }', [''])), []);
    assert.deepStrictEqual(await sev(paged('', '{ userId: Math.max(tenantId, 1) }', [''])), []);
  });
  it('FIRES: the cursor is reset (`skip = 0`) or taken from the per-item value; quiet: from the fetched batch', async () => {
    assert.deepStrictEqual(await sev(fn('  let skip = 0;\n  while (true) {\n    const u = nextUser();\n    if (!u) return;\n    await prisma.order.findMany({ where: { userId: u.id }, take: 20, skip });\n    skip = 0;\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  let cursor = null;\n  while (true) {\n    const item = it.next().value;\n    if (!item) break;\n    await prisma.t.findMany({ where: { userId: item.id }, take: 10, cursor: { id: cursor } });\n    cursor = item.id;\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  let cursor = null;\n  while (true) {\n    const batch = await prisma.t.findMany({ take: 10, cursor: { id: cursor } });\n    if (!batch.length) break;\n    cursor = batch.at(-1).id;\n  }')), []);
  });
  it('FIRES: the page size is not a literal above 1 (`one`, `TAKE = 1`, an imported name, take: 2 per item); quiet: literal / const above 1', async () => {
    const loop = (size, pre = '') => `${pre}export async function f(it) {\n  let skip = 0;\n  let x;\n  while ((x = it.next().value)) {\n    await prisma.t.findMany({ where: { id: x.id }, take: ${size}, skip });\n    skip += 1;\n  }\n}\n`;
    for (const [size, pre] of [['one', 'const one = 1;\n'], ['TAKE', 'const TAKE = 1;\n'], ['PAGE', "import { PAGE } from './c';\n"], ['2', '']]) {
      assert.deepStrictEqual(await sev(loop(size, pre)), ['error'], size);
    }
    const free = (size, pre) => `${pre}export async function f() {\n  let skip = 0;\n  while (true) {\n    const b = await prisma.t.findMany({ take: ${size}, skip });\n    if (!b.length) break;\n    skip += 100;\n  }\n}\n`;
    assert.deepStrictEqual(await sev(free('100', '')), []);
    assert.deepStrictEqual(await sev(free('PAGE_SIZE', 'const PAGE_SIZE = 250;\n')), []);
    assert.deepStrictEqual(await sev(free('PAGE_SIZE', "import { PAGE_SIZE } from './c';\n")), ['error']);
    assert.deepStrictEqual(await sev(free('one', 'const one = 1;\n')), ['error']);
  });
  it('FIRES: the loop ends on some OTHER `.length`; quiet: on this query\'s own result', async () => {
    assert.deepStrictEqual(await sev(fn('  while (true) {\n    const b = await prisma.t.findMany({ take: 50 });\n    if (other.length === 0) break;\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (true) {\n    const b = await prisma.t.findMany({ take: 50 });\n    if (b.length === 0) break;\n  }')), []);
  });
  it('FIRES: poll / parent walk whose query reads a per-item value taken from an iterator, with the same shape quiet beside it', async () => {
    assert.deepStrictEqual(await sev(fn('  let r;\n  while ((r = it.next().value)) {\n    await prisma.user.findUnique({ where: { id: r.id } });\n    await sleep(100);\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  for (;;) {\n    const { value, done } = await gen.next();\n    if (done) break;\n    await prisma.user.findUnique({ where: { id: value.id } });\n    await delay(10);\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  let parent;\n  let r;\n  while ((r = it.next().value)) {\n    parent = r.parentId;\n    await prisma.node.findUnique({ where: { id: parent } });\n  }')), ['error']);
    assert.deepStrictEqual(await sev(fn('  while (true) {\n    await prisma.job.findMany({ where: { open: true } });\n    await sleep(100);\n  }')), ['warning']);
  });
  it('FIRES: any framework handler in the file makes it not offline (fastify, hono, koa, elysia, nitro, remix, lambda, sockets, createServer, listen); quiet: the same file without one', async () => {
    const body = (handler) => `${handler}\nexport async function seed(users) {\n  for (const u of users) {\n    await prisma.order.findMany({ where: { userId: u.id } });\n  }\n}\n`;
    const handlers = [
      "fastify.get('/users', async () => 1);",
      "app.post('/x', (c) => c.json(1));",
      "router.use('/y', mw);",
      "server.route('/z', h);",
      'export default defineEventHandler(async () => 1);',
      'export const loader = async () => 1;',
      'exports.handler = async () => 1;',
      "io.on('connection', (s) => 1);",
      'const s = http.createServer(app);',
      'app.listen(3000);',
    ];
    for (const h of handlers) assert.deepStrictEqual(await sev(body(h), 'Scripts/server.ts'), ['error'], h);
    assert.deepStrictEqual(await sev(body(''), 'prisma/seed.ts'), ['warning']);
  });
});

// Growth, not an absolute ceiling (merge-train preview: a 1000 ms CPU bound took 1465 ms on a loaded runner). `build(n)` returns the
// source at scale n (about a quarter of the old 1 MB cases, so the file stays far under its timeout); the work at 4x the scale must cost under 4^1.5 (8x; linear is 4x, a quadratic read 16x). The 10 s guard is a hang guard.
const HANG_GUARD_MS = 10000;
const grows = async (label, big, build) => {
  const m = await assertNotSuperlinear(assert, label, (n) => { const code = build(n); return () => run(code); }, { sizes: [Math.max(2, Math.round(big / 16)), Math.round(big / 4)], maxEscalation: 1 });
  assert.ok(m.tLarge < HANG_GUARD_MS, `${label} took ${m.tLarge.toFixed(0)} ms of CPU`);
};

describe('nPlusOne holdout — speed (Doctrine 14): per-loop analysis is computed once', () => {
  const q = 'await prisma.user.findUnique({ where: { id: x.id } });\n';
  it('160 loops, each with 90 chained assignments and 90 queries (about 1 MB) grow linearly', async () => {
    await grows('160 loops of chained assignments', 160, (n) => {
      let code = 'export async function f(rows){\n';
      for (let l = 0; l < n; l += 1) {
        code += 'for (const x of rows) {\nlet a0 = x.id;\n';
        for (let i = 1; i <= 90; i += 1) code += `let a${i} = a${i - 1};\n`;
        for (let i = 0; i < 90; i += 1) code += `await prisma.user.findUnique({ where: { id: a${i} } });\n`;
        code += '}\n';
      }
      return `${code}}\n`;
    });
  });
  it('the same weight in while loops with iterators, deep nesting, one loop with 400 queries, 300 loops', async () => {
    await grows('while loops with iterators', 160, (n) => {
      let w = 'export async function f(it){\n';
      for (let l = 0; l < n; l += 1) {
        w += `let r${l};\nwhile ((r${l} = it.next().value)) {\nlet a0 = r${l}.id;\n`;
        for (let i = 1; i <= 90; i += 1) w += `a0 = a${i - 1 > 0 ? i - 1 : 0} ;\nlet a${i} = a0;\n`;
        for (let i = 0; i < 90; i += 1) w += `await prisma.user.findUnique({ where: { id: a${i} } });\n`;
        w += '}\n';
      }
      return `${w}}\n`;
    });
    await grows('120 nested loops', 120, (n) => {
      let nest = 'export async function f(y){\n';
      for (let i = 0; i < n; i += 1) nest += `for (const x${i} of y) {\n`;
      nest += q.replace('x.id', 'x1.id');
      for (let i = 0; i < n; i += 1) nest += '}\n';
      return `${nest}}\n`;
    });
    await grows('one loop with 400 queries', 400, (n) => {
      let many = 'export async function f(){\nlet i = 0;\nwhile (true) {\n';
      for (let i = 0; i < n; i += 1) many += q.replace('x.id', `x${i}.id`);
      return `${many}}\n}\n`;
    });
    await grows('300 loops', 300, (n) => {
      let loops = 'export async function f(){\n';
      for (let i = 0; i < n; i += 1) loops += `while (it${i}.next()) {\nconst v${i} = it${i}.next().value;\n${q}}\n`;
      return `${loops}}\n`;
    });
  });
});

// ---- Third review: six CLASSES of per-item state the proof of "paging, not per-row" could not see ------
// Each FIRES control is a real per-row query that ran quiet or as a warning; the quiet twin beside it is the
// legitimate form of the same structure.
const sigFn = (sig, body) => `export async function f(${sig}) {\n${body}\n}\n`;
const ERR = ['error'];

describe('nPlusOne holdout — class 1: per-item state hidden in a member, an element, a default or `this`', () => {
  const hidden = (decl, step, where, sig = 'users, opts') => sigFn(sig, `  let kk = 0;\n  let skip = 0;\n${decl}  while (kk < users.length) {\n    ${step}\n    kk += 1;\n    await prisma.t.findMany({ where: ${where}, take: 50, skip });\n    skip += 50;\n  }`);
  it('FIRES: a property, element, computed key, Object.assign, compound member write or member ++ carries the item into the where', async () => {
    const cases = [
      ['  const state = { cur: null };\n', 'state.cur = users[kk];', '{ userId: state.cur.id }'],
      ['  const o = {};\n', "o['cur'] = users[kk];", '{ userId: o.cur.id }'],
      ['  const ids = [];\n', 'ids[0] = users[kk].id;', '{ id: { in: ids } }'],
      ['  const cond = {};\n', 'Object.assign(cond, users[kk]);', '{ id: cond.id }'],
      ['  const s = { n: 0 };\n', 's.n += users[kk].id;', '{ id: s.n }'],
      ['  const s = { n: 0 };\n', 's.n++;', '{ id: s.n }'],
      ['  const state = { items: [] };\n', 'state.items.push(users[kk]);', '{ userId: state.items[0].id }'],
      ['  const state = {};\n', 'advance(state, users);', '{ userId: state.cur.id }'],
    ];
    for (const [decl, step, where] of cases) assert.deepStrictEqual(await sev(hidden(decl, step, where)), ERR, step);
  });
  it('FIRES: a destructuring default that reads the item; `this.cur`; an iterator whose `next()` / `hasNext()` we cannot see', async () => {
    assert.deepStrictEqual(await sev(hidden('', 'const { id = users[kk].id } = opts;', '{ id }')), ERR);
    const cls = 'class A {\n  async f(users) {\n    let kk = 0;\n    let skip = 0;\n    while (kk < users.length) {\n      this.cur = users[kk];\n      kk += 1;\n      await prisma.t.findMany({ where: { userId: this.cur.id }, take: 50, skip });\n      skip += 50;\n    }\n  }\n}\n';
    assert.deepStrictEqual(await sev(cls), ERR);
    assert.deepStrictEqual(await sev(sigFn('it', '  let skip = 0;\n  while (it.hasNext()) {\n    await prisma.t.findMany({ where: { id: it.current.id }, take: 50, skip });\n    skip += 50;\n  }')), ERR);
  });
  it('FIRES: `this` and a module-level `let` read in the where are unknowable', async () => {
    const thisRead = 'class A {\n  async f() {\n    let skip = 0;\n    while (true) {\n      const rows = await prisma.t.findMany({ where: { userId: this.userId }, take: 50, skip });\n      skip += 50;\n      if (!rows.length) break;\n    }\n  }\n}\n';
    assert.deepStrictEqual(await sev(thisRead), ERR);
    const mod = (kw) => `${kw} current = null;\nexport function setUser(u) {\n  current = u;\n}\nexport async function f() {\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { userId: current.id }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) break;\n  }\n}\n`;
    assert.deepStrictEqual(await sev(mod('let')), ERR);
    assert.deepStrictEqual(await sev(mod('var')), ERR);
  });
  it('quiet twins: a parameter nobody writes, a module `const`, a cursor from the fetched batch, the batch handed to a helper', async () => {
    const paged = (where, extra = '') => sigFn('opts', `  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: ${where}, take: 50, skip });\n    ${extra}\n    skip += 50;\n    if (!rows.length) break;\n  }`);
    assert.deepStrictEqual(await sev(paged('{ userId: opts.userId }')), []);
    assert.deepStrictEqual(await sev(`const ACTIVE = 'active';\n${paged('{ status: ACTIVE }')}`), []);
    assert.deepStrictEqual(await sev(paged('{ userId: opts.userId }', 'await notify(rows);')), []);
    assert.deepStrictEqual(await sev(sigFn('', '  let cursor = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { id: { gt: cursor } }, take: 100 });\n    if (!rows.length) break;\n    cursor = rows[rows.length - 1].id;\n    await handle(rows);\n  }')), []);
  });
});

describe('nPlusOne holdout — class 2: a literal index into an array the loop mutates', () => {
  const drain = (read, mut) => sigFn('queue', `  let skip = 0;\n  while (queue.length) {\n    const rows = await prisma.t.findMany({ where: { id: ${read} }, take: 50, skip });\n    skip += 50;\n    ${mut}\n  }`);
  it('FIRES: shift, splice, pop, sort, reverse, fill, copyWithin or a length write changes what `[0]`, `.at(-1)` or the last index names', async () => {
    const cases = [
      ['queue[0].id', 'queue.shift();'], ['queue[0].id', 'queue.splice(0, 1);'], ['queue[queue.length - 1].id', 'queue.pop();'],
      ['queue.at(-1).id', 'queue.pop();'], ['queue[0].id', 'queue.sort();'], ['queue[0].id', 'queue.reverse();'],
      ['queue[0].id', 'queue.fill(next());'], ['queue[0].id', 'queue.copyWithin(0, 1);'], ['queue[0].id', 'queue.length -= 1;'],
    ];
    for (const [read, mut] of cases) assert.deepStrictEqual(await sev(drain(read, mut)), ERR, mut);
    assert.deepStrictEqual(await sev(sigFn('users', '  while (true) {\n    const rows = await prisma.t.findMany({ where: { userId: users[0].id }, take: 50 });\n    if (!rows.length) break;\n    users.shift();\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('queue', '  let skip = 0;\n  while (queue.length) {\n    const head = queue[0];\n    const rows = await prisma.t.findMany({ where: { parentId: head.id }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) { queue.shift(); skip = 0; }\n  }')), ERR);
  });
  it('quiet twin: the same literal index of an array nobody mutates', async () => {
    assert.deepStrictEqual(await sev(drain('queue[0].id', 'if (!rows.length) break;')), []);
  });
});

describe('nPlusOne holdout — class 3: the page-advance counter is safe only in a paging position', () => {
  it('FIRES: `uid++` / `i++` / `c = c + 1` in an equality filter, with or without a real `skip` beside it', async () => {
    assert.deepStrictEqual(await sev(sigFn('', '  for (let uid = 1; ; uid++) {\n    const rows = await prisma.order.findMany({ where: { userId: uid }, take: 50 });\n    if (!rows.length) break;\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('n', '  let i = 0;\n  let skip = 0;\n  while (i < n) {\n    i++;\n    await prisma.order.findMany({ where: { userId: i }, take: 20, skip });\n    skip += 20;\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('', '  let c = 0;\n  while (true) {\n    const rows = await prisma.order.findMany({ where: { userId: c }, take: 50 });\n    if (rows.length === 0) break;\n    c = c + 1;\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('', '  for (let uid = 1; ; uid++) {\n    const rows = await prisma.order.findMany({ where: { userId: { in: [uid] } }, take: 50 });\n    if (!rows.length) break;\n  }')), ERR);
  });
  it('FIRES: the same counter in a drizzle `eq`, a `= ${i}` template, and a `= $1` parameter', async () => {
    assert.deepStrictEqual(await sev(sigFn('', '  for (let i = 0; ; i++) {\n    const r = await db.select().from(orders).where(eq(orders.userId, i)).limit(50);\n    if (!r.length) break;\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('', '  for (let i = 0; ; i++) {\n    const r = await prisma.$queryRaw`SELECT * FROM o WHERE user_id = ${i} LIMIT 50`;\n    if (!r.length) break;\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('', "  for (let i = 0; ; i++) {\n    const r = await pool.query('SELECT * FROM o WHERE user_id = $1 LIMIT 50', [i]);\n    if (!r.length) break;\n  }")), ERR);
  });
  it('quiet twins: the counter in skip / page * size / .offset() / gt: / gt() / OFFSET ${} / OFFSET $1', async () => {
    const quiet = async (code) => assert.deepStrictEqual(await sev(code), [], code);
    await quiet(sigFn('', '  for (let page = 0; ; page++) {\n    const rows = await prisma.order.findMany({ where: { status: 1 }, take: 50, skip: page * 50 });\n    if (!rows.length) break;\n  }'));
    await quiet(sigFn('', '  let skip = 0;\n  while (true) {\n    const r = await db.select().from(orders).where(eq(orders.status, 1)).limit(50).offset(skip);\n    skip += 50;\n    if (!r.length) break;\n  }'));
    await quiet(sigFn('', '  let cursor = 0;\n  while (true) {\n    const rows = await prisma.order.findMany({ where: { id: { gt: cursor } }, take: 100 });\n    cursor += 100;\n    if (!rows.length) break;\n  }'));
    await quiet(sigFn('', '  let cursor = 0;\n  while (true) {\n    const r = await db.select().from(orders).where(gt(orders.id, cursor)).limit(100);\n    if (!r.length) break;\n    cursor = r[r.length - 1].id;\n  }'));
    await quiet(sigFn('', '  let off = 0;\n  while (true) {\n    const r = await prisma.$queryRaw`SELECT * FROM o WHERE status = 1 LIMIT 50 OFFSET ${off}`;\n    off += 50;\n    if (!r.length) break;\n  }'));
    await quiet(sigFn('', "  let off = 0;\n  while (true) {\n    const r = await pool.query('SELECT * FROM o WHERE status = 1 LIMIT 50 OFFSET $1', [off]);\n    off += 50;\n    if (!r.length) break;\n  }"));
  });
});

describe('nPlusOne holdout — class 3 twins: a counter that is a retry attempt or a page size', () => {
  it('quiet: a bounded name-conflict retry whose candidate derives from the counter; `take: Math.min(BATCH, MAX - deleted)`', async () => {
    assert.deepStrictEqual(await sev(sigFn('base', '  let name = base;\n  let counter = 1;\n  const MAX_RETRIES = 50;\n  while (counter <= MAX_RETRIES) {\n    const hit = await prisma.group.findFirst({ where: { name } });\n    if (!hit) break;\n    counter += 1;\n    name = `${base} (${counter})`;\n  }')), []);
    assert.deepStrictEqual(await sev(sigFn('', '  let deleted = 0;\n  while (deleted < 1000) {\n    const batch = await prisma.user.findMany({ where: { orphan: true }, take: Math.min(100, 1000 - deleted) });\n    if (!batch.length) break;\n    deleted += batch.length;\n  }')), []);
  });
  it('FIRES: the retry that reads a row by its attempt number', async () => {
    assert.deepStrictEqual(await sev(sigFn('users', '  for (let a = 0; a < 3; a++) {\n    await prisma.user.findUnique({ where: { id: users[a].id } });\n  }')), ERR);
  });
});

describe('nPlusOne holdout — class 4: a poll, parent walk, retry or paging loop is judged over the WHOLE statement chain', () => {
  it('FIRES: a poll whose per-item value sits in `.where(...)` or `.innerJoin(...)` after `db.select().from(...)`', async () => {
    assert.deepStrictEqual(await sev(sigFn('', '  while (true) {\n    const j = await takeJob();\n    const r = await db.select().from(jobs).where(eq(jobs.id, j.id));\n    await sleep(500);\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('', '  while (true) {\n    const j = await takeJob();\n    const r = await db.select().from(jobs).innerJoin(x, eq(x.a, j.id));\n    await sleep(500);\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('', '  while (true) {\n    const j = await takeJob();\n    const r = await db.select()\n      .from(jobs)\n      .where(eq(jobs.id, j.id))\n      .limit(1);\n    await sleep(500);\n  }')), ERR);
  });
  it('FIRES: a parent walk or a retry whose chain reads a per-item value; paging by `.limit()` of a per-item chain', async () => {
    assert.deepStrictEqual(await sev(sigFn('id, users', '  let cur = id;\n  let k = 0;\n  while (cur) {\n    const n = await db.select().from(t).where(and(eq(t.id, cur), eq(t.owner, users[k++].id)));\n    cur = n.parentId;\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('users', '  for (let a = 0; a < 3; a++) {\n    await db.select().from(t).where(eq(t.id, users[a].id));\n  }')), ERR);
    assert.deepStrictEqual(await sev(sigFn('users', '  let cursor = 0;\n  let k = 0;\n  while (true) {\n    const r = await db.select().from(t).where(and(gt(t.id, cursor), eq(t.owner, users[k++].id))).limit(100);\n    if (!r.length) break;\n    cursor = r[r.length - 1].id;\n  }')), ERR);
  });
  it('quiet twins (warning): the same chains reading nothing per-item', async () => {
    assert.deepStrictEqual(await sev(sigFn('', "  while (true) {\n    const r = await db.select().from(jobs).where(eq(jobs.status, 'pending'));\n    await sleep(500);\n  }")), ['warning']);
    assert.deepStrictEqual(await sev(sigFn('id', '  let cur = id;\n  while (cur) {\n    const n = await db.select().from(t).where(eq(t.id, cur));\n    cur = n.parentId;\n  }')), ['warning']);
    const retry = sigFn('id', '  for (let a = 0; a < 3; a++) {\n    await db.select().from(t).where(eq(t.id, id));\n  }');
    assert.deepStrictEqual(await sev(retry), []);
    assert.strictEqual(await batchedOk(retry), 1);
    const paged = sigFn('', '  let cursor = 0;\n  while (true) {\n    const r = await db.select().from(t).where(gt(t.id, cursor)).limit(100);\n    if (!r.length) break;\n    cursor = r[r.length - 1].id;\n  }');
    assert.deepStrictEqual(await sev(paged), []);
    assert.strictEqual(await batchedOk(paged), 1);
  });
});

describe('nPlusOne holdout — class 5: only the VALUES written count as row data, never a key', () => {
  const upd = (data, where = '{ id: r.id }') => sigFn('rows', `  for (const r of rows) {\n    await prisma.t.update({ where: ${where}, data: ${data} });\n  }`);
  it('FIRES: a key that merely shares the loop variable\'s name, a computed-away constant, a value that runs its own query', async () => {
    assert.deepStrictEqual(await sev(upd('{ done: true, r: 1 }')), ERR);
    assert.deepStrictEqual(await sev(upd("{ r: 1, 'r': 2 }")), ERR);
    assert.deepStrictEqual(await sev(sigFn('rows', '  for (const r of rows) {\n    await prisma.t.upsert({ where: { id: r.id }, update: { r: 1 }, create: { r: 2 } });\n  }')), ERR);
    assert.deepStrictEqual(await sev(upd('{ done: await prisma.x.count({ where: { a: r.id } }) }')), ERR);
  });
  it('quiet twin (warning): the same update whose value is the row\'s (`r.n`, the shorthand `{ r }`)', async () => {
    assert.deepStrictEqual(await sev(upd('{ n: r.n }')), ['warning']);
    assert.deepStrictEqual(await sev(upd('{ r }')), ['warning']);
  });
});

describe('nPlusOne holdout — class 6: a handler in an offline directory is a handler', () => {
  const loop = 'for (const u of users) {\n  await prisma.user.findUnique({ where: { id: u.id } });\n}\n';
  it('FIRES: `module.exports = async function (req, res)`, `module.exports = (req, res) =>`, Hono `app.on` + `export default app`, `export default { fetch }`', async () => {
    assert.deepStrictEqual(await sev(`module.exports = async function (req, res) {\n${loop}};\n`, 'prisma/seed.js'), ERR);
    assert.deepStrictEqual(await sev(`module.exports = (req, res) => {\n${loop}};\n`, 'prisma/seed.js'), ERR);
    assert.deepStrictEqual(await sev(`const app = new Hono();\napp.on('GET', async (c) => {\n${loop}});\nexport default app;\n`, 'seeds/a.ts'), ERR);
    assert.deepStrictEqual(await sev(`export default {\n  async fetch(request) {\n${loop}  },\n};\n`, 'seeds/b.ts'), ERR);
  });
  it('quiet twin (warning): the same seed file with no handler shape', async () => {
    assert.deepStrictEqual(await sev(`async function main() {\n${loop}}\nmain();\n`, 'prisma/seed.js'), ['warning']);
    assert.deepStrictEqual(await sev(`const app = 1;\nasync function main() {\n${loop}}\nmain();\n`, 'seeds/a.ts'), ['warning']);
  });
});

describe('nPlusOne holdout — speed of the new mechanisms (each about 1 MB)', () => {
  it('member chains, bare-name calls and unclosed brackets in 100 loops of 190 lines stay linear', async () => {
    await grows('member chains', 100, (n) => {
      let chains = 'export async function f(x){\n';
      for (let l = 0; l < n; l += 1) {
        chains += 'let skip = 0;\nwhile (true) {\n';
        for (let i = 0; i < 100; i += 1) chains += `a${i}.b.c[${i}].d = x.y.z${i}; s${i}.push(x${i}); o.m${i}(a${i});\n`;
        chains += 'await prisma.t.findMany({ where: { id: a1.b }, take: 50, skip });\nskip += 50;\n}\n';
      }
      return `${chains}}\n`;
    });
    await grows('unclosed brackets', 80, (n) => {
      let open = 'export async function f(x){\n';
      for (let l = 0; l < n; l += 1) {
        open += 'while (true) {\n';
        for (let i = 0; i < 190; i += 1) open += `q${i} = ${'x['.repeat(25)}0;\n`;
        open += 'await prisma.t.findMany({ where: { id: q1 }, take: 50, skip });\nskip += 50;\n}\n';
      }
      return `${open}}\n`;
    });
  });
  it('a module with 22000 `let` declarations and a paging loop; 130 loops of 190 nested calls', async () => {
    await grows('22000 let declarations', 22000, (n) => {
      let mods = '';
      for (let i = 0; i < n; i += 1) mods += `let m${i}a = 0, m${i}b = [1, 2], m${i}c;\n`;
      return `${mods}export async function f(){\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { id: m1a }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) break;\n  }\n}\n`;
    });
    await grows('50 loops of 190 nested calls', 50, (n) => {
      let nest = 'export async function f(x){\n';
      for (let l = 0; l < n; l += 1) {
        nest += 'while (true) {\n';
        for (let i = 0; i < 190; i += 1) nest += `const q${i} = ${'g('.repeat(20)}x${')'.repeat(20)};\n`;
        nest += 'await prisma.t.findMany({ where: { id: q1 }, take: 50, skip });\nskip += 50;\n}\n';
      }
      return `${nest}}\n`;
    });
  });
});

describe('nPlusOne holdout — file-wide: a name the loop reads is invariant only if NOTHING in the file changes it', () => {
  it('FIRES: a closure (arrow or function declaration) defined OUTSIDE the loop and called inside it assigns the value read', async () => {
    const arrow = 'export async function f(users) {\n  let cur;\n  let kk = 0, skip = 0;\n  const next = () => { cur = users[kk++]; };\n  while (kk < users.length) {\n    next();\n    await prisma.t.findMany({ where: { id: cur.id }, take: 50, skip });\n    skip += 50;\n  }\n}\n';
    assert.deepStrictEqual(await sev(arrow), ERR);
    assert.deepStrictEqual(await sev(arrow.replace('const next = () => { cur = users[kk++]; };', 'function next() { cur = users[kk++]; }')), ERR);
  });
  it('FIRES: a `let` reassigned after the loop; a const object mutated in a helper above it; a page size reassigned anywhere', async () => {
    assert.deepStrictEqual(await sev('export async function f(opts) {\n  let uid = opts.a;\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { id: uid }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) break;\n  }\n  uid = 5;\n}\n'), ERR);
    assert.deepStrictEqual(await sev('const state = { cur: null };\nfunction advance(u) { state.cur = u; }\nexport async function f(users) {\n  let skip = 0;\n  while (true) {\n    advance(users[0]);\n    const rows = await prisma.t.findMany({ where: { id: state.cur.id }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) break;\n  }\n}\n'), ERR);
    assert.deepStrictEqual(await sev('export async function f(small) {\n  let size = 50;\n  if (small) size = 1;\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { a: 1 }, take: size, skip });\n    skip += size;\n    if (!rows.length) break;\n  }\n}\n'), ERR);
  });
  it('quiet twins: `skip` advanced only inside the loop, a batch size never reassigned, a parameter (even one another function reassigns), a const never written', async () => {
    const q = async (code) => assert.deepStrictEqual(await sev(code), [], code);
    await q('export async function f() {\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { a: 1 }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) break;\n  }\n}\n');
    await q('export async function f() {\n  let size = 50;\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { a: 1 }, take: size, skip });\n    skip += size;\n    if (!rows.length) break;\n  }\n}\n');
    await q('function g(userId) { userId = 3; return userId; }\nexport async function f(userId) {\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { userId }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) break;\n  }\n}\n');
    await q('class A {\n  async f(userId) {\n    let skip = 0;\n    while (true) {\n      const rows = await prisma.t.findMany({ where: { userId }, take: 50, skip });\n      skip += 50;\n      if (!rows.length) break;\n    }\n  }\n}\n');
    await q('const CFG = { a: 1 };\nexport async function f() {\n  let skip = 0;\n  while (true) {\n    const rows = await prisma.t.findMany({ where: { a: CFG.a }, take: 50, skip });\n    skip += 50;\n    if (!rows.length) break;\n  }\n}\n');
  });
  it('speed: the index is built once per file (2000 loops, and a 1 MB file of declarations) grows linearly', async () => {
    await grows('2000 loops', 2000, (n) => {
      let loops = 'let skip = 0;\nexport async function f(){\n';
      for (let i = 0; i < n; i += 1) loops += `{ let skip${i} = 0; while (true) {\nconst rows = await prisma.t.findMany({ take: 50, skip: skip${i} }); skip${i} += 50; if (!rows.length) break; } }\n`;
      return `${loops}}\n`;
    });
    await grows('20000 declarations', 20000, (n) => {
      let decls = '';
      for (let i = 0; i < n; i += 1) decls += `let m${i}a = 0, m${i}b = [1, 2], m${i}c = { a: 1 };\n`;
      return `${decls}export async function f(){ let skip = 0; while (true) { const r = await prisma.t.findMany({ where: { id: m1a }, take: 50, skip }); skip += 50; if (!r.length) break; } }\n`;
    });
  });
});
