'use strict';

/**
 * patch-sla: the patch clocks of Doctrine 15, measured (GT-S.18, ADR-015 section 4).
 *
 * ONE definition of the clocks and of the verdict. `/api/platform-status` and
 * `gatetest --doctor` both import it; nothing re-types a number.
 *
 *   Node security releases: 7 days    Postgres minor releases: 72 h (3 days)
 *
 * The floors (the newest release of the Node line and of the Postgres major we run)
 * come from data/patch-floors.json, regenerated nightly by
 * scripts/generate-patch-floors.js. This module never touches the network.
 *
 * Three states, never two (Doctrine 1, 6): a component is `ok`, `behind` (older than
 * the floor, inside its clock), `breach` (older than the floor, past its clock) or
 * `not_checked`. It is `not_checked`, never `ok`, whenever any input is missing: the
 * floors file is absent, unreadable, malformed, older than 48 h or dated in the future,
 * or the running version cannot be read. A stale floor is a probe that may have missed
 * a release, so it cannot vouch for anything.
 *
 * Pure except `readFloors` (one file read) and `readPatchBlock` (one guarded query).
 */

const fs = require('fs');
const path = require('path');

const DAY_MS = 24 * 60 * 60 * 1000;
const NODE_SLA_DAYS = 7;
const POSTGRES_SLA_DAYS = 3;
/** The floors file is regenerated nightly; two missed nights make it untrustworthy. */
const FLOORS_MAX_AGE_MS = 48 * 60 * 60 * 1000;
/** The Node line and Postgres major production runs (Dockerfile, ADR-009); the generator reads these. */
const NODE_MAJOR = 22;
const POSTGRES_MAJOR = 17;
const FLOORS_FILE = 'patch-floors.json';
const ENV_FLOORS_PATH = 'GATETEST_PATCH_FLOORS';

/** [major, minor, patch] from "v22.23.5", "22.23.5" or "17.12 (Debian 17.12-1)"; null when unparseable. */
function parseVersion(text) {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text === undefined || text === null ? '' : text).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] || 0)] : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

/** Where floors may live: the env override, then the repo `data/` next to src and next to website/. */
function floorsCandidates(env = process.env) {
  const { PACKAGE_ROOT } = require('./package-root');
  const out = [];
  if (env[ENV_FLOORS_PATH]) out.push(env[ENV_FLOORS_PATH]);
  out.push(path.join(PACKAGE_ROOT, 'data', FLOORS_FILE));
  out.push(path.resolve(process.cwd(), '..', 'data', FLOORS_FILE));
  out.push(path.resolve(process.cwd(), 'data', FLOORS_FILE));
  return out;
}

/** @returns {{ floors: object } | { reason: string }} reasons come from a closed set, never a path or a parser message */
function readFloors({ _fs = fs, candidates = floorsCandidates() } = {}) {
  const file = candidates.find((c) => { try { return _fs.existsSync(c); } catch { return false; } });
  if (!file) return { reason: 'floors_missing' };
  try {
    const floors = JSON.parse(_fs.readFileSync(file, 'utf8'));
    return floors && typeof floors === 'object' ? { floors } : { reason: 'floors_malformed' };
  } catch {
    return { reason: 'floors_unreadable' };
  }
}

function floorsFreshness(floors, now) {
  const at = Date.parse(floors && floors.generatedAt);
  if (!Number.isFinite(at)) return 'floors_malformed';
  if (at - now > 5 * 60 * 1000) return 'floors_dated_in_future';
  return now - at > FLOORS_MAX_AGE_MS ? 'floors_stale' : null;
}

function notChecked(slaDays, reason, extra = {}) {
  return { running: null, floor: null, daysBehind: null, slaDays, state: 'not_checked', reason, ...extra };
}

function daysSince(dateText, now) {
  const at = Date.parse(dateText);
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / DAY_MS)) : null;
}

/**
 * One component against its floor.
 * @param {{ running: string|null, floor: {version:string,date:string}|null, slaDays: number, now: number, bindsAlways?: boolean }} p
 *   `bindsAlways` false means the floor carries no clock (a non-security Node release): behind, never breach.
 */
