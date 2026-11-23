// =============================================================================
// rules-deploy-contract.test.js — deployContract depth audit (RULES-DEPLOY 1, 2)
//
// 1. A health URL matched ANY route once the app declared `app.get('/')`
//    (string-prefix match: the stripped prefix of "/" is ""), and `/healthz`
//    matched route `/health`. Paths are matched on SEGMENTS.
// 2. CURL_OUTPUT_FLAG was a variable-length lookbehind: quadratic on one long
//    line (6.8 s at 130 KB, 21 s at 260 KB). The command is now tokenised in
//    one linear pass; a synchronous regex cannot be timed out.
//
// Control pair (Doctrine 3): the line that fires beside the look-alike that
// stays quiet.
// =============================================================================

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { assertNotSuperlinear, cpuClock } = require('./helpers/bounded-work');

const DeployContract = require('../src/modules/deploy-contract');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
}

function write(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// Absolute CPU budget beside the growth check (growth cannot see a constant-factor slowdown). Same 1000 ms limit as the
// old wall-clock bound, but on CPU time and calibrated like tests/resource-leak-proxy-1mb.test.js: sixteen linear
// regex passes over 1 MB, timed just before (best of 3), say how fast this host is right now; budget = max(1000, 40 x that).
const CPU_BUDGET_FLOOR_MS = 1000;
const CALIBRATION_K = 40;
const REF_TEXT = 'abc def(ghi) {jkl};\n'.repeat(Math.ceil((1 << 20) / 20));
let refCache = null; // one calibration per 2 s of CPU, not one per shape
function referenceMs() {
  if (refCache && cpuClock() - refCache.at < 2000) return refCache.ms;
  const once = () => { const t = cpuClock(); for (let k = 0; k < 16; k += 1) { const re = /[a-z]+\(/g; while (re.exec(REF_TEXT)) { /* linear scan */ } } return cpuClock() - t; };
  const ms = Math.max(1, Math.min(once(), once(), once()));
  refCache = { ms, at: cpuClock() };
  return ms;
}
// Best of 3 CPU runs of the 1 MB work against the calibrated budget; returns { ms, budget }.
// `reps` is 3 for a judged run (a descheduled run only adds time, so the minimum is the cost); a control that must be OVER budget needs one,
// because extra CPU can only push a run further over (it ran three times and burnt 4.5 budgets of CPU for nothing).
async function assertCpuBudget(label, thunk, fixedBudget, reps = 3) {
  const ref = referenceMs();
  let ms = Infinity;
  for (let i = 0; i < reps; i += 1) { const t = cpuClock(); await thunk(); ms = Math.min(ms, cpuClock() - t); }
  const budget = fixedBudget === undefined ? Math.max(CPU_BUDGET_FLOOR_MS, CALIBRATION_K * ref) : fixedBudget;
  assert.ok(ms < budget, `${label}: ${Math.round(ms)} ms of CPU at 1 MB, budget ${Math.round(budget)} ms (reference ${ref.toFixed(1)} ms)`);
  return { ms, budget };
}
// Control stub: linear, but 1.5 x the 1 MB budget of extra CPU per MB, so it is over budget at 1 MB and in proportion below.
// `budget` is passed in, so the burn and the judge share one number (a re-calibration between them under load made the stub fit).
const slowLinear = (bytes, thunk, scale = 1.5, budget = Math.max(CPU_BUDGET_FLOOR_MS, CALIBRATION_K * referenceMs())) => async () => { await thunk(); const end = cpuClock() + scale * budget * (bytes / (1 << 20)); while (cpuClock() < end); };

async function scan(server, script, name = 'scripts/deploy-health.sh') {
  const tmp = makeTempDir('gt-rules-deploy-contract-');
  write(tmp, 'src/server.js', server);
  write(tmp, name, script);
  const r = makeResult();
  await new DeployContract().run(r, { projectRoot: tmp });
  return r.checks.filter(c => !c.passed).map(c => c.name);
}

describe('deployContract: route match is per path segment', () => {
  const ROOT_AND_HEALTH = "app.get('/', h);\napp.get('/health', h);\n";

  test('fires: /nope-health is not served by app.get("/")', async () => {
    const errors = await scan(ROOT_AND_HEALTH, 'curl -fsS http://localhost:3000/nope-health\n');
    assert.deepStrictEqual(errors, ['deploy-contract:/nope-health']);
  });

  test('fires: /healthz is not route /health', async () => {
    const errors = await scan("app.get('/health', h);\n", 'curl -fsS http://localhost:3000/healthz\n');
    assert.deepStrictEqual(errors, ['deploy-contract:/healthz']);
  });

  test('quiet: exact route, trailing slash, and a parameterised route segment', async () => {
    assert.deepStrictEqual(await scan(ROOT_AND_HEALTH, 'curl -fsS http://localhost:3000/health\n'), []);
    assert.deepStrictEqual(await scan(ROOT_AND_HEALTH, 'curl -fsS http://localhost:3000/health/\n'), []);
    assert.deepStrictEqual(
      await scan("app.get('/status/:id', h);\n", 'curl -fsS http://localhost:3000/status/42\n'), []);
  });

  test('quiet: a wildcard route serves its descendants; a longer URL than a plain route is not served', async () => {
    assert.deepStrictEqual(
      await scan("app.get('/api/*', h);\n", 'curl -fsS http://localhost:3000/api/health\n'), []);
    assert.deepStrictEqual(
      await scan("app.get('/health', h);\n", 'curl -fsS http://localhost:3000/health/deep\n'),
      ['deploy-contract:/health/deep']);
  });
});

describe('tokeniser: a here-string (<<<) is not a here-document', () => {
  test('deployContract still sees the URL after `read x <<< "$y"` (a here-doc reading would swallow the rest of the file)', async () => {
    const errors = await scan("app.get('/ready', h);\n", 'read x <<< "$y"\ncurl -f http://localhost:3000/gone-health\n');
    assert.deepStrictEqual(errors, ['deploy-contract:/gone-health']);
  });
  test('control: a real here-document still hides its body, and the line after it is seen', async () => {
    const errors = await scan("app.get('/ready', h);\n", 'cat <<EOF\ncurl -f http://localhost:3000/in-the-doc-health\nEOF\ncurl -f http://localhost:3000/gone-health\n');
    assert.deepStrictEqual(errors, ['deploy-contract:/gone-health']);
  });
});

describe('YAML block scalars: a here-document ends at its own block', () => {
  const wf = (steps) => `jobs:\n  deploy:\n    steps:\n${steps}`;
  const yml = (steps, name = '.github/workflows/deploy.yml') => scan("app.get('/ready', h);\n", wf(steps), name);
  const CURL = (n) => `          curl -f http://localhost:3000/gone-health-${n}`;

  test('the URL after an indented-terminator here-document is found (main errors; the swallowed file passed)', async () => {
    assert.deepStrictEqual(await yml(['      - run: |', '          cat <<EOF', '          note', '          EOF', CURL('a'), ''].join('\n')), ['deploy-contract:/gone-health-a']);
  });
  test('a here-document in step 1 does not hide step 2; an unterminated one hides only the rest of its own block', async () => {
    const steps = ['      - run: |', '          cat <<EOF', '          never closed', CURL('hidden'), '      - run: |', CURL('b'), ''].join('\n');
    assert.deepStrictEqual(await yml(steps), ['deploy-contract:/gone-health-b']);
  });
  test('`cat <<EOF >> $GITHUB_ENV` then more lines; a `run: >` folded block; a `script:` list item', async () => {
    assert.deepStrictEqual(await yml(['      - run: |', '          cat <<EOF >> $GITHUB_ENV', '          A=1', '          EOF', CURL('env'), ''].join('\n')), ['deploy-contract:/gone-health-env']);
    assert.deepStrictEqual(await yml(['      - run: >', CURL('folded'), ''].join('\n')), ['deploy-contract:/gone-health-folded']);
    assert.deepStrictEqual(
      await scan("app.get('/ready', h);\n", 'deploy:\n  script:\n    - curl -f http://localhost:3000/gone-health-list\n    - |\n      cat <<EOF\n      x\n      EOF\n      curl -f http://localhost:3000/gone-health-block\n', '.gitlab-ci.yml'),
      ['deploy-contract:/gone-health-list', 'deploy-contract:/gone-health-block']);
  });
  test('control: a plain .sh with an INDENTED terminator keeps the body going (bash semantics); an exact one ends it', async () => {
    assert.deepStrictEqual(await scan("app.get('/ready', h);\n", 'cat <<EOF\nbody\n  EOF\ncurl -f http://localhost:3000/gone-health-sh\n'), []);
    assert.deepStrictEqual(await scan("app.get('/ready', h);\n", 'cat <<EOF\nbody\nEOF\ncurl -f http://localhost:3000/gone-health-sh\n'), ['deploy-contract:/gone-health-sh']);
  });
});

describe('tokeniser: quoting', () => {
  const targets = (text) => DeployContract.requestCalls(text).map(c => c.targets);
  test('a `;` / `|` / `&&` inside single or double quotes does not end the command', () => {
    assert.deepStrictEqual(targets("curl -H 'A: b; c' http://x/health"), [['http://x/health']]);
    assert.deepStrictEqual(targets('curl -H "A: b; c" http://x/health'), [['http://x/health']]);
    assert.deepStrictEqual(targets("curl -H 'A: b | c && d' http://x/health"), [['http://x/health']]);
  });
  test('control: an UNQUOTED `;` does end it - the URL after it belongs to the next command', () => {
    assert.deepStrictEqual(targets('curl -H A:b ; curl http://x/health'), [[], ['http://x/health']]);
    assert.deepStrictEqual(targets("echo 'a'; curl http://x/health"), [['http://x/health']]);
  });
  test('an apostrophe inside double quotes (and vice versa) does not open a quote', () => {
    assert.deepStrictEqual(targets(`curl -H "X: it's" http://x/health`), [['http://x/health']]);
    assert.deepStrictEqual(targets(`curl -H 'X: say "hi"' http://x/health`), [['http://x/health']]);
  });
});

describe('deployContract: a variable authority is skipped, not substituted', () => {
  test('quiet then fires: http://${HOST}:${PORT}/api/platform-status resolves to its path', async () => {
    const line = 'PREV="$(curl -s -m 5 "http://${HOST}:${ACTIVE_PORT}/api/platform-status")"\n';
    assert.deepStrictEqual(await scan("app.get('/api/platform-status', h);\n", line), []);
    assert.deepStrictEqual(await scan("app.get('/api/other', h);\n", line), ['deploy-contract:/api/platform-status']);
  });
});

describe('deployContract: tokenised curl parse is linear', () => {
  test('perf: a one-line adversarial `curl -s -s ...` input grows linearly (CPU time, 64 KB -> 512 KB)', async () => {
    const line = (flags) => 'curl ' + '-s '.repeat(flags) + 'http://localhost:3000/gone-health\n';
    // Just under the 1 MiB scan size ceiling, so the large file really is read.
    assert(line(330000).length > 900000 && line(330000).length < 1048576);
    // Positive control: the file is read and the URL at its end is checked.
    assert.deepStrictEqual(await scan("app.get('/health', h);\n", line(330000)), ['deploy-contract:/gone-health']);
    // maxEscalation 1: files over 1 MiB are not read, so the window must stay at the sizes given.
    const mk = (flags) => {
      const tmp = makeTempDir('gt-rules-deploy-contract-perf-');
      write(tmp, 'src/server.js', "app.get('/health', h);\n");
      write(tmp, 'scripts/deploy-health.sh', line(flags));
      return () => new DeployContract().run(makeResult(), { projectRoot: tmp });
    };
    await assertNotSuperlinear(assert, 'deployContract: curl flag run', mk, { sizes: [20625, 165000], maxEscalation: 1, maxRounds: 6 });
    await assertCpuBudget('deployContract: curl flag run', mk(330000));
  });

  test('control: a linear but slow stub passes the growth check and fails the absolute CPU budget', async () => {
    const budget = Math.max(CPU_BUDGET_FLOOR_MS, CALIBRATION_K * referenceMs()); // one calibration for burn and judge
    const mk = (flags, scale) => {
      const tmp = makeTempDir('gt-rules-deploy-contract-perf-');
      write(tmp, 'src/server.js', "app.get('/health', h);\n");
      write(tmp, 'scripts/deploy-health.sh', 'curl ' + '-s '.repeat(flags) + 'http://localhost:3000/gone-health\n');
      return slowLinear(flags * 3, () => new DeployContract().run(makeResult(), { projectRoot: tmp }), scale, budget);
    };
    await assertNotSuperlinear(assert, 'slow linear stub', (f) => mk(f, 0.05), // small scale: growth is scale-free, keep it cheap
      { sizes: [20625, 165000], maxEscalation: 1, maxRounds: 6 });
    await assert.rejects(assertCpuBudget('slow linear stub', mk(330000), budget, 1), /budget/);
  });

  test('fires and stays quiet: the output-flag value is a file, the URL after it is still checked', async () => {
    assert.deepStrictEqual(
      await scan("app.get('/health', h);\n", 'curl -fsSL -o /tmp/x.tgz http://localhost:3000/gone-health\n'),
      ['deploy-contract:/gone-health']);
    assert.deepStrictEqual(
      await scan("app.get('/health', h);\n", 'curl -fsSL -o $OUT http://localhost:3000/health\n'), []);
  });
});
