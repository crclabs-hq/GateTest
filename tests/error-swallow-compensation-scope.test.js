'use strict';

// #17804 rule 3, compensationScope. Control pair per shape. The fault is
// Tallrig's managed-database provisioner (93 orphan login roles): CREATE ROLE
// ran before the try whose catch dropped it.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ErrorSwallowModule = require('../src/modules/error-swallow');

async function scan(rel, code) {
  const root = makeTempDir('gt-comp-');
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), code);
  const checks = [];
  await new ErrorSwallowModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.includes('compensation-'));
}
const kinds = (cs) => cs.map((c) => c.name.split(':')[1]);

const TALLRIG_FAULT = `
async function provision(database, role, password) {
  await this.exec(\`CREATE ROLE \${quoteIdent(role)} LOGIN PASSWORD '\${password}'\`);
  try {
    await this.exec(\`GRANT \${quoteIdent(role)} TO CURRENT_USER\`);
    await this.exec(\`CREATE DATABASE \${quoteIdent(database)} OWNER \${quoteIdent(role)}\`);
  } catch (err) {
    await this.exec(\`DROP ROLE IF EXISTS \${quoteIdent(role)}\`);
    throw err;
  }
}
`;

describe('compensationScope — create before the try', () => {
  it('FIRES (warning): CREATE ROLE before the try whose catch DROPs ROLE', async () => {
    const cs = await scan('src/provision.js', TALLRIG_FAULT);
    assert.deepStrictEqual(kinds(cs), ['compensation-before-try']);
    assert.strictEqual(cs[0].severity, 'warning');
    assert.strictEqual(cs[0].line, 3);
  });

  it('FIRES: API shape, createUser before the try, deleteUser in the catch', async () => {
    const cs = await scan('src/a.ts', `
async function signup(email) {
  const user = await createUser(email);
  await audit(user);
  try {
    await sendWelcome(user);
  } catch (e) {
    await deleteUser(user.id);
    throw e;
  }
}
`);
    assert.deepStrictEqual(kinds(cs), ['compensation-before-try']);
  });

  it('QUIET: the create is INSIDE the try', async () => {
    const cs = await scan('src/provision.js', TALLRIG_FAULT.replace(/(await this\.exec\(`CREATE ROLE[^\n]*\n)(  try \{\n)/, '$2    $1'));
    assert.deepStrictEqual(cs, []);
  });

  it('QUIET: the catch undoes a different kind of resource, or only rolls back a transaction', async () => {
    assert.deepStrictEqual(await scan('src/b.js', `
async function f(x) {
  const user = await createUser(x);
  try { await work(user); } catch (e) { await deleteSession(x); throw e; }
}
`), []);
    assert.deepStrictEqual(await scan('src/c.js', `
async function f(db) {
  const tx = await createTransaction(db);
  try { await tx.run(); } catch (e) { await tx.rollback(); throw e; }
}
`), []);
  });

  it('QUIET: a catch with no compensation, and test files', async () => {
    assert.deepStrictEqual(await scan('src/d.js', `
async function f(x) {
  const user = await createUser(x);
  try { await work(user); } catch (e) { log(e); throw e; }
}
`), []);
    assert.deepStrictEqual(await scan('tests/x.test.js', TALLRIG_FAULT), []);
  });

  it('QUIET: the create is in a different block than the try', async () => {
    assert.deepStrictEqual(await scan('src/e.js', `
async function f(x) {
  if (x) {
    await createRole(x);
  }
  try { await work(x); } catch (e) { await dropRole(x); throw e; }
}
`), []);
  });
});

describe('compensationScope — catch compensates only some creates', () => {
  it('FIRES: two roles created in the try, the catch drops one', async () => {
    const cs = await scan('src/p.js', `
async function f(a, b) {
  try {
    await createRole(a);
    await createRole(b);
    await migrate(a, b);
  } catch (e) {
    await dropRole(a);
    throw e;
  }
}
`);
    assert.deepStrictEqual(kinds(cs), ['compensation-partial']);
    assert.strictEqual(cs[0].line, 5);
  });

  it('QUIET: every create is undone', async () => {
    const cs = await scan('src/q.js', `
async function f(a, b) {
  try {
    await createRole(a);
    await createRole(b);
    await migrate(a, b);
  } catch (e) {
    await dropRole(b);
    await dropRole(a);
    throw e;
  }
}
`);
    assert.deepStrictEqual(cs, []);
  });
});
