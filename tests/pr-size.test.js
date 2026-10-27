'use strict';

// prSize — the base it measures against. On GitHub Actions a pull_request
// run names its base branch in GITHUB_BASE_REF; a PR stacked on another PR
// must be sized against THAT branch, or the gate sizes the whole stack
// (PR #426 part 2 measured 3,526 lines against main while its own diff
// was ~600; 2026-09-05). Locally, nothing is set and origin/main decides.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PrSizeModule = require('../src/modules/pr-size');

function makeResult() {
  const checks = [];
  return { checks, addCheck(name, passed, details) { checks.push({ name, passed, ...(details || {}) }); } };
}

describe('PrSizeModule — a stacked PR is measured against its own base branch', () => {
  let tmp;
  const saved = {};
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const commitLines = (file, n, msg) => {
    fs.writeFileSync(path.join(tmp, file), Array.from({ length: n }, (_, i) => `line ${i} of ${file}`).join('\n') + '\n');
    git('add', file); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg);
  };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-'));
    for (const k of ['GITHUB_BASE_REF']) { saved[k] = process.env[k]; delete process.env[k]; }
    git('init', '-q', '-b', 'main');
    commitLines('base.txt', 3, 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'part-1');
    commitLines('big.txt', 1200, 'part 1: a large change');       // over the default 1000-line hard ceiling on its own
    git('update-ref', 'refs/remotes/origin/part-1', 'HEAD');
    git('checkout', '-q', '-b', 'part-2');
    commitLines('small.txt', 5, 'part 2: a small change');
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  const run = async () => { const r = makeResult(); await new PrSizeModule().run(r, { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } }); return r.checks; };
  const tooManyLines = (c) => c.some((x) => !x.passed && x.name === 'pr-size:too-many-lines');

  it('NEGATIVE: with GITHUB_BASE_REF=part-1 only part 2 is counted, and it is small', async () => {
    process.env.GITHUB_BASE_REF = 'part-1';
    assert.equal(tooManyLines(await run()), false);
  });

  it('POSITIVE CONTROL: without it, origin/main is the base and the whole stack blocks', async () => {
    assert.equal(tooManyLines(await run()), true);
  });

  it('a GITHUB_BASE_REF that is not fetched falls through to origin/main', async () => {
    process.env.GITHUB_BASE_REF = 'no-such-branch';
    assert.equal(tooManyLines(await run()), true);
  });
});

describe('PrSizeModule — a stale local main never decides once origin/main resolves', () => {
  let tmp;
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const commitLines = (file, n, msg) => {
    fs.writeFileSync(path.join(tmp, file), Array.from({ length: n }, (_, i) => `line ${i} of ${file}`).join('\n') + '\n');
    git('add', file); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg);
  };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-stale-'));
    git('init', '-q', '-b', 'main');
    commitLines('base.txt', 3, 'base');
    git('update-ref', 'refs/heads/stale-main', 'HEAD');            // what a laptop's `main` looks like a week later
    commitLines('big.txt', 1200, 'a week of merges on origin');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');          // HEAD == origin/main, as after a fresh fetch
    git('checkout', '-q', '--detach', 'HEAD');                      // leave main first, THEN wind it back —
    git('update-ref', 'refs/heads/main', 'refs/heads/stale-main');  // moving a checked-out ref would move HEAD too
    fs.appendFileSync(path.join(tmp, 'base.txt'), 'one more line\n'); // the actual uncommitted work (tracked: `git diff` sees it)
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const run = async () => { const r = makeResult(); await new PrSizeModule().run(r, { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } }); return r.checks; };
  const tooManyLines = (c) => c.some((x) => !x.passed && x.name === 'pr-size:too-many-lines');

  it('NEGATIVE: HEAD at origin/main with a one-line edit is measured as the working tree, not against stale main', async () => {
    assert.equal(tooManyLines(await run()), false);
  });

  it('POSITIVE CONTROL: with origin/main gone, the stale main is the only base and the 1200 lines do block', async () => {
    git('update-ref', '-d', 'refs/remotes/origin/main');
    assert.equal(tooManyLines(await run()), true);
  });
});

