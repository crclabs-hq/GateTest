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

describe('nPlusOne holdout — speed (Doctrine 14): per-loop analysis is computed once', () => {
  const timed = async (code) => {
    const t = Date.now();
    await run(code);
    return Date.now() - t;
  };
  const q = 'await prisma.user.findUnique({ where: { id: x.id } });\n';
  it('160 loops, each with 90 chained assignments and 90 queries (about 1 MB) in under 1 s', async () => {
    let code = 'export async function f(rows){\n';
    for (let l = 0; l < 160; l += 1) {
      code += 'for (const x of rows) {\nlet a0 = x.id;\n';
      for (let i = 1; i <= 90; i += 1) code += `let a${i} = a${i - 1};\n`;
      for (let i = 0; i < 90; i += 1) code += `await prisma.user.findUnique({ where: { id: a${i} } });\n`;
      code += '}\n';
    }
    assert.ok(await timed(`${code}}\n`) < 1000);
  });
  it('the same weight in while loops with iterators, deep nesting, one loop with 400 queries, 300 loops', async () => {
    let w = 'export async function f(it){\n';
    for (let l = 0; l < 160; l += 1) {
      w += `let r${l};\nwhile ((r${l} = it.next().value)) {\nlet a0 = r${l}.id;\n`;
      for (let i = 1; i <= 90; i += 1) w += `a0 = a${i - 1 > 0 ? i - 1 : 0} ;\nlet a${i} = a0;\n`;
      for (let i = 0; i < 90; i += 1) w += `await prisma.user.findUnique({ where: { id: a${i} } });\n`;
      w += '}\n';
    }
    assert.ok(await timed(`${w}}\n`) < 1500);
    let nest = 'export async function f(y){\n';
    for (let i = 0; i < 120; i += 1) nest += `for (const x${i} of y) {\n`;
    nest += q.replace('x.id', 'x1.id');
    for (let i = 0; i < 120; i += 1) nest += '}\n';
    assert.ok(await timed(`${nest}}\n`) < 1000);
    let many = 'export async function f(){\nlet i = 0;\nwhile (true) {\n';
    for (let i = 0; i < 400; i += 1) many += q.replace('x.id', `x${i}.id`);
    assert.ok(await timed(`${many}}\n}\n`) < 1000);
    let loops = 'export async function f(){\n';
    for (let i = 0; i < 300; i += 1) loops += `while (it${i}.next()) {\nconst v${i} = it${i}.next().value;\n${q}}\n`;
    assert.ok(await timed(`${loops}}\n`) < 1000);
  });
});
