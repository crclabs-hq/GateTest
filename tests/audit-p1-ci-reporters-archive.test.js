'use strict';

// Control-pair tests for Gate Audit P1 Batch A (P1-7, P1-8, P1-9, P1-10):
//  - P1-7: action.yml passes inputs via env (no shell interpolation) and never
//          silently auto-baselines ephemeral CI runs; templates/gatetest.yml
//          constrains inputs and passes --strict.
//  - P1-8: Merjax archive streamer enforces finite maxInflatedBytes (gzip bomb)
//          and TarStreamParser enforces maxEntries (entry-count OOM).
//  - P1-9: SARIF & GitLab SAST include core security modules (security,
//          authBypass, crossFileTaint, cveFeed, shell) and SAST scan.status
//          reports 'failure' when a scan is incomplete/crashed.
//  - P1-10: Fork-PR suppression fails closed when head.repo is null (deleted
//           fork) and prefers the signed webhook's installation token.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const yaml = require('js-yaml');

const ROOT = path.resolve(__dirname, '..');
const { TarStreamParser } = require('../website/app/lib/tar-stream-parse');
const { fetchGluecronArchiveSnapshot: fetchArchiveSnapshot } = require('../website/app/lib/repo-snapshot'); // retired-ok
const { MODULE_SECURITY_META } = require('../src/reporters/sarif-reporter');
const { buildSast, isSecurityModule } = require('../src/reporters/gitlab-reporter');
const { applySuppression } = require('../website/app/lib/suppression-command');
const { processGitHubEvent } = require('../website/app/lib/github-events');

function tarHeader(name, size) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, Math.min(name.length, 100), 'utf8');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h[156] = '0'.charCodeAt(0);
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

function buildTar(entries) {
  const parts = [];
  for (const { name, body } of entries) {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    parts.push(tarHeader(name, data.length));
    if (data.length > 0) {
      parts.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) parts.push(Buffer.alloc(pad, 0));
    }
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

describe('P1-7: action.yml and GitLab template hardening', () => {
  const action = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  const gateStep = action.match(/- name: Run GateTest gate[\s\S]+?(?=\n    - name:|\n    - id:|$)/)[0];

  it('action.yml gate step never silently passes --baseline on ephemeral CI checkouts and reads inputs via env', () => {
    assert.doesNotMatch(gateStep, /BASELINE_FLAG="--baseline"/, 'must not silently auto-baseline ephemeral CI runs');
    assert.match(gateStep, /INPUT_SUITE:\s*\$\{\{\s*inputs\.suite\s*\}\}/);
    assert.match(gateStep, /INPUT_WORKING_DIRECTORY:\s*\$\{\{\s*inputs\.working-directory\s*\}\}/);
    assert.match(gateStep, /--suite "\$INPUT_SUITE"/);
    const runBody = gateStep.slice(gateStep.indexOf('\n      run: |'));
    assert.doesNotMatch(runBody, /\$\{\{\s*inputs\./, 'gate run body must not interpolate ${{ inputs.* }} directly into bash');
  });

  it('templates/gatetest.yml constrains suite/cli_version inputs and passes --strict', () => {
    const docs = yaml.loadAll(fs.readFileSync(path.join(ROOT, 'templates', 'gatetest.yml'), 'utf8'));
    assert.deepEqual(docs[0].spec.inputs.suite.options, ['quick', 'standard', 'full', 'nuclear']);
    assert.ok(docs[0].spec.inputs.cli_version.regex, 'cli_version must have a regex constraint');
    const script = docs[1].gatetest.script.join('\n');
    assert.match(script, /--strict/);
    assert.match(script, /--suite "\$\[\[ inputs\.suite \]\]"/);
  });
});

describe('P1-8: Merjax archive decompression bomb & tar entry-count cap', () => {
  it('TarStreamParser rejects archives exceeding maxEntries (control: under limit succeeds)', () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({ name: `repo/f${i}.js`, body: 'x' }));
    const tar = buildTar(entries);

    const limited = new TarStreamParser({ maxFileBytes: 1024, maxFiles: 10, maxRetainedBytes: 10240, maxEntries: 5 });
    assert.throws(() => limited.push(tar), /exceeded the 5-entry limit/);

    const ok = new TarStreamParser({ maxFileBytes: 1024, maxFiles: 10, maxRetainedBytes: 10240, maxEntries: 10 });
    ok.push(tar);
    ok.finish();
    assert.equal(ok.paths.length, 6);
  });

  it('fetchArchiveSnapshot rejects a high-ratio gzip bomb once inflated bytes exceed maxDownloadBytes * 8', async () => {
    // 64 KiB of zeros compresses to ~150 bytes (well under maxDownloadBytes=2048),
    // but inflates to >64 KiB (well over 2048 * 8 = 16384 bytes).
    const bombTar = buildTar([{ name: 'repo/zero.bin', body: Buffer.alloc(65536, 0) }]);
    const gz = zlib.gzipSync(bombTar);
    assert.ok(gz.length < 2048, 'fixture must fit under compressed cap');

    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(gz.length) }),
      arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
    });

    await assert.rejects(
      () => fetchArchiveSnapshot('o', 'r', 'main', {
        baseUrl: 'https://merjax.test',
        fetchImpl: fakeFetch,
        maxDownloadBytes: 2048,
        spool: false,
      }),
      /more than 16384 bytes once decompressed/,
    );

    // Control: small legitimate archive under inflated cap succeeds.
    const smallGz = zlib.gzipSync(buildTar([{ name: 'repo/a.js', body: 'module.exports = 1;\n' }]));
    const okFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(smallGz.length) }),
      arrayBuffer: async () => smallGz.buffer.slice(smallGz.byteOffset, smallGz.byteOffset + smallGz.byteLength),
    });
    const snap = await fetchArchiveSnapshot('o', 'r', 'main', {
      baseUrl: 'https://merjax.test',
      fetchImpl: okFetch,
      maxDownloadBytes: 2048,
      spool: false,
    });
    assert.deepEqual(snap.paths, ['a.js']);
  });
});

