'use strict';
/**
 * Every CI template, executed — the Fifty move 9 (2026-10-15).
 *
 * The launch board's note on the GitLab template was "the generated file was
 * not run here", and it had never been: every pipeline `--ci-init` wrote ran
 * `npx gatetest` (the wrong npm package) and the GitHub one uploaded a report
 * file no reporter writes. A template is a program; this runs it.
 *
 * For each host in src/core/ci-templates: parse the file the way the host
 * would (tests/helpers/ci-script-lines.js), then run every shell line, in
 * order, with bash, in a fixture project that is a real clone of a real
 * origin — so the base-branch fetch lines fetch, `npm ci` installs, and the
 * scans scan. Then every report path the template publishes must exist.
 *
 * What is simulated, and why it is sound:
 *   - `npx -p @gatetest/cli gatetest` runs as `node bin/gatetest.js` — the
 *     same file: tests/ci-templates.test.js asserts package.json names
 *     @gatetest/cli with `bin.gatetest = bin/gatetest.js`, and that every
 *     line starts with that exact prefix. Fetching the PUBLISHED package
 *     would test npm's registry and the last release, not this tree.
 *   - Host conditions (`if:`, `rules:`, branch filters) are not evaluated:
 *     every line runs, so a line reachable on any event is proven.
 *   - The env carries each host's PR-target variable (GITHUB_BASE_REF,
 *     CI_MERGE_REQUEST_TARGET_BRANCH_NAME, BITBUCKET_PR_DESTINATION_BRANCH)
 *     set to `main`. GitHub's checkout (fetch-depth 0) already has
 *     origin/main; for the others the ref is deleted first so their fetch
 *     line has to work.
 *   - An identical line is run once and replayed for later hosts (its exit
 *     code, and for scans the report directory it left), because the
 *     fixture and the command are the same bytes; five hosts share four
 *     scans, and a full scan is the slowest thing in this suite.
 * Control: the security line, re-run with a planted credential, must FAIL —
 * otherwise "every line exits 0" would also be true of a gate that blocks
 * nothing.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const { CI_HOSTS } = require('../../src/core/ci-templates');
const { SCANS, REPORTS, JUNIT_DIR } = require('../../src/core/ci-templates/common');
const { NPX_GATETEST } = require('../../src/core/cli-invocation');
const { scriptLines } = require('../helpers/ci-script-lines');

const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'gatetest.js').split(path.sep).join('/');
const LINE_TIMEOUT_MS = 10 * 60 * 1000;

/** Hosts whose checkout already carries origin/<base> (actions/checkout fetch-depth: 0). */
const CHECKOUT_HAS_BASE = new Set(['github']);

