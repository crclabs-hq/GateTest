// =============================================================================
// MEDIC SWEEP TEST — website/app/lib/medic/run.js
// =============================================================================
// The observe→decide→act→verify→record loop, against the mock sql from
// medic-store.test.js plus injected deliver/fetchJson. Control pairs:
// a real red escalates with a receipt; a flap clears without paging;
// autopilot off observes but only records 'skipped'; the sweep gate and
// the escalate cooldown both hold.
// =============================================================================

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { runMedicSweep } = require('../website/app/lib/medic/run');
const { MEDIC_CASES } = require('../website/app/lib/medic/cases');
const { makeMockSql } = require('./medic-store.test');
const mailTransport = require('../website/app/lib/mail-transport');
const { renderEnv } = require('../website/app/lib/secrets/render-env');

/** scan_queue reads routed on top of the store mock. */
function withQueue(sql, { queued = 0, oldestSeconds = null, lastClaimSeconds = 5 } = {}) {
  const inner = sql;
  async function routed(strings, ...values) {
    const text = strings.join(' ').toLowerCase();
    if (text.includes('from scan_queue')) {
      if (text.includes('min(created_at)')) {
        return [{ oldest_seconds: oldestSeconds, queued }];
      }
      return [{ queued, last_claim_seconds: lastClaimSeconds }];
    }
    if (text.includes('from platform_secrets')) return [];
    return inner(strings, ...values);
  }
  routed.state = inner.state;
  return routed;
}

function healthyDeps(sql, overrides = {}) {
  return {
    sql,
    env: { MAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test_fixture_not_a_key' },
    now: new Date('2026-10-09T12:00:00Z'),
    mailTransport,
    deliver: async () => ({ ok: true, id: 'receipt-1', provider: 'resend' }),
    fetchJson: async () => ({ status: 'ok', failing: [] }),
    // secrets:apply-chain fakes — a healthy, fully installed chain.
    secretsCrypto: { loadKeyring: () => ({}) },
    secretsMaterialize: { unitEnvPath: () => '/var/lib/gatetest/unit-env/platform.env' },
    // Nothing stored, and a rendered-empty platform.env: in sync.
    fs: { existsSync: () => true, readFileSync: () => renderEnv([], { now: Date.parse('2026-10-09T11:00:00Z') }) },
    ...overrides,
  };
}

describe('medic sweep — healthy platform', () => {
  it('all five cases pass, no actions fire, the run is recorded', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    const summary = await runMedicSweep(healthyDeps(sql));
    assert.equal(summary.ran, true);
    assert.equal(summary.casesTotal, MEDIC_CASES.length);
    assert.equal(summary.reds, 0);
    assert.equal(summary.notChecked, 0);
    assert.equal(sql.state.actions.length, 0);
    assert.equal(sql.state.runs.length, 1);
  });

  it('a second sweep inside the gate window does not run', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    const deps = healthyDeps(sql);
    await runMedicSweep(deps);
    const second = await runMedicSweep({ ...deps, now: new Date('2026-10-09T12:10:00Z') });
    assert.equal(second.ran, false);
    assert.equal(second.reason, 'swept recently');
    assert.equal(sql.state.runs.length, 1);
  });
});

