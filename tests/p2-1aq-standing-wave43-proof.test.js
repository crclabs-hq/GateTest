'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CiSecurityModule = require('../src/modules/ci-security');

const ROOT = path.resolve(__dirname, '..');
const PROMOTED = ['ci-security:no-permissions', 'ci-security:pwn-request'];
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const normSlug = (s) => {
  const m = String(s || '').trim().match(/github\.com\/([^/\s#?]+\/[^/\s#?.]+)/i);
  return (m ? m[1] : String(s || '').trim()).replace(/\.git$/i, '').toLowerCase();
};

async function scanWorkflow(yaml, name = 'ci.yml') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w43-'));
  try {
    const dir = path.join(tmp, '.github', 'workflows');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), yaml);
    const checks = [];
    await new CiSecurityModule().run({ addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); } }, { projectRoot: tmp });
    return checks.filter((c) => !c.passed).map((c) => c.name.split(':').slice(0, 2).join(':'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

describe('P2.1aq Standing Wave 43 — ci-security real-world promotion & FP fixes', () => {
  // control-pair: ci-security:no-permissions
  it('control-pair ci-security:no-permissions fires when missing and stays quiet with top-level or all-job permissions', async () => {
    const bad = await scanWorkflow('name: ci\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n');
    const okTop = await scanWorkflow('name: ci\non: push\npermissions: {}\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n');
    const okJob = await scanWorkflow('name: ci\non: push\njobs:\n  a:\n    permissions:\n      contents: read\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo a\n  b:\n    permissions: { contents: read }\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo b\n');
    const badPartial = await scanWorkflow('name: ci\non: push\njobs:\n  a:\n    permissions: { contents: read }\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo a\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo b\n');
    const okCommented = await scanWorkflow('# name: disabled\n# on: push\n');
    assert.equal(bad.includes('ci-security:no-permissions'), true);
    assert.equal(badPartial.includes('ci-security:no-permissions'), true);
    assert.equal(okTop.includes('ci-security:no-permissions'), false);
    assert.equal(okJob.includes('ci-security:no-permissions'), false);
    assert.equal(okCommented.includes('ci-security:no-permissions'), false);
  });

  // control-pair: ci-security:pwn-request
  it('control-pair ci-security:pwn-request fires on untrusted PR head checkout (incl. zero-indent steps) and honors safe guards & step boundaries', async () => {
    const bad = await scanWorkflow('name: pr\non: pull_request_target\npermissions: { contents: read }\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n    - uses: actions/checkout@v4\n      with:\n        ref: ${{ github.event.pull_request.head.sha }}\n    - run: npm test\n');
    const okSeparateStep = await scanWorkflow('name: pr\non: pull_request_target\npermissions: { contents: read }\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: main\n      - env:\n          HEAD_SHA: ${{ github.event.pull_request.head.sha }}\n        run: echo "$HEAD_SHA"\n');
    const okGuarded = await scanWorkflow('name: pr\non: [push, pull_request_target]\npermissions: { contents: read }\njobs:\n  a:\n    if: github.event_name != \'pull_request_target\' || github.event.pull_request.head.repo.full_name == github.repository\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n  b:\n    if: github.event.pull_request.merged && github.actor == \'dependabot[bot]\'\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.head_ref }}\n');
    const badOrBypass = await scanWorkflow('name: pr\non: [push, pull_request_target]\npermissions: { contents: read }\njobs:\n  t:\n    if: github.event_name == \'push\' || (github.event_name == \'pull_request_target\' && github.event.pull_request.head.repo.fork)\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n');
    assert.equal(bad.includes('ci-security:pwn-request'), true);
    assert.equal(badOrBypass.includes('ci-security:pwn-request'), true);
    assert.equal(okSeparateStep.includes('ci-security:pwn-request'), false);
    assert.equal(okGuarded.includes('ci-security:pwn-request'), false);
  });

  it('fixes per-job OIDC inheritance, secret-echo pipes/presence/comments, and artifact-poisoning YAML/heredoc FPs', async () => {
    const okOidcOtherJob = await scanWorkflow('name: ci\non: [push, pull_request_target]\npermissions: { contents: read }\njobs:\n  pr:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n  rel:\n    if: github.event_name == \'push\'\n    permissions: { id-token: write, contents: read }\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo deploy\n');
    const okSecret = await scanWorkflow('name: ci\non: push\npermissions: { contents: read }\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          # echo "$API_TOKEN"\n          echo "${{ secrets.GITHUB_TOKEN }}" | docker login ghcr.io -u u --password-stdin\n          echo "token=${TOKEN:+yes} max=$MAX_TOKENS id=$SECRET_ID"\n          echo \'LITERAL=$API_KEY\'\n          echo "ready" && curl -H "Bearer $API_TOKEN" https://example.com\n');
    const badSecret = await scanWorkflow('name: ci\non: push\npermissions: { contents: read }\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "$API_TOKEN" | base64\n');
    const okArt = await scanWorkflow('name: w\non: workflow_run\npermissions: { contents: read, actions: read }\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/download-artifact@v4\n        with: { run-id: "${{ github.event.workflow_run.id }}", path: preview }\n      - run: printf \'out<<%s\\n%s\\n%s\\n\' "$d" "ok" "$d" >> "$GITHUB_OUTPUT"\n      - uses: rossjrw/pr-preview-action@v1\n        with:\n          source-dir: ./preview\n');
    assert.equal(okOidcOtherJob.includes('ci-security:oidc-in-untrusted-context'), false);
    assert.equal(okSecret.includes('ci-security:secret-echo'), false);
    assert.equal(badSecret.includes('ci-security:secret-echo'), true);
    assert.equal(okArt.includes('ci-security:artifact-poisoning'), false);
  });

  it('rejects negated/parenthesized pwn-request guard bypasses and multi-echo/quoted-pipe secret-echo bypasses', async () => {
    const prt = (cond) => scanWorkflow(`name: pr\non: [push, pull_request_target]\npermissions: { contents: read }\njobs:\n  t:\n    if: ${cond}\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`);
    const badIfs = [
      '${{ !(github.event.pull_request.merged) }}', '${{ !github.event.pull_request.merged }}',
      "${{ !(github.event_name == 'push') }}", "${{ !(github.actor == 'dependabot[bot]') }}",
      '${{ !(github.event.pull_request.head.repo.full_name == github.repository) }}',
      "${{ (github.event_name == 'pull_request_target') && (github.event.pull_request.head.repo.fork) }}",
      "${{ (github.event_name == 'push' || github.event_name == 'pull_request_target') && (github.event.pull_request.head.repo.fork) }}",
    ];
    for (const c of badIfs) assert.equal((await prt(c)).includes('ci-security:pwn-request'), true, `expected blocked: ${c}`);
    for (const c of ["${{ (github.event_name != 'pull_request_target') || (github.event.pull_request.head.repo.full_name == github.repository) }}", '${{ !github.event.pull_request.head.repo.fork }}']) {
      assert.equal((await prt(c)).includes('ci-security:pwn-request'), false, `expected quiet: ${c}`);
    }
    const badCmds = ['echo ok && echo "$API_TOKEN"', 'echo "::add-mask::x"; echo "$SECRET"', 'echo ok || echo "$API_TOKEN"', 'echo ok | echo "$API_TOKEN"', 'echo "a|b $API_TOKEN"', "echo 'a|b ${{ secrets.TOKEN }}'"];
    for (const cmd of badCmds) {
      const hits = await scanWorkflow(`name: ci\non: push\npermissions: { contents: read }\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          ${cmd}\n`);
      assert.equal(hits.includes('ci-security:secret-echo'), true, `expected secret-echo: ${cmd}`);
    }
  });

  it('promotes ci-security:no-permissions and ci-security:pwn-request to proven in both ledgers with ADR-034 §3 guarantees', () => {
    const web = readJson('website/app/data/rule-standing.json');
    const lib = readJson('lib/rule-standing.json');
    assert.deepEqual(web, lib);
    for (const ruleId of PROMOTED) {
      const e = web.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} failed bar`);
    }
    const verdictsDoc = readJson('reliability-corpus/verdicts/p2-1aq-real-world-oss-2026-12-05.json');
    const proofDoc = readJson('docs/proofs/p2-1aq-real-world-oss-2026-12-05.json');
    const holdoutSet = new Set((readJson('reliability-corpus/holdout/list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus/real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, PROMOTED);
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    for (const r of proofDoc.repositories) assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `invalid repo ${r.slug}`);
  });
});
