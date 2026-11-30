'use strict';
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REDACTION_CERT_PREDICATE_TYPE, pseudonym, redactFile, redactDirectory, signRedactionCertificate, verifyRedactionCertificate } = require('../src/core/audit-evidence-redactor');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-redact.js');
const tmpDirs = [];
const makeTempDir = (prefix = 'gt-redact-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
const genEd25519Pair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('audit-evidence-redactor: control pair (SARIF 2.1.0 with sensitive spans vs clean public docs)', () => {
  it('sanitizes SARIF 2.1.0 with deterministic HMAC pseudonyms while preserving valid JSON and versions', () => {
    const dir = makeTempDir();
    const inFile = path.join(dir, 'scan.sarif');
    const outFile = path.join(dir, 'sanitized.sarif');
    const bearerTok = 'tok_' + 'x'.repeat(24);
    const urlPass = 'pw_' + '9'.repeat(12);
    const queryKey = 'k_' + 'a'.repeat(16);
    const apiKeyVal = 'val_' + 'z'.repeat(18);
    const syntheticPem = `${['-----BEGIN ', 'PRIVATE ', 'KEY-----'].join('')}\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKY\n${['-----END ', 'PRIVATE ', 'KEY-----'].join('')}`;
    const sarif = {
      version: '2.1.0',
      runs: [{
        tool: { driver: { name: 'GateTest', semanticVersion: '1.6.0' } },
        properties: { ownerEmail: 'alice@corp.example', apiKey: apiKeyVal, keyMaterial: syntheticPem },
        results: [{
          ruleId: 'sec/demo',
          message: { text: `Owner alice@corp.example hit 10.24.8.15 (192.168.10.5, 172.16.4.2) with Bearer ${bearerTok} at https://svc:${urlPass}@repo.corp.example/api?api_key=${queryKey}` },
          locations: [{ physicalLocation: { artifactLocation: { uri: '/Users/alice/repo/app.js' }, winPath: 'C:\\Users\\bob\\proj\\main.js' } }],
        }],
      }],
    };
    fs.writeFileSync(inFile, JSON.stringify(sarif, null, 2), 'utf8');
    const report = redactFile(inFile, outFile, { salt: 'bundle-salt-2026', strictJson: true });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.exitCode, 0);
    assert.deepEqual(report.counts, { EMAIL: 2, BEARER_TOKEN: 1, URL_CREDENTIAL: 2, PRIVATE_IP: 3, HOST_PATH: 2, PEM_BLOCK: 1, JSON_SECRET: 1 });
    const outRaw = fs.readFileSync(outFile, 'utf8');
    const parsed = JSON.parse(outRaw);
    assert.equal(parsed.version, '2.1.0');
    assert.equal(parsed.runs[0].tool.driver.semanticVersion, '1.6.0');
    assert.equal(parsed.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, '<HOME>/repo/app.js');
    assert.equal(parsed.runs[0].results[0].locations[0].physicalLocation.winPath, '<HOME>/proj\\main.js');
    const expectedEmail = pseudonym('EMAIL', 'alice@corp.example', 'bundle-salt-2026');
    assert.equal(parsed.runs[0].properties.ownerEmail, expectedEmail);
    assert.ok(parsed.runs[0].results[0].message.text.includes(expectedEmail));
    for (const raw of ['alice@corp.example', bearerTok, urlPass, queryKey, apiKeyVal, '10.24.8.15', '192.168.10.5', '172.16.4.2', '/Users/alice/', 'MIIEvAIBADAN']) {
      assert.equal(outRaw.includes(raw), false, `leaked ${raw}`);
    }
  });

  it('passes clean public Markdown and JSON with zero redactions and byte-identical output', () => {
    const dir = makeTempDir();
    const inDir = path.join(dir, 'clean-in');
    const outDir = path.join(dir, 'clean-out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.writeFileSync(path.join(inDir, 'README.md'), '# Public Audit Summary\n\nVersion 2.1.0 supports Bearer authentication against 203.0.113.10.\n', 'utf8');
    fs.writeFileSync(path.join(inDir, 'summary.json'), '{"version":"2.1.0","status":"PASSED","publicHost":"203.0.113.10"}', 'utf8');
    const report = redactDirectory(inDir, outDir, { salt: 'clean-salt' });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.exitCode, 0);
    assert.equal(report.redactionCount, 0);
    assert.equal(report.inputDigestSha256, report.outputDigestSha256);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(inDir, 'README.md')), fs.readFileSync(path.join(outDir, 'README.md'))), 0);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(inDir, 'summary.json')), fs.readFileSync(path.join(outDir, 'summary.json'))), 0);
  });
});

