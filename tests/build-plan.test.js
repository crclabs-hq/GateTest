'use strict';

// =============================================================================
// THE LIVE BUILD PLAN — docs/plans/build-plan.json (src/core/build-plan.js)
// =============================================================================
// Mirrors Gluecron's src/__tests__/capacity-plan.test.ts. The first block reads
// the REAL ledger and fails with the sentence that names the problem. The rest
// are control pairs (Doctrine #3): for every rule, a planted bad plan must
// produce exactly that problem, and the sound plan beside it must stay quiet.
// A validator that has never been seen to fail proves nothing.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  PLAN_PATH, ITEM_STATUSES, STALE_IN_PROGRESS_DAYS, NEXT_PER_PHASE,
  ITEM_ID_RE, TITLE_ID_RE, EXTERNAL_ID_RE,
  planItemIdsInTitle, backtickedRepoPaths, validatePlan, summarisePlan,
} = require('../src/core/build-plan');

const ROOT = path.resolve(__dirname, '..');
const NOW = Date.parse('2026-10-26T12:00:00Z');
const exists = () => true;
const OPTS = { pathExists: exists, now: NOW };

function realPlan() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, PLAN_PATH), 'utf8'));
}

function plan(over = {}) {
  return {
    plan: 'build',
    title: 't',
    goals: ['g'],
    rules: [{ id: 'R1', text: 't' }],
    phases: [
      { id: '0', title: 'Safe', gate: 'sign-off', requiresGateEvidence: false },
      { id: '2', title: 'Capacity', gate: 'measured', requiresGateEvidence: true },
    ],
    items: [{ id: 'GT-0.1', phase: '0', title: 'x', proof: 'y', status: 'open', source: 's' }],
    decisions: [{ id: 'D-A', status: 'open', question: 'q?' }],
    ...over,
  };
}
const item = (o) => ({ id: 'GT-0.1', phase: '0', title: 'x', proof: 'y', status: 'open', source: 's', ...o });
const problems = (p, opts = OPTS) => validatePlan(p, opts);

describe('the real build plan', () => {
  it('has no problems (paths exist, nothing stale, every done item has evidence)', () => {
    const found = validatePlan(realPlan(), { pathExists: (p) => fs.existsSync(path.join(ROOT, p)), now: new Date() });
    assert.deepEqual(found, [], `\nbuild plan problems:\n${found.join('\n')}`);
  });

  it('every phase has an item and the summary agrees with the ledger', () => {
    const p = realPlan();
    for (const ph of p.phases) assert.ok(p.items.some((i) => i.phase === ph.id), `phase ${ph.id} has no item`);
    const s = summarisePlan(p);
    assert.equal(s.counts.total, p.items.length);
    assert.equal(s.waitingOnCraig.length, p.decisions.filter((d) => d.status === 'open').length);
  });

  it('every item id round-trips through the PR-title regex', () => {
    for (const i of realPlan().items) {
      assert.match(i.id, ITEM_ID_RE, i.id);
      assert.deepEqual(planItemIdsInTitle(`[${i.id}] title`), [i.id], i.id);
    }
  });

  it('points at the prose and the prose exists', () => {
    const p = realPlan();
    assert.ok(fs.existsSync(path.join(ROOT, p.prose)), `${p.prose} must exist`);
    assert.equal(p.prose, 'docs/BUILD-PLAN.md');
  });

  it('every pointer to the plan is in place: Bible, pin, handoff ledger, THE-FIFTY, ROADMAP', () => {
    const where = ['CLAUDE.md', 'docs/handoff/pins/gatetest-session.md', 'docs/THE-FIFTY.md', 'docs/ROADMAP.md', 'docs/BUILD-PLAN.md'];
    for (const f of where) {
      assert.ok(fs.readFileSync(path.join(ROOT, f), 'utf8').includes(PLAN_PATH), `${f} must point at ${PLAN_PATH}`);
    }
    const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/handoff/LEDGER.json'), 'utf8'));
    assert.equal(ledger.buildPlan, PLAN_PATH, 'docs/handoff/LEDGER.json buildPlan must name the plan');
  });
});

describe('control: a sound plan is quiet, and unsupplied inputs are said out loud', () => {
  it('the base plan has no problems', () => assert.deepEqual(problems(plan()), []));

  it('anything that is not a plan is refused without throwing', () => {
    assert.deepEqual(problems(null), ['the ledger is not a JSON object']);
    assert.deepEqual(problems([]), ['the ledger is not a JSON object']);
    assert.match(problems({ items: {} })[0], /"goals" must be an array/);
    assert.deepEqual(problems(plan({ title: '' })), ['"title" must be a non-empty string']);
  });

  it('no pathExists and no clock are NOT CHECKED problems, never a quiet pass (Doctrine #1)', () => {
    assert.deepEqual(validatePlan(plan(), { now: NOW }), ['NOT CHECKED: no pathExists was supplied, so the repo paths items cite were not checked']);
    assert.deepEqual(validatePlan(plan(), { pathExists: exists }), ['NOT CHECKED: no clock (now) was supplied, so stale in_progress items were not checked']);
    assert.equal(validatePlan(plan(), {}).length, 2);
  });
});

