'use strict';

// Control pairs for [GT-F.273] (KI 211): nPlusOne tracks loop bodies past
// 200 lines in O(N) time using a precomputed bracket index without quadratic
// blowup on deeply nested or unclosed inputs.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const NPlusOneModule = require('../src/modules/n-plus-one');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

async function scan(body, file = 'src/service.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f273-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
    const checks = [];
    await new NPlusOneModule().run(
      { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } },
      { projectRoot: root },
    );
    return checks
      .filter((c) => /query-in-loop/.test(c.name))
      .map((c) => ({ line: c.line, loopStart: c.loopStart, severity: c.severity }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function filler(count, prefix = '    ') {
  const lines = [];
  for (let i = 0; i < count; i += 1) lines.push(`${prefix}const step${i} = computeStep(${i});`);
  return lines;
}

describe('nPlusOne — long loop bodies ([GT-F.273] / KI 211)', () => {
  it('fires: prisma, db.query, and knex inside a 250-line for loop body', async () => {
    const code = [
      'export async function syncUsers(users) {',
      '  for (const u of users) {',
      ...filler(250),
      '    const profile = await prisma.user.findUnique({ where: { id: u.id } });',
      "    const rows = await db.query('SELECT * FROM orders WHERE user_id = $1', [u.id]);",
      "    const latest = await knex('orders').where({ user_id: u.id }).first();",
      '    use(profile, rows, latest);',
      '  }',
      '}',
    ].join('\n');
    const hits = await scan(code);
    assert.deepEqual(hits, [
      { line: 253, loopStart: 2, severity: 'error' },
      { line: 254, loopStart: 2, severity: 'error' },
      { line: 255, loopStart: 2, severity: 'error' },
    ]);
  });

  it('fires: prisma, db.query, and knex inside a 350-line .forEach() callback', async () => {
    const code = [
      'export function processUsers(users) {',
      '  users.forEach(async (u) => {',
      ...filler(350),
      '    const profile = await prisma.user.findUnique({ where: { id: u.id } });',
      "    const rows = await db.query('SELECT * FROM orders WHERE user_id = $1', [u.id]);",
      "    const latest = await knex('orders').where({ user_id: u.id }).first();",
      '    use(profile, rows, latest);',
      '  });',
      '}',
    ].join('\n');
    const hits = await scan(code);
    assert.deepEqual(hits, [
      { line: 353, loopStart: 2, severity: 'error' },
      { line: 354, loopStart: 2, severity: 'error' },
      { line: 355, loopStart: 2, severity: 'error' },
    ]);
  });

  it('fires: DB query inside a 2,000-line for loop body (ignores braces in strings/comments)', async () => {
    const code = [
      'export async function massiveLoop(users) {',
      '  for (const u of users) {',
      '    const fakeClose = "}"; // }',
      ...filler(1998),
      '    await prisma.user.findUnique({ where: { id: u.id } });',
      '  }',
      '}',
    ].join('\n');
    const hits = await scan(code);
    assert.deepEqual(hits, [{ line: 2002, loopStart: 2, severity: 'error' }]);
  });

  it('quiet (negative control): DB queries right after the closing brace of a 250-line loop', async () => {
    const code = [
      'export async function afterLongLoop(users, id) {',
      '  for (const u of users) {',
      ...filler(250),
      '  }',
      '  await prisma.user.findUnique({ where: { id } });',
      "  await db.query('SELECT * FROM orders WHERE user_id = $1', [id]);",
      "  await knex('orders').where({ user_id: id }).first();",
      '}',
    ].join('\n');
    assert.deepEqual(await scan(code), []);
  });

  it('quiet (negative control): DB query right after a 350-line .forEach() callback', async () => {
    const code = [
      'export async function afterLongForEach(users, id) {',
      '  users.forEach((u) => {',
      ...filler(350),
      '  });',
      '  await prisma.user.findUnique({ where: { id } });',
      '}',
    ].join('\n');
    assert.deepEqual(await scan(code), []);
  });

  it('quiet (negative control): DB queries inside a 250-line non-loop function', async () => {
    const code = [
      'export async function longHandler(id) {',
      ...filler(250, '  '),
      '  await prisma.user.findUnique({ where: { id } });',
      "  await db.query('SELECT * FROM orders WHERE user_id = $1', [id]);",
      "  await knex('orders').where({ user_id: id }).first();",
      '}',
    ].join('\n');
    assert.deepEqual(await scan(code), []);
  });

  it('control pair: 250-line deferred function inside a 300-line loop stays quiet unless called', async () => {
    const base = [
      'export async function outer(users) {',
      '  for (const u of users) {',
      '    async function deferredLookup() {',
      ...filler(250, '      '),
      '      await prisma.user.findUnique({ where: { id: u.id } });',
      '    }',
      ...filler(45),
    ];
    const quiet = [...base, '  }', '}'].join('\n');
    const loud = [...base, '    await deferredLookup();', '  }', '}'].join('\n');
    assert.deepEqual(await scan(quiet), []);
    const hits = await scan(loud);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 254);
    assert.equal(hits[0].loopStart, 2);
  });

  it('quiet & linear-time: unclosed brace on a 2,500-line file finishes cleanly without false positives', async () => {
    const unclosedLoop = [
      'export async function broken(users) {',
      '  for (const u of users) {',
      ...filler(2500),
      '    await prisma.user.findUnique({ where: { id: u.id } });',
      // Intentionally unclosed loop and function braces
    ].join('\n');
    assert.deepEqual(await scan(unclosedLoop), []);

    // Adversarial: 2,500 consecutive unclosed braced & braceless loops stay quiet
    const adversarial = Array.from({ length: 1250 }, (_, i) => `for (const a${i} of xs) {\nfor (const b${i} of ys)`).join('\n');
    assert.deepEqual(await scan(adversarial), []);

    // Scaling guard: measure CPU growth across 8x input size (not a wall-clock ceiling)
    const mod = new NPlusOneModule();
    await assertGrowsLinearly(assert, 'nPlusOne unclosed nested loops', (n) => {
      const lines = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? `for (const a${i} of xs) {` : `for (const b${i} of ys)`));
      return () => {
        mod._findLoopRanges(lines, false);
      };
    }, { sizes: [400, 3200] });
  });
});
