'use strict';

/**
 * Shared deps for the medic sweep tests (tests/medic-run.test.js,
 * tests/medic-secrets-apply-chain.test.js, tests/medic-surgeon.test.js) and
 * the Sentry intake test (tests/heal-sentry-webhook.test.js): the scan_queue
 * router over the store mock, in-memory heal_log and usage_events fakes
 * (the two tables the surgeon rung reads and writes), and a fully healthy
 * platform. One definition, imported by all of them.
 */
const mailTransport = require('../../website/app/lib/mail-transport');
const { renderEnv } = require('../../website/app/lib/secrets/render-env');

function statementText(strings) {
  return strings.join(' $ ').replace(/\s+/g, ' ').trim().toLowerCase();
}

function stateOf(inner) {
  if (!inner.state) inner.state = {};
  return inner.state;
}

/**
 * In-memory heal_log over any tagged-template fake. Every statement
 * lib/heal/store.js issues is answered from `sql.state.healLog` (an array of
 * rows in column names); anything else goes to `inner`. A seeded row is a
 * Sentry row unless it says `kind: 'ci'`; its source_id defaults to its
 * sentry_id (the production backfill).
 */
function withHealLog(inner, initialRows = []) {
  const state = stateOf(inner);
  state.healLog = initialRows.map((r, i) => ({
    id: i + 1,
    kind: 'sentry',
    source_id: r.source_id === undefined ? r.sentry_id || null : r.source_id,
    status: 'observed',
    diagnosis: null,
    patch: null,
    confidence: null,
    proposal_url: null,
    failure_reason: null,
    medic_run_id: null,
    target_json: r.target_json === undefined ? JSON.stringify(r.target || null) : r.target_json,
    observed_at: new Date('2026-10-09T11:00:00Z'),
    ...r,
  }));
  const rows = state.healLog;
  async function routed(strings, ...values) {
    const text = statementText(strings);
    if (!text.includes('heal_log')) return inner(strings, ...values);
    if (text.startsWith('create table') || text.startsWith('alter table') || text.startsWith('create index') || text.startsWith('create unique index')) return [];
    if (text.includes('as duplicates from')) {
      const seen = new Map();
      for (const r of rows) {
        if (r.source_id == null) continue;
        const k = `${r.kind}\u0000${r.source_id}`;
        seen.set(k, (seen.get(k) || 0) + 1);
      }
      return [{ duplicates: [...seen.values()].filter((n) => n > 1).length }];
    }
    if (text.startsWith("update heal_log set status = 'legacy'")) {
      for (const r of rows) if (r.status === 'observed' && r.diagnosis !== null) r.status = 'legacy';
      return [];
    }
    if (text.startsWith('update heal_log set source_id = sentry_id')) {
      for (const r of rows) if (r.source_id == null && r.sentry_id != null) r.source_id = r.sentry_id;
      return [];
    }
    if (text.startsWith('insert into heal_log')) {
      const [kind, sourceId, sentryId, repoName, errorType, filePath, targetJson, observedAt, createdAt, existsKind, existsId] = values;
      if (rows.some((r) => r.kind === existsKind && r.source_id === existsId)) return [];
      const id = rows.length + 1;
      rows.push({
        id, kind, source_id: sourceId, sentry_id: sentryId, repo_name: repoName, error_type: errorType, file_path: filePath,
        target_json: targetJson, status: 'observed', observed_at: observedAt, created_at: createdAt,
        diagnosis: null, patch: null, confidence: null, proposal_url: null, failure_reason: null, medic_run_id: null,
      });
      return [{ id }];
    }
    if (text.startsWith('select id, status, proposal_url, failure_reason from heal_log where kind')) {
      const hit = rows.find((r) => r.kind === values[0] && r.source_id === values[1]);
      return hit ? [{ id: hit.id, status: hit.status, proposal_url: hit.proposal_url, failure_reason: hit.failure_reason }] : [];
    }
    if (text.includes('count(*)::int as observed')) {
      const observed = rows.filter((r) => r.status === 'observed' && r.kind === values[0]);
      const oldest = observed.reduce((min, r) => (!min || r.observed_at < min ? r.observed_at : min), null);
      return [{ observed: observed.length, oldest_observed_at: oldest }];
    }
    if (text.includes("from heal_log where status = 'observed' and kind = $ order by observed_at")) {
      return rows
        .filter((r) => r.status === 'observed' && r.kind === values[0])
        .sort((a, b) => a.observed_at - b.observed_at || a.id - b.id)
        .slice(0, values[1]);
    }
    if (text.includes("set status = 'diagnosed'")) {
      const [diagnosis, patch, confidence, medicRunId, durationMs, filePath, id] = values;
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, { status: 'diagnosed', diagnosis, patch, confidence, medic_run_id: medicRunId, duration_ms: durationMs, file_path: filePath ?? r.file_path });
      return [];
    }
    if (text.includes("set status = 'proposed'")) {
      const [proposalUrl, id] = values;
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, { status: 'proposed', proposal_url: proposalUrl, failure_reason: null });
      return [];
    }
    if (text.includes("set status = 'failed'")) {
      const [reason, medicRunId, id] = values;
      const r = rows.find((x) => x.id === id);
      if (r) Object.assign(r, { status: 'failed', failure_reason: reason, medic_run_id: medicRunId ?? r.medic_run_id });
      return [];
    }
    throw new Error(`heal_log fake: unrecognised statement: ${text.slice(0, 90)}`);
  }
  routed.state = state;
  return routed;
}