describe('control: done means a commit and a dated measurement', () => {
  it('a done item with no evidence reports both halves', () => {
    assert.deepEqual(problems(plan({ items: [item({ status: 'done' })] })), [
      'item GT-0.1 is done but has no evidence.commit (the merged commit sha)',
      'item GT-0.1 is done but has no dated evidence.measured (what was measured, and when)',
    ]);
  });

  it('a sha that is not a sha, and a measurement with no date, are refused', () => {
    const bad = item({ status: 'done', evidence: { commit: 'not-a-sha', measured: 'it worked' } });
    assert.equal(problems(plan({ items: [bad] })).length, 2);
  });

  it('commit and a dated measurement together are accepted', () => {
    const ok = item({ status: 'done', evidence: { commit: '8a1ec27d', measured: '2026-10-26: gate green' } });
    assert.deepEqual(problems(plan({ items: [ok] })), []);
  });
});

describe('control: status, ids and phases', () => {
  it('an unknown status is named', () => {
    assert.deepEqual(problems(plan({ items: [item({ status: 'finished' })] })), [
      `item GT-0.1: status must be one of ${ITEM_STATUSES.join(', ')}, not "finished"`,
    ]);
  });

  it('a duplicate id is reported once', () => {
    assert.deepEqual(problems(plan({ items: [item({}), item({})] })), ['item GT-0.1 appears twice']);
  });

  it('an item whose phase does not exist is reported', () => {
    assert.deepEqual(problems(plan({ items: [item({ phase: '9' })] })), ['item GT-0.1: phase "9" is not a listed phase']);
  });

  it('an id that disagrees with its phase, or is not an id at all, is reported', () => {
    assert.deepEqual(problems(plan({ items: [item({ id: 'GT-1.1' })] })), ['item GT-1.1: the id must read GT-0.<n> for phase 0']);
    assert.deepEqual(problems(plan({ items: [item({ id: 'CAP-0.1' })] })), ['item CAP-0.1: the id must look like GT-<phase>.<n>']);
  });

  it('a missing title, proof or source is reported', () => {
    const found = problems(plan({ items: [item({ title: '', proof: ' ', source: undefined })] }));
    assert.deepEqual(found, [
      'item GT-0.1 has no title',
      'item GT-0.1 has no proof line (how we will know it is done)',
      'item GT-0.1 has no source (where the work came from)',
    ]);
  });

  it('duplicate rules, phases and decisions are reported', () => {
    const rules = [{ id: 'R1', text: 'a' }, { id: 'R1', text: 'b' }];
    assert.deepEqual(problems(plan({ rules })), ['rule R1 appears twice']);
    assert.deepEqual(problems(plan({ rules: [{ id: 'one', text: 'a' }] })).length, 1);
    const dup = plan({ decisions: [{ id: 'D-A', status: 'open', question: 'q' }, { id: 'D-A', status: 'open', question: 'q' }] });
    assert.deepEqual(problems(dup), ['decision D-A appears twice']);
  });
});

describe('control: needs names real decisions and well-formed external ids', () => {
  it('a decision that is not in the ledger is named', () => {
    assert.deepEqual(problems(plan({ items: [item({ needs: ['D-Z'] })] })), ['item GT-0.1 needs decision D-Z, which is not in the ledger']);
  });

  it('a malformed external id is named, and well-formed ones pass', () => {
    for (const bad of ['gluecron:', 'gluecron:CAP-1', 'github:#12', 'tallrig:16349', 'gluecron:CAP 1.1', 'plain-text']) {
      const found = problems(plan({ items: [item({ needs: [bad] })] }));
      assert.equal(found.length, 1, `must flag ${bad}`);
      assert.match(found[0], /neither a decision id/);
    }
    for (const good of ['gluecron:CAP-1.1', 'gluecron:CAP-P.2', 'gluecron:#6792', 'tallrig:#16349', 'tallrig:compute-tier-stage-1', 'D-A']) {
      assert.match(good, /^D-|^(?:gluecron|tallrig):/);
      if (good.startsWith('D-')) continue;
      assert.match(good, EXTERNAL_ID_RE, good);
      assert.deepEqual(problems(plan({ items: [item({ needs: [good] })] })), [], good);
    }
  });

  it('needs must be a list', () => {
    assert.deepEqual(problems(plan({ items: [item({ needs: 'D-A' })] })), ['item GT-0.1: "needs" must be a list of decision ids or external ids']);
  });
});

