'use strict';
/**
 * Medic case registry — the platform self-test board's probes.
 *
 * Each case watches a GATETEST-OWN surface (the queue, the readiness route,
 * the medic's own liveness, the escalation path) — never a customer target;
 * customer targets already have the watchdog (/api/watches/tick). Every
 * probe answers three-state (pass | fail | not_checked) with the reason and
 * machine evidence, is time-boxed by the runner, and never throws: a probe
 * that cannot run reports not_checked, because "could not look" must never
 * read as "looked and found nothing" (Doctrine #1).
 *
 * Pure + DI: deps = { sql, fetchJson(url), now, env }. No module-scope
 * state (serverless rules).
 */

/** Oldest queued row may wait this long before the queue counts as stuck. */
const QUEUE_STUCK_MINUTES = 15;

/** The medic itself must have swept within this window (3× the cadence). */
const HEARTBEAT_STALE_MINUTES = 90;

function verdict(status, reason, evidence) {
  return { status, reason, evidence: evidence === undefined ? null : evidence };
}

/**
 * platform:readiness — the deep health route's own composite verdict
 * (db/queue/ai required; mail/runtime optional — health-composite.js is the
 * one definition and this case deliberately consumes it over HTTP exactly
 * as an outside monitor would, so a broken route IS a broken case).
 */