describe('PrSizeModule — a whole-file deletion is reviewed by its header, not line by line', () => {
  let tmp;
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const commit = (msg) => git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-am', msg);
  const writeLines = (file, n) => fs.writeFileSync(path.join(tmp, file), Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n');
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-del-'));
    git('init', '-q', '-b', 'main');
    writeLines('gone.txt', 700); writeLines('kept.txt', 3);
    git('add', '.'); commit('base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'change');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const run = async () => { const r = makeResult(); await new PrSizeModule().run(r, { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } }); return r.checks; };
  const failing = (c, prefix) => c.filter((x) => !x.passed && x.name.startsWith(prefix));

  it('NEGATIVE: deleting a 700-line file is not a 700-line change — a warning names it, nothing blocks', async () => {
    fs.rmSync(path.join(tmp, 'gone.txt')); git('add', '-A'); commit('delete gone.txt');
    const c = await run();
    assert.deepEqual(failing(c, 'pr-size:file-too-large').map((x) => x.name), []);
    assert.deepEqual(failing(c, 'pr-size:too-many-lines'), []);
    const note = c.find((x) => x.name === 'pr-size:deleted-file:gone.txt');
    assert.ok(note && note.severity === 'warning', 'the deletion is still reported');
  });

  it('POSITIVE CONTROL: emptying the same file to one line is a rewrite and still blocks the per-file ceiling', async () => {
    writeLines('gone.txt', 1); git('add', '-A'); commit('rewrite gone.txt');
    const c = await run();
    assert.deepEqual(failing(c, 'pr-size:file-too-large').map((x) => x.name), ['pr-size:file-too-large:gone.txt']);
  });
});

// PR #6537 (move 11): website/app/data/language-recall.json is written by
// `node scripts/language-recall.js --write-json` — a measurement, read for
// shape, like a lockfile. Its 513 generated lines tripped the 500-line
// per-file ceiling in the repo's own self-scan. The repo config excludes
// that one generated file; the hand-written code beside it still counts.
describe('PrSizeModule — the repo config excludes generated recall data, not code beside it', () => {
  const root = path.join(__dirname, '..');
  const cfg = JSON.parse(fs.readFileSync(path.join(root, '.gatetest.json'), 'utf8'));
  const patterns = (cfg.modules.prSize.excludePatterns || []).map((p) => new RegExp(p));
  const mod = new PrSizeModule();

  it('the generated file names its generator, and that generator exists', () => {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'website/app/data/language-recall.json'), 'utf8'));
    assert.equal(data.source, 'scripts/language-recall.js');
    assert.ok(fs.existsSync(path.join(root, data.source)));
  });

  it('NEGATIVE: website/app/data/language-recall.json is excluded', () => {
    assert.ok(mod._isExcluded('website/app/data/language-recall.json', patterns));
  });

  it('POSITIVE: the hand-written reader and another data file still count', () => {
    for (const p of ['website/app/lib/language-recall.js', 'website/app/data/site-stats.json', 'reliability-corpus/language-recall.json', 'src/core/reliability/language-recall.js']) {
      assert.ok(!mod._isExcluded(p, patterns), p);
    }
  });

  // The nightly flywheel trainer (.gluecron/workflows/trainer-nightly.yml)
  // writes one dated JSON + markdown report per trainer per night into
  // docs/trainer/ and carries every unmerged night on one rolling PR. Three
  // nights (+3364 lines) crossed the 3000-line hard ceiling on 2026-10-24
  // (PR 6676, gate run 347) with content the reviewer had passed as safe
  // data. Generated data is excluded the way the recall JSON is; a
  // hand-written file under docs/trainer/ still counts.
  it('NEGATIVE: the dated, generated trainer reports are excluded', () => {
    for (const p of ['docs/trainer/2026-10-24-hacker-news.json', 'docs/trainer/2026-10-24-hacker-news.md', 'docs/trainer/2026-10-22-regression-test-generator.json']) {
      assert.ok(mod._isExcluded(p, patterns), p);
    }
  });

  // `npm run chatlog` (scripts/lib/chatlog.js chatlogFilename) writes the
  // handoff transcript as docs/handoff/CHATLOG_<first>[_to_<last>]_<account>.md
  // — a record of a conversation, read for what was decided, not reviewed
  // line by line. The 2026-10-27 handoff (PR 7251, gate run 621) carried a
  // 4461-line transcript and crossed the 3000-line hard ceiling. The per-pin
  // transcripts (docs/handoff/pins/*.chatlog.md) were already excluded; the
  // handoff note, ledger and briefs beside them still count.
  it('NEGATIVE: every generated handoff transcript name form is excluded', () => {
    for (const p of ['docs/handoff/CHATLOG_2026-10-04_to_27_ccantynz.md', 'docs/handoff/CHATLOG_2026-10-20_to_23_ccantyusa.md', 'docs/handoff/CHATLOG_2026-10-27_ccanty48co.md', 'docs/handoff/CHATLOG_2026-09-28_to_2026-10-02_ccantynz.md', 'docs/handoff/pins/gatetest-session.chatlog.md']) {
      assert.ok(mod._isExcluded(p, patterns), p);
    }
  });

  it('POSITIVE: the handoff note, ledger, briefs, the generator and a non-dated CHATLOG still count', () => {
    for (const p of ['docs/handoff/HANDOFF_2026-10-27_ccantynz.md', 'docs/handoff/LEDGER.json', 'docs/handoff/briefs/GROWTH-WAVE-1-2026-10-27.md', 'docs/handoff/pins/gatetest-session.md', 'scripts/lib/chatlog.js', 'docs/handoff/CHATLOG_notes.md', 'docs/CHATLOG_2026-10-27_ccantynz.md']) {
      assert.ok(!mod._isExcluded(p, patterns), p);
    }
  });

  it('POSITIVE: a hand-written doc under docs/trainer/, the trainer code and the workflow still count', () => {
    for (const p of ['docs/trainer/README.md', 'docs/trainer/2026-10-24-notes.txt', 'website/app/lib/trainers/hacker-news-monitor.js', '.gluecron/workflows/trainer-nightly.yml', 'tests/auto-generated/coverage-holes.json']) {
      assert.ok(!mod._isExcluded(p, patterns), p);
    }
  });

  it('the generator of the excluded reports exists and names the directory', () => {
    const wf = fs.readFileSync(path.join(root, '.gluecron/workflows/trainer-nightly.yml'), 'utf8');
    assert.match(wf, /docs\/trainer\//);
  });
});