describe('medic sweep — a real red escalates with a receipt', () => {
  let sql;
  let delivered;
  beforeEach(() => {
    sql = withQueue(makeMockSql(), { queued: 0 });
    delivered = [];
  });

  function redReadinessDeps(extra = {}) {
    return healthyDeps(sql, {
      fetchJson: async () => ({ status: 'down', failing: ['db'] }),
      deliver: async (msg) => {
        delivered.push(msg);
        return { ok: true, id: 'receipt-42', provider: 'resend' };
      },
      ...extra,
    });
  }

  it('fail → rerun-probe (still red) → escalate done with the provider receipt', async () => {
    const summary = await runMedicSweep(redReadinessDeps());
    assert.equal(summary.reds, 1);
    const acts = sql.state.actions.filter((a) => a.case_id === 'platform:readiness');
    assert.deepEqual(
      acts.map((a) => [a.action_id, a.status]),
      [
        ['rerun-probe', 'done'],
        ['escalate', 'done'],
      ],
    );
    const receipt = JSON.parse(acts[1].detail_json);
    assert.equal(receipt.receipt, 'receipt-42');
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].subject, /platform:readiness/);
  });

  it('a refused send is recorded failed — never silently green', async () => {
    await runMedicSweep(
      redReadinessDeps({ deliver: async () => ({ ok: false, error: 'rejected', provider: 'resend' }) }),
    );
    const escalate = sql.state.actions.find((a) => a.action_id === 'escalate');
    assert.equal(escalate.status, 'failed');
    assert.match(escalate.detail_json, /rejected/);
  });

  it('a second red within the cooldown skips the page instead of re-paging', async () => {
    const deps = redReadinessDeps();
    await runMedicSweep(deps);
    // 40 min later: past the 25-min sweep gate, inside the 24h escalate
    // cooldown, and under the 90-min heartbeat threshold (a wider jump
    // legitimately reds medic:heartbeat too — measured, not guessed).
    await runMedicSweep({ ...deps, now: new Date('2026-10-09T12:40:00Z') });
    const escalates = sql.state.actions.filter(
      (a) => a.action_id === 'escalate' && a.case_id === 'platform:readiness',
    );
    assert.deepEqual(
      escalates.map((a) => a.status),
      ['done', 'skipped'],
    );
    assert.equal(delivered.length, 1);
  });
});

describe('medic sweep — flap clearance', () => {
  it('a red that passes on the re-probe records pass and never pages', async () => {
    const sql = withQueue(makeMockSql(), { queued: 0 });
    let calls = 0;
    const deps = healthyDeps(sql, {
      fetchJson: async () => {
        calls += 1;
        return calls === 1 ? { status: 'down', failing: ['queue'] } : { status: 'ok', failing: [] };
      },
      deliver: async () => {
        throw new Error('must not page a flap');
      },
    });
    const summary = await runMedicSweep(deps);
    assert.equal(summary.reds, 0);
    const row = sql.state.board.get('platform:readiness');
    assert.equal(row.status, 'pass');
    const escalates = sql.state.actions.filter((a) => a.action_id === 'escalate');
    assert.equal(escalates.length, 0);
  });
});

describe('medic sweep — autopilot off still observes', () => {
  it('the board updates, every would-be action is recorded skipped, nothing sends', async () => {
    const sql = withQueue(makeMockSql(), { queued: 3, oldestSeconds: 3600, lastClaimSeconds: 3600 });
    sql.state.controls.set('autopilot', 'off');
    let paged = false;
    const summary = await runMedicSweep(
      healthyDeps(sql, {
        fetchJson: async () => ({ status: 'down', failing: ['db'] }),
        deliver: async () => {
          paged = true;
          return { ok: true, id: 'x', provider: 'resend' };
        },
      }),
    );
    assert.equal(summary.ran, true);
    assert.ok(summary.reds >= 3, `expected readiness+queue+worker red, got ${summary.reds}`);
    assert.equal(paged, false);
    const statuses = new Set(sql.state.actions.map((a) => a.status));
    assert.deepEqual([...statuses], ['skipped']);
    assert.equal(sql.state.board.get('platform:readiness').status, 'fail');
  });
});

