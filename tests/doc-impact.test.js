'use strict';

/**
 * Doc impact gate (GT-P.2, decision D-7): a living doc changes with the code it
 * covers, or a commit says why it need not. Each rule has a control pair.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const {
  globMatches, parseTrailers, checkDocImpact, readLivingDocs, runDocImpact, describe: render,
} = require('../scripts/ops/doc-impact');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ops', 'doc-impact.js');
const LIVING = [
  { path: 'docs/deploy/PULL-DEPLOY.md', covers: ['scripts/deploy/**'], why: 'x' },
  { path: 'docs/ops/off-github.md', covers: ['.gluecron/workflows/**', 'src/core/exact.js'], why: 'y' },
];

describe('checkDocImpact: control pairs', () => {
  it('covered code changed WITH the doc -> ok', () => {
    const r = checkDocImpact({ changedFiles: ['scripts/deploy/tick.sh', 'docs/deploy/PULL-DEPLOY.md'], livingDocs: LIVING });
    assert.deepEqual(r, { ok: true, missing: [] });
  });

  it('covered code changed WITHOUT the doc -> missing, naming the doc and the file', () => {
    const r = checkDocImpact({ changedFiles: ['scripts/deploy/tick.sh', 'README.md'], livingDocs: LIVING });
    assert.equal(r.ok, false);
    assert.deepEqual(r.missing, [{ doc: 'docs/deploy/PULL-DEPLOY.md', because: ['scripts/deploy/tick.sh'] }]);
  });

  it('the same change with a valid Docs-Reviewed trailer -> ok', () => {
    const r = checkDocImpact({
      changedFiles: ['scripts/deploy/tick.sh'], livingDocs: LIVING,
      trailers: ['Docs-Reviewed: docs/deploy/PULL-DEPLOY.md - comment-only change, the runbook is unaffected'],
    });
    assert.deepEqual(r, { ok: true, missing: [] });
  });

  it('a trailer with an empty reason does not count', () => {
    for (const t of ['Docs-Reviewed: docs/deploy/PULL-DEPLOY.md -', 'Docs-Reviewed: docs/deploy/PULL-DEPLOY.md - ', 'Docs-Reviewed: docs/deploy/PULL-DEPLOY.md']) {
      const r = checkDocImpact({ changedFiles: ['scripts/deploy/tick.sh'], livingDocs: LIVING, trailers: [t] });
      assert.equal(r.ok, false, `trailer ${JSON.stringify(t)} must not satisfy the gate`);
    }
  });

  it('a trailer naming the wrong doc does not satisfy this one', () => {
    const r = checkDocImpact({
      changedFiles: ['scripts/deploy/tick.sh'], livingDocs: LIVING,
      trailers: ['Docs-Reviewed: docs/ops/off-github.md - reviewed'],
    });
    assert.deepEqual(r.missing.map((m) => m.doc), ['docs/deploy/PULL-DEPLOY.md']);
  });

  it('one trailer satisfies one doc and leaves the other missing', () => {
    const r = checkDocImpact({
      changedFiles: ['scripts/deploy/tick.sh', '.gluecron/workflows/ci.yml'], livingDocs: LIVING,
      trailers: ['Docs-Reviewed: docs/ops/off-github.md - step added, inventory row unchanged'],
    });
    assert.deepEqual(r.missing.map((m) => m.doc), ['docs/deploy/PULL-DEPLOY.md']);
  });

  it('a glob must not match a sibling with the same prefix -> no requirement', () => {
    const r = checkDocImpact({ changedFiles: ['scripts/deploy-tools/x', 'scripts/deployment.sh', 'xscripts/deploy/a'], livingDocs: LIVING });
    assert.deepEqual(r, { ok: true, missing: [] });
  });

  it('a doc that covers nothing never requires itself or anything', () => {
    const r = checkDocImpact({ changedFiles: ['anything/at/all.js'], livingDocs: [{ path: 'docs/plans/build-plan.json', covers: [], why: 'ledger' }] });
    assert.equal(r.ok, true);
  });

  it('Windows separators and ./ prefixes are normalised', () => {
    const r = checkDocImpact({ changedFiles: ['.\\scripts\\deploy\\tick.sh'], livingDocs: LIVING });
    assert.deepEqual(r.missing.map((m) => m.doc), ['docs/deploy/PULL-DEPLOY.md']);
  });
});

describe('globMatches: segments, not substrings', () => {
  it('** spans zero or more whole segments; the stem segment must be whole', () => {
    assert.equal(globMatches('scripts/deploy/**', 'scripts/deploy/a.sh'), true);
    assert.equal(globMatches('scripts/deploy/**', 'scripts/deploy/systemd/u.service'), true);
    assert.equal(globMatches('scripts/deploy/**', 'scripts/deploy-tools/a.sh'), false);
    // control pair: a trailing slash names the directory's contents, not a bare file
    assert.equal(globMatches('scripts/deploy/', 'scripts/deploy/x.sh'), true);
    assert.equal(globMatches('scripts/deploy/', 'scripts/deploy-tools/x.sh'), false);
    assert.equal(globMatches('.gluecron/workflows/**', '.github/workflows/ci.yml'), false);
    assert.equal(globMatches('.github/workflows/**', '.github/workflows/ci.yml'), true);
  });
  it('a literal matches only that file, * stays inside a segment', () => {
    assert.equal(globMatches('src/core/exact.js', 'src/core/exact.js'), true);
    assert.equal(globMatches('src/core/exact.js', 'src/core/exact.js.bak'), false);
    assert.equal(globMatches('src/*.js', 'src/a.js'), true);
    assert.equal(globMatches('src/*.js', 'src/deep/a.js'), false);
  });
});

describe('parseTrailers', () => {
  it('reads Docs-Reviewed lines anywhere in a commit body and ignores empty reasons', () => {
    const msg = 'title\n\nbody\n\nDocs-Reviewed: docs/a.md - nothing to change\nDocs-Reviewed: docs/b.md - \nCo-Authored-By: x';
    assert.deepEqual(parseTrailers(msg), [{ doc: 'docs/a.md', reason: 'nothing to change' }]);
  });
});

describe('LIVING-DOCS.json: every path and glob resolves', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
  const docs = readLivingDocs(ROOT);

  it('is non-empty and every entry has a path, a covers array and a why', () => {
    assert.ok(docs.length > 0);
    for (const d of docs) {
      assert.equal(typeof d.path, 'string', JSON.stringify(d));
      assert.ok(Array.isArray(d.covers), `${d.path}: covers`);
      assert.ok(typeof d.why === 'string' && d.why.trim().length > 20, `${d.path}: needs a real why`);
    }
    assert.equal(new Set(docs.map((d) => d.path)).size, docs.length, 'a doc is listed twice');
  });

  it('every doc exists and every glob matches at least one tracked file', () => {
    for (const d of docs) {
      assert.ok(tracked.includes(d.path), `${d.path} is not a tracked file`);
      for (const g of d.covers) {
        assert.ok(tracked.some((f) => globMatches(g, f)), `${d.path}: "${g}" matches no tracked file`);
      }
    }
  });

  it('control: a glob that names nothing would be caught by the same check', () => {
    assert.ok(!tracked.some((f) => globMatches('scripts/no-such-dir/**', f)));
  });
});

/** A throwaway repo: main with one commit, origin/main pointing at it, then a branch. */
function repoWithBranch(files, { message = 'change', livingDocs = LIVING } = {}) {
  const dir = makeTempDir('gt-docimpact-');
  const g = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  g('init', '-q', '-b', 'main');
  write('docs/LIVING-DOCS.json', JSON.stringify({ docs: livingDocs }));
  write('docs/deploy/PULL-DEPLOY.md', '# runbook\n');
  write('scripts/deploy/tick.sh', 'echo 1\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  g('checkout', '-q', '-b', 'work');
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  g('add', '-A'); g('commit', '-q', '-m', message);
  return dir;
}

describe('runDocImpact and the CLI against a real git range', () => {
  it('code changed without the doc -> missing, exit 1, names doc and file', () => {
    const dir = repoWithBranch({ 'scripts/deploy/tick.sh': 'echo 2\n' });
    assert.equal(runDocImpact({ base: 'origin/main', cwd: dir }).state, 'missing');
    const r = spawnSync(process.execPath, [SCRIPT, '--base', 'origin/main'], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /docs\/deploy\/PULL-DEPLOY\.md covers code that changed/);
    assert.match(r.stdout, /scripts\/deploy\/tick\.sh/);
  });

  it('control: the doc changed in the same range -> ok, exit 0', () => {
    const dir = repoWithBranch({ 'scripts/deploy/tick.sh': 'echo 2\n', 'docs/deploy/PULL-DEPLOY.md': '# runbook v2\n' });
    assert.equal(runDocImpact({ base: 'origin/main', cwd: dir }).state, 'ok');
  });

  it('a covered file renamed away still names its doc (renames are not followed)', () => {
    const dir = repoWithBranch({ 'notes.txt': 'x\n' });
    const g = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
    g('mv', 'scripts/deploy/tick.sh', 'elsewhere.sh');
    g('commit', '-q', '-m', 'move it');
    const r = runDocImpact({ base: 'origin/main', cwd: dir });
    assert.equal(r.state, 'missing');
  });

  it('control: a rename inside nothing covered stays quiet', () => {
    const dir = repoWithBranch({ 'notes.txt': 'x\n' });
    const g = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
    g('mv', 'notes.txt', 'notes2.txt');
    g('commit', '-q', '-m', 'move notes');
    assert.equal(runDocImpact({ base: 'origin/main', cwd: dir }).state, 'ok');
  });

  it('control: a Docs-Reviewed trailer on a commit in the range -> ok', () => {
    const dir = repoWithBranch({ 'scripts/deploy/tick.sh': 'echo 2\n' }, {
      message: 'tweak\n\nDocs-Reviewed: docs/deploy/PULL-DEPLOY.md - behaviour unchanged, only a variable renamed',
    });
    assert.equal(runDocImpact({ base: 'origin/main', cwd: dir }).state, 'ok');
  });

  it('an unresolvable base is NOT CHECKED, said loudly, and never "ok"', () => {
    const dir = repoWithBranch({ 'scripts/deploy/tick.sh': 'echo 2\n' });
    const res = runDocImpact({ base: 'origin/nonesuch', cwd: dir });
    assert.equal(res.state, 'not_checked');
    assert.match(render(res, 'origin/nonesuch')[0], /^NOT CHECKED: doc-impact against origin\/nonesuch/);
  });

  it('an unreadable registry is NOT CHECKED, not a pass', () => {
    const dir = repoWithBranch({ 'docs/LIVING-DOCS.json': '{ not json' });
    assert.equal(runDocImpact({ base: 'origin/main', cwd: dir }).state, 'not_checked');
  });

  it('the CLI refuses a missing --base instead of guessing', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage/);
  });
});
