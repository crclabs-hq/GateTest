'use strict';
// Item 4: raceCondition exempts on the operation, not on a nearby keyword; adds the lost-update form.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const RaceCondition = require('../src/modules/race-condition');

async function rules(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-race-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    const names = [];
    await new RaceCondition().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    return names;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const GET_OR_CREATE = `async function f(email) {
  const u = await prisma.user.findFirst({ where: { email } });
  if (!u) await prisma.user.create({ data: { email } });
}
`;

describe('raceCondition get-or-create exemptions (item 4)', () => {
  it('flags the plain get-or-create', async () => {
    assert.deepStrictEqual(await rules(GET_OR_CREATE), ['get-or-create']);
  });

  it('a comment naming the fix does not exempt it', async () => {
    const withComment = `// upsert and $transaction would be better; FOR UPDATE not used\n${GET_OR_CREATE}`;
    assert.deepStrictEqual(await rules(withComment), ['get-or-create']);
    const inline = GET_OR_CREATE.replace('if (!u)', '/* $transaction FOR UPDATE ON CONFLICT upsert( */ if (!u)');
    assert.deepStrictEqual(await rules(inline), ['get-or-create']);
  });

  it('a string that only mentions the words on another table does not exempt it', async () => {
    const other = GET_OR_CREATE.replace('if (!u)', "log('FOR UPDATE on orders'); if (!u)");
    assert.deepStrictEqual(await rules(other), ['get-or-create']);
  });

  it('exempt when the operation itself is atomic or locked', async () => {
    const tx = `async function f(email) {
  return prisma.$transaction(async (tx) => {
    const u = await prisma.user.findFirst({ where: { email } });
    if (!u) await prisma.user.create({ data: { email } });
  });
}
`;
    assert.deepStrictEqual(await rules(tx), []);
    const upsert = GET_OR_CREATE.replace('.create(', '.upsert(');
    assert.deepStrictEqual(await rules(upsert), []);
    const lock = `async function f(email) {
  const u = await User.findOne({ where: { email }, transaction: t, lock: true });
  if (!u) await User.create({ email });
}
`;
    assert.deepStrictEqual(await rules(lock), []);
    const sql = `async function f(email) {
  const u = await prisma.user.findFirst({ where: { email } });
  await db.query('SELECT 1 FROM user WHERE email = $1 FOR UPDATE', [email]);
  if (!u) await prisma.user.create({ data: { email } });
}
`;
    assert.deepStrictEqual(await rules(sql), []);
  });
});

const lost = async (code) => (await rules(code)).filter((n) => n === 'lost-update');

describe('raceCondition lost update (item 4)', () => {
  it('flags row.count = row.count + 1 then row.save()', async () => {
    const bad = 'async function f(row) {\n  row.count = row.count + 1;\n  await row.save();\n}\n';
    assert.deepStrictEqual(await rules(bad), ['lost-update']);
    const compound = 'async function f(row) {\n  row.count += 1;\n  await row.save();\n}\n';
    assert.deepStrictEqual(await rules(compound), ['lost-update']);
  });

  it('stays quiet on atomic increments, unsaved counters and transactions', async () => {
    for (const src of [
      'async function f(row) {\n  await row.increment("count");\n}\n',
      'async function f(id) {\n  await Counter.updateOne({ id }, { $inc: { count: 1 } });\n}\n',
      'async function f(id) {\n  await prisma.counter.update({ where: { id }, data: { count: { increment: 1 } } });\n}\n',
      'function f(stats) {\n  stats.count = stats.count + 1;\n  return stats;\n}\n',
      'async function f(row) {\n  return sequelize.transaction(async (t) => {\n    row.count = row.count + 1;\n    await row.save({ transaction: t });\n  });\n}\n',
    ]) {
      assert.deepStrictEqual(await rules(src), [], src);
    }
  });

  it('flags the ORM read-modify-write and stays quiet for the atomic form', async () => {
    const bad = 'async function f(id) {\n  const acct = await prisma.account.findUnique({ where: { id } });\n  await prisma.account.update({\n    where: { id },\n    data: { balance: acct.balance + 10 },\n  });\n}\n';
    assert.deepStrictEqual(await lost(bad), ['lost-update']);
    const seq = 'async function f(id) {\n  const acct = await Account.findOne({ where: { id } });\n  await Account.update({ balance: acct.balance - 5 }, { where: { id } });\n}\n';
    assert.deepStrictEqual(await lost(seq), ['lost-update']);
    const atomic = 'async function f(id) {\n  const acct = await prisma.account.findUnique({ where: { id } });\n  await prisma.account.update({ where: { id }, data: { balance: { increment: 10 } } });\n  return acct.owner;\n}\n';
    assert.deepStrictEqual(await lost(atomic), []);
    const tx = 'async function f(id) {\n  return prisma.$transaction(async (tx) => {\n    const acct = await prisma.account.findUnique({ where: { id } });\n    await prisma.account.update({ where: { id }, data: { balance: acct.balance + 10 } });\n  });\n}\n';
    assert.deepStrictEqual(await lost(tx), []);
  });
});
