'use strict';

// `node scripts/db-migrate.js --console [--plan]` (ADR-015 section 8.4) against a fake adapter:
// the plan's three ledger states, the refusal of a changed applied file, the bounds and the
// lock inside every file's transaction, the raw-bytes hash, and that the script needs no
// TypeScript loader. The same code on a real PostgreSQL is tests/heavy/console-migrate-pg.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { consolePlan, consoleApply, CONSOLE_DIR } = require('../scripts/db-migrate');
const core = require('../website/app/lib/control/migrate-core');
const { sha256Hex } = require('../website/app/lib/control/hash');

const ENV = { DATABASE_URL: 'postgresql://gt:SECRETPW@db.example/app' };
const A = 'CREATE TABLE IF NOT EXISTS a (x int)';
const B = 'CREATE TABLE IF NOT EXISTS b (x int)';

function dirWith(files) {
  const dir = makeTempDir('console-migrate-cli-');
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

/** An adapter over an in-memory ledger. `present` false = no control_migrations table. */
function fakeAdapter({ present = true, rows = [], failRegclass = false, failRead = false, failFile } = {}) {
  const calls = { queries: [], transactions: [] };
  const state = { present, rows: rows.map((r) => ({ ...r })) };
  return {
    calls,
    state,
    adapter: {
      async query(text) {
        calls.queries.push(text);
        if (/to_regclass/.test(text)) {
          if (failRegclass) throw new Error('connect ECONNREFUSED 10.9.9.9:5432');
          return [{ present: state.present }];
        }
        if (/FROM control_migrations/.test(text)) {
          if (failRead) throw new Error('permission denied for table control_migrations');
          if (!state.present) { const e = new Error('relation "control_migrations" does not exist'); e.code = '42P01'; throw e; }
          return state.rows.map((r) => ({ ...r }));
        }
        return [];
      },
      async transaction(statements) {
        calls.transactions.push(statements);
        if (failFile && statements.some((s) => s.text.includes(failFile))) throw new Error('syntax error at or near "BOOM"');
        if (statements.some((s) => /CREATE TABLE IF NOT EXISTS control_migrations/.test(s.text))) state.present = true;
        const ins = statements.find((s) => /^INSERT INTO control_migrations/.test(s.text));
        if (ins) state.rows.push({ name: ins.params[0], sha256: ins.params[1] });
      },
    },
  };
}
const make = (f) => () => f.adapter;

describe('--console --plan', () => {
  const dir = dirWith({ '0001_a.sql': A, '0002_b.sql': B });

  it('a missing ledger plans every file as pending and says so; it creates nothing', async () => {
    const f = fakeAdapter({ present: false });
    const r = await consolePlan(ENV, dir, make(f));
    assert.equal(r.code, 0);
    assert.equal(r.lines[0], 'db:migrate console plan PENDING: current=none latest=0002_b.sql pending=2 (0001_a.sql, 0002_b.sql)');
    assert.match(r.lines[1], /control_migrations is missing/);
    assert.equal(f.calls.transactions.length, 0, 'read-only');
  });

  it('CONTROL: the ledger present and equal is CURRENT; one file behind is PENDING=1', async () => {
    const rows = [{ name: '0001_a.sql', sha256: sha256Hex(A) }, { name: '0002_b.sql', sha256: sha256Hex(B) }];
    const cur = await consolePlan(ENV, dir, make(fakeAdapter({ rows })));
    assert.deepEqual(cur, { code: 0, lines: ['db:migrate console plan CURRENT: current=0002_b.sql latest=0002_b.sql pending=0'] });
    const behind = await consolePlan(ENV, dir, make(fakeAdapter({ rows: rows.slice(0, 1) })));
    assert.match(behind.lines[0], /PENDING: current=0001_a\.sql latest=0002_b\.sql pending=1 \(0002_b\.sql\)/);
  });

  it('the plan line carries the three words the deploy step parses', async () => {
    const r = await consolePlan(ENV, dir, make(fakeAdapter({ present: false })));
    for (const re of [/current=\S+/, /latest=\S+/, /pending=\d+/]) assert.match(r.lines[0], re);
  });

  it('an unreadable ledger (the check throws, or the read is denied) exits non-zero: it is NOT a missing ledger', async () => {
    for (const opt of [{ failRegclass: true }, { failRead: true }]) {
      const r = await consolePlan(ENV, dir, make(fakeAdapter(opt)));
      assert.equal(r.code, 1, JSON.stringify(opt));
      assert.match(r.lines.join('\n'), /NOT CHECKED \(ledger_unreadable\)/);
    }
  });

  it('a changed applied file exits non-zero and names the file', async () => {
    const rows = [{ name: '0001_a.sql', sha256: 'f'.repeat(64) }];
    const r = await consolePlan(ENV, dir, make(fakeAdapter({ rows })));
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /NOT CHECKED \(checksum_changed\)[\s\S]*0001_a\.sql changed after it was applied/);
  });

  it('no DATABASE_URL is exit 2; an empty directory is NOT CHECKED, not "current"', async () => {
    assert.equal((await consolePlan({}, dir, make(fakeAdapter()))).code, 2);
    const r = await consolePlan(ENV, dirWith({}), make(fakeAdapter()));
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /no_migration_files/);
  });
});

