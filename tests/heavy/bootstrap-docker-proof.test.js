'use strict';

// The firewall step of bootstrap.sh, run for real in ubuntu:24.04: every
// infra/nftables/*.nft must validate once the accounts bootstrap creates exist,
// and must NOT validate before (the bug that stopped the first real box). The
// whole-bootstrap run (--full, systemd as PID 1) is scripts/ops/bootstrap-docker-proof.sh.
// Skipped, saying so, where Docker is unavailable.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '../../scripts/ops/bootstrap-docker-proof.sh');

describe('bootstrap firewall step in ubuntu:24.04', () => {
  it('validates every nft file after the accounts exist, and fails before', { timeout: 280000 }, (t) => {
    const r = spawnSync('bash', [SCRIPT, '--nft'], { encoding: 'utf8', timeout: 270000 });
    if (r.status === 2) return t.skip(`not checked: ${r.stdout.trim()}`);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /control ok: nft refuses a missing user/);
    assert.match(r.stdout, /control ok: validating before the accounts exist fails/);
    assert.match(r.stdout, /validated [1-9]\d* nft file/);
  });
});