describe('P1-9: SARIF & GitLab SAST include core security modules and honest scan.status', () => {
  it('registers security, authBypass, crossFileTaint, cveFeed, and shell as security-class modules (control: lint excluded)', () => {
    for (const mod of ['security', 'authBypass', 'crossFileTaint', 'cveFeed', 'shell']) {
      assert.ok(MODULE_SECURITY_META[mod], `${mod} missing from MODULE_SECURITY_META`);
      assert.equal(isSecurityModule(mod), true, `${mod} must be security-class for GitLab SAST`);
    }
    assert.equal(isSecurityModule('lint'), false);

    const sast = buildSast({
      duration: 500,
      results: [
        { module: 'security', checks: [{ passed: false, severity: 'error', name: 'security:eval', file: 'src/a.js', line: 5, message: 'eval' }] },
        { module: 'authBypass', checks: [{ passed: false, severity: 'error', name: 'auth:missing', file: 'src/b.js', line: 9, message: 'unauth' }] },
        { module: 'crossFileTaint', checks: [{ passed: false, severity: 'error', name: 'taint:sql', file: 'src/c.js', line: 12, message: 'sqli' }] },
      ],
    }, { projectRoot: ROOT });
    assert.equal(sast.vulnerabilities.length, 3);
    assert.equal(sast.scan.status, 'success');
  });

  it('reports GitLab SAST scan.status="failure" when modules crashed or scan was cut/not-checked (control: clean run is "success")', () => {
    assert.equal(buildSast({ duration: 100, results: [], notCheckedModules: [{ module: 'security', error: 'boom' }] }).scan.status, 'failure');
    assert.equal(buildSast({ duration: 100, results: [], gateStatus: 'NOT_CHECKED' }).scan.status, 'failure');
    assert.equal(buildSast({ duration: 100, results: [], budgetLimited: true }).scan.status, 'failure');
    assert.equal(buildSast({ duration: 100, results: [], nothingChecked: true }).scan.status, 'failure');
    assert.equal(buildSast({ duration: 100, results: [], gateStatus: 'PASSED' }).scan.status, 'success');
  });
});