// PR 6955's review (2026-10-24): HEAD exactly on the TRACKED remote's main
// (a dev checkout whose branches push to `gluecron` while `origin` is a
// frozen mirror) was sized as HEAD~1..HEAD because the "nothing to size"
// guard tested `ref.startsWith('origin/')`. It now asks isRemoteBase.
describe('PrSizeModule — HEAD on the tracked remote\'s main is nothing to size', () => {
  let tmp;
  // PrSizeModule.run resolves with the real process.env. The gate exports
  // GITHUB_BASE_REF=main for pull_request runs, which (correctly) beats the
  // remote pool and sized this fixture's 1200-line commit on the runner while
  // it passed locally (PR 6955's re-review). Scrub every PR-target variable
  // for the duration of each test and restore it after.
  const PR_TARGET_VARS = ['GITHUB_BASE_REF', 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME', 'BITBUCKET_PR_DESTINATION_BRANCH', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH'];
  const savedEnv = {};
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const commitLines = (file, n, msg) => {
    fs.writeFileSync(path.join(tmp, file), Array.from({ length: n }, (_, i) => `line ${i} of ${file}`).join('\n') + '\n');
    git('add', file); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg);
  };
  beforeEach(() => {
    for (const k of PR_TARGET_VARS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-tracked-'));
    git('init', '-q', '-b', 'main');
    commitLines('base.txt', 3, 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');          // the frozen mirror stops here
    commitLines('big.txt', 1200, 'a week of merges on the live host');
    git('update-ref', 'refs/remotes/gluecron/main', 'HEAD');        // HEAD == gluecron/main, as after a fresh fetch
    git('config', 'branch.main.remote', 'gluecron');
    git('config', 'branch.main.merge', 'refs/heads/main');
    fs.appendFileSync(path.join(tmp, 'base.txt'), 'one more line\n'); // the actual uncommitted work
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const k of PR_TARGET_VARS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  });
  const run = async () => { const r = makeResult(); await new PrSizeModule().run(r, { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } }); return r.checks; };
  const tooManyLines = (c) => c.some((x) => !x.passed && x.name === 'pr-size:too-many-lines');

  it('NEGATIVE: HEAD at gluecron/main with a one-line edit is measured as the working tree, not as the last commit', async () => {
    assert.equal(tooManyLines(await run()), false);
  });

  it('POSITIVE CONTROL: with gluecron/main gone, the frozen origin/main is the base and the 1200 lines do block', async () => {
    git('update-ref', '-d', 'refs/remotes/gluecron/main');
    assert.equal(tooManyLines(await run()), true);
  });
});