describe('control: a decided decision carries its date and its answer', () => {
  it('decided with neither is reported twice; open needs neither', () => {
    assert.deepEqual(problems(plan({ decisions: [{ id: 'D-1', status: 'decided', question: 'q' }] })), [
      'decision D-1 is decided but has no date (YYYY-MM-DD)',
      'decision D-1 is decided but records no answer',
    ]);
    assert.deepEqual(problems(plan({ decisions: [{ id: 'D-1', status: 'decided', question: 'q', date: '2026-10-26', answer: 'Yes.' }] })), []);
    assert.deepEqual(problems(plan({ decisions: [{ id: 'D-1', status: 'maybe', question: 'q' }] })), ['decision D-1: status must be "decided" or "open", not "maybe"']);
    assert.deepEqual(problems(plan({ decisions: [{ id: 'X', status: 'open', question: 'q' }] })), ['decision X: the id must look like D-A or D-12']);
  });
});

describe('control: a cited repo path must exist', () => {
  const real = (p) => p === 'src/core/build-plan.js';

  it('a backticked path that does not exist is named; one that does is quiet', () => {
    const gone = item({ title: 'edit `src/core/nope.js` today' });
    assert.deepEqual(problems(plan({ items: [gone] }), { pathExists: real, now: NOW }), ['item GT-0.1 cites src/core/nope.js, which does not exist in this checkout']);
    const here = item({ proof: 'see `src/core/build-plan.js:40`' });
    assert.deepEqual(problems(plan({ items: [here] }), { pathExists: real, now: NOW }), []);
  });

  it('a file the item will create is named without backticks and is not checked', () => {
    const future = item({ title: 'creates docs/LIVING-DOCS.json and src/core/new.js' });
    assert.deepEqual(problems(plan({ items: [future] }), { pathExists: real, now: NOW }), []);
  });

  it('the extractor finds paths and ignores commands, globs and unknown roots', () => {
    assert.deepEqual(backtickedRepoPaths('see `docs/a.md` and `src/b.js:12` and `tests/c/`'), ['docs/a.md', 'src/b.js', 'tests/c/']);
    assert.deepEqual(backtickedRepoPaths('run `npm ci` or `node scripts/x.js` over `tests/*.test.js` in `foo/bar.js` or `a/{b}.js`'), []);
    assert.deepEqual(backtickedRepoPaths('plain docs/a.md with no backticks'), []);
    assert.deepEqual(backtickedRepoPaths('`.gluecron/workflows/ci.yml` and `docs/a.md` and `docs/a.md`'), ['.gluecron/workflows/ci.yml', 'docs/a.md']);
  });
});

describe('control: in_progress needs a since date and may not go stale without a note', () => {
  const started = (since, extra) => plan({ items: [item({ status: 'in_progress', since, ...extra })] });

  it('older than the limit with no note is reported; with a note or fresh it is quiet', () => {
    assert.equal(STALE_IN_PROGRESS_DAYS, 14);
    assert.match(problems(started('2026-10-01'))[0], /^item GT-0\.1 has been in_progress since 2026-10-01 \(25 days\) with no note/);
    assert.deepEqual(problems(started('2026-10-01', { note: 'waiting on review of PR 1' })), []);
    assert.deepEqual(problems(started('2026-10-20')), []);
    assert.deepEqual(problems(started('2026-10-13')), [], '13.5 days is not yet stale');
    assert.match(problems(started('2026-10-12'))[0], /\(14 days\) with no note/, '14.5 days is stale');
  });

  it('no since date is reported', () => {
    assert.deepEqual(problems(plan({ items: [item({ status: 'in_progress' })] })), ['item GT-0.1 is in_progress but has no "since" date (YYYY-MM-DD)']);
  });
});

describe('control: blocked names its blocker', () => {
  const blocked = (extra) => plan({ items: [item({ status: 'blocked', ...extra })] });

  it('nothing named is reported; an open decision, an external id or a note is quiet', () => {
    assert.match(problems(blocked({}))[0], /is blocked but names no blocker/);
    assert.deepEqual(problems(blocked({ needs: ['D-A'] })), []);
    assert.deepEqual(problems(blocked({ needs: ['gluecron:CAP-1.1'] })), []);
    assert.deepEqual(problems(blocked({ note: 'waits on a payload change' })), []);
  });

  it('a decided decision is no blocker', () => {
    const p = blocked({ needs: ['D-1'] });
    p.decisions.push({ id: 'D-1', status: 'decided', question: 'q', date: '2026-10-25', answer: 'Yes.' });
    assert.match(problems(p)[0], /is blocked but names no blocker/);
  });
});