describe('P1-10: Fork-PR suppression fails closed on deleted fork and prefers installation token', () => {
  it('refuses PR when head.repo is null (deleted fork) — control: same-repo head succeeds', async () => {
    const calls = [];
    const deletedForkFetch = async (url, opts = {}) => {
      calls.push({ url, opts });
      if (/\/pulls\/\d+$/.test(url)) {
        return { ok: true, status: 200, json: async () => ({ head: { ref: 'main', repo: null } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    const r = await applySuppression({
      owner: 'octo', repo: 'demo', prNumber: 9, rule: 'security:no-helmet',
      actor: 'craig', token: 'tok', fetchImpl: deletedForkFetch,
    });
    assert.equal(r.ok, false);
    assert.match(r.reason, /fork/i);
    assert.equal(calls.some((c) => c.opts.method === 'PUT'), false, 'must never commit to base repo when head.repo is null');
  });

  it('processGitHubEvent uses the signed webhook installation token when installation.id is present and fails closed if minting fails', async () => {
    const secret = 'whsec';
    const payload = {
      action: 'created',
      installation: { id: 98765 },
      repository: { full_name: 'octo/demo' },
      issue: { number: 7, pull_request: { url: 'x' } },
      comment: { body: '@gatetest ignore security:no-helmet', author_association: 'OWNER', user: { login: 'craig', type: 'User' } },
    };
    const rawBody = JSON.stringify(payload);
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

    // When installation token minting fails, MUST NOT fall back to box GITHUB_TOKEN.
    const seenAuth = [];
    const failRes = await processGitHubEvent({
      rawBody,
      eventType: 'issue_comment',
      delivery: 'd-fail',
      signatureHeader: sig,
      env: { GITHUB_WEBHOOK_SECRET: secret, GITHUB_TOKEN: 'ghp_box_pat_should_not_be_used' },
      sql: async () => [],
      queueStore: {},
      githubApp: { installationTokenForRepo: async () => ({ token: null, error: 'not installed' }) },
      fetchImpl: async (url, opts = {}) => { seenAuth.push(opts.headers && opts.headers.Authorization); return { ok: true, status: 200, json: async () => ({}) }; },
      baseUrl: 'https://gatetest.io',
    });
    assert.equal(failRes.body.suppressed, false);
    assert.equal(seenAuth.length, 0, 'box PAT must never be used when installation token fails');

    // Control: when installation token succeeds, that exact token is used.
    const okRes = await processGitHubEvent({
      rawBody,
      eventType: 'issue_comment',
      delivery: 'd-ok',
      signatureHeader: sig,
      env: { GITHUB_WEBHOOK_SECRET: secret, GITHUB_TOKEN: 'ghp_box_pat_should_not_be_used' },
      sql: async () => [],
      queueStore: {},
      githubApp: { installationTokenForRepo: async () => ({ token: 'ghs_inst_scoped_token' }) },
      fetchImpl: async (url, opts = {}) => {
        seenAuth.push(opts.headers && opts.headers.Authorization);
        if (/\/pulls\/\d+$/.test(url)) return { ok: true, status: 200, json: async () => ({ head: { ref: 'feat', repo: { full_name: 'octo/demo' } } }) };
        if (/\/contents\/\.gatetestignore\?ref=/.test(url)) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 201, json: async () => ({}) };
      },
      baseUrl: 'https://gatetest.io',
    });
    assert.equal(okRes.body.suppressed, true);
    assert.ok(seenAuth.length > 0 && seenAuth.every((a) => a === 'Bearer ghs_inst_scoped_token'));
  });
});
