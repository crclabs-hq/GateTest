'use strict';
// =============================================================================
// CI TEMPLATES — src/core/ci-templates, src/core/ci-generator.js,
// templates/ci/ (the Fifty, move 9; audit 2026-10-15).
// =============================================================================
// What the audit found in the generator customers were given:
//   - every pipeline ran `npx gatetest` — the wrong npm package; the CLI is
//     @gatetest/cli, so no generated pipeline ever ran this engine;
//   - no Bitbucket and no Gluecron pipeline (`Unknown CI type`);
//   - the GitHub workflow uploaded `.gatetest/reports/gatetest-report.html`,
//     a file no reporter writes;
//   - `--ci-init` overwrote an existing pipeline file without a word.
// Each test below fails on that code. tests/heavy/ci-templates-execute.test.js
// runs every line of every template against a fixture project.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { CI_HOSTS, CI_HOST_IDS, ciHost } = require('../src/core/ci-templates');
const { INSTALL_DEPS } = require('../src/core/ci-templates/common');
const { CiGenerator } = require('../src/core/ci-generator');
const { NPX_GATETEST, CLI_PACKAGE } = require('../src/core/cli-invocation');
const { REPORT_FILE_NAMES } = require('../src/core/report-paths');
const { drift, expectedTemplateFiles } = require('../scripts/generate-ci-templates');
const { scriptLines, bitbucketSteps, loadYaml } = require('./helpers/ci-script-lines');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'gatetest.js');
const pkg = require('../package.json');

/** A line that runs the GateTest CLI, however it is spelled. */
const INVOKES_GATETEST = /\bnpx\b[^\n]*\bgatetest\b|^gatetest\b/;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ci-init-'));
}

describe('the host list', () => {
  it('covers GitHub, GitLab, CircleCI, Bitbucket and Gluecron, each at its conventional path', () => {
    assert.deepEqual(
      Object.fromEntries(CI_HOSTS.map((h) => [h.id, h.path])),
      {
        github: '.github/workflows/gatetest.yml',
        gitlab: '.gitlab-ci.yml',
        circleci: '.circleci/config.yml',
        bitbucket: 'bitbucket-pipelines.yml',
        gluecron: '.gluecron/workflows/gatetest.yml',
      },
    );
  });

  it('npx -p @gatetest/cli gatetest is this package\'s bin (what the templates run is what we publish)', () => {
    assert.equal(pkg.name, CLI_PACKAGE);
    assert.equal(pkg.bin.gatetest, 'dist/gatetest.js');
    assert.equal(NPX_GATETEST, `npx -p ${CLI_PACKAGE} gatetest`);
  });
});

for (const host of CI_HOSTS) {
  describe(`${host.label} template (${host.id})`, () => {
    const text = host.render();
    const { lines } = scriptLines(host.id, text);

    it('parses, and the host would execute shell lines from it', () => {
      assert.ok(lines.length >= 3, `expected script lines, got ${JSON.stringify(lines)}`);
    });

    it('runs the CLI only as `npx -p @gatetest/cli gatetest` — never the `gatetest` package', () => {
      const runs = lines.filter((l) => INVOKES_GATETEST.test(l.line));
      assert.ok(runs.length >= 2, 'positive control: the template runs GateTest at least twice');
      for (const { job, line } of runs) {
        assert.ok(line.startsWith(`${NPX_GATETEST} `), `${job}: "${line}" must start with "${NPX_GATETEST} "`);
      }
      assert.doesNotMatch(text, /npx gatetest\b/);
    });

    it('the install line survives YAML parsing byte for byte (quoting control)', () => {
      assert.ok(lines.some((l) => l.line === INSTALL_DEPS), 'INSTALL_DEPS is read back unchanged');
    });

    it('names only report files a reporter actually writes', () => {
      const written = new Set(Object.values(REPORT_FILE_NAMES));
      const named = [...text.matchAll(/\.gatetest\/reports\/([\w.-]+)/g)].map((m) => m[1]);
      for (const name of named) assert.ok(written.has(name), `${name} is not a file any reporter writes`);
    });
  });
}