describe('control: a phase that opens on a measured gate needs dated evidence to start', () => {
  const early = (extra) => plan({ items: [{ id: 'GT-2.1', phase: '2', title: 'x', proof: 'y', status: 'in_progress', source: 's', since: '2026-10-26', ...extra }] });

  it('started without gateEvidence is reported; with it, quiet; open items need none', () => {
    assert.deepEqual(problems(early({})), ['item GT-2.1 has started, but phase 2 opens only on a measured gate: record the dated measurement in "gateEvidence"']);
    assert.deepEqual(problems(early({ gateEvidence: '2026-11-02: p95 start wait 48 s over 7 days' })), []);
    assert.deepEqual(problems(early({ status: 'open', since: undefined })), []);
  });
});

describe('the [GT-x.y] id regex is the one definition', () => {
  it('finds ids in a PR title, once each, in order, and ignores near misses', () => {
    assert.deepEqual(planItemIdsInTitle('[GT-0.1] [GT-F.22] fix [GT-0.1]'), ['GT-0.1', 'GT-F.22']);
    for (const miss of ['GT-0.1 no brackets', '[gt-0.1]', '[GT-x]', '[CAP-0.1]', '[GT-0.]', '(GT-0.1)', '']) {
      assert.deepEqual(planItemIdsInTitle(miss), [], miss);
    }
  });

  it('is exported as a global regex, and the item-id shape agrees with it', () => {
    assert.ok(TITLE_ID_RE instanceof RegExp && TITLE_ID_RE.global);
    assert.match('GT-P.1', ITEM_ID_RE);
    assert.match('GT-F.72', ITEM_ID_RE);
    assert.doesNotMatch('GT-P', ITEM_ID_RE);
  });

  it('no other file in the engine, scripts or bin defines a second [GT- title regex', () => {
    const offenders = [];
    for (const dir of ['src', 'scripts', 'bin']) {
      (function walk(d) {
        for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
          const rel = path.posix.join(d, e.name);
          if (e.isDirectory()) { if (e.name !== 'node_modules') walk(rel); continue; }
          if (!/\.(js|cjs|mjs)$/.test(e.name) || rel === 'src/core/build-plan.js') continue;
          if (/\\\[\(GT-/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) offenders.push(rel);
        }
      })(dir);
    }
    assert.deepEqual(offenders, [], 'import TITLE_ID_RE or planItemIdsInTitle from src/core/build-plan.js');
  });
});

describe('summarisePlan', () => {
  const p = plan({
    items: [
      item({ id: 'GT-0.1' }),
      item({ id: 'GT-0.2', needs: ['D-A'] }),
      item({ id: 'GT-0.3', status: 'done', evidence: { commit: 'abc1234', measured: '2026-10-26 ok' } }),
      item({ id: 'GT-0.4', needs: ['gluecron:CAP-1.1'] }),
      item({ id: 'GT-0.5' }), item({ id: 'GT-0.6' }), item({ id: 'GT-0.7' }),
      { id: 'GT-2.1', phase: '2', title: 'x', proof: 'y', status: 'open', source: 's' },
    ],
  });

  it('counts by status and phase', () => {
    const s = summarisePlan(p);
    assert.equal(s.counts.total, 8);
    assert.deepEqual(s.counts.byStatus, { open: 7, done: 1 });
    assert.deepEqual(s.counts.byPhase['0'], { open: 6, in_progress: 0, blocked: 0, done: 1, total: 7 });
  });

  it('lists the next open items that are not waiting, at most the limit per phase', () => {
    const s = summarisePlan(p);
    assert.equal(NEXT_PER_PHASE, 3);
    assert.deepEqual(s.next['0'].map((i) => i.id), ['GT-0.1', 'GT-0.5', 'GT-0.6']);
    assert.deepEqual(s.next['2'].map((i) => i.id), ['GT-2.1']);
  });

  it('lists the decisions waiting on Craig with what each holds up', () => {
    const s = summarisePlan(p);
    assert.deepEqual(s.waitingOnCraig, [{ id: 'D-A', question: 'q?', recommendation: null, blocks: ['GT-0.2'] }]);
  });

  it('never throws on rubbish', () => {
    assert.deepEqual(summarisePlan(null).counts.total, 0);
    assert.deepEqual(summarisePlan({ items: [null, 3, {}], decisions: [] }).counts.total, 0);
  });
});
