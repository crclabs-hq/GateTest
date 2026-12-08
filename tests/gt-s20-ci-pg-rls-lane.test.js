'use strict';

/**
 * [GT-S.20] Control-pair regression guard for the CI merge-gate `pg-stores` lane:
 *   - `pg-stores` runs under `GATETEST_REQUIRE_PG=1` and explicitly includes
 *     both `tests/gt-f124-s20-db-rls-pg.test.js` (real PG16 role separation +
 *     FORCE RLS proof) and `tests/heavy/scan-finding-ids-pg.test.js`.
 *   - Neither `fast-suite-1` nor `fast-suite-2` silently runs the PG-RLS test
 *     without `GATETEST_REQUIRE_PG=1` (every fast shard passes
 *     `--exclude tests/gt-f124-s20-db-rls-pg.test.js`).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const requiredChecks = require('../scripts/ops/required-checks');

const ROOT = path.resolve(__dirname, '..');
const RLS_PG_TEST = 'tests/gt-f124-s20-db-rls-pg.test.js';
const FINDING_IDS_PG_TEST = 'tests/heavy/scan-finding-ids-pg.test.js';
const REQUIRED_PG_TESTS = [RLS_PG_TEST, FINDING_IDS_PG_TEST];

function loadYaml(text) {
  let yaml;
  try {
    yaml = require(path.join(ROOT, 'node_modules', 'js-yaml'));
  } catch {
    yaml = require('js-yaml');
  }
  return yaml.load(text);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasToken(cmd, token) {
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(token)}(?:\\s|$)`);
  return re.test(cmd);
}

function hasExcludeFlag(cmd, file) {
  const re = new RegExp(`(?:^|\\s)--exclude(?:=|\\s+)${escapeRegExp(file)}(?:\\s|$)`);
  return re.test(cmd);
}

function hasRequirePg(cmd) {
  return /(?:^|[\s;&|])(?:export\s+[^\n]*\b)?GATETEST_REQUIRE_PG=1(?:\s|$|;|&&)/.test(cmd);
}

/**
 * Audit a merge-gate workflow YAML string for GT-S.20 real-PG lane invariants.
 * Returns `{ status: 'PASSED' | 'BLOCKED', violations: [{ code, message }] }`.
 */
function auditPgRlsLane(workflowYaml) {
  const violations = [];
  const add = (code, message) => violations.push({ code, message });

  let wf;
  try {
    wf = loadYaml(workflowYaml);
  } catch (err) {
    add('workflow-yaml-invalid', `Workflow YAML failed to parse: ${err.message}`);
    return { status: 'BLOCKED', violations };
  }

  const steps = Object.values((wf && wf.jobs) || {}).flatMap((j) => (j && j.steps) || []);
  const lanes = new Map();
  for (const step of steps) {
    for (const [, name, cmd] of String(step.run || '').matchAll(/--lane '([\w.-]+)(?:@\d+)?=([^']*)'/g)) {
      lanes.set(name, cmd);
    }
  }

  const pgStoresCmd = lanes.get('pg-stores');
  if (!pgStoresCmd) {
    add('missing-pg-stores-lane', 'No "pg-stores" lane found in merge-gate workflow');
  } else {
    if (!hasRequirePg(pgStoresCmd)) {
      add('pg-stores-missing-require-pg', 'pg-stores lane must set GATETEST_REQUIRE_PG=1');
    }
    if (!hasToken(pgStoresCmd, RLS_PG_TEST)) {
      add('pg-stores-missing-rls-test', `pg-stores lane must explicitly run ${RLS_PG_TEST}`);
    }
    if (!hasToken(pgStoresCmd, FINDING_IDS_PG_TEST)) {
      add('pg-stores-missing-finding-ids-test', `pg-stores lane must explicitly run ${FINDING_IDS_PG_TEST}`);
    }
  }

  const fastShards = [...lanes.entries()].filter(([name]) => /^fast-suite(?:-\d+)?$/.test(name));
  if (fastShards.length < 2) {
    add('missing-fast-suite-shards', `Expected >= 2 fast-suite shards, found ${fastShards.length}`);
  }
  for (const [shardName, shardCmd] of fastShards) {
    if (!hasExcludeFlag(shardCmd, RLS_PG_TEST)) {
      add(
        'fast-suite-missing-rls-exclude',
        `${shardName} must pass --exclude ${RLS_PG_TEST} so it never runs silently without GATETEST_REQUIRE_PG=1`,
      );
    }
  }

  return { status: violations.length === 0 ? 'PASSED' : 'BLOCKED', violations };
}

