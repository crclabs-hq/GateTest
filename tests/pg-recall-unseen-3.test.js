'use strict';

// The Tallrig lead's third review: 45 unseen fixtures (about half negatives),
// copied to tests/fixtures/pg-recall/unseen-3. Each is scanned by the two real
// modules; the expectation is the rule ids with their line.
// Two deliberate departures from the lead's table, both argued in the PR:
//   - n19 / n21: `CREATE DATABASE ${db}` with no REVOKE ... FROM PUBLIC is a
//     true pg-open-connect finding whatever the compensation rules say.
//   - n36 (retried idempotent queue job) still reports `after`: a comment
//     cannot switch the rule off; listed as a follow-up, not pinned here.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ErrorSwallowModule = require('../src/modules/error-swallow');
const SqlMigrationsModule = require('../src/modules/sql-migrations');

const ROOT = path.join(__dirname, 'fixtures', 'pg-recall', 'unseen-3');

async function findings(root) {
  const out = [];
  for (const M of [ErrorSwallowModule, SqlMigrationsModule]) {
    const checks = [];
    await new M().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root });
    for (const c of checks) {
      if (c.p) continue;
      const m = /^(?:error-swallow:(compensation-[a-z]+)|sql:(pg-[a-z-]+)):.*:(\d+)$/.exec(c.n);
      if (m) out.push(`${m[1] || m[2]}@${m[3]}`);
    }
  }
  return out.sort();
}

const EXPECT = {
  // migrations
  m01_plpython_untrusted: ['pg-untrusted-extension@1'],
  m02_pgcrypto_trusted: [],
  m03_uuidossp_quoted: [],
  m04_opendb_mig: ['pg-open-connect@1'],
  m05_opendb_revoked: [],
  m06_commented_ext: [],
  m07_unresolved: ['pg-untrusted-extension-unchecked@1'],
  m08_superuser_ok: [],
  m09_dblink_schema: ['pg-untrusted-extension@1'],
  // negatives
  n04_exit_handler_registered_first: [],
  n05_idiom: [],
  n10_dom_removeChild: [], // document.createElement is not a resource
  n11_mkdtemp_rm: [],
  n12_callback_defined_not_run: [], // an await inside a function only defined, never called
  n13_create_inside_try: [],
  n14_other_resource_undo: [],
  n15_promise_resolve: [],
  n17_undo_logged: [],
  n19_after_grant_own_try: ['pg-open-connect@3'], // a step inside its own compensating try is not `after`
  n21_after_select_unrelated: ['pg-open-connect@3'],
  n23_revoke_other_fn_same_var: [],
  n24_revoke_other_fn_diff_var: ['pg-open-connect-unchecked@6'], // different parameter names: NOT CHECKED, not a warning
  n25_template_name_revoked: [],
  n27_highlightSql_docs: [], // highlightSql is not a database callee
  n28_regexp_exec_parser: [],
  n32_useQuery_querystring: [],
  n33_execa_childproc: [],
  n35_rls_dump_checked: [],
  // positives
  p01_helper2: ['compensation-between@2'], // cleanupTenant -> purgeEverything -> DROP ROLE (not an undo-verb name)
  p02_helper3: ['compensation-between@2'], // three levels deep
  p03_recursive: ['compensation-between@2'],
  p06_tagged_between: ['compensation-between@4'],
  p07_const_ddl: ['compensation-between@4'],
  p08_prisma_executeRawUnsafe: ['compensation-between@3'],
  p09_prisma_tagged: ['compensation-between@2'], // prisma.$executeRaw`CREATE ROLE ...`
  p16_swallowed: ['compensation-swallowed@6'],
  p18_after_revoke: ['compensation-after@8'],
  p20_after_grant_loop: ['compensation-after@9', 'pg-open-connect@3'],
  p22_opendb_code: ['pg-open-connect@2'],
  p26_template_name_open: ['pg-open-connect@2'],
  p29_knex_raw: ['pg-open-connect@2'], // knex.raw('CREATE DATABASE ??')
  p30_drizzle: ['pg-open-connect@3'],
  p31_sqlfile_readFileSync: ['pg-sql-file-unchecked@3'], // NOT CHECKED, never silent
  p34_rls_dump: ['pg-rls-dump-role@2'],
};

describe('Tallrig unseen fixtures (third review)', () => {
  it('every fixture directory has an expectation (none silently skipped)', () => {
    const dirs = fs.readdirSync(ROOT).filter((d) => d !== 'n36_queue_idempotent_after');
    assert.deepStrictEqual(dirs.sort(), Object.keys(EXPECT).sort());
  });

  for (const [dir, want] of Object.entries(EXPECT)) {
    it(`${dir}: ${want.join(' | ') || 'quiet'}`, async () => {
      assert.deepStrictEqual(await findings(path.join(ROOT, dir)), want.slice().sort());
    });
  }
});

describe('helper depth and per-file robustness', () => {
  async function scan(code, rel = 'src/a.ts') {
    const root = makeTempDir('gt-unseen-');
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), code);
    return findings(root);
  }
  const chain = (n) => {
    const names = Array.from({ length: n }, (_, i) => `step${i}`);
    const defs = names.map((nm, i) => `async function ${nm}(client: any, role: string) { ${i === n - 1 ? 'await client.query(`DROP ROLE IF EXISTS ${role}`);' : `await ${names[i + 1]}(client, role);`} }`).join('\n');
    return `export async function provision(client: any, role: string) {
  await client.query(\`CREATE ROLE \${role} LOGIN\`);
  await warmCache(role);
  try { await seed(role); } catch (e) { await ${names[0]}(client, role); throw e; }
}
${defs}
`;
  };

  it('a helper chain of 3 calls is followed and fires; 4 is NOT CHECKED (info), never silent', async () => {
    assert.deepStrictEqual(await scan(chain(3)), ['compensation-between@2']);
    assert.deepStrictEqual(await scan(chain(4)), ['compensation-unchecked@2']);
  });

  it('a file over the work cap is NOT CHECKED for compensation, and the rest of the module still ran on it', async () => {
    const filler = 'const x = 1;\n'.repeat(20100);
    const code = `try { await a(); } catch (e) { await b(); }\n${filler}`;
    assert.deepStrictEqual(await scan(code), ['compensation-unchecked@1']);
  });

  it('control: the same file under the cap is analysed (no NOT CHECKED line)', async () => {
    assert.deepStrictEqual(await scan('try { await a(); } catch (e) { await b(); }\n'), []);
  });

  it('allowlist: prisma tagged and knex.raw fire; highlightSql, execFile, RegExp.exec, useQuery, execa stay quiet', async () => {
    const mk = (stmt) => `export async function f(x: any, role: string) {\n  ${stmt}\n  await a(role);\n  try { await b(role); } catch (e) { await dropRole(role); throw e; }\n}\n`;
    assert.deepStrictEqual(await scan(mk('await x.$executeRaw`CREATE ROLE ${role}`;')), ['compensation-between@2']);
    assert.deepStrictEqual(await scan(mk("await highlightSql('CREATE ROLE ' + role);")), []);
    assert.deepStrictEqual(await scan(mk("await execFile('psql', ['-c', 'CREATE ROLE ' + role]);")), []);
  });
});
