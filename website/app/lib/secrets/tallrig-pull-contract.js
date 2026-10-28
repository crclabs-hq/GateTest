'use strict';

/**
 * The Tallrig env pull — ONE definition of where its files live and what its
 * status file means (ADR-002 rev 2, Craig 2026-10-28: "use the tallrig
 * design … push through the box from the admin panel").
 *
 * Tallrig is the source of truth for GateTest's runtime secrets. They are
 * edited in Tallrig's admin panel. On the box, scripts/deploy/tallrig-env-pull.js
 * reads them with the box's platform key (GET /api/platform/self/env) and
 * writes ENV_FILE. The secrets-apply path unit then runs the blue/green
 * restart, but only when the entries changed. The web process never holds the
 * platform key's pull result in memory; it reads STATUS_FILE, which holds
 * names and fingerprints, never values.
 *
 * Both the box script (CommonJS, run by node outside Next) and the admin panel
 * import this file, so the paths and the status shape cannot drift.
 */

const path = require('node:path');

const SCHEMA_VERSION = 1;
const DEFAULT_DIR = '/var/lib/gatetest/unit-env';
/**
 * A "fresh" status whose last attempt is older than this reads as stale
 * (`pull_overdue`): three timer cycles (the timer fires every 5 minutes), so a
 * dead timer or a wedged unit cannot leave the panel green forever.
 */
const STALE_AFTER_MS = 15 * 60 * 1000;

/** Directory override for tests and non-standard boxes. */
function pullDir(env = process.env) {
  const v = env.GATETEST_UNIT_ENV_DIR;
  return typeof v === 'string' && v.trim() ? v.trim() : DEFAULT_DIR;
}

/** The rendered env file systemd reads (EnvironmentFile=-…). */
function envFilePath(env = process.env) {
  return path.join(pullDir(env), 'tallrig.env');
}

/** Names, fingerprints and the outcome of the last attempt. Never values. */
function statusFilePath(env = process.env) {
  return path.join(pullDir(env), 'tallrig-pull.json');
}

/** Touched by the panel's "Pull now"; a systemd path unit runs the pull. */
function pullRequestPath(env = process.env) {
  return path.join(pullDir(env), '.pull-request');
}

/**
 * The three states the panel may show (Doctrine 1: never a fake "live").
 *   fresh — the last attempt succeeded and ENV_FILE matches Tallrig.
 *   stale — the last attempt failed; ENV_FILE holds the last good pull.
 *   never — no pull has ever succeeded on this box (not checked).
 * parseStatus() also downgrades fresh to stale when the attempt is overdue.
 */
const STATES = Object.freeze(['fresh', 'stale', 'never']);

/**
 * Normalise a parsed status file into the shape the panel renders. Anything
 * missing, malformed or from a newer schema reads as "never", with a reason,
 * rather than as a pass.
 *
 * `wouldDrop` (GT-F.95) names the keys a pull REFUSED to remove because it
 * would have dropped all or more than half of the current ones
 * (reason `would_drop_keys`). The panel's confirm button writes the content
 * `allow-drop` into PULL_REQUEST to apply it; the pull consumes that once.
 *
 * `now` (ms) is only for the overdue check: a `fresh` status whose
 * lastAttemptAt is missing, unparseable or older than STALE_AFTER_MS reads as
 * `stale` with reason `pull_overdue` (the timer died; nothing is checking).
 *
 * @param {unknown} raw parsed JSON, or null when the file is absent
 * @param {number} [now] clock, injectable for tests
 * @returns {{state: string, reason: string|null, pulledAt: string|null,
 *   lastAttemptAt: string|null, tenant: string|null,
 *   keys: Array<{name: string, fingerprint: string}>, unreadable: string[],
 *   refused: Array<{name: string, reason: string}>, wouldDrop: string[]}}
 */
function parseStatus(raw, now = Date.now()) {
  const empty = {
    state: 'never', reason: 'status_missing', pulledAt: null, lastAttemptAt: null,
    tenant: null, keys: [], unreadable: [], refused: [], wouldDrop: [],
  };
  if (!raw || typeof raw !== 'object') return empty;
  if (raw.schema !== SCHEMA_VERSION) return { ...empty, reason: 'status_schema_unknown' };
  const state = STATES.includes(raw.state) ? raw.state : 'never';
  const str = (v) => (typeof v === 'string' && v ? v : null);
  const last = Date.parse(str(raw.lastAttemptAt) || '');
  const overdue = state === 'fresh' && !(Number.isFinite(last) && now - last <= STALE_AFTER_MS);
  return overdue ? { ...parsedFields(raw, 'stale'), reason: 'pull_overdue' } : parsedFields(raw, state);
}

function parsedFields(raw, state) {
  const str = (v) => (typeof v === 'string' && v ? v : null);
  const names = (v) => (Array.isArray(v) ? v.filter((n) => typeof n === 'string') : []);
  const keys = Array.isArray(raw.keys)
    ? raw.keys.filter((k) => k && typeof k.name === 'string' && typeof k.fingerprint === 'string')
      .map((k) => ({ name: k.name, fingerprint: k.fingerprint }))
    : [];
  const refused = Array.isArray(raw.refused)
    ? raw.refused.filter((r) => r && typeof r.name === 'string' && typeof r.reason === 'string')
      .map((r) => ({ name: r.name, reason: r.reason }))
    : [];
  return {
    state,
    reason: state === 'fresh' ? null : str(raw.reason) || (state === 'never' ? 'never_pulled' : 'last_pull_failed'),
    pulledAt: str(raw.pulledAt),
    lastAttemptAt: str(raw.lastAttemptAt),
    tenant: str(raw.tenant),
    keys,
    unreadable: names(raw.unreadable),
    refused,
    wouldDrop: names(raw.wouldDrop),
  };
}

module.exports = {
  SCHEMA_VERSION,
  STALE_AFTER_MS,
  STATES,
  pullDir,
  envFilePath,
  statusFilePath,
  pullRequestPath,
  parseStatus,
};