describe('medic sweep — honesty of the third state', () => {
  it('an unreadable scan_queue reports not_checked, never pass, and does not page', async () => {
    const base = makeMockSql();
    async function broken(strings, ...values) {
      const text = strings.join(' ').toLowerCase();
      if (text.includes('from scan_queue')) throw new Error('relation scan_queue is gone');
      return base(strings, ...values);
    }
    broken.state = base.state;
    let paged = false;
    const summary = await runMedicSweep(
      healthyDeps(broken, {
        deliver: async () => {
          paged = true;
          return { ok: true, id: 'x', provider: 'resend' };
        },
      }),
    );
    assert.equal(summary.ran, true);
    assert.equal(summary.notChecked, 2); // queue:drain + worker:liveness
    assert.equal(summary.reds, 0);
    assert.equal(paged, false);
    assert.equal(broken.state.board.get('queue:drain').status, 'not_checked');
  });

  it('the sweep itself never throws — a broken store reports, not crashes', async () => {
    async function dead() {
      throw new Error('db down');
    }
    const summary = await runMedicSweep(healthyDeps(dead));
    assert.equal(summary.ran, false);
    assert.equal(summary.reason, 'sweep errored');
  });
});

describe('secrets:apply-chain — a half-wired panel pages instead of lurking', () => {
  const chainCase = MEDIC_CASES.find((c) => c.id === 'secrets:apply-chain');
  const { StoreUnavailable, fingerprint } = require('../website/app/lib/secrets/crypto');

  // Three stored secrets and the values the running process holds for them.
  // Fixture values only; the file and the fingerprints are GENERATED by the
  // real renderer and the real fingerprint, never typed.
  const VALUES = Object.freeze({
    ALPHA_TOKEN: 'fixture-alpha-value-1',
    BRAVO_TOKEN: 'fixture-bravo-value-2',
    CHARLIE_TOKEN: 'fixture-charlie-value-3',
  });
  const STORED = Object.entries(VALUES).map(([name, value]) => ({ name, fingerprint: fingerprint(value) }));
  const RENDERED_AT = Date.parse('2026-10-01T00:00:00.000Z');
  const render = (values) =>
    renderEnv(Object.entries(values).map(([name, value]) => ({ name, value })), { now: RENDERED_AT });
  const IN_SYNC_FILE = render(VALUES);

  function chainDeps(overrides = {}) {
    return {
      env: { ...VALUES },
      now: new Date('2026-10-10T07:00:00Z'),
      sql: async () => STORED,
      secretsCrypto: { loadKeyring: () => ({}) },
      secretsMaterialize: { unitEnvPath: () => '/var/lib/gatetest/unit-env/platform.env' },
      fs: { existsSync: () => true, readFileSync: () => IN_SYNC_FILE },
      ...overrides,
    };
  }

  /** No verdict may carry a value — names only. */
  function assertNoValues(v, extra = []) {
    const text = JSON.stringify(v);
    for (const value of [...Object.values(VALUES), ...extra]) {
      assert.ok(!text.includes(value), `verdict leaked a value: ${text}`);
    }
  }

  it('missing master key fails with the owner step named (the 2026-10-10 state)', async () => {
    const v = await chainCase.probe(
      chainDeps({
        secretsCrypto: {
          loadKeyring: () => {
            throw new StoreUnavailable('master_key_missing', 'master_key is not set');
          },
        },
      }),
    );
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /owner step 2/);
    assert.match(v.reason, /GATETEST_SECRETS_MASTER_KEY/);
  });

  it('missing unit-env directory fails naming install-secrets.sh', async () => {
    const v = await chainCase.probe(chainDeps({ fs: { existsSync: () => false } }));
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /install-secrets\.sh/);
  });

  it('stored rows with no rendered platform.env fails', async () => {
    const v = await chainCase.probe(chainDeps({ fs: { existsSync: (p) => !String(p).endsWith('platform.env') } }));
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /never been rendered/);
  });

  it('an absent platform_secrets table reads as idle pass, never an outage (control)', async () => {
    const v = await chainCase.probe(
      chainDeps({
        sql: async () => {
          throw new Error('relation "platform_secrets" does not exist');
        },
        fs: { existsSync: (p) => !String(p).endsWith('platform.env') },
      }),
    );
    assert.equal(v.status, 'pass');
    assert.match(v.reason, /nothing stored yet/);
  });

  it('a healthy live chain passes: file in sync, every stored value in the process (control)', async () => {
    const v = await chainCase.probe(chainDeps());
    assert.equal(v.status, 'pass');
    assert.match(v.reason, /3 stored/);
    assertNoValues(v);
  });

  // Reproduced 2026-10-15 on gcom/main 24570bcf: 3 stored rows over a
  // platform.env holding count=0 read `pass "chain live — 3 stored,
  // platform.env rendered"`. Existence was checked; sync never was.
  it('3 stored over a rendered-empty platform.env fails out_of_sync naming the keys', async () => {
    const v = await chainCase.probe(
      chainDeps({
        fs: { existsSync: () => true, readFileSync: () => '# rendered_at=2026-10-01T00:00:00.000Z count=0\n' },
      }),
    );
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /out_of_sync/);
    assert.deepEqual(v.evidence.drifting, ['ALPHA_TOKEN', 'BRAVO_TOKEN', 'CHARLIE_TOKEN']);
    assert.equal(v.evidence.lastAppliedAt, '2026-10-01T00:00:00.000Z');
    assertNoValues(v);
  });

  it('one value changed in the store but not re-applied names only that key', async () => {
    const v = await chainCase.probe(
      chainDeps({
        fs: { existsSync: () => true, readFileSync: () => render({ ...VALUES, BRAVO_TOKEN: 'fixture-bravo-old-value' }) },
      }),
    );
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /out_of_sync/);
    assert.deepEqual(v.evidence.drifting, ['BRAVO_TOKEN']);
    assertNoValues(v, ['fixture-bravo-old-value']);
  });

  it('a key left in platform.env after it left the store is drift too', async () => {
    const v = await chainCase.probe(
      chainDeps({
        fs: { existsSync: () => true, readFileSync: () => render({ ...VALUES, DELTA_TOKEN: 'fixture-delta-value' }) },
      }),
    );
    assert.equal(v.status, 'fail');
    assert.deepEqual(v.evidence.drifting, ['DELTA_TOKEN']);
    assertNoValues(v, ['fixture-delta-value']);
  });

  it('an unreadable platform.env is not_checked, never pass and never fail', async () => {
    const v = await chainCase.probe(
      chainDeps({
        fs: {
          existsSync: () => true,
          readFileSync: () => {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          },
        },
      }),
    );
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /could not read platform\.env/);
    assert.equal(v.evidence.reason, 'permission_denied');
  });

  it('a stored value absent from the running process fails as stored but not running', async () => {
    const running = { ...VALUES };
    delete running.CHARLIE_TOKEN;
    const v = await chainCase.probe(chainDeps({ env: running }));
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /stored but not in the running process/);
    assert.deepEqual(v.evidence.notRunning, ['CHARLIE_TOKEN']);
    assertNoValues(v);
  });

  it('a process still holding the pre-apply value fails the same way (the restart never landed)', async () => {
    const v = await chainCase.probe(chainDeps({ env: { ...VALUES, ALPHA_TOKEN: 'fixture-alpha-before-apply' } }));
    assert.equal(v.status, 'fail');
    assert.match(v.reason, /stored but not in the running process/);
    assert.deepEqual(v.evidence.notRunning, ['ALPHA_TOKEN']);
    assertNoValues(v, ['fixture-alpha-before-apply']);
  });

  it('a row without a name and fingerprint is not_checked — never read as nothing stored', async () => {
    const v = await chainCase.probe(chainDeps({ sql: async () => [{ n: 3 }] }));
    assert.equal(v.status, 'not_checked');
    assert.match(v.reason, /unrecognised/);
  });

  it('an unrelated DB error is not_checked, never pass', async () => {
    const v = await chainCase.probe(
      chainDeps({
        sql: async () => {
          throw new Error('connection refused');
        },
      }),
    );
    assert.equal(v.status, 'not_checked');
  });
});
