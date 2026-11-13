// =============================================================================
// MEDIC HEARTBEAT — the outside monitor's one exported fact (KI #119 p2 rung d)
// =============================================================================
// When the box cron dies, nothing inside the box can page. The pure helper
// (website/app/lib/medic/heartbeat.js) owns the three-state answer; the
// public route serves it; the Medic step of .gluecron/workflows/estate-probe.yml
// (medic-heartbeat.yml until 2026-10-26) polls it.
// These tests pin the helper's full matrix with its boundary, the one-
// definition rule on the staleness threshold, and — at source level — the
// route's deliberate publicness, minimal disclosure, and fail-closed HTTP
// mapping, plus the workflow's fail-closed shape.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { heartbeatAnswer, HEARTBEAT_STALE_MINUTES } = require('../website/app/lib/medic/heartbeat');
const cases = require('../website/app/lib/medic/cases');

const NOW = new Date('2026-10-12T00:00:00Z');
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60000);

describe('heartbeatAnswer — the three states and their boundary', () => {
  it('a recent sweep is fresh, with its age', () => {
    const a = heartbeatAnswer({ lastRunAt: minutesAgo(10), now: NOW });
    assert.equal(a.status, 'fresh');
    assert.equal(a.ageMinutes, 10);
    assert.equal(a.staleAfterMinutes, HEARTBEAT_STALE_MINUTES);
  });

  it('exactly AT the threshold is still fresh; one minute past is stale (the boundary pair)', () => {
    assert.equal(heartbeatAnswer({ lastRunAt: minutesAgo(HEARTBEAT_STALE_MINUTES), now: NOW }).status, 'fresh');
    const stale = heartbeatAnswer({ lastRunAt: minutesAgo(HEARTBEAT_STALE_MINUTES + 1), now: NOW });
    assert.equal(stale.status, 'stale');
    assert.equal(stale.ageMinutes, HEARTBEAT_STALE_MINUTES + 1);
  });

  it('no sweep ever recorded is not_checked, never stale — different owners', () => {
    const a = heartbeatAnswer({ lastRunAt: null, now: NOW });
    assert.equal(a.status, 'not_checked');
    assert.match(a.reason, /no medic sweep has ever been recorded/);
    assert.equal(a.ageMinutes, null);
  });

  it('one definition: the threshold IS the inside case’s constant (Doctrine #4)', () => {
    assert.equal(HEARTBEAT_STALE_MINUTES, cases.HEARTBEAT_STALE_MINUTES);
  });
});

describe('the heartbeat route — source-level pins', () => {
  const src = fs.readFileSync(
    path.join(ROOT, 'website', 'app', 'api', 'medic', 'heartbeat', 'route.ts'),
    'utf8',
  );

  it('is public BY DESIGN: no admin gate, and the choice is documented', () => {
    assert.doesNotMatch(src, /requireAdminRouteAsync/, 'the outside monitor has no credentials');
    assert.match(src, /PUBLIC BY DESIGN/, 'the deliberate choice must be stated where the next reader edits');
  });

  it('discloses the pulse only: never the board, cases or evidence', () => {
    assert.doesNotMatch(src, /readBoard|autopilot|cases\b/i, 'board detail stays behind /api/medic/status');
    assert.match(src, /lastRunStartedAt/, 'the one fact it reads');
  });

  it('fails closed over HTTP: only fresh answers 200; stale and not_checked answer 503', () => {
    assert.match(src, /status === "fresh" \? 200 : 503/);
    assert.match(src, /status: 503/, 'the unreadable-DB branch refuses too');
  });

  it('the unreadable-DB body is generic: the DB error text goes to the server log, never to the public', () => {
    assert.match(src, /reason: "could not read medic_runs",/, 'a fixed string, not a template carrying err.message');
    assert.doesNotMatch(src, /reason: `/, 'no interpolated reason on a public route');
    assert.match(src, /console\.error\("\[medic\/heartbeat\]/, 'the detail is logged server-side');
    assert.match(src, /staleAfterMinutes: HEARTBEAT_STALE_MINUTES,/, 'the error body keeps the same shape as the normal one');
  });

  it('never caches: a monitor must see the present, not a CDN memory', () => {
    assert.match(src, /Cache-Control.*no-store|no-store/);
  });
});

describe('the outside monitor workflow — fail-closed shape', () => {
  const wf = fs.readFileSync(
    path.join(ROOT, '.gluecron', 'workflows', 'estate-probe.yml'),
    'utf8',
  );

  it('is scheduled every 30 minutes (off the :00/:30 pile) and dispatchable for proof runs', () => {
    assert.match(wf, /cron: '11,41 \* \* \* \*'/);
    assert.match(wf, /workflow_dispatch/);
  });

  it('treats every non-200 as red and prints the body for the human', () => {
    assert.match(wf, /\[ "\$CODE" = "200" \]/);
    assert.match(wf, /exit 1/);
    assert.match(wf, /cat \/tmp\/heartbeat\.json/);
    assert.doesNotMatch(wf, /continue-on-error/);
  });

  it('documents the expected states so a red is never a mystery', () => {
    for (const must of ['fresh', 'stale', 'no medic sweep has ever been recorded', 'could not read medic_runs', 'HTTP 404', 'decision-adr-001-host-order', 'Red-by-design']) {
      assert.ok(wf.includes(must), `workflow header must document: ${must}`);
    }
  });
});
