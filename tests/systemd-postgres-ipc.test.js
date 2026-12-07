'use strict';
/**
 * A unit that runs as the database server's own user must never set
 * RemoveIPC=yes: when its oneshot exits, systemd removes every SysV/POSIX IPC
 * object that user owns, including the running Postgres server's dynamic shared
 * memory, and every new connection then fails ("could not open shared memory
 * segment"). Measured 2026-12-05 on gatetest-hz-1: a 03:45Z backup left the
 * database unreadable until a manual restart at 07:48Z.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const INFRA = path.join(__dirname, '..', 'infra');

function setting(text, key) {
  const m = text.match(new RegExp('^\\s*' + key + '\\s*=\\s*(\\S+)\\s*$', 'm'));
  return m ? m[1] : null;
}

/** True when the unit runs as postgres and also removes that user's IPC. */
function removesPostgresIpc(text) {
  return setting(text, 'User') === 'postgres' && setting(text, 'RemoveIPC') === 'yes';
}

function serviceFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...serviceFiles(p));
    else if (e.name.endsWith('.service')) out.push(p);
  }
  return out;
}

describe('postgres-user units keep the server IPC', () => {
  it('control pair: the planted bad unit is flagged, the other user is not', () => {
    assert.equal(removesPostgresIpc('[Service]\nUser=postgres\nRemoveIPC=yes\n'), true);
    assert.equal(removesPostgresIpc('[Service]\nUser=gatetest\nRemoveIPC=yes\n'), false);
    assert.equal(removesPostgresIpc('[Service]\nUser=postgres\nRemoveIPC=no\n'), false);
  });

  it('finds the backup and verify units as postgres-user units', () => {
    const pg = serviceFiles(INFRA).filter((f) => setting(fs.readFileSync(f, 'utf8'), 'User') === 'postgres');
    const names = pg.map((f) => path.basename(f));
    assert.ok(names.includes('gatetest-db-backup.service'), names.join());
    assert.ok(names.includes('gatetest-db-verify.service'), names.join());
  });

  it('no infra service running as postgres sets RemoveIPC=yes', () => {
    const bad = serviceFiles(INFRA)
      .filter((f) => removesPostgresIpc(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(INFRA, f));
    assert.deepEqual(bad, []);
  });
});
