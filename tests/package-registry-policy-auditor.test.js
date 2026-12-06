'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PREDICATE_TYPE, auditPackageRegistryPolicy, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/package-registry-policy-auditor');

const CLI = path.resolve(__dirname, '../bin/gatetest-registry-audit.js');
const writeFile = (root, rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8'); return p; };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
function withTmpDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-reg-audit-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const SECRETS = ['npm_SuperSecretLiteralToken99', 'yarnSecretIdentVal42', 'pipSecretPass77', 'NuGetClearPass88', 'MavenPlainPass66'];

describe('package-registry-policy-auditor: polyglot control pairs & secret redaction', () => {
  it('vulnerable polyglot configs trigger all 4 rules as BLOCKED and never leak secret literals', () => withTmpDir((dir) => {
    writeFile(dir, '.npmrc', `registry=http://registry.internal.corp/npm/\n//registry.internal.corp/npm/:_authToken=${SECRETS[0]}\nstrict-ssl=false\nignore-scripts=false\n`);
    writeFile(dir, '.yarnrc.yml', `npmRegistryServer: "http://yarn.internal.corp"\nnpmAuthToken: "${SECRETS[1]}"\nenableStrictSsl: false\nenableScripts: true\n`);
    writeFile(dir, 'python/pip.conf', `[global]\nindex-url = https://ci:${SECRETS[2]}@pypi.internal.corp/simple\nextra-index-url = http://extra.internal.corp/simple\ntrusted-host = extra.internal.corp\n`);
    writeFile(dir, 'dotnet/NuGet.Config', [
      '<configuration><packageSources>',
      '  <add key="nuget.org" value="https://api.nuget.org/v3/index.json" />',
      '  <add key="internal" value="http://nuget.internal.corp/v3/index.json" allowInsecureConnections="true" />',
      `</packageSources><packageSourceCredentials><internal><add key="Username" value="ci" /><add key="ClearTextPassword" value="${SECRETS[3]}" /></internal></packageSourceCredentials></configuration>`,
    ].join('\n'));
    writeFile(dir, 'java/settings.xml', [
      `<settings><servers><server><id>corp</id><username>ci</username><password>${SECRETS[4]}</password></server></servers>`,
      '<mirrors><mirror><id>corp</id><url>http://maven.internal.corp/repo</url><mirrorOf>*</mirrorOf></mirror></mirrors></settings>',
    ].join('\n'));

    const report = auditPackageRegistryPolicy(dir);
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual(report.summary, { filesAudited: 5, npmConfigs: 2, pipConfigs: 1, nugetConfigs: 1, mavenConfigs: 1, blocking: 16, advisory: 2 });
    const ruleSet = new Set(report.findings.map((f) => f.rule));
    for (const expected of ['security:registry-plaintext-token', 'tls-security:registry-cleartext-or-tls-disabled', 'dependencies:registry-dependency-confusion', 'dependencies:npm-scripts-unrestricted']) {
      assert.ok(ruleSet.has(expected), `missing rule ${expected}`);
    }
    const serialized = JSON.stringify(report) + formatMarkdown(report) + JSON.stringify(formatSarif(report));
    for (const secret of SECRETS) assert.ok(!serialized.includes(secret), `leaked secret ${secret}`);
  }));

  it('hardened polyglot configs return PASSED with 0 findings and skip excluded node_modules', () => withTmpDir((dir) => {
    writeFile(dir, '.npmrc', 'registry=https://registry.npmjs.org/\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\nstrict-ssl=true\nignore-scripts=true\n');
    writeFile(dir, '.yarnrc.yml', 'npmRegistryServer: "https://registry.yarnpkg.com"\nnpmAuthToken: "${NPM_TOKEN}"\nenableStrictSsl: true\nenableScripts: false\n');
    writeFile(dir, 'pip.conf', '[global]\nindex-url = https://pypi.internal.corp/simple\ntrusted-host = localhost\n');
    writeFile(dir, 'NuGet.Config', [
      '<configuration><!-- <add key="ClearTextPassword" value="ignoredInComment" /> -->',
      '  <packageSources><add key="nuget.org" value="https://api.nuget.org/v3/index.json" /><add key="corp" value="https://nuget.internal.corp/v3/index.json" /></packageSources>',
      '  <packageSourceMapping><packageSource key="corp"><package pattern="Corp.*" /></packageSource></packageSourceMapping></configuration>',
    ].join('\n'));
    writeFile(dir, 'settings.xml', [
      '<settings><!-- <password>commentedOut</password> -->',
      '  <servers><server><id>corp</id><password>${env.MAVEN_PASSWORD}</password></server><server><id>enc</id><password>{COQLCE6DU6GtcS5P=}</password></server></servers>',
      '  <mirrors><mirror><id>corp</id><url>https://maven.internal.corp/repo</url></mirror><mirror><id>local</id><url>http://127.0.0.1:8081/repo</url></mirror></mirrors></settings>',
    ].join('\n'));
    writeFile(dir, 'node_modules/pkg/.npmrc', '_authToken=shouldBeSkippedInNodeModules\nstrict-ssl=false\n');

    const report = auditPackageRegistryPolicy(dir);
    assert.equal(report.status, 'PASSED');
    assert.deepEqual(report.findings, []);
    assert.deepEqual(report.summary, { filesAudited: 5, npmConfigs: 2, pipConfigs: 1, nugetConfigs: 1, mavenConfigs: 1, blocking: 0, advisory: 0 });
  }));

  it('returns NOT CHECKED for empty directory and rejects symlinked registry configs', () => withTmpDir((dir) => {
    assert.equal(auditPackageRegistryPolicy(dir).status, 'NOT CHECKED');
    const target = writeFile(dir, 'outside.txt', 'strict-ssl=true\n');
    fs.symlinkSync(target, path.join(dir, '.npmrc'));
    const symReport = auditPackageRegistryPolicy(dir);
    assert.equal(symReport.status, 'NOT CHECKED');
    assert.equal(symReport.notChecked[0].code, 'SYMLINK_REJECTED');
  }));
});

describe('package-registry-policy-auditor: CLI, SARIF, Markdown & Ed25519 DSSE', () => {
  it('supports json/md/sarif, --out, --strict, Ed25519 DSSE sign/verify & tamper rejection', () => withTmpDir((dir) => {
    const outDir = path.join(dir, 'out'), { publicKey, privateKey } = genKeypair();
    const keyPath = writeFile(outDir, 'ed25519.pem', privateKey);

    assert.equal(runCli(['--target', path.join(dir, 'empty-dir')]).status, 2);
    assert.equal(runCli(['--bogus']).status, 2);

    const advDir = path.join(dir, 'adv');
    writeFile(advDir, '.npmrc', 'strict-ssl=true\nignore-scripts=false\n');
    assert.equal(runCli(['--target', advDir]).status, 0);
    assert.equal(runCli(['--target', advDir, '--strict']).status, 1);

    const safeDir = path.join(dir, 'safe');
    writeFile(safeDir, '.npmrc', 'registry=https://registry.npmjs.org/\nignore-scripts=true\n');
    const jsonOut = path.join(outDir, 'report.json'), mdOut = path.join(outDir, 'report.md'), sarifOut = path.join(outDir, 'report.sarif');

    assert.equal(runCli(['--target', safeDir, '--format', 'json', '--sign-key', keyPath, '--out', jsonOut]).status, 0);
    const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(parsed.status, 'PASSED');
    const verified = verifyDsse(parsed.dsse, publicKey);
    assert.equal(verified.ok, true);
    assert.equal(verified.reportStatus, 'PASSED');
    assert.equal(verified.statement.predicateType, PREDICATE_TYPE);

    assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
    assert.equal(verifyDsse(parsed.dsse, genKeypair().publicKey).ok, false);
    assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).ok, true);

    assert.equal(runCli(['--target', safeDir, '--format', 'md', '--out', mdOut]).status, 0);
    assert.match(fs.readFileSync(mdOut, 'utf8'), /Status.*`PASSED`/);
    assert.equal(runCli(['--target', safeDir, '--format', 'sarif', '--out', sarifOut]).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(sarifOut, 'utf8')).version, '2.1.0');

    const badFile = writeFile(dir, 'bad/.npmrc', '_authToken=literalBadToken123\n');
    assert.equal(runCli(['--target', badFile]).status, 1);
  }));
});