describe('--console (apply)', () => {
  it('applies the pending files in order; each file is one transaction: bounds, then the lock, then its statements, then its ledger row', async () => {
    const dir = dirWith({ '0002_b.sql': B, '0001_a.sql': `${A}\n--;;\nCREATE INDEX IF NOT EXISTS a_x ON a (x)` });
    const f = fakeAdapter({ present: false });
    const r = await consoleApply(ENV, dir, make(f));
    assert.deepEqual(r, { code: 0, lines: ['db:migrate console APPLIED 2: 0001_a.sql, 0002_b.sql'] });
    const files = f.calls.transactions.slice(1); // the first transaction creates the ledger
    assert.equal(files.length, 2);
    const first = files[0].map((s) => s.text);
    assert.match(first[0], /set_config\(\$1, \$2, true\), set_config\(\$3, \$4, true\)/);
    assert.deepEqual(files[0][0].params, ['lock_timeout', '10s', 'statement_timeout', '60s']);
    assert.match(first[1], /pg_advisory_xact_lock/);
    assert.deepEqual(first.slice(2, 4), [A, 'CREATE INDEX IF NOT EXISTS a_x ON a (x)']);
    assert.match(first[4], /^INSERT INTO control_migrations/);
    assert.equal(core.LOCK_TIMEOUT, '10s');
    assert.equal(core.STATEMENT_TIMEOUT, '60s');
  });

  it('applying again with everything recorded changes nothing (CURRENT, no file transaction)', async () => {
    const dir = dirWith({ '0001_a.sql': A });
    const f = fakeAdapter({ rows: [{ name: '0001_a.sql', sha256: sha256Hex(A) }] });
    const r = await consoleApply(ENV, dir, make(f));
    assert.deepEqual(r, { code: 0, lines: ['db:migrate console CURRENT: nothing pending'] });
    assert.equal(f.calls.transactions.some((t) => t.some((s) => s.text === A)), false);
  });

  it('a changed applied file stops everything: nothing is applied, not even the new file (control: unchanged applies it)', async () => {
    const dir = dirWith({ '0001_a.sql': A, '0002_b.sql': B });
    const bad = fakeAdapter({ rows: [{ name: '0001_a.sql', sha256: 'e'.repeat(64) }] });
    const r = await consoleApply(ENV, dir, make(bad));
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /0001_a\.sql changed after it was applied/);
    assert.equal(bad.calls.transactions.some((t) => t.some((s) => s.text === B)), false, 'nothing later ran');
    const ok = fakeAdapter({ rows: [{ name: '0001_a.sql', sha256: sha256Hex(A) }] });
    assert.match((await consoleApply(ENV, dir, make(ok))).lines[0], /APPLIED 1: 0002_b\.sql/);
  });

  it('a failing file names itself, applies nothing after it, and keeps what committed before it', async () => {
    const dir = dirWith({ '0001_a.sql': A, '0002_boom.sql': 'BOOM', '0003_c.sql': 'CREATE TABLE IF NOT EXISTS c (x int)' });
    const f = fakeAdapter({ failFile: 'BOOM' });
    const r = await consoleApply(ENV, dir, make(f));
    assert.equal(r.code, 1);
    const text = r.lines.join('\n');
    assert.match(text, /migration 0002_boom\.sql failed and was rolled back: syntax error/);
    assert.match(text, /applied before the stop: 0001_a\.sql/);
    assert.equal(f.state.rows.some((x) => x.name === '0003_c.sql'), false);
  });

  it('the ledger hash is of the RAW bytes: a CRLF file is not normalised (control: it differs from the LF text)', async () => {
    const crlf = `${A}\r\n`;
    const dir = dirWith({ '0001_a.sql': crlf });
    const f = fakeAdapter({ present: false });
    await consoleApply(ENV, dir, make(f));
    assert.equal(f.state.rows[0].sha256, sha256Hex(Buffer.from(crlf)));
    assert.notEqual(f.state.rows[0].sha256, sha256Hex(`${A}\n`));
  });

  it('no DATABASE_URL is exit 2 and applies nothing', async () => {
    const f = fakeAdapter();
    assert.equal((await consoleApply({}, dirWith({ '0001_a.sql': A }), make(f))).code, 2);
    assert.equal(f.calls.transactions.length, 0);
  });
});

