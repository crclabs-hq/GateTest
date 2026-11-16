'use strict';
/**
 * The nightly estate sweep (ADR-012 stage A): one scan_queue row per registry
 * repository per UTC day. No in-memory state: the idempotency key is the queue's
 * own `event_id` unique constraint, so a second tick the same day (a retry, a
 * double timer fire, two processes) enqueues nothing new.
 *
 * Three states per repository, never two: `enqueued`, `duplicate` (already
 * queued today) and `not_checked` with the reason. The tick's `ok` is false
 * only when nothing could be checked at all.
 *
 * Dependencies are injected so the whole decision is testable without a
 * database or a git host.
 */
const { estateRepos } = require('./estate-repos');

/** UTC day, `YYYY-MM-DD`. */
function dayOf(now) {
  return now.toISOString().slice(0, 10);
}

/** The queue's idempotency key: one per repository per UTC day. */
function sweepEventId(entry, day) {
  return `estate-sweep:${entry.host}:${entry.repo}:${day}`;
}

/**
 * HOOK POINT (noSlop entitlement). The No-Slop Gate is key-gated (ADR-011) and
 * its entitlement arrives with `licensedModulesForRun`. Until that is wired the
 * answer is the honest third state, carried on the queue row so the worker can
 * read it later; nothing here grants or withholds a module.
 */
function noSlopEntitlementFor(_entry) {
  return { state: 'not_wired' };
}

/** What the queue row carries about why it exists. */
function sweepMetadata(entry, day) {
  return { estateSweep: true, day, brand: entry.brand, noSlop: noSlopEntitlementFor(entry) };
}

/**
 * @param {object} deps
 * @param {Function} deps.sql                tagged-template client
 * @param {object}   deps.queueStore         scan-queue-store (enqueueScan, ensureScanQueueTable)
 * @param {Function} deps.resolveHead        async (entry) => {sha, reason?}; a missing sha is not_checked
 * @param {Date}     [deps.now]
 * @param {Array}    [deps.registry]         defaults to the committed registry
 */
async function runEstateSweep({ sql, queueStore, resolveHead, now = new Date(), registry }) {
  const entries = registry || estateRepos();
  const day = dayOf(now);
  const results = [];
  try {
    await queueStore.ensureScanQueueTable(sql);
  } catch (err) {
    const reason = `queue schema not ensured: ${err && err.message ? err.message : err}`;
    return summarise(day, entries.map((e) => ({ repo: e.repo, state: 'not_checked', reason })));
  }
  for (const entry of entries) {
    results.push(await sweepOne({ entry, day, sql, queueStore, resolveHead }));
  }
  return summarise(day, results);
}

async function sweepOne({ entry, day, sql, queueStore, resolveHead }) {
  let head;
  try {
    head = await resolveHead(entry);
  } catch (err) {
    return { repo: entry.repo, state: 'not_checked', reason: `head not resolved: ${err && err.message ? err.message : err}` };
  }
  const sha = head && typeof head.sha === 'string' && /^[0-9a-f]{40}$/i.test(head.sha) ? head.sha : null;
  if (!sha) return { repo: entry.repo, state: 'not_checked', reason: (head && head.reason) || 'no head sha' };
  try {
    const enq = await queueStore.enqueueScan({
      eventId: sweepEventId(entry, day),
      repository: entry.repo,
      sha,
      ref: head.ref || null,
      host: entry.host,
      triggeredBy: 'estate-sweep',
      metadata: sweepMetadata(entry, day),
      sql,
    });
    return { repo: entry.repo, state: enq.duplicate ? 'duplicate' : 'enqueued' };
  } catch (err) {
    return { repo: entry.repo, state: 'not_checked', reason: `enqueue failed: ${err && err.message ? err.message : err}` };
  }
}

function summarise(day, results) {
  const count = (s) => results.filter((r) => r.state === s).length;
  const notChecked = count('not_checked');
  return {
    ok: results.length === 0 ? false : notChecked < results.length,
    day,
    enqueued: count('enqueued'),
    duplicate: count('duplicate'),
    notChecked,
    results,
  };
}

module.exports = { runEstateSweep, sweepEventId, sweepMetadata, noSlopEntitlementFor, dayOf };