async function probeReadiness(deps) {
  let body;
  try {
    body = await deps.fetchJson('/api/health/deep');
  } catch (err) {
    return verdict('fail', 'deep health route unreachable', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!body || typeof body.status !== 'string') {
    return verdict('not_checked', 'deep health answered an unrecognised shape', { body: null });
  }
  if (body.status === 'ok') return verdict('pass', 'all required checks ok');
  return verdict('fail', `readiness ${body.status}`, {
    failing: Array.isArray(body.failing) ? body.failing : [],
  });
}

/** queue:drain — queued work must not sit beyond the worker's cadence. */
async function probeQueueDrain(deps) {
  let rows;
  try {
    rows = await deps.sql`
      SELECT EXTRACT(EPOCH FROM (NOW() - MIN(created_at)))::int AS oldest_seconds,
             COUNT(*)::int AS queued
      FROM scan_queue WHERE status = 'queued'
    `;
  } catch (err) {
    return verdict('not_checked', 'could not read scan_queue', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const queued = rows.length > 0 ? rows[0].queued || 0 : 0;
  const oldestSeconds = rows.length > 0 ? rows[0].oldest_seconds : null;
  if (queued === 0) return verdict('pass', 'queue empty');
  if (oldestSeconds !== null && oldestSeconds > QUEUE_STUCK_MINUTES * 60) {
    return verdict('fail', `oldest queued row waiting ${Math.round(oldestSeconds / 60)} min`, {
      queued,
      oldestSeconds,
    });
  }
  return verdict('pass', `${queued} queued, oldest ${oldestSeconds ?? 0}s`, { queued, oldestSeconds });
}

/**
 * worker:liveness — when queued work exists, SOMETHING must have claimed or
 * finished a row recently; the worker tick leaving queued rows untouched is
 * the silent-cron outage class. An empty queue proves nothing either way,
 * so it reads pass with the idle reason (the drain case above covers decay).
 */
async function probeWorkerLiveness(deps) {
  let rows;
  try {
    rows = await deps.sql`
      SELECT
        (SELECT COUNT(*)::int FROM scan_queue WHERE status = 'queued') AS queued,
        (SELECT EXTRACT(EPOCH FROM (NOW() - MAX(started_at)))::int
           FROM scan_queue WHERE started_at IS NOT NULL) AS last_claim_seconds
    `;
  } catch (err) {
    return verdict('not_checked', 'could not read scan_queue', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const queued = rows.length > 0 ? rows[0].queued || 0 : 0;
  const lastClaimSeconds = rows.length > 0 ? rows[0].last_claim_seconds : null;
  if (queued === 0) return verdict('pass', 'idle — no queued work to prove the worker with');
  if (lastClaimSeconds === null || lastClaimSeconds > QUEUE_STUCK_MINUTES * 60) {
    return verdict('fail', 'queued work exists but nothing has claimed a row recently', {
      queued,
      lastClaimSeconds,
    });
  }
  return verdict('pass', `worker active ${lastClaimSeconds}s ago with ${queued} queued`, {
    queued,
    lastClaimSeconds,
  });
}

/**
 * medic:heartbeat — the previous sweep's age. The first run passes by
 * construction; afterwards a gap over HEARTBEAT_STALE_MINUTES means the
 * host tick stopped carrying the medic (or stopped firing at all). This is
 * the row an OUTSIDE monitor should read via /api/medic/status: when cron
 * dies, nothing inside the box can page, and the exported fact is the fix.
 */
async function probeHeartbeat(deps) {
  let last;
  try {
    const rows = await deps.sql`
      SELECT started_at FROM medic_runs ORDER BY id DESC LIMIT 1 OFFSET 1
    `;
    last = rows.length > 0 ? new Date(rows[0].started_at) : null;
  } catch (err) {
    return verdict('not_checked', 'could not read medic_runs', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!last) return verdict('pass', 'first recorded sweep');
  const ageMinutes = Math.round((deps.now.getTime() - last.getTime()) / 60000);
  if (ageMinutes > HEARTBEAT_STALE_MINUTES) {
    return verdict('fail', `previous sweep ${ageMinutes} min ago`, { ageMinutes });
  }
  return verdict('pass', `previous sweep ${ageMinutes} min ago`, { ageMinutes });
}

/**
 * escalation:path — a red that can page nobody is itself a red (the
 * Tallrig principle, re-earned here natively): the mail transport must be
 * configured, because mail is phase 1's only escalation channel.
 */
async function probeEscalationPath(deps) {
  try {
    const { mailConfigured, mailProvider } = deps.mailTransport;
    if (mailConfigured(deps.env)) {
      return verdict('pass', `escalation channel configured (${mailProvider(deps.env)})`);
    }
    return verdict('fail', 'no escalation channel — mail transport unconfigured', {
      provider: mailProvider(deps.env),
    });
  } catch (err) {
    return verdict('not_checked', 'could not read mail transport config', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * secrets:apply-chain — the admin secrets panel's whole delivery chain.
 *
 * Earned 2026-10-10: the panel's CODE half shipped complete and tested
 * while its BOX half (install-secrets.sh + the master key — the two owner
 * steps in docs/ops/secrets-panel.md) sat unrun for ten days, and nothing
 * paged. To the owner that reads as "not fully built". This case makes
 * that state impossible to hide: half-wired = red = page. Names only,
 * never a value — the keyring loader's own errors are name-only by
 * design (crypto.js decodeKey).
 *
 * Chain, in install order:
 *   1. master key loadable (GATETEST_SECRETS_MASTER_KEY, owner step 2)
 *   2. unit-env directory present (install-secrets.sh, owner step 1)
 *   3. stored rows, if any, actually rendered to platform.env
 *   4. platform.env IN SYNC with the store (panel.js applyStateOf — the
 *      same answer the panel's listing gives; drifting key names only)
 *   5. every stored value is the one the running process holds
 *      (shadow.js detectShadow `live`) — the medic sweep runs inside the
 *      web process (/api/watches/tick), so deps.env IS that process's env
 *
 * Earned 2026-10-15 (gcom/main 24570bcf): links 4 and 5 were missing, and
 * 3 stored rows over a platform.env holding count=0 read `pass "chain live
 * — 3 stored, platform.env rendered"`. Existence is not delivery.
 */
async function probeSecretsApplyChain(deps) {
  const fsImpl = deps.fs || require('node:fs');
  const secretsCrypto = deps.secretsCrypto || require('../secrets/crypto');
  const secretsMaterialize = deps.secretsMaterialize || require('../secrets/materialize');
  const { applyStateOf } = require('../secrets/panel');
  const { detectShadow } = require('../secrets/shadow');

  try {
    secretsCrypto.loadKeyring(deps.env);
  } catch (err) {
    return verdict(
      'fail',
      'master key not usable — owner step 2 of docs/ops/secrets-panel.md (GATETEST_SECRETS_MASTER_KEY)',
      { error: (err instanceof Error ? err.message : String(err)).slice(0, 160) },
    );
  }

  const envPath = secretsMaterialize.unitEnvPath(deps.env);
  const envDir = envPath.slice(0, envPath.lastIndexOf('/'));
  let dirExists;
  let fileExists;
  try {
    dirExists = fsImpl.existsSync(envDir);
    fileExists = fsImpl.existsSync(envPath);
  } catch (err) {
    return verdict('not_checked', 'could not read the unit-env path', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!dirExists) {
    return verdict(
      'fail',
      'install-secrets.sh has never been run on this box — owner step 1 of docs/ops/secrets-panel.md',
      { missingDir: envDir },
    );
  }

  let raw = [];
  try {
    raw = await deps.sql`SELECT name, fingerprint FROM platform_secrets ORDER BY name`;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The table is created lazily on the panel's first use; absent table =
    // nothing stored, which is a healthy idle chain, not an outage.
    if (!/platform_secrets|does not exist|42P01/i.test(message)) {
      return verdict('not_checked', 'could not read stored secrets', {
        error: message.slice(0, 160),
      });
    }
  }
  const rows = storedFingerprintRows(raw);
  if (!rows) {
    return verdict('not_checked', 'platform_secrets answered an unrecognised row shape', {
      rows: Array.isArray(raw) ? raw.length : null,
    });
  }
  const stored = rows.length;
  if (!fileExists) {
    if (stored > 0) {
      return verdict('fail', 'stored secrets have never been rendered to platform.env', { stored, envPath });
    }
    return verdict('pass', 'chain installed — nothing stored yet', { stored });
  }

  const sync = applyStateOf(rows, envPath, fsImpl);
  if (!sync.applied) return syncVerdict(sync, stored, envPath);

  const notRunning = rows
    .filter((r) => !detectShadow({ name: r.name, storedFingerprint: r.fingerprint, runtimeEnv: deps.env || {}, appEnv: null }).live)
    .map((r) => r.name);
  if (notRunning.length > 0) {
    return verdict(
      'fail',
      `stored but not in the running process — ${notRunning.length} of ${stored} (${notRunning.join(', ')}); the process predates the last apply or its unit does not load platform.env`,
      { stored, notRunning, lastAppliedAt: sync.lastAppliedAt },
    );
  }
  return verdict(
    'pass',
    stored > 0
      ? `chain live — ${stored} stored, platform.env in sync, all running`
      : 'chain installed — nothing stored yet',
    { stored, lastAppliedAt: sync.lastAppliedAt },
  );
}

/** DB boundary: name + fingerprint strings on every row, or null (never guessed). */
function storedFingerprintRows(raw) {
  if (!Array.isArray(raw)) return null;
  const ok = raw.every(
    (r) => r && typeof r.name === 'string' && r.name !== '' && typeof r.fingerprint === 'string' && r.fingerprint !== '',
  );
  return ok ? raw.map((r) => ({ name: r.name, fingerprint: r.fingerprint })) : null;
}

/** applyStateOf said "not applied": drift is red; a file we could not read is not_checked. */
function syncVerdict(sync, stored, envPath) {
  if (sync.reason === 'out_of_sync') {
    const drifting = Array.isArray(sync.drifting) ? sync.drifting : [];
    return verdict(
      'fail',
      `out_of_sync — platform.env does not match the store for ${drifting.length} key(s): ${drifting.join(', ')}`,
      { stored, drifting, lastAppliedAt: sync.lastAppliedAt },
    );
  }
  if (sync.reason === 'target-missing') {
    return verdict('fail', 'stored secrets have never been rendered to platform.env', { stored, envPath });
  }
  return verdict('not_checked', 'could not read platform.env to compare it with the store', {
    reason: sync.reason || 'unknown',
  });
}

/**
 * The board — ORDER IS THE ID LIST the status route and tests pin.
 * Adding a case here is the whole registration.
 */
const MEDIC_CASES = Object.freeze([
  Object.freeze({ id: 'platform:readiness', title: 'Deep health composite', probe: probeReadiness }),
  Object.freeze({ id: 'queue:drain', title: 'Scan queue drains', probe: probeQueueDrain }),
  Object.freeze({ id: 'worker:liveness', title: 'Worker claims queued work', probe: probeWorkerLiveness }),
  Object.freeze({ id: 'medic:heartbeat', title: 'Medic sweep cadence', probe: probeHeartbeat }),
  Object.freeze({ id: 'escalation:path', title: 'Escalation channel live', probe: probeEscalationPath }),
  Object.freeze({ id: 'secrets:apply-chain', title: 'Secrets panel delivery chain', probe: probeSecretsApplyChain }),
]);

module.exports = {
  MEDIC_CASES,
  QUEUE_STUCK_MINUTES,
  HEARTBEAT_STALE_MINUTES,
};