describe('host specifics the parsed file must carry', () => {
  it('Gluecron: the runner contract our own merge gate runs on (runs-on: self, run-only steps, a job timeout)', () => {
    const own = loadYaml().load(fs.readFileSync(path.join(ROOT, '.gluecron', 'workflows', 'ci.yml'), 'utf8'));
    const ownRunsOn = Object.values(own.jobs)[0]['runs-on'];
    const { doc } = scriptLines('gluecron', ciHost('gluecron').render());
    assert.deepEqual(Object.keys(doc.on).sort(), ['pull_request', 'push']);
    for (const [name, job] of Object.entries(doc.jobs)) {
      assert.equal(job['runs-on'], ownRunsOn, `${name}: runs-on matches .gluecron/workflows/ci.yml`);
      assert.ok(Number.isInteger(job['timeout-minutes']), `${name}: timeout-minutes, or each step is capped at 10`);
      for (const step of job.steps) {
        assert.equal(step.uses, undefined, `${name}/${step.name}: uses: steps do not run on Gluecron`);
        assert.equal(typeof step.run, 'string', `${name}/${step.name}: a run: step`);
      }
    }
  });

  it('Bitbucket: every step has a script; the PR step clones full history and publishes JUnit after a failure too', () => {
    const { doc } = scriptLines('bitbucket', ciHost('bitbucket').render());
    const steps = bitbucketSteps(doc.pipelines);
    assert.ok(steps.length >= 5);
    for (const { where, step } of steps) assert.ok(Array.isArray(step.script) && step.script.length, `${where}: script`);
    const pr = steps.find((s) => s.where.startsWith('pipelines.pull-requests'));
    assert.equal(pr.step.clone.depth, 'full');
    assert.match(pr.step['after-script'][0], /test-results/);
    assert.deepEqual(Object.keys(doc.pipelines.branches), ['main', 'master']);
  });

  it('GitLab and Bitbucket fetch the PR target before a --diff scan', () => {
    for (const [id, variable] of [['gitlab', 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME'], ['bitbucket', 'BITBUCKET_PR_DESTINATION_BRANCH']]) {
      const { lines } = scriptLines(id, ciHost(id).render());
      const diffAt = lines.findIndex((l) => l.line.includes('--diff'));
      const fetchAt = lines.findIndex((l) => l.line.includes(`git fetch --no-tags origin "+refs/heads/$${variable}`));
      assert.ok(fetchAt >= 0 && fetchAt < diffAt, `${id}: fetch of $${variable} precedes the diff scan`);
    }
  });
});

describe('templates/ci/ is the generator output', () => {
  it('every checked-in copy matches byte for byte, and nothing else is there', () => {
    assert.deepEqual(drift(), [], 'run: node scripts/generate-ci-templates.js');
    assert.equal(expectedTemplateFiles().size, CI_HOSTS.length + 1);
  });

  it('control: a hand edit to a copy is reported as drift', () => {
    const root = tmpDir();
    try {
      for (const [rel, content] of expectedTemplateFiles()) {
        const abs = path.join(root, ...rel.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
      }
      assert.deepEqual(drift(root), []);
      fs.appendFileSync(path.join(root, 'templates', 'ci', 'gitlab', '.gitlab-ci.yml'), '# edited\n');
      fs.writeFileSync(path.join(root, 'templates', 'ci', 'stray.yml'), 'x: 1\n');
      assert.deepEqual(drift(root), ['stale: templates/ci/gitlab/.gitlab-ci.yml', 'not generated (delete it): templates/ci/stray.yml']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('CiGenerator', () => {
  it('writes every host to its path; a second run reports unchanged', () => {
    const root = tmpDir();
    try {
      const gen = new CiGenerator(root);
      for (const host of CI_HOSTS) {
        const first = gen.generate(host.id);
        assert.equal(first.status, 'written');
        assert.equal(first.outPath, path.join(root, ...host.path.split('/')));
        assert.equal(fs.readFileSync(first.outPath, 'utf8'), host.render());
        assert.equal(gen.generate(host.id).status, 'unchanged');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('never overwrites a different existing pipeline file', () => {
    const root = tmpDir();
    try {
      const mine = 'stages: [build]\nbuild:\n  script: [make]\n';
      fs.writeFileSync(path.join(root, '.gitlab-ci.yml'), mine);
      assert.throws(() => new CiGenerator(root).generate('gitlab'), /already exists and differs/);
      assert.equal(fs.readFileSync(path.join(root, '.gitlab-ci.yml'), 'utf8'), mine);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('an unknown host names every supported one, from the one list', () => {
    assert.throws(() => new CiGenerator(os.tmpdir()).generate('jenkins'), new RegExp(`Supported: ${CI_HOST_IDS.join(', ')}$`));
  });
});

describe('the CLI', () => {
  it('--help lists every host; --ci-init refuses to clobber with a usage exit and writes nothing', () => {
    const help = spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
    const line = help.stdout.split('\n').find((l) => l.includes('--ci-init'));
    assert.ok(line, '--ci-init is in --help');
    assert.ok(line.includes(CI_HOST_IDS.join(', ')), line);

    const root = tmpDir();
    try {
      fs.writeFileSync(path.join(root, 'bitbucket-pipelines.yml'), 'image: mine\n');
      const r = spawnSync(process.execPath, [BIN, '--ci-init', 'bitbucket', '--project', root], { encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /already exists and differs/);
      assert.equal(fs.readFileSync(path.join(root, 'bitbucket-pipelines.yml'), 'utf8'), 'image: mine\n');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