/** A bash with node, npm and git on its PATH — Git Bash on Windows, not WSL's. */
function findBash() {
  const candidates = [process.env.GATETEST_BASH];
  if (process.platform === 'win32') candidates.push('C:\\Program Files\\Git\\bin\\bash.exe');
  candidates.push('bash');
  for (const c of candidates.filter(Boolean)) {
    const r = spawnSync(c, ['-c', 'command -v node && command -v npm && command -v git'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return null;
}
const BASH = findBash();
const SKIP = BASH ? false : 'no bash with node, npm and git on its PATH (set GATETEST_BASH)';

const GIT_ID = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com'];
function git(cwd, ...args) {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A tiny clean Node project, pushed to a bare origin, cloned, on a feature branch. */
function makeFixture(tmp) {
  const origin = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  const work = path.join(tmp, 'work');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(path.join(seed, 'src'), { recursive: true });
  const pkg = { name: 'ci-template-fixture', version: '1.0.0', private: true, description: 'Fixture the CI templates run against.', license: 'MIT' };
  const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages: { '': { name: pkg.name, version: pkg.version, license: 'MIT' } } };
  fs.writeFileSync(path.join(seed, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  fs.writeFileSync(path.join(seed, 'package-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  fs.writeFileSync(path.join(seed, 'src', 'index.js'), "'use strict';\n\nfunction add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n");
  fs.writeFileSync(path.join(seed, 'README.md'), '# fixture\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n.gatetest/\ntest-results/\n');
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', origin, 'HEAD:main');
  git(tmp, 'clone', '-q', origin, work);
  git(work, 'checkout', '-q', '-b', 'feature');
  fs.appendFileSync(path.join(work, 'src', 'index.js'), '\nmodule.exports.double = (n) => add(n, n);\n');
  git(work, 'commit', '-q', '-am', 'feature change');
  return work;
}

function lineEnv() {
  const env = { ...process.env, CI: 'true', GATETEST_NO_TELEMETRY: '1', npm_config_update_notifier: 'false' };
  for (const k of ['GITHUB_ACTIONS', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH', 'GATETEST_REPORT_DIR', 'GATETEST_NO_ARTIFACTS']) delete env[k];
  env.GITHUB_BASE_REF = 'main';
  env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME = 'main';
  env.BITBUCKET_PR_DESTINATION_BRANCH = 'main';
  return env;
}

/** The line as bash runs it here: the published CLI prefix → this tree's bin. */
function localCommand(line) {
  return line.startsWith(`${NPX_GATETEST} `) ? `node "${BIN}" ${line.slice(NPX_GATETEST.length + 1)}` : line;
}

function runLine(work, line) {
  const r = spawnSync(BASH, ['-c', localCommand(line)], { cwd: work, env: lineEnv(), encoding: 'utf8', timeout: LINE_TIMEOUT_MS });
  return { status: r.status, output: `${r.stdout || ''}${r.stderr || ''}${r.error ? `\n${r.error.message}` : ''}` };
}

function copyDir(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true });
}

describe('every CI template runs, line by line, against a fixture project', { skip: SKIP }, () => {
  let tmp; let work; let reportsAbs;
  const memo = new Map(); // line → { status, output, snapshot|null }
  let snapshots = 0;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ci-exec-'));
    work = makeFixture(tmp);
    reportsAbs = path.join(work, ...REPORTS.dir.split('/'));
  });
  after(() => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

  function execute(line) {
    const isScan = line.startsWith(`${NPX_GATETEST} `);
    const seen = memo.get(line);
    if (seen) {
      if (seen.snapshot) copyDir(seen.snapshot, reportsAbs);
      return { ...seen, replayed: true };
    }
    const r = runLine(work, line);
    let snapshot = null;
    if (isScan) {
      snapshot = path.join(tmp, 'snapshots', String(snapshots++));
      copyDir(reportsAbs, snapshot);
    }
    const entry = { ...r, snapshot };
    memo.set(line, entry);
    return { ...entry, replayed: false };
  }

  for (const host of CI_HOSTS) {
    it(`${host.label}: every line exits 0 and every report it publishes exists`, () => {
      const text = host.render();
      const { lines } = scriptLines(host.id, text);
      fs.rmSync(reportsAbs, { recursive: true, force: true });
      fs.rmSync(path.join(work, JUNIT_DIR), { recursive: true, force: true });
      if (!CHECKOUT_HAS_BASE.has(host.id)) {
        // What a shallow single-branch clone looks like: no origin/main.
        spawnSync('git', ['update-ref', '-d', 'refs/remotes/origin/main'], { cwd: work });
      }

      const failures = [];
      for (const { job, line } of lines) {
        const r = execute(line);
        if (r.status !== 0) failures.push(`${job}: exit ${r.status}${r.replayed ? ' (replayed)' : ''}\n  $ ${line}\n${r.output.split('\n').slice(-15).join('\n')}`);
      }
      assert.deepEqual(failures, [], failures.join('\n\n'));

      const published = new Set([...text.matchAll(/\.gatetest\/reports\/[\w.-]+/g)].map((m) => m[0]));
      if (text.includes(`${JUNIT_DIR}/`)) published.add(`${JUNIT_DIR}/${path.posix.basename(REPORTS.junit)}`);
      if (published.size === 0) {
        // CircleCI stores the whole directory; Gluecron has no artifact store
        // and lists the directory. Either way the scans asked for JUnit and
        // SARIF, so both must be there to be read.
        assert.ok(text.includes(REPORTS.dir), `${host.id}: the template points at ${REPORTS.dir}`);
        published.add(REPORTS.junit).add(REPORTS.sarif);
      }
      for (const rel of published) {
        assert.ok(fs.existsSync(path.join(work, ...rel.split('/'))), `${host.id}: ${rel} is published but was not written`);
      }
    });
  }

  it('control: the same security line fails when the project holds a live-shaped credential', () => {
    const planted = path.join(work, 'src', 'aws.js');
    // Assembled at runtime with valid provider checksum so this test file holds no credential-shaped literal.
    const { crc32, base62x6 } = require('../../src/core/live-credential-format');
    const ghBody = 'q7Wz3n5T2kXb4M8p9C1v6R0y8L4jFh';
    const key = `ghp_${ghBody}${base62x6(crc32(ghBody))}`;
    fs.writeFileSync(planted, `'use strict';\n\nmodule.exports = { accessKeyId: '${key}' };\n`);
    try {
      const r = runLine(work, SCANS.security);
      assert.notEqual(r.status, 0, `the security scan passed a planted access key:\n${r.output.split('\n').slice(-20).join('\n')}`);
      assert.equal(memo.get(SCANS.security)?.status, 0, 'and the clean run of the same line passed');
    } finally {
      fs.rmSync(planted, { force: true });
    }
  });
});