// PR 7014's review (2026-10-25): website/app/data/precision.json is written by
// `node scripts/real-world-precision.js --write-json` (the same run that
// ratchets the manifest; "Do not hand-edit — run the script"). The post-fold
// ratchet regenerated it, 922 changed lines, and CI run 475 went red at
// "Self-scan green" on pr-size:file-too-large. It is excluded in the repo
// config beside language-recall.json, the one place generated data is named.
// A hand-written file of the same size beside it still blocks.
describe('PrSizeModule — the generated precision page data is excluded; a hand-written file of its size is not', () => {
  const root = path.join(__dirname, '..');
  const cfg = JSON.parse(fs.readFileSync(path.join(root, '.gatetest.json'), 'utf8'));
  const excludePatterns = cfg.modules.prSize.excludePatterns;
  const PR_TARGET_VARS = ['GITHUB_BASE_REF', 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME', 'BITBUCKET_PR_DESTINATION_BRANCH', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH'];
  const savedEnv = {};
  let tmp;
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const write = (file, n) => {
    fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
    fs.writeFileSync(path.join(tmp, file), Array.from({ length: n }, (_, i) => `  "line ${i} of ${file}",`).join('\n') + '\n');
  };
  beforeEach(() => {
    for (const k of PR_TARGET_VARS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-precision-'));
    git('init', '-q', '-b', 'main');
    write('README.md', 2); git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'ratchet');
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const k of PR_TARGET_VARS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  });
  const runWith = async (files) => {
    for (const f of files) write(f, 922);
    git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'change');
    const r = makeResult();
    await new PrSizeModule().run(r, { projectRoot: tmp, getModuleConfig() { return { excludePatterns }; }, get() { return null; } });
    return r.checks.filter((c) => !c.passed && c.name.startsWith('pr-size:file-too-large')).map((c) => c.name);
  };

  it('the excluded file names its generator, and that generator exists', () => {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'website/app/data/precision.json'), 'utf8'));
    assert.equal(data.source, 'scripts/real-world-precision.js');
    assert.ok(fs.existsSync(path.join(root, data.source)));
  });

  it('NEGATIVE: 922 generated lines in website/app/data/precision.json do not trip the per-file ceiling', async () => {
    assert.deepEqual(await runWith(['website/app/data/precision.json']), []);
  });

  it('POSITIVE CONTROL: 922 hand-written lines of the same shape beside it still block', async () => {
    assert.deepEqual(
      await runWith(['website/app/data/precision.json', 'website/app/data/precision-notes.json', 'website/app/lib/precision.js']),
      ['pr-size:file-too-large:website/app/data/precision-notes.json', 'pr-size:file-too-large:website/app/lib/precision.js'],
    );
  });

  it('the exclusion is exactly that one file: the manifest it mirrors, and look-alike paths, still count', () => {
    const patterns = excludePatterns.map((p) => new RegExp(p));
    const mod = new PrSizeModule();
    assert.ok(mod._isExcluded('website/app/data/precision.json', patterns));
    for (const p of ['reliability-corpus/real-world.json', 'website/app/data/precision.json.bak', 'other/website/app/data/precision.json', 'website/app/data/precision-v2.json', 'scripts/real-world-precision.js']) {
      assert.ok(!mod._isExcluded(p, patterns), p);
    }
  });
});
