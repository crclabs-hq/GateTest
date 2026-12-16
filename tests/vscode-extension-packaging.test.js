'use strict';
// GT-F.62: the icon is declared, is a real >=128px square PNG, and ships in the
// .vsix file list (not dropped by .vscodeignore); the version is one number.

const { describe, it } = require('node:test');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { auditRepoIdeExtension, auditIdeExtensionManifest, PNG_MAGIC } = require('../src/core/ide-extension-packaging');

const EXT = path.join(__dirname, '..', 'vscode-extension');
const read = (f) => fs.readFileSync(path.join(EXT, f), 'utf8');
const manifest = JSON.parse(read('package.json'));

/**
 * Exact @vscode/vsce collectFiles() semantics (node_modules/@vscode/vsce/out/package.js):
 * vsce splits .vscodeignore into flat `ignore` and `negate` buckets (NOT last-match-wins)
 * and keeps a file iff `!ignore.some(match) || negate.some(match)`.
 */
function shipped(rel) {
  const ignore = [];
  const negate = [];
  for (const raw of read('.vscodeignore').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const neg = line.startsWith('!');
    const pat = (neg ? line.slice(1) : line).replace(/^\//, '').replace(/\/$/, '');
    const re = new RegExp('^' + pat.split('**').map((p) => p.split('*').map((q) => q.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '(/.*)?$');
    (neg ? negate : ignore).push(re);
  }
  return !ignore.some((re) => re.test(rel)) || negate.some((re) => re.test(rel));
}

describe('GT-F.62 vscode-extension packaging', () => {
  it('control: the repo extension audit passes with the declared icon', () => {
    const res = auditRepoIdeExtension(EXT);
    // out/extension.js exists only after compile, so judge the icon and manifest, not the build.
    const bad = res.violations.filter((v) => v.code !== 'main-entrypoint-missing');
    assert.deepStrictEqual(bad, []);
    assert.strictEqual(res.checkedAssets.icon.status, 'PASSED');
  });

  it('icon is declared, PNG, at least 128x128 and square', () => {
    assert.strictEqual(manifest.icon, 'images/icon.png');
    const b = fs.readFileSync(path.join(EXT, manifest.icon));
    assert.ok(b.subarray(0, 8).equals(PNG_MAGIC));
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
    assert.ok(w >= 128 && w === h, `icon is ${w}x${h}`);
  });

  it('icon and manifest ship in the .vsix file list', () => {
    assert.ok(shipped('images/icon.png'), '.vscodeignore drops images/icon.png');
    assert.ok(shipped('package.json'));
    assert.ok(!shipped('src/extension.ts'), 'control: .vscodeignore still drops sources');
  });

  it('excludes unused compiled CLI binaries while keeping dist/index.js and runtime worker files', () => {
    for (const keepRel of [
      'node_modules/@gatetest/cli/dist/index.js',
      'node_modules/@gatetest/cli/dist/worker-scan-entry.js',
      'node_modules/@gatetest/cli/dist/suite-guard.js',
      'node_modules/@gatetest/cli/dist/shipped-rules/manifest.json',
    ]) {
      assert.ok(shipped(keepRel), `.vscodeignore must keep ${keepRel}`);
    }
    for (const dropRel of [
      'node_modules/@gatetest/cli/dist/gatetest.js',
      'node_modules/@gatetest/cli/dist/gatetest-audit.js',
      'node_modules/@gatetest/cli/dist/gatetest-lsp.js',
      'node_modules/@gatetest/cli/dist/gatetest-sovereign.js',
      'node_modules/@gatetest/cli/dist/gatetest-reliability.js',
      'node_modules/@gatetest/cli/dist/gatetest-agent-hooks.js',
      'node_modules/@gatetest/cli/dist/gatetest-mcp.mjs',
    ]) {
      assert.ok(!shipped(dropRel), `.vscodeignore must exclude unused CLI binary ${dropRel}`);
    }
  });

  it('version matches package-lock and the install-check doc records it', () => {
    const lock = JSON.parse(read('package-lock.json'));
    assert.strictEqual(lock.version, manifest.version);
    assert.strictEqual(lock.packages[''].version, manifest.version);
    const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'editor-install-check.md'), 'utf8');
    assert.ok(/Source version \(package\.json\): \S*\d+\.\d+\.\d+/.test(doc));
    assert.ok(doc.includes(manifest.version), 'doc names the current package.json version');
  });

  it('rejects an undersized or non-square icon (control pair)', () => {
    const png = (w, h) => { const b = Buffer.alloc(24); PNG_MAGIC.copy(b); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
    const run = (buf) => auditIdeExtensionManifest({ ...manifest }, { fileExists: () => true, readFileBytes: (r) => (r === manifest.icon ? buf : Buffer.from('x')) });
    assert.ok(run(png(64, 64)).violations.some((v) => v.code === 'icon-too-small'));
    assert.ok(run(png(256, 128)).violations.some((v) => v.code === 'icon-not-square'));
    assert.ok(!run(png(128, 128)).violations.some((v) => /icon-/.test(v.code)));
  });

  it('never claims PASSED without file access, and blocks an icon symlinked from outside', () => {
    const none = auditIdeExtensionManifest({ ...manifest });
    assert.strictEqual(none.status, 'NOT CHECKED');
    assert.deepStrictEqual(none.violations, []);
    const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ext-'));
    try {
      const dir = path.join(tmp, 'extension');
      fs.cpSync(EXT, dir, { recursive: true, filter: (src) => !src.includes('node_modules') });
      assert.ok(!auditRepoIdeExtension(dir).violations.some((v) => /^icon-/.test(v.code)), 'control: the copied icon is accepted');
      const outside = path.join(tmp, 'outside.png');
      fs.copyFileSync(path.join(dir, manifest.icon), outside);
      fs.rmSync(path.join(dir, manifest.icon));
      fs.symlinkSync(outside, path.join(dir, manifest.icon));
      const r = auditRepoIdeExtension(dir);
      assert.ok(r.violations.some((v) => v.code === 'icon-missing'), JSON.stringify(r.violations));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('publish-vscode.yml skips redundant vsce verify-pat and retries only transient VSID/HTTP throttling', () => {
    const wfPath = path.join(__dirname, '..', '.github', 'workflows', 'publish-vscode.yml');
    const wf = fs.readFileSync(wfPath, 'utf8');
    const match = wf.match(/- name: Publish to the Marketplace[\s\S]*?run: \|\n([\s\S]*?)(?:\n      #|\n      - name:)/);
    assert.ok(match, 'expected Publish to the Marketplace run block in publish-vscode.yml');
    const script = match[1].replace(/^ {10}/gm, '');
    const codeOnly = script.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');

    assert.ok(!/vsce\s+verify-pat/.test(codeOnly), 'must not call redundant vsce verify-pat before vsce publish');
    assert.ok(/npx vsce publish --packagePath "gatetest-\$\{VERSION\}\.vsix"/.test(codeOnly), 'must publish the prebuilt .vsix directly');

    const runScenario = (npxOutcomes) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vsce-publish-test-'));
      try {
        const binDir = path.join(tmp, 'bin');
        fs.mkdirSync(binDir);
        const scriptFile = path.join(tmp, 'publish-step.sh');
        const outFile = path.join(tmp, 'github-output.txt');
        const npxCallsFile = path.join(tmp, 'npx-calls.log');
        const sleepCallsFile = path.join(tmp, 'sleep-calls.log');
        const outcomesFile = path.join(tmp, 'outcomes.tsv');
        const counterFile = path.join(tmp, 'attempt.count');

        fs.writeFileSync(scriptFile, script, 'utf8');
        fs.writeFileSync(outFile, '', 'utf8');
        fs.writeFileSync(npxCallsFile, '', 'utf8');
        fs.writeFileSync(sleepCallsFile, '', 'utf8');
        fs.writeFileSync(
          outcomesFile,
          npxOutcomes.map((o) => `${o.code}\t${o.output}`).join('\n') + '\n',
          'utf8',
        );
        fs.writeFileSync(counterFile, '0', 'utf8');

        execFileSync('bash', ['-n', scriptFile]);

        // Stub curl: return empty Marketplace versions list so step proceeds to vsce publish
        const curlStub = path.join(binDir, 'curl');
        fs.writeFileSync(curlStub, '#!/usr/bin/env bash\nprintf \'{"results":[{"extensions":[{"versions":[]}]}]}\'\n', { mode: 0o755 });

        // Stub sleep: record delay without waiting
        const sleepStub = path.join(binDir, 'sleep');
        fs.writeFileSync(sleepStub, `#!/usr/bin/env bash\necho "$1" >> "${sleepCallsFile}"\n`, { mode: 0o755 });

        // Stub npx: pure bash, logs args and replays configured outcome line per call
        const npxStub = path.join(binDir, 'npx');
        fs.writeFileSync(npxStub, [
          '#!/usr/bin/env bash',
          `echo "$*" >> "${npxCallsFile}"`,
          `idx="$(cat "${counterFile}")"`,
          `next=$((idx + 1))`,
          `printf '%s' "${'${next}'}" > "${counterFile}"`,
          `line="$(sed -n "${'${next}'}p" "${outcomesFile}")"`,
          'code="${line%%\t*}"',
          'msg="${line#*\t}"',
          'if [ -z "${line}" ]; then code=1; msg="unexpected extra call"; fi',
          'if [ -n "${msg}" ]; then echo "${msg}" >&2; fi',
          'exit "${code}"',
          '',
        ].join('\n'), { mode: 0o755 });

        const res = spawnSync('bash', [scriptFile], {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH || ''}`,
            VSCE_PAT: 'test-token-value',
            PUBLISHER: 'GateTestHQ',
            VERSION: '1.2.1',
            GITHUB_OUTPUT: outFile,
          },
        });
        return {
          status: res.status,
          stdout: res.stdout,
          stderr: res.stderr,
          githubOutput: fs.readFileSync(outFile, 'utf8'),
          npxCalls: fs.readFileSync(npxCallsFile, 'utf8').trim().split('\n').filter(Boolean),
          sleeps: fs.readFileSync(sleepCallsFile, 'utf8').trim().split('\n').filter(Boolean),
        };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    };

    // Positive control: transient VSID Concurrency + 429 retry with 15s/30s backoff and succeed on attempt 3
    const transient = runScenario([
      { code: 1, output: "Microsoft.TeamFoundation.Framework.Server.RequestBlockedException: Request was blocked due to exceeding usage of resource 'Concurrency' in namespace 'VSID'." },
      { code: 1, output: 'ERROR Failed Request: Too Many Requests(429)' },
      { code: 0, output: 'DONE Published GateTestHQ.gatetest v1.2.1' },
    ]);
    assert.strictEqual(transient.status, 0, transient.stdout + transient.stderr);
    assert.strictEqual(transient.npxCalls.length, 3);
    assert.ok(transient.npxCalls.every((c) => c === 'vsce publish --packagePath gatetest-1.2.1.vsix'));
    assert.deepStrictEqual(transient.sleeps, ['15', '30']);
    assert.ok(transient.githubOutput.includes('result=published'));

    // Negative control: auth 401 fails immediately with zero retries and zero sleeps
    const authFail = runScenario([
      { code: 1, output: 'ERROR Failed Request: Unauthorized(401) - check VSCE_PAT' },
      { code: 0, output: 'should never be reached' },
    ]);
    assert.notStrictEqual(authFail.status, 0);
    assert.deepStrictEqual(authFail.npxCalls, ['vsce publish --packagePath gatetest-1.2.1.vsix']);
    assert.deepStrictEqual(authFail.sleeps, []);
    assert.ok(!authFail.githubOutput.includes('result=published'));

    // Negative control: 403 error whose correlation id contains 429/503 digits fails immediately
    const forbiddenFail = runScenario([
      { code: 1, output: 'ERROR Failed Request: Forbidden(403) correlation=1429503' },
      { code: 0, output: 'should never be reached' },
    ]);
    assert.notStrictEqual(forbiddenFail.status, 0);
    assert.deepStrictEqual(forbiddenFail.npxCalls, ['vsce publish --packagePath gatetest-1.2.1.vsix']);
    assert.deepStrictEqual(forbiddenFail.sleeps, []);
    assert.ok(!forbiddenFail.githubOutput.includes('result=published'));

    // Bounded retry cap: 3 consecutive 503 failures stop after 3 attempts (no sleep after final attempt)
    const exhausted = runScenario([
      { code: 1, output: 'ERROR HTTP 503 Service Unavailable' },
      { code: 1, output: 'ERROR HTTP 503 Service Unavailable' },
      { code: 1, output: 'ERROR HTTP 503 Service Unavailable' },
    ]);
    assert.notStrictEqual(exhausted.status, 0);
    assert.strictEqual(exhausted.npxCalls.length, 3);
    assert.deepStrictEqual(exhausted.sleeps, ['15', '30']);
    assert.ok(!exhausted.githubOutput.includes('result=published'));
  });
});