describe('[GT-S.20] merge-gate pg-stores lane enforces real PG16 RLS & finding-ids proofs', () => {
  const mergeGate = Object.values(requiredChecks).find((v) => v && typeof v === 'object' && v.workflow);
  assert.ok(mergeGate && mergeGate.workflow, 'required-checks.js must expose the merge-gate workflow path');
  const ciPath = path.join(ROOT, mergeGate.workflow);
  const ciRaw = fs.readFileSync(ciPath, 'utf8');

  it('both real-PG test files exist on disk and fail closed under GATETEST_REQUIRE_PG=1', () => {
    for (const rel of REQUIRED_PG_TESTS) {
      const fullPath = path.join(ROOT, rel);
      assert.ok(fs.existsSync(fullPath), `${rel} must exist`);
      const src = fs.readFileSync(fullPath, 'utf8');
      assert.match(src, /GATETEST_REQUIRE_PG/, `${rel} must honor GATETEST_REQUIRE_PG=1`);
    }
  });

  it('REAL merge-gate workflow: pg-stores runs both PG tests with GATETEST_REQUIRE_PG=1 and fast-suite shards exclude the RLS PG test', () => {
    const res = auditPgRlsLane(ciRaw);
    assert.equal(res.status, 'PASSED', JSON.stringify(res.violations, null, 2));
    assert.deepEqual(res.violations, []);
  });

  it('CONTROL PAIR: catches removal of the RLS PG test from pg-stores', () => {
    // Remove only from pg-stores (the last occurrence in the workflow) to isolate the check.
    const idx = ciRaw.lastIndexOf(` ${RLS_PG_TEST}`);
    assert.ok(idx > 0, 'pg-stores occurrence of RLS PG test must exist');
    const pgOnlyMutant = ciRaw.slice(0, idx) + ciRaw.slice(idx + RLS_PG_TEST.length + 1);
    assert.notEqual(pgOnlyMutant, ciRaw);
    const res = auditPgRlsLane(pgOnlyMutant);
    assert.equal(res.status, 'BLOCKED');
    assert.ok(res.violations.some((v) => v.code === 'pg-stores-missing-rls-test'));
  });

  it('CONTROL PAIR: catches removal of scan-finding-ids-pg.test.js from pg-stores', () => {
    const mutant = ciRaw.replace(` ${FINDING_IDS_PG_TEST}`, '');
    assert.notEqual(mutant, ciRaw, 'scan-finding-ids-pg anchor must exist in pg-stores');
    const res = auditPgRlsLane(mutant);
    assert.equal(res.status, 'BLOCKED');
    assert.ok(res.violations.some((v) => v.code === 'pg-stores-missing-finding-ids-test'));
  });

  it('CONTROL PAIR: catches removal of GATETEST_REQUIRE_PG=1 from pg-stores', () => {
    const mutant = ciRaw.replace(
      /--lane 'pg-stores=GATETEST_REQUIRE_PG=1 /,
      "--lane 'pg-stores=",
    );
    assert.notEqual(mutant, ciRaw, 'GATETEST_REQUIRE_PG=1 anchor must exist in pg-stores');
    const res = auditPgRlsLane(mutant);
    assert.equal(res.status, 'BLOCKED');
    assert.ok(res.violations.some((v) => v.code === 'pg-stores-missing-require-pg'));
  });

  it('CONTROL PAIR: catches dropping --exclude on fast-suite-1 or fast-suite-2', () => {
    const needle = ` --exclude ${RLS_PG_TEST}`;
    const firstIdx = ciRaw.indexOf(needle);
    const secondIdx = ciRaw.indexOf(needle, firstIdx + needle.length);
    assert.ok(firstIdx > 0 && secondIdx > firstIdx, 'both fast-suite shards must carry --exclude for the RLS PG test');

    const dropShard1 = ciRaw.slice(0, firstIdx) + ciRaw.slice(firstIdx + needle.length);
    const res1 = auditPgRlsLane(dropShard1);
    assert.equal(res1.status, 'BLOCKED');
    assert.ok(res1.violations.some((v) => v.code === 'fast-suite-missing-rls-exclude' && v.message.includes('fast-suite-1')));

    const dropShard2 = ciRaw.slice(0, secondIdx) + ciRaw.slice(secondIdx + needle.length);
    const res2 = auditPgRlsLane(dropShard2);
    assert.equal(res2.status, 'BLOCKED');
    assert.ok(res2.violations.some((v) => v.code === 'fast-suite-missing-rls-exclude' && v.message.includes('fast-suite-2')));
  });

  it('CONTROL PAIR: fails closed on malformed YAML or missing pg-stores lane', () => {
    const invalidRes = auditPgRlsLane('jobs:\n  test: [unterminated');
    assert.equal(invalidRes.status, 'BLOCKED');
    assert.ok(invalidRes.violations.some((v) => v.code === 'workflow-yaml-invalid'));

    const missingLane = ciRaw.replace("--lane 'pg-stores=", "--lane 'other-stores=");
    const missingRes = auditPgRlsLane(missingLane);
    assert.equal(missingRes.status, 'BLOCKED');
    assert.ok(missingRes.violations.some((v) => v.code === 'missing-pg-stores-lane'));
  });
});
