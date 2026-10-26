'use strict';

/**
 * Session-end docs hook (GT-P.2, decision D-7). Control pairs run on temp git
 * repos: a drifted tree exits 1 and names the issue, the fixed tree exits 0,
 * and a tree that cannot be judged exits 2 instead of passing.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { planStatusChanges, check, PLAN, LEDGER, PIN } = require('../scripts/ops/session-end-docs');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ops', 'session-end-docs.js');
const TODAY = '2026-10-26';

const plan = (statuses) => JSON.stringify({ items: Object.entries(statuses).map(([id, status]) => ({ id, status })) });

/** main with every file the hook reads, origin/main on it, then a work branch. */
function repo({ withOrigin = true, blockingUpdated = TODAY } = {}) {
  const dir = makeTempDir('gt-sessionend-');
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  git('init', '-q', '-b', 'main');
  write('docs/LIVING-DOCS.json', JSON.stringify({ docs: [{ path: 'docs/deploy/PULL-DEPLOY.md', covers: ['scripts/deploy/**'], why: 'runbook for the deploy scripts' }] }));
  write('docs/deploy/PULL-DEPLOY.md', '# runbook\n');
  write('scripts/deploy/tick.sh', 'echo 1\n');
  write(PLAN, plan({ 'GT-1.1': 'open', 'GT-1.2': 'in_progress' }));
  write(LEDGER, JSON.stringify({ asOf: TODAY }));
  write('docs/ops/blocking-on-craig.json', JSON.stringify({ updated: blockingUpdated }));
  write(PIN, '# pin\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  if (withOrigin) git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-q', '-b', 'work');
  return {
    dir, write,
    commit: (msg = 'work') => { git('add', '-A'); git('commit', '-q', '-m', msg); },
    run: () => check({ cwd: dir, base: 'origin/main', today: TODAY }),
  };
}

describe('planStatusChanges: control pair', () => {
  it('a moved status is named, with from and to', () => {
    const base = { items: [{ id: 'A', status: 'open' }, { id: 'B', status: 'done' }] };
    const cur = { items: [{ id: 'A', status: 'in_progress' }, { id: 'B', status: 'done' }] };
    assert.deepEqual(planStatusChanges(base, cur), [{ id: 'A', from: 'open', to: 'in_progress' }]);
  });
  it('control: unchanged statuses, edited titles and a new open item are not changes; a new non-open item is', () => {
    const base = { items: [{ id: 'A', status: 'open', title: 'old' }] };
    assert.deepEqual(planStatusChanges(base, { items: [{ id: 'A', status: 'open', title: 'new' }, { id: 'N', status: 'open' }] }), []);
    assert.deepEqual(planStatusChanges(base, { items: [{ id: 'A', status: 'open' }, { id: 'N', status: 'done' }] }), [{ id: 'N', from: '(new)', to: 'done' }]);
  });
  it('a missing base plan counts every non-open item', () => {
    assert.deepEqual(planStatusChanges(null, { items: [{ id: 'A', status: 'open' }, { id: 'B', status: 'blocked' }] }), [{ id: 'B', from: '(new)', to: 'blocked' }]);
  });
});

