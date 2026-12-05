'use strict';

// =============================================================================
// ADR-009 / GT-F.112: the DATABASE_URL bootstrap.sh writes must parse. The old
// form (postgresql://role@/db?host=%2Fvar%2Frun%2Fpostgresql, an empty host)
// makes Node's URL parser throw ERR_INVALID_URL, so db-driver.js refused it and
// deploy-on-box.sh migrate exited 19. Control pair: the localhost form passes,
// the empty-host form fails, in the real parser and the real preflight.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { driverFor } = require('../website/app/lib/db-driver');

const ROOT = path.resolve(__dirname, '..');
const BOOTSTRAP = fs.readFileSync(path.join(ROOT, 'scripts/new-box/bootstrap.sh'), 'utf8');
const PREFLIGHT = path.join(ROOT, 'scripts/new-box/env-preflight.sh');
const BLOCK = BOOTSTRAP.slice(BOOTSTRAP.indexOf('# BEGIN database-url'), BOOTSTRAP.indexOf('# END database-url'));

const GOOD = 'postgresql://gatetest@localhost/gatetest?host=%2Fvar%2Frun%2Fpostgresql';
const OLD = 'postgresql://gatetest@/gatetest?host=%2Fvar%2Frun%2Fpostgresql';

function runBlock(initial) {
  const dir = makeTempDir('gt-dburl-');
  const file = path.join(dir, '.env.local');
  fs.writeFileSync(file, initial);
  const r = spawnSync('bash', ['-c', BLOCK], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ENV_FILE: file, DB_ROLE: 'gatetest', DB_NAME: 'gatetest' },
  });
  assert.equal(r.status, 0, r.stderr);
  return fs.readFileSync(file, 'utf8');
}

function preflight(url) {
  const dir = makeTempDir('gt-dburl-pf-');
  const file = path.join(dir, '.env.local');
  const M = 'zz-planted-value-must-never-print-zz';
  fs.writeFileSync(file, [`DATABASE_URL=${url}`, `GATETEST_SECRETS_MASTER_KEY=${M}${M}`, `CRON_SECRET=${M}`,
    `SESSION_SECRET=${M}`, `GATETEST_ADMIN_PASSWORD=${M}`, 'GATETEST_ADMIN_EMAILS=a@example.test', ''].join('\n'));
  fs.chmodSync(file, 0o600);
  const r = spawnSync('bash', [PREFLIGHT, file], { encoding: 'utf8', env: { PATH: process.env.PATH, GATETEST_APP_DIR: dir } });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('bootstrap.sh DATABASE_URL', () => {
  it('writes a URL that parses with new URL() and selects the pg driver', () => {
    assert.ok(BLOCK.length > 0, 'database-url block markers present');
    const written = runBlock('').trim();
    assert.equal(written, `DATABASE_URL=${GOOD}`);
    const url = written.slice('DATABASE_URL='.length);
    assert.equal(new URL(url).hostname, 'localhost');
    assert.equal(driverFor(url, {}), 'pg');
  });

  it('control: the old empty-host form is rejected by new URL() and driverFor', () => {
    assert.throws(() => new URL(OLD));
    assert.throws(() => driverFor(OLD, {}));
  });

  it('rewrites the old empty-host line in place on a re-run, keeping other lines', () => {
    const out = runBlock(`A=1\nDATABASE_URL=${OLD}\nB=2\n`);
    assert.equal(out, `A=1\nDATABASE_URL=${GOOD}\nB=2\n`);
  });

  it('leaves any other DATABASE_URL untouched', () => {
    const other = 'postgresql://u:p@db.example.test:5432/app';
    assert.equal(runBlock(`DATABASE_URL=${other}\n`), `DATABASE_URL=${other}\n`);
    assert.equal(runBlock(`DATABASE_URL=${GOOD}\n`), `DATABASE_URL=${GOOD}\n`);
  });
});

describe('env-preflight.sh DATABASE_URL shape', () => {
  it('accepts the localhost + host-socket form as this box (unix socket, peer auth)', () => {
    const r = preflight(GOOD);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /DATABASE_URL points at this box \(unix socket, peer auth\)/);
  });

  it('control: fails the empty-host form with a reason naming the fix', () => {
    const r = preflight(OLD);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /FAIL\s+DATABASE_URL has an empty host/);
    assert.match(r.out, /localhost/);
  });
});