/**
 * In-memory usage_events over any tagged-template fake: the INSERT
 * server-spend-guard.js books through recordUsage, and the grouped SELECT
 * summarizeUsage reads — including the `suite LIKE` prefix filter the medic
 * budget uses. Rows live in `sql.state.usage`.
 */
function withUsageLedger(inner) {
  const state = stateOf(inner);
  state.usage = [];
  const rows = state.usage;
  async function routed(strings, ...values) {
    const text = statementText(strings);
    if (!text.includes('usage_events')) return inner(strings, ...values);
    if (text.startsWith('create') || text.startsWith('alter table')) return [];
    if (text.startsWith('insert into usage_events')) {
      const [occurredAt, accountKey, surface, , suite, , , , aiCalls, tokensIn, tokensOut, usd, keyOwner] = values;
      const id = rows.length + 1;
      rows.push({
        id, occurred_at: new Date(occurredAt), account_key: accountKey, surface, suite,
        ai_calls: aiCalls, tokens_in: tokensIn, tokens_out: tokensOut, usd_estimated: usd, key_owner: keyOwner,
      });
      return [{ id }];
    }
    if (text.startsWith('select') && text.includes('from usage_events')) {
      const [keys, fromIso, toIso, pattern] = values;
      const from = new Date(fromIso);
      const to = new Date(toIso);
      const prefix = text.includes('suite like') ? String(pattern).replace(/%$/, '').replace(/\\(.)/g, '$1') : null;
      return rows
        .filter((r) => keys.includes(r.account_key) && r.occurred_at >= from && r.occurred_at <= to)
        .filter((r) => prefix === null || (typeof r.suite === 'string' && r.suite.startsWith(prefix)))
        .map((r) => ({
          day: r.occurred_at.toISOString().slice(0, 10), surface: r.surface, key_owner: r.key_owner, events: 1,
          modules_run: 0, findings_total: 0, findings_blocking: 0, ai_calls: r.ai_calls,
          tokens_in: r.tokens_in, tokens_out: r.tokens_out, usd_estimated: r.usd_estimated,
        }));
    }
    throw new Error(`usage_events fake: unrecognised statement: ${text.slice(0, 90)}`);
  }
  routed.state = state;
  return routed;
}

/** scan_queue reads routed on top of the store mock, plus the heal_log and usage_events fakes. */
function withQueue(sql, { queued = 0, oldestSeconds = null, lastClaimSeconds = 5, healLog = [] } = {}) {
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
  return withUsageLedger(withHealLog(routed, healLog));
}

/**
 * A git-host client whose merge gate on main is GREEN — the ci:main-red
 * case's healthy answer. Tests of the fixer bring their own recording
 * client; every other medic test gets this one so a healthy platform reads
 * pass, not not_checked.
 */
function greenGluecron() {
  return {
    resolveRepoAuth: async () => ({ token: 'glc_fixture_not_a_token', source: 'gluecron' }), // gluecron:allow-secret
    listWorkflowRuns: async () => ({
      status: 200,
      data: { total_count: 1, workflow_runs: [{ id: 'green-run-1', run_number: 1, head_sha: 'a'.repeat(40), head_branch: 'main', status: 'success', conclusion: 'success' }] },
    }),
  };
}

/** What GET /api/health/deep answers: every check ok unless named. One definition for the medic tests. */
function deepHealth(overrides = {}) {
  const checks = { db: 'ok', queue: 'ok', ai: 'ok', mail: 'ok', runtime: 'ok', ...overrides };
  const failing = Object.entries(checks).filter(([, s]) => s !== 'ok').map(([n]) => n);
  return {
    ok: failing.length === 0,
    status: failing.length === 0 ? 'ok' : 'degraded',
    failing,
    checks: Object.fromEntries(Object.entries(checks).map(([n, status]) => [n, { status }])),
  };
}

function healthyDeps(sql, overrides = {}) {
  return {
    sql,
    gluecron: greenGluecron(),
    env: { MAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_test_fixture_not_a_key' }, // gluecron:allow-secret
    now: new Date('2026-10-09T12:00:00Z'),
    mailTransport,
    deliver: async () => ({ ok: true, id: 'receipt-1', provider: 'resend' }),
    fetchJson: async () => deepHealth(),
    // secrets:apply-chain fakes — a healthy, fully installed chain.
    secretsCrypto: { loadKeyring: () => ({}) },
    secretsMaterialize: { unitEnvPath: () => '/var/lib/gatetest/unit-env/platform.env' },
    // Nothing stored, and a rendered-empty platform.env: in sync.
    fs: { existsSync: () => true, readFileSync: () => renderEnv([], { now: Date.parse('2026-10-09T11:00:00Z') }) },
    ...overrides,
  };
}

module.exports = { deepHealth, withQueue, withHealLog, withUsageLedger, healthyDeps, greenGluecron };