describe('session-end check: clean and drifted trees', () => {
  it('a branch with no change is clean, exit 0 (printed, not silent)', () => {
    const r = repo().run();
    assert.equal(r.code, 0);
    assert.match(r.lines.join('\n'), /session-end docs: clean/);
  });

  it('a stale owner doc -> drift naming the file; control: the fresh one -> clean', () => {
    const stale = repo({ blockingUpdated: '2026-10-23' }).run();
    assert.equal(stale.code, 1);
    assert.match(stale.lines.join('\n'), /stale: docs\/ops\/blocking-on-craig\.json: "updated" is 2026-10-23, today is 2026-10-26/);
    assert.equal(repo().run().code, 0);
  });

  it('covered code changed without its doc -> drift (uncommitted counts); control: with the doc -> clean', () => {
    const bad = repo();
    bad.write('scripts/deploy/tick.sh', 'echo 2\n');
    const r = bad.run();
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /docs\/deploy\/PULL-DEPLOY\.md covers code that changed/);

    const good = repo();
    good.write('scripts/deploy/tick.sh', 'echo 2\n');
    good.write('docs/deploy/PULL-DEPLOY.md', '# runbook v2\n');
    assert.equal(good.run().code, 0);
  });

  it('covered code committed with a Docs-Reviewed trailer -> clean', () => {
    const t = repo();
    t.write('scripts/deploy/tick.sh', 'echo 2\n');
    t.commit('tick\n\nDocs-Reviewed: docs/deploy/PULL-DEPLOY.md - only a constant changed');
    assert.equal(t.run().code, 0);
  });

  it('a plan status change without the ledger and the pin -> drift naming both', () => {
    const t = repo();
    t.write(PLAN, plan({ 'GT-1.1': 'in_progress', 'GT-1.2': 'in_progress' }));
    const r = t.run();
    assert.equal(r.code, 1);
    const text = r.lines.join('\n');
    assert.match(text, /GT-1\.1 open -> in_progress/);
    assert.ok(text.includes(`but ${LEDGER} did not change`), text);
    assert.ok(text.includes(`but ${PIN} did not change`), text);
  });

  it('only the ledger touched -> still drift, naming only the pin', () => {
    const t = repo();
    t.write(PLAN, plan({ 'GT-1.1': 'done', 'GT-1.2': 'in_progress' }));
    t.write(LEDGER, JSON.stringify({ asOf: TODAY, note: 'x' }));
    const text = t.run().lines.join('\n');
    assert.ok(text.includes(`but ${PIN} did not change`), text);
    assert.ok(!text.includes(`but ${LEDGER} did not change`), text);
  });

  it('control: status change with the ledger and the pin changed -> clean', () => {
    const t = repo();
    t.write(PLAN, plan({ 'GT-1.1': 'in_progress', 'GT-1.2': 'in_progress' }));
    t.write(LEDGER, JSON.stringify({ asOf: TODAY, note: 'x' }));
    t.write(PIN, '# pin v2\n');
    assert.equal(t.run().code, 0);
  });

  it('control: a plan edit that moves no status (new open item, retitled) needs neither', () => {
    const t = repo();
    t.write(PLAN, plan({ 'GT-1.1': 'open', 'GT-1.2': 'in_progress', 'GT-1.3': 'open' }));
    assert.equal(t.run().code, 0);
  });
});

describe('session-end check: not checked is exit 2, never a pass', () => {
  it('no origin/main -> exit 2 with NOT CHECKED lines for impact and plan', () => {
    const r = repo({ withOrigin: false }).run();
    assert.equal(r.code, 2);
    const text = r.lines.join('\n');
    assert.match(text, /NOT CHECKED: doc-impact against origin\/main/);
    assert.match(text, /NOT CHECKED: plan, ledger and pin/);
  });

  it('drift outranks not-checked, and both are printed', () => {
    const r = repo({ withOrigin: false, blockingUpdated: '2026-10-01' }).run();
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /stale: [\s\S]*NOT CHECKED/);
  });

  it('a missing owner doc is not checked, not clean', () => {
    const t = repo();
    fs.rmSync(path.join(t.dir, 'docs/ops/blocking-on-craig.json'));
    t.commit('rm');
    const r = t.run();
    assert.equal(r.code, 2);
    assert.match(r.lines.join('\n'), /NOT CHECKED: docs\/ops\/blocking-on-craig\.json/);
  });
});

describe('session-end CLI', () => {
  it('exit codes and output reach the process: 1 for drift, 0 for clean', () => {
    const bad = repo();
    bad.write(PLAN, plan({ 'GT-1.1': 'done', 'GT-1.2': 'in_progress' }));
    const r1 = spawnSync(process.execPath, [SCRIPT, '--today', TODAY], { cwd: bad.dir, encoding: 'utf8' });
    assert.equal(r1.status, 1);
    assert.match(r1.stdout, /^drift: /m);
    const r0 = spawnSync(process.execPath, [SCRIPT, '--today', TODAY], { cwd: repo().dir, encoding: 'utf8' });
    assert.equal(r0.status, 0);
  });

  it('a malformed --today is exit 2', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--today', 'tomorrow'], { cwd: repo().dir, encoding: 'utf8' });
    assert.equal(r.status, 2);
  });
});
