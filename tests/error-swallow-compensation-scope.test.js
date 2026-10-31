'use strict';

// #17804 compensationScope. Cases (a) between, (b) after, (c) swallowed undo.
// tests/fixtures/pg-recall/compensation/*.ts are the Tallrig lead's
// reproductions (minimised, no secrets): the file name says what it is.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ErrorSwallowModule = require('../src/modules/error-swallow');

const FIX = path.join(__dirname, 'fixtures', 'pg-recall', 'compensation');

async function scanSource(rel, code) {
  const root = makeTempDir('gt-comp-');
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), code);
  const checks = [];
  await new ErrorSwallowModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.includes('compensation-'));
}
const kinds = (cs) => cs.map((c) => c.name.split(':')[1].replace('compensation-', ''));
const fixture = (name) => scanSource(`src/${name}`, fs.readFileSync(path.join(FIX, name), 'utf-8'));

describe('compensationScope (a): an await between the create and the undo', () => {
  const FIRES = ['b_finally.ts', 'c_helper.ts', 'd_multiline.ts', 'e_onewordapi.ts', 'h_callback.ts', 'i_nested.ts', 'j_comment_brace.ts', 'k_catch_no_binding_promise.ts', 'l_python_like_class.ts'];
  for (const name of FIRES) {
    it(`FIRES (warning): ${name}`, async () => {
      const cs = await fixture(name);
      assert.deepStrictEqual(kinds(cs), ['between']);
      assert.strictEqual(cs[0].severity, 'warning');
    });
  }

  it('QUIET: the correct idiom, nothing between create and try (a_correct_idiom.ts)', async () => {
    assert.deepStrictEqual(await fixture('a_correct_idiom.ts'), []);
  });

  it('QUIET: the undo is only named inside a log string (g_logstring.ts)', async () => {
    assert.deepStrictEqual(await fixture('g_logstring.ts'), []);
  });

  it('QUIET: a helper defined in the file that undoes a DIFFERENT resource kind', async () => {
    const cs = await scanSource('src/x.ts', `
async function deleteSession(id: string) { await db.query(\`DROP TABLE IF EXISTS sess_\${id}\`); }
async function f(name: string) {
  const user = await createUser(name);
  await audit(user);
  try { await work(user); } catch (e) { await deleteSession(name); throw e; }
}
`);
    assert.deepStrictEqual(cs, []);
  });

  it('FIRES: a helper defined in the file that DOES undo this kind (followed one level)', async () => {
    const cs = await scanSource('src/x.ts', `
async function removeAccount(id: string) { await db.query(\`DROP ROLE IF EXISTS \${id}\`); }
async function f(name: string) {
  const user = await createUser(name);
  await audit(user);
  try { await work(user); } catch (e) { await removeAccount(name); throw e; }
}
`);
    assert.deepStrictEqual(kinds(cs), ['between']);
  });

  it('QUIET: the create is inside the try, a catch with no undo, and a test file', async () => {
    assert.deepStrictEqual(await scanSource('src/a.ts', `
async function f(n: string) {
  try { await createRole(n); await work(n); } catch (e) { await dropRole(n); throw e; }
}
`), []);
    assert.deepStrictEqual(await scanSource('src/b.ts', `
async function f(n: string) {
  const r = await createRole(n);
  await audit(r);
  try { await work(r); } catch (e) { log(e); throw e; }
}
`), []);
    const fx = fs.readFileSync(path.join(FIX, 'b_finally.ts'), 'utf-8');
    assert.deepStrictEqual(await scanSource('tests/x.test.ts', fx), []);
  });
});

describe('compensationScope (b): a create after the compensating try', () => {
  const AFTER = `
async function f(n: string, m: string) {
  try { await createRole(n); await work(n); } catch (e) { await dropRole(n); throw e; }
  await createBucket(m);
  await publish(m);
}
`;
  it('FIRES: createBucket after the try, covered by no undo, with a later await', async () => {
    assert.deepStrictEqual(kinds(await scanSource('src/a.ts', AFTER)), ['after']);
  });

  it('QUIET: the later create is covered by its own try, or nothing can throw after it', async () => {
    assert.deepStrictEqual(await scanSource('src/b.ts', AFTER.replace('  await createBucket(m);\n  await publish(m);', '  try { await createBucket(m); await publish(m); } catch (e) { await deleteBucket(m); throw e; }')), []);
    assert.deepStrictEqual(await scanSource('src/c.ts', AFTER.replace('  await publish(m);\n', '')), []);
  });
});