describe('audit-evidence-redactor: four-state honesty & Ed25519 DSSE certificates', () => {
  it('returns NOT CHECKED (exit 2) for empty dir, missing file, symlink input, and BLOCKED (exit 1) for strict invalid JSON', () => {
    const dir = makeTempDir();
    const emptyDir = path.join(dir, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    assert.equal(redactDirectory(emptyDir, path.join(dir, 'out-empty')).verdict, 'NOT CHECKED');
    assert.equal(redactDirectory(emptyDir, path.join(dir, 'out-empty')).exitCode, 2);
    assert.equal(redactFile(path.join(dir, 'nope.json'), path.join(dir, 'out.json')).exitCode, 2);
    const realTarget = path.join(dir, 'real.txt');
    fs.writeFileSync(realTarget, 'hello\n', 'utf8');
    const symFile = path.join(dir, 'link.txt');
    fs.symlinkSync(realTarget, symFile);
    const symRes = redactFile(symFile, path.join(dir, 'out-link.txt'));
    assert.equal(symRes.verdict, 'NOT CHECKED');
    assert.equal(symRes.exitCode, 2);
    assert.equal(symRes.notChecked[0].reason, 'symlink-refused');
    const badJson = path.join(dir, 'broken.json');
    fs.writeFileSync(badJson, '{ broken json', 'utf8');
    assert.equal(redactFile(badJson, path.join(dir, 'out-broken.json'), { strictJson: true }).verdict, 'BLOCKED');
  });

  it('signs and verifies Ed25519 DSSE Redaction Certificates and rejects tampering or wrong keys', () => {
    const dir = makeTempDir();
    const inFile = path.join(dir, 'note.md');
    fs.writeFileSync(inFile, 'Contact security@corp.example for details.\n', 'utf8');
    const report = redactFile(inFile, path.join(dir, 'note-clean.md'), { salt: 'cert-salt' });
    const pairA = genEd25519Pair();
    const pairB = genEd25519Pair();
    const cert = signRedactionCertificate(report, pairA.privateKey);
    const ok = verifyRedactionCertificate(cert, pairA.publicKey);
    assert.equal(ok.verified, true);
    assert.equal(ok.verdict, 'PASSED');
    assert.equal(ok.predicateType, REDACTION_CERT_PREDICATE_TYPE);
    assert.equal(ok.outputDigestSha256, report.outputDigestSha256);
    assert.equal(verifyRedactionCertificate(cert, pairB.publicKey).verdict, 'BLOCKED');
    assert.equal(verifyRedactionCertificate({ ...cert, payload: Buffer.from('{"tampered":true}', 'utf8').toString('base64') }, pairA.publicKey).verdict, 'BLOCKED');
    assert.equal(verifyRedactionCertificate(signRedactionCertificate({ ...report, files: [] }, pairA.privateKey), pairA.publicKey).verdict, 'BLOCKED');
  });
});

describe('gatetest-redact CLI end-to-end', () => {
  it('redacts bundle, writes signed DSSE cert, verifies cert, and enforces exit codes 0 / 1 / 2', () => {
    const dir = makeTempDir('gt-redact-cli-');
    const { publicKey, privateKey } = genEd25519Pair();
    const [privPath, pubPath, certPath, inDir, outDir, emptyDir] = ['priv.pem', 'pub.pem', 'redaction.dsse.json', 'bundle', 'safe-bundle', 'empty'].map((f) => path.join(dir, f));
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });
    fs.writeFileSync(privPath, privateKey, 'utf8');
    fs.writeFileSync(pubPath, publicKey, 'utf8');
    fs.writeFileSync(path.join(inDir, 'a.md'), 'Reporter: alice@corp.example at /home/alice/work/file.js\n', 'utf8');
    fs.writeFileSync(path.join(inDir, 'b.json'), JSON.stringify({ reporter: 'alice@corp.example', ip: '10.0.1.9' }), 'utf8');
    assert.match(execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' }), /--cert-out/);
    const run = spawnSync(process.execPath, [CLI_PATH, '--in', inDir, '--out', outDir, '--salt', 'cli-salt', '--cert-out', certPath, '--sign-key', privPath, '--json'], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.files.length, 2);
    const pseudo = pseudonym('EMAIL', 'alice@corp.example', 'cli-salt');
    assert.ok(fs.readFileSync(path.join(outDir, 'a.md'), 'utf8').includes(pseudo));
    assert.ok(fs.readFileSync(path.join(outDir, 'b.json'), 'utf8').includes(pseudo));
    const verifyOk = spawnSync(process.execPath, [CLI_PATH, '--verify', certPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' });
    assert.equal(verifyOk.status, 0, verifyOk.stderr);
    assert.equal(JSON.parse(verifyOk.stdout).verified, true);
    const badCertPath = path.join(dir, 'tampered.dsse.json');
    const certObj = JSON.parse(fs.readFileSync(certPath, 'utf8'));
    certObj.payload = Buffer.from('{"tampered":true}', 'utf8').toString('base64');
    fs.writeFileSync(badCertPath, JSON.stringify(certObj), 'utf8');
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--verify', badCertPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--in', emptyDir, '--out', path.join(dir, 'out-empty'), '--json'], { encoding: 'utf8' }).status, 2);
  });
});