describe('the shipped files and the one hash', () => {
  const files = fs.readdirSync(CONSOLE_DIR).filter((n) => /^\d{4}_.*\.sql$/.test(n));
  it('the plan sees every top-level console file and none of the schema runner\'s', () => {
    const listed = core.listFiles(CONSOLE_DIR);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.files.map((x) => x.name), files.sort());
    assert.ok(listed.files.length >= 18);
  });
  it('the raw-bytes hash equals the string hash of every shipped file (existing ledger rows still match)', () => {
    for (const f of files) {
      const bytes = fs.readFileSync(path.join(CONSOLE_DIR, f));
      assert.equal(sha256Hex(bytes), sha256Hex(bytes.toString('utf8')), f);
    }
  });
  it('contracts.ts re-exports the one definition; no other sha256 of migration files exists', () => {
    const { loadControl } = require('./control-harness');
    assert.equal(loadControl('app/lib/control/contracts.ts').sha256Hex, sha256Hex);
    const src = fs.readFileSync(path.join(CONSOLE_DIR, '..', 'app/lib/control/migrate.ts'), 'utf8') + fs.readFileSync(path.join(CONSOLE_DIR, '..', 'app/lib/control/migrate-core.js'), 'utf8');
    assert.doesNotMatch(src, /createHash/);
  });
});

describe('plain node, no TypeScript', () => {
  const script = path.join(__dirname, '..', 'scripts', 'db-migrate.js');
  it('the script loads with no .ts/.tsx file in its module graph', () => {
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(script)}); console.log(Object.keys(require.cache).filter((f) => /\\.tsx?$/.test(f)).length)`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '0');
  });
  it('run as a process: no URL is exit 2 with the reason printed; an unreachable database is exit 1 and the URL is never printed', () => {
    const none = spawnSync(process.execPath, [script, '--console', '--plan'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(none.status, 2);
    assert.match(none.stdout, /DATABASE_URL is not set/);
    const down = spawnSync(process.execPath, [script, '--console', '--plan'], {
      encoding: 'utf8', timeout: 30000, env: { PATH: process.env.PATH, DATABASE_URL: 'postgresql://gt:SECRETPW@127.0.0.1:1/app', GATETEST_DB_DRIVER: 'pg' },
    });
    assert.equal(down.status, 1, down.stdout + down.stderr);
    assert.match(down.stdout, /NOT CHECKED/);
    assert.doesNotMatch(down.stdout + down.stderr, /SECRETPW/);
  });
});

describe('no request path runs the runner', () => {
  const WEB = path.join(__dirname, '..', 'website');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' || e.name === '.next' ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]));
  it('only migrate.ts defines ensureMigrated and nothing under app/ calls it or core.apply', () => {
    const offenders = walk(path.join(WEB, 'app'))
      .filter((f) => /\.(ts|tsx|js)$/.test(f))
      .filter((f) => !/lib[\\/]control[\\/]migrate(-core)?\.(ts|js)$/.test(f))
      .filter((f) => /\bensureMigrated\s*\(|migrate-core['"]\)?[\s\S]{0,80}\.apply\s*\(/.test(fs.readFileSync(f, 'utf8')))
      // a store's `deps.ensureMigrated` is the injected check, not the runner
      .filter((f) => !/deps\??\.ensureMigrated/.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(offenders.map((f) => path.relative(WEB, f)), []);
  });
  it('CONTROL: the probe does fire on a planted request-path call', () => {
    const re = /\bensureMigrated\s*\(|migrate-core['"]\)?[\s\S]{0,80}\.apply\s*\(/;
    assert.match('const m = await ensureMigrated(sql);', re);
    assert.doesNotMatch('const m = await consoleSchemaState(sql);', re);
  });
  it('the stores\' default guard is the real check and the "not wired" shim is gone', () => {
    const src = fs.readFileSync(path.join(WEB, 'app/lib/control/stores/migrate-contract.ts'), 'utf8');
    assert.doesNotMatch(src, /not wired/);
    assert.match(src, /consoleSchemaState/);
  });
});