describe('compensationScope (b): a REVOKE / GRANT after the compensating try (Tallrig provisioners.ts:590)', () => {
  it('FIRES: m_harden_after_try.ts, REVOKE ... FROM PUBLIC after the try that created the database', async () => {
    const cs = await fixture('m_harden_after_try.ts');
    assert.deepStrictEqual(kinds(cs), ['after']);
    assert.strictEqual(cs[0].line, 12);
  });

  it('QUIET: the REVOKE sits inside the try, or hardens something the try did not create', async () => {
    const src = fs.readFileSync(path.join(FIX, 'm_harden_after_try.ts'), 'utf-8');
    const inside = src.replace("    await this.exec(`CREATE DATABASE ${quoteIdent(database)} OWNER ${quoteIdent(role)}`);\n", "    await this.exec(`CREATE DATABASE ${quoteIdent(database)} OWNER ${quoteIdent(role)}`);\n    await this.exec(`REVOKE ALL ON DATABASE ${quoteIdent(database)} FROM PUBLIC`);\n").replace(/  await this\.exec\(`REVOKE[^\n]*\n  await this\.exec\(`GRANT[^\n]*\n/, '');
    assert.deepStrictEqual(await scanSource('src/a.ts', inside), []);
    const other = src.replace(/ON DATABASE \$\{quoteIdent\(database\)\} FROM PUBLIC/, 'ON DATABASE ${quoteIdent(elsewhere)} FROM PUBLIC').replace(/ON DATABASE \$\{quoteIdent\(database\)\} TO \$\{quoteIdent\(role\)\}/, 'ON DATABASE ${quoteIdent(elsewhere)} TO ${quoteIdent(someone)}');
    assert.deepStrictEqual(await scanSource('src/b.ts', other), []);
  });
});

describe('compensationScope (c): an undo whose failure is swallowed', () => {
  const UNDO = (tail) => `
async function f(n: string) {
  try { await createRole(n); await work(n); } catch (e) {
    await dropRole(n)${tail};
    throw e;
  }
}
`;
  it('FIRES: .catch(() => {}) and .catch(() => null) on the undo', async () => {
    assert.deepStrictEqual(kinds(await scanSource('src/a.ts', UNDO('.catch(() => {})'))), ['swallowed']);
    assert.deepStrictEqual(kinds(await scanSource('src/b.ts', UNDO('.catch(() => null)'))), ['swallowed']);
  });

  it('FIRES: multi-line empty callback with only a comment (the neon-provisioning shape)', async () => {
    const cs = await scanSource('src/c.ts', `
async function f(n: string) {
  try { await createRole(n); await work(n); } catch (e) {
    await dropRole(n).catch(() => {
      /* best effort */
    });
    throw e;
  }
}
`);
    assert.deepStrictEqual(kinds(cs), ['swallowed']);
  });

  it('QUIET: tearing down a connection is not an undo of a create (prisma supabase-runtime shape)', async () => {
    const cs = await scanSource('src/conn.ts', `
async function run(plan: string) {
  const conn = await pool.acquire();
  try { await conn.execute(plan); } catch (err) {
    await conn.destroy(err).catch(() => undefined);
    throw err;
  }
}
`);
    assert.deepStrictEqual(cs, []);
  });

  it('QUIET: the undo failure is recorded', async () => {
    assert.deepStrictEqual(await scanSource('src/d.ts', UNDO('.catch((err) => log.error(err))')), []);
    assert.deepStrictEqual(await scanSource('src/e.ts', UNDO('')), []);
  });
});

// The Tallrig lead's second adversarial review: tests/fixtures/pg-recall/adv-comp.
// File suffix: _F fires, _Q quiet; a *.spec.* / tests/ copy of a firing file is quiet.
describe('adversarial fixtures (adv-comp)', () => {
  const ADV = path.join(__dirname, 'fixtures', 'pg-recall', 'adv-comp');
  const read = (rel) => fs.readFileSync(path.join(ADV, rel), 'utf-8');
  const KIND = { c13_catch_noop_F: 'swallowed', c14_catch_noop_q_param_F: 'swallowed', c15_catch_comment_swallow_F: 'swallowed' };
  for (const f of fs.readdirSync(path.join(ADV, 'src')).filter((n) => /_[FQ]\.ts$/.test(n))) {
    const fires = /_F\.ts$/.test(f);
    const stem = f.replace(/\.ts$/, '');
    it(`${f}: ${fires ? `FIRES ${KIND[stem] || 'between'}` : 'quiet'}`, async () => {
      const cs = await scanSource(`src/${f}`, read(`src/${f}`));
      assert.deepStrictEqual(kinds(cs), fires ? [KIND[stem] || 'between'] : []);
    });
  }

  it('a spec file and a tests/ copy of a firing file are quiet', async () => {
    assert.deepStrictEqual(await scanSource('src/c16_dup.spec.ts', read('src/c16_dup.spec.ts')), []);
    assert.deepStrictEqual(await scanSource('tests/provision.test.ts', read('tests/provision.test.ts')), []);
  });

  it('REGRESSION (crash): an undo inside try { } catch {} must not throw', async () => {
    const cs = await scanSource('src/x.ts', `
export async function p(n: string) {
  const role = await createRole(n);
  try { await useRole(role) } catch (e) { try { await dropRole(role) } catch {} throw e }
}
`);
    assert.deepStrictEqual(kinds(cs), ['swallowed']);
  });
});