function evaluateComponent({ running, floor, slaDays, now, bindsAlways = true }) {
  const have = parseVersion(running);
  const want = floor && parseVersion(floor.version);
  const released = floor && Number.isFinite(Date.parse(floor.date));
  if (!have) return notChecked(slaDays, 'running_version_unreadable');
  if (!want || !released) return notChecked(slaDays, 'floor_malformed', { running: String(running) });
  const base = { running: String(running), floor: floor.version, floorDate: floor.date, slaDays };
  if (compareVersions(have, want) >= 0) return { ...base, daysBehind: 0, state: 'ok' };
  const daysBehind = daysSince(floor.date, now);
  return { ...base, daysBehind, state: bindsAlways && daysBehind > slaDays ? 'breach' : 'behind' };
}

/** Node: the clock runs against the newest SECURITY release when the runtime is below it, else against the newest release. */
function evaluateNode({ running, floors, now }) {
  const node = floors && floors.node;
  if (!node || !node.latest) return notChecked(NODE_SLA_DAYS, 'floor_missing', { running: running || null });
  const have = parseVersion(running);
  const sec = node.latestSecurity;
  const secWant = sec && parseVersion(sec.version);
  if (have && secWant && compareVersions(have, secWant) < 0) {
    return { ...evaluateComponent({ running, floor: sec, slaDays: NODE_SLA_DAYS, now }), floorSecurity: true };
  }
  return { ...evaluateComponent({ running, floor: node.latest, slaDays: NODE_SLA_DAYS, now, bindsAlways: false }), floorSecurity: false };
}

function evaluatePostgres({ running, floors, now }) {
  const pg = floors && floors.postgres;
  if (!pg || !pg.latest) return notChecked(POSTGRES_SLA_DAYS, 'floor_missing');
  const have = parseVersion(running);
  const want = parseVersion(pg.latest.version);
  if (have && want && have[0] !== want[0]) return notChecked(POSTGRES_SLA_DAYS, 'major_differs_from_floor', { running: String(running) });
  return evaluateComponent({ running, floor: pg.latest, slaDays: POSTGRES_SLA_DAYS, now });
}

const SEVERITY = { breach: 3, not_checked: 2, behind: 1, ok: 0 };
function worst(states) {
  return states.reduce((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), 'ok');
}

/**
 * The block /api/platform-status serves under `patch`.
 * @param {{ floorsResult?: object, nodeVersion?: string, postgresVersion?: string|null, now?: number }} p
 */
function computePatchBlock({ floorsResult, nodeVersion = process.version, postgresVersion = null, now = Date.now() } = {}) {
  const result = floorsResult || readFloors();
  const floors = result.floors;
  const gap = !floors ? result.reason : floorsFreshness(floors, now);
  const floorsGeneratedAt = floors && typeof floors.generatedAt === 'string' ? floors.generatedAt : null;
  if (gap) {
    return {
      node: notChecked(NODE_SLA_DAYS, gap, { running: nodeVersion || null }),
      postgres: notChecked(POSTGRES_SLA_DAYS, gap, { running: postgresVersion || null }),
      floorsGeneratedAt,
      state: 'not_checked',
      reason: gap,
    };
  }
  const node = evaluateNode({ running: nodeVersion, floors, now });
  const postgres = evaluatePostgres({ running: postgresVersion, floors, now });
  return { node, postgres, floorsGeneratedAt, state: worst([node.state, postgres.state]) };
}

/** `server_version` through a tagged-template sql function; null when it cannot be read. Never throws. */
async function readPostgresVersion(sql, timeoutMs = 2500) {
  if (typeof sql !== 'function') return null;
  let timer;
  try {
    const rows = await Promise.race([
      sql`SELECT current_setting('server_version') AS v`,
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    const v = rows && rows[0] && rows[0].v;
    return typeof v === 'string' && parseVersion(v) ? v : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readPatchBlock({ sql, ...rest } = {}) {
  return computePatchBlock({ ...rest, postgresVersion: await readPostgresVersion(sql) });
}

module.exports = {
  NODE_SLA_DAYS, POSTGRES_SLA_DAYS, FLOORS_MAX_AGE_MS, NODE_MAJOR, POSTGRES_MAJOR, FLOORS_FILE, ENV_FLOORS_PATH,
  parseVersion, compareVersions, floorsCandidates, readFloors, evaluateComponent,
  computePatchBlock, readPostgresVersion, readPatchBlock,
};
