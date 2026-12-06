// "Applied" must be PROVEN. A migration is history only when the superproject tracks it, it is unmodified, and it is
// reachable from the REMOTE-TRACKING ref of the default branch that is not the branch under scan. Everything else is
// new, so the findings block exactly as before: a local branch called main proves nothing, a stale origin/HEAD or a
// GITHUB_BASE_REF naming the scanned branch is not a base, a submodule's or nested repository's files are not the
// superproject's, an assume-unchanged file is hidden from git. Each case builds a real throwaway git repository
// (names S1.. match the reviewer's scenarios). Fire cases sit beside their quiet twins.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const SqlMigrationsModule = require('../src/modules/sql-migrations');
const DataIntegrityModule = require('../src/modules/data-integrity');

const REPO = path.resolve(__dirname, '..');
const NEW = 'DROP TABLE customers;\n';

describe('migration newness is proven by git, never assumed', () => {
  let root;
  let savedBase;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-proof-'));
    savedBase = process.env.GITHUB_BASE_REF;
    delete process.env.GITHUB_BASE_REF;
  });
  afterEach(() => {
    if (savedBase === undefined) delete process.env.GITHUB_BASE_REF; else process.env.GITHUB_BASE_REF = savedBase;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const git = (dir, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd: dir, stdio: 'pipe' }).toString().trim();
  const write = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', msg); };
  const identify = (dir) => { git(dir, 'config', 'user.email', 't@example.invalid'); git(dir, 'config', 'user.name', 't'); git(dir, 'config', 'commit.gpgsign', 'false'); };
  const seed = (dir) => {
    write(dir, 'package.json', '{"name":"t","version":"1.0.0"}\n');
    write(dir, 'migrations/001_init.sql', 'CREATE TABLE a (id int);\n');
    write(dir, 'migrations/002_old.sql', 'DROP TABLE legacy;\n');
  };
  /** A repository with a bare origin, `main` pushed and origin/HEAD set: the shape of a normal clone. */
  const withRemote = (name) => {
    const bare = path.join(root, `${name}.git`);
    const dir = path.join(root, name);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    identify(dir);
    git(dir, 'remote', 'add', 'origin', bare);
    seed(dir);
    commit(dir, 'init');
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'remote', 'set-head', 'origin', 'main');
    return { dir, bare };
  };
  /** A repository with no remote at all. */
  const noRemote = (name, branch = 'main') => {
    const dir = path.join(root, name);
    execFileSync('git', ['init', '-q', '-b', branch, dir]);
    identify(dir);
    seed(dir);
    commit(dir, 'init');
    return dir;
  };

  const scan = async (dir, cfg = {}) => {
    const out = { blocking: [], notes: [] };
    for (const M of [SqlMigrationsModule, DataIntegrityModule]) {
      const checks = [];
      await new M().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: dir, ...cfg });
      for (const c of checks) {
        if (!c.passed && c.severity === 'error' && /^(sql:|data:migration-(drop|truncate))/.test(c.name) && c.file) out.blocking.push(c.file);
        if (/historical-destructive/.test(c.name)) out.notes.push(c.name);
      }
    }
    out.blocking = [...new Set(out.blocking)].sort();
    out.notes = [...new Set(out.notes)].sort();
    return out;
  };
  const ADD = 'migrations/003_new.sql';
  const OLD = 'migrations/002_old.sql';

  // -- firing: nothing proves the file applied, so it blocks as on main ---------------------------
  it('S1 FIRE: a local main with no remote, an unpushed COMMITTED new drop: nothing proven, both migrations block', async () => {
    const dir = noRemote('s1');
    write(dir, ADD, NEW);
    commit(dir, 'new');
    const r = await scan(dir);
    assert.deepStrictEqual(r.blocking, [OLD, ADD]);
    assert.deepStrictEqual(r.notes, ['data:migration-historical-destructive-unproven', 'sql:historical-destructive-unproven']);
  });

  it('S4 FIRE: a remote configured but never fetched: no remote-tracking ref, an unpushed commit on main blocks', async () => {
    const dir = noRemote('s4');
    git(dir, 'remote', 'add', 'origin', path.join(root, 'nonexistent.git'));
    write(dir, ADD, NEW);
    commit(dir, 'new');
    assert.deepStrictEqual((await scan(dir)).blocking, [OLD, ADD]);
  });

  it('S5 / S5c FIRE: a local branch named develop, dev or release proves nothing without a remote-tracking ref (by-name proof is gone)', async () => {
    for (const branch of ['develop', 'dev', 'release', 'production']) {
      const dir = noRemote(`s5-${branch}`, branch);
      write(dir, ADD, NEW);
      commit(dir, 'new');
      assert.deepStrictEqual((await scan(dir)).blocking, [OLD, ADD], branch);
    }
    const dir = noRemote('s5c', 'release');
    git(dir, 'checkout', '-q', '-b', 'topic');
    write(dir, ADD, NEW);
    commit(dir, 'new');
    git(dir, 'checkout', '-q', '-b', 'dev');
    assert.deepStrictEqual((await scan(dir)).blocking, [OLD, ADD]);
  });

  it('S7 FIRE: origin/HEAD pointing at the pushed feature branch is not a base: it falls through to origin/main, so the new file blocks', async () => {
    const { dir } = withRemote('s7');
    git(dir, 'checkout', '-q', '-b', 'feat');
    write(dir, ADD, NEW);
    commit(dir, 'new');
    git(dir, 'push', '-q', 'origin', 'feat');
    git(dir, 'fetch', '-q', 'origin');
    git(dir, 'remote', 'set-head', 'origin', 'feat');
    const r = await scan(dir);
    assert.deepStrictEqual(r.blocking, [ADD]);
    assert.deepStrictEqual(r.notes, ['data:migration-historical-destructive', 'sql:historical-destructive'], 'the old migration is proven against origin/main');
  });

  it('S18 FIRE: GITHUB_BASE_REF naming the scanned (pushed) branch is not a base', async () => {
    const { dir } = withRemote('s18');
    git(dir, 'checkout', '-q', '-b', 'feat');
    write(dir, ADD, NEW);
    commit(dir, 'new');
    git(dir, 'push', '-q', 'origin', 'feat');
    git(dir, 'fetch', '-q', 'origin');
    process.env.GITHUB_BASE_REF = 'feat';
    assert.deepStrictEqual((await scan(dir)).blocking, [ADD]);
  });

  it('SUB FIRE: a migration inside a git submodule is not the superproject\'s, so it is not proven applied', async () => {
    const inner = withRemote('sub-inner');
    write(inner.dir, ADD, NEW);
    commit(inner.dir, 'inner new');
    git(inner.dir, 'push', '-q', 'origin', 'main');
    const { dir } = withRemote('sub');
    git(dir, 'submodule', 'add', '-q', inner.bare, 'db');
    commit(dir, 'add submodule');
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'fetch', '-q', 'origin');
    const r = await scan(dir);
    assert.ok(r.blocking.includes('db/migrations/003_new.sql'), `got ${r.blocking}`);
    assert.ok(!r.blocking.includes(OLD), 'the superproject\'s own committed migration stays proven');
  });

  it('NEST FIRE: a nested independent repository (an untracked directory) is not proven applied', async () => {
    const { dir } = withRemote('nest');
    const nested = path.join(dir, 'svc');
    fs.mkdirSync(path.join(nested, 'migrations'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', nested]);
    identify(nested);
    write(nested, 'migrations/001.sql', NEW);
    commit(nested, 'n');
    assert.deepStrictEqual((await scan(dir)).blocking, ['svc/migrations/001.sql']);
  });

  it('AUC FIRE: an assume-unchanged (or skip-worktree) migration is hidden from git, so it is not proven applied', async () => {
    const { dir } = withRemote('auc');
    git(dir, 'checkout', '-q', '-b', 'feat');
    fs.appendFileSync(path.join(dir, 'migrations/001_init.sql'), NEW);
    git(dir, 'update-index', '--assume-unchanged', 'migrations/001_init.sql');
    assert.ok((await scan(dir)).blocking.includes('migrations/001_init.sql'));
    git(dir, 'update-index', '--no-assume-unchanged', 'migrations/001_init.sql');
    git(dir, 'checkout', '-q', 'migrations/001_init.sql');
    fs.appendFileSync(path.join(dir, 'migrations/002_old.sql'), NEW);
    git(dir, 'update-index', '--skip-worktree', 'migrations/002_old.sql');
    assert.ok((await scan(dir)).blocking.includes(OLD));
  });

  // -- which remote may prove history: origin only ------------------------------------------------
  it('S23 FIRE: a file that exists only on a second remote\'s (fork) default branch is NOT applied: only origin proves history', async () => {
    const { dir } = withRemote('s23');
    const fork = path.join(root, 's23-fork.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', fork]);
    git(dir, 'remote', 'add', 'fork', fork);
    write(dir, ADD, NEW);
    commit(dir, 'new, pushed only to the fork');
    git(dir, 'push', '-q', 'fork', 'main');
    git(dir, 'fetch', '-q', 'fork');
    const r = await scan(dir);
    assert.deepStrictEqual(r.blocking, [ADD], 'the fork\'s main is not a base; origin/main is, and it lacks the file');
    assert.ok(r.notes.includes('sql:historical-destructive'), 'the old migration is proven against origin');
  });

  it('SEVERAL REMOTES, NO ORIGIN: nothing proves, so everything blocks; ONE remote that is not called origin still proves', async () => {
    const { dir } = withRemote('multi');
    git(dir, 'remote', 'rename', 'origin', 'upstream');
    const only = await scan(dir);
    assert.deepStrictEqual(only.blocking, [], 'the only remote proves history even when it is not called origin');
    const other = path.join(root, 'multi-other.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', other]);
    git(dir, 'remote', 'add', 'fork', other);
    const r = await scan(dir);
    assert.deepStrictEqual(r.blocking, [OLD], 'two remotes and no origin: unproven');
    assert.ok(r.notes.includes('sql:historical-destructive-unproven'));
  });

  it('the unproven note says that an origin which is a personal fork makes the fork\'s default branch history, and that --since names the base', async () => {
    const dir = noRemote('forknote');
    const checks = [];
    await new SqlMigrationsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: dir });
    const note = checks.find((c) => c.n === 'sql:historical-destructive-unproven');
    assert.match(note.message, /personal fork/);
    assert.match(note.message, /--since <ref> names the base explicitly/);
  });

  // -- a hostile repository config never runs a command through the proof's git calls ---------------
  it('FSMONITOR: core.fsmonitor in the scanned repository\'s config is not executed by any git call the proof makes', () => {
    const { gitProof } = require('../src/core/migration-git-proof');
    const { dir } = withRemote('fsm');
    const marker = path.join(root, 'fsmonitor-ran');
    const hook = path.join(root, 'fsmonitor-hook.sh');
    fs.writeFileSync(hook, `#!/bin/sh\necho ran >> "${marker}"\nexit 0\n`, { mode: 0o755 });
    git(dir, 'config', 'core.fsmonitor', hook);
    write(dir, 'untracked.sql', NEW); // gives ls-files and diff something to look at
    // Control: an unhardened read of the same repository does run the hook (the test is sensitive).
    execFileSync('git', ['diff', '--name-only'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['status', '--porcelain'], { cwd: dir, stdio: 'pipe' });
    assert.ok(fs.existsSync(marker), 'control: plain git runs the configured fsmonitor');
    fs.rmSync(marker);
    const proof = gitProof(dir, {});
    assert.strictEqual(proof.proven, true);
    assert.strictEqual(fs.existsSync(marker), false, 'the proof\'s calls ran no fsmonitor command');
    assert.strictEqual(proof.isNew('untracked.sql'), true);
  });

  it('FILTERS: a clean filter, textconv or external diff named in the scanned repository\'s config never runs; the working copy is hashed, not diffed', () => {
    const { gitProof } = require('../src/core/migration-git-proof');
    const { dir } = withRemote('flt');
    const marker = path.join(root, 'filter-ran');
    const script = (name) => {
      const f = path.join(root, `${name}.sh`);
      fs.writeFileSync(f, `#!/bin/sh\necho ${name} >> "${marker}"\ncat\n`, { mode: 0o755 });
      return f;
    };
    write(dir, '.gitattributes', 'migrations/*.sql filter=x diff=x\n');
    commit(dir, 'attributes');
    git(dir, 'config', 'filter.x.clean', script('clean'));
    git(dir, 'config', 'filter.x.smudge', script('smudge'));
    git(dir, 'config', 'diff.x.textconv', script('textconv'));
    git(dir, 'config', 'diff.external', script('extdiff'));
    git(dir, 'checkout', '-q', '-b', 'feat');
    for (const f of ['001_init.sql', '002_old.sql']) fs.utimesSync(path.join(dir, 'migrations', f), new Date(), new Date(Date.now() + 5000)); // stat-dirty: git must re-hash
    execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: dir, stdio: 'pipe' });
    assert.ok(fs.existsSync(marker), 'control: a plain git diff of the working tree runs the configured clean filter');
    fs.rmSync(marker);
    for (const f of ['001_init.sql', '002_old.sql']) fs.utimesSync(path.join(dir, 'migrations', f), new Date(), new Date(Date.now() + 9000));
    const proof = gitProof(dir, {});
    assert.strictEqual(proof.proven, true);
    assert.strictEqual(proof.isNew('migrations/002_old.sql'), false, 'identical bytes, only the stat is dirty: still applied');
    assert.strictEqual(fs.existsSync(marker), false, 'no filter, textconv or external diff ran');
  });

  it('BYTES: a working copy whose bytes differ from the index blob is new, including a CRLF copy of an LF blob (core.autocrlf)', () => {
    const { gitProof } = require('../src/core/migration-git-proof');
    const { dir } = withRemote('crlf');
    const file = path.join(dir, 'migrations/002_old.sql');
    assert.strictEqual(gitProof(dir, {}).isNew('migrations/002_old.sql'), false);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
    assert.strictEqual(gitProof(dir, {}).isNew('migrations/002_old.sql'), true, 'CRLF vs an LF blob: bytes differ, so it is treated as changed (blocks, as on main)');
    git(dir, 'checkout', '-q', 'migrations/002_old.sql');
    fs.appendFileSync(file, '-- edited\n');
    assert.strictEqual(gitProof(dir, {}).isNew('migrations/002_old.sql'), true);
    git(dir, 'checkout', '-q', 'migrations/002_old.sql');
    assert.strictEqual(gitProof(dir, {}).isNew('migrations/002_old.sql'), false);
  });

  // -- unchanged: these are proven by a remote-tracking ref, so the committed history is advisory ---
  it('S2: a remote exists, local main is AHEAD of origin/main (pre-push): the unpushed file blocks, the pushed one is advisory', async () => {
    const { dir } = withRemote('s2');
    write(dir, ADD, NEW);
    commit(dir, 'new');
    const r = await scan(dir);
    assert.deepStrictEqual(r.blocking, [ADD]);
    assert.ok(r.notes.includes('sql:historical-destructive'));
  });

  it('S3: a feature branch with a remote: the branch\'s file blocks, main\'s history is advisory', async () => {
    const { dir } = withRemote('s3');
    git(dir, 'checkout', '-q', '-b', 'feat');
    write(dir, ADD, NEW);
    commit(dir, 'new');
    assert.deepStrictEqual((await scan(dir)).blocking, [ADD]);
  });

  it('CLONE: a clone sitting on the default branch (HEAD is origin/main) has all committed history advisory', async () => {
    const { dir } = withRemote('clone-src');
    const clone = path.join(root, 'clone');
    execFileSync('git', ['clone', '-q', path.join(root, 'clone-src.git'), clone]);
    const r = await scan(clone);
    assert.deepStrictEqual(r.blocking, []);
    assert.ok(r.notes.includes('sql:historical-destructive'));
    assert.ok(dir);
  });

  it('S9 / S10 / S11 / S13: a modified, renamed-and-edited, re-added or merged-in migration is new', async () => {
    let { dir } = withRemote('s9');
    git(dir, 'checkout', '-q', '-b', 'feat');
    fs.appendFileSync(path.join(dir, 'migrations/001_init.sql'), NEW);
    commit(dir, 'modify');
    assert.deepStrictEqual((await scan(dir)).blocking, ['migrations/001_init.sql', OLD].filter((f) => f === 'migrations/001_init.sql'));
    ({ dir } = withRemote('s10'));
    git(dir, 'checkout', '-q', '-b', 'feat');
    git(dir, 'mv', OLD, 'migrations/004_renamed.sql');
    fs.appendFileSync(path.join(dir, 'migrations/004_renamed.sql'), 'DROP TABLE more;\n');
    commit(dir, 'rename');
    assert.deepStrictEqual((await scan(dir)).blocking, ['migrations/004_renamed.sql']);
    ({ dir } = withRemote('s11'));
    git(dir, 'checkout', '-q', '-b', 'feat');
    write(dir, ADD, NEW); commit(dir, 'a');
    git(dir, 'rm', '-q', ADD); git(dir, 'commit', '-q', '-m', 'revert');
    write(dir, ADD, NEW); commit(dir, 'readd');
    assert.deepStrictEqual((await scan(dir)).blocking, [ADD]);
    ({ dir } = withRemote('s13'));
    git(dir, 'checkout', '-q', '-b', 'feat');
    write(dir, ADD, NEW); commit(dir, 'a');
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'other.txt', 'x\n'); commit(dir, 'other');
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'checkout', '-q', 'feat');
    git(dir, 'merge', '-q', 'main', '-m', 'merge');
    assert.deepStrictEqual((await scan(dir)).blocking, [ADD]);
  });

  it('S16 / S17: a linked worktree and a history with two roots behave like their branch', async () => {
    const { dir } = withRemote('s16');
    const wt = path.join(root, 's16wt');
    git(dir, 'worktree', 'add', '-q', '-b', 'wtb', wt);
    write(wt, ADD, NEW);
    commit(wt, 'n');
    assert.deepStrictEqual((await scan(wt)).blocking, [ADD]);
    const other = withRemote('s17').dir;
    git(other, 'checkout', '-q', '--orphan', 'orph');
    git(other, 'rm', '-rfq', '.');
    write(other, 'migrations/009_orphan.sql', NEW);
    commit(other, 'orphan');
    git(other, 'merge', '-q', '--allow-unrelated-histories', 'main', '-m', 'm');
    assert.ok((await scan(other)).blocking.includes('migrations/009_orphan.sql'));
  });

  it('S20 / S21 / S22: shallow and detached checkouts: the PR clone proves nothing, a clone with origin/main proves the rest', async () => {
    const { dir, bare } = withRemote('s20');
    git(dir, 'checkout', '-q', '-b', 'feat');
    write(dir, ADD, NEW);
    commit(dir, 'a');
    git(dir, 'push', '-q', 'origin', 'feat');
    const shallow = path.join(root, 's20d');
    execFileSync('git', ['clone', '-q', '--depth', '1', '-b', 'feat', `file://${bare}`, shallow]);
    assert.deepStrictEqual((await scan(shallow)).blocking, [OLD, ADD], 'S20: depth-1 clone of the PR branch proves nothing');
    const multi = path.join(root, 's21d');
    execFileSync('git', ['clone', '-q', '--depth', '1', '--no-single-branch', `file://${bare}`, multi]);
    git(multi, 'checkout', '-q', '--detach', 'origin/feat');
    assert.deepStrictEqual((await scan(multi)).blocking, [OLD, ADD], 'S21: depth-1 detached at the feature tip proves nothing');
    git(dir, 'checkout', '-q', '--detach');
    const r22 = await scan(dir);
    assert.deepStrictEqual(r22.blocking, [ADD], 'S22: a full clone detached at the feature tip, origin/main present: main is the base');
  });

  it('a default-branch shallow clone proves its history (origin/main is its own tip)', async () => {
    const { bare } = withRemote('s20m');
    const shallow = path.join(root, 's20md');
    execFileSync('git', ['clone', '-q', '--depth', '1', '-b', 'main', `file://${bare}`, shallow]);
    assert.deepStrictEqual((await scan(shallow)).blocking, []);
  });

  it('--diff with nothing committed to diff still judges a file git has never seen as new, without the runner changing what it hands other modules', async () => {
    const { dir } = withRemote('unt');
    git(dir, 'checkout', '-q', '-b', 'feat');
    write(dir, ADD, NEW);
    const mod = new SqlMigrationsModule();
    mod._emptyDiffScope = true; // what the runner stamps on a diff run whose changed set is empty (untracked files are not in `git diff`)
    const checks = [];
    await mod.run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: dir });
    assert.ok(checks.some((c) => !c.p && c.n.startsWith('sql:drop-table:') && c.file === ADD));
  });

  it('RUNNER: `--diff` hands other modules exactly what it did on main: an untracked file (and a .gatetest report dir) on a clean diff narrows nothing', () => {
    const { GateTestRunner } = require('../src/core/runner');
    const { GateTestConfig } = require('../src/core/config');
    const { dir } = withRemote('rn');
    write(dir, 'notes.txt', 'x\n');
    write(dir, '.gatetest/report.json', '{}\n');
    assert.deepStrictEqual(new GateTestRunner(new GateTestConfig(dir))._getChangedFiles(), [], 'git diff lists no untracked file: unchanged');
  });

  it('RUNNER: `--suite quick --diff` on committed defects gives the same findings with or without one untracked file and a .gatetest dir', () => {
    const build = (name, extra) => {
      const { dir } = withRemote(name);
      write(dir, 'src/app.js', "const cp = require('child_process');\nconst request = require('request');\nmodule.exports = (x) => { eval(x); console.log(x); cp.execSync('ls ' + x); return request({ url: 'https://example.com', strictSSL: false }); };\n");
      commit(dir, 'defects');
      git(dir, 'push', '-q', 'origin', 'main');
      if (extra) { write(dir, 'notes.txt', 'x\n'); write(dir, '.gatetest/report.json', '{}\n'); }
      return dir;
    };
    const issues = (dir) => {
      const r = spawnSync(process.execPath, [path.join(REPO, 'bin', 'gatetest.js'), '--suite', 'quick', '--diff', '--json'], { cwd: dir, encoding: 'utf-8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' }, timeout: 240000 });
      const j = JSON.parse(r.stdout);
      return { ids: j.issues.map((i) => i.id).sort(), blocking: j.counts.blocking };
    };
    const clean = issues(build('rn-clean', false));
    const dirty = issues(build('rn-dirty', true));
    assert.ok(clean.blocking > 0, 'the committed defects block');
    assert.deepStrictEqual(dirty, clean);
  });
});
