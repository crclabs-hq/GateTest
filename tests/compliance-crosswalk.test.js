'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, generateAttestationKeypair, buildMergeAttestation } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');
const { FRAMEWORKS, CROSSWALK_PREDICATE_TYPE, INVALID_SIG_RULE, csvCell, mapFindingToFrameworks, aggregateCrosswalk, renderCsv, renderMarkdown, signCrosswalkAttestation, verifyCrosswalkAttestation } = require('../src/core/compliance-crosswalk');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-crosswalk.js');
const temps = [];
afterEach(() => { for (const d of temps.splice(0)) removeTempDir(d); });
const tmpDir = () => { const d = makeTempDir('gt-xwalk-'); temps.push(d); return d; };
const signRaw = (stmt, kp) => { const b = Buffer.from(canonicalJson(stmt), 'utf8'); return { payloadType: DSSE_PAYLOAD_TYPE, payload: b.toString('base64'), signatures: [{ keyid: kp.keyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, b), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64') }] }; };
const signEv = (predicate, kp) => signRaw({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'ev', digest: { sha256: 'a'.repeat(64) } }], predicateType: 'https://gatetest.io/attestation/evidence/v1', predicate }, kp);
const runCli = (args) => { try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { env: { ...process.env, ...tempDirEnv(tmpDir()) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; } catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; } };

describe('compliance-crosswalk control pairs & 10-framework honesty', () => {
  it('enforces four-state honesty, deduplication, excluded dirs, and RFC-4180 CSV/MD', () => {
    const cDir = tmpDir(); fs.writeFileSync(path.join(cDir, 'clean.json'), JSON.stringify({ verdict: 'PASSED', results: [{ module: 'secrets', status: 'passed', checks: [{ ruleId: 'security:secret-leak', passed: true, cwe: 'CWE-798' }] }] }));
    const clean = aggregateCrosswalk(cDir);
    assert.equal(clean.verdict, 'PASSED'); assert.equal(clean.exitCode, 0); assert.equal(clean.schema, CROSSWALK_PREDICATE_TYPE);
    assert.equal(Object.keys(clean.frameworks).length, 10); assert.equal(clean.frameworks.SOC2.status, 'PASSED'); assert.equal(clean.frameworks.EU_AI_ACT.status, 'NOT CHECKED'); assert.equal(clean.frameworks.EU_AI_ACT.evidenceArtifactCount, 0);
    assert.equal(clean.crosswalkDigestSha256, aggregateCrosswalk(cDir).crosswalkDigestSha256);
    const dir = tmpDir(); const sqli = { ruleId: 'security:sql-injection', severity: 'BLOCKED', cwe: 'CWE-89', file: 'src/db.js', line: 42, message: 'Unsanitized query, "quoted" input' };
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ findings: [sqli, { ruleId: 'ai-model-pickle', severity: 'ADVISORY', cwe: 'CWE-1427', file: 'models/net.pkl', line: 1, message: 'Unsafe model' }] }));
    fs.writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ findings: [sqli, { ruleId: 'auth-bypass', severity: 'BLOCKED', cwe: 'CWE-287', file: 'src/auth.js', line: 9, message: 'Missing auth' }] }));
    fs.mkdirSync(path.join(dir, 'node_modules')); fs.writeFileSync(path.join(dir, 'node_modules', 'skip.json'), JSON.stringify({ findings: [{ ruleId: 'iac-open', severity: 'BLOCKED' }] }));
    const rep = aggregateCrosswalk(dir);
    assert.equal(rep.verdict, 'BLOCKED'); assert.equal(rep.exitCode, 1); assert.equal(rep.summary.rawFindingsCount, 4); assert.equal(rep.summary.deduplicatedFindingsCount, 3);
    assert.equal(rep.frameworks.EU_AI_ACT.status, 'ADVISORY'); assert.equal(rep.frameworks.PCI_DSS_4.status, 'BLOCKED');
    assert.deepEqual(rep.highLeverageFindings.map((f) => f.ruleId), ['auth-bypass', 'security:sql-injection', 'ai-model-pickle']);
    assert.match(renderCsv(rep), /\r\n/); assert.match(renderCsv(rep), /"Unsanitized query, ""quoted"" input"/); assert.match(renderMarkdown(rep), /Sovereign 10-Framework Compliance Crosswalk: BLOCKED/);
  });

  it('verifies DSSE Ed25519 PAE, refuses PASSED on unverified DSSE, and keeps BLOCKED > NOT CHECKED', () => {
    const dir = tmpDir(); const kp = generateAttestationKeypair(); const other = generateAttestationKeypair();
    fs.writeFileSync(path.join(dir, 'good.dsse.json'), JSON.stringify(signEv({ verdict: 'PASSED', checks: [{ ruleId: 'audit-log-coverage', passed: true, cwe: 'CWE-778' }] }, kp)));
    const unv = aggregateCrosswalk(dir);
    assert.equal(unv.verdict, 'NOT CHECKED'); assert.equal(unv.exitCode, 2); assert.equal(unv.frameworks.SOC2.status, 'NOT CHECKED'); assert.equal(unv.frameworks.SOC2.evidenceArtifactCount, 0);
    assert.ok(unv.notChecked.some((n) => n.code === 'unverified-dsse' && n.path === 'good.dsse.json'));
    const clean = aggregateCrosswalk(dir, { publicKeyPem: kp.publicKeyPem });
    assert.equal(clean.verdict, 'PASSED'); assert.equal(clean.summary.verifiedEnvelopes, 1);
    fs.writeFileSync(path.join(dir, 'tampered.dsse.json'), JSON.stringify(signEv({ verdict: 'PASSED', checks: [{ ruleId: 'crypto-tls', passed: true, cwe: 'CWE-327' }] }, other)));
    fs.writeFileSync(path.join(dir, 'broken.json'), '{bad-json');
    const blocked = aggregateCrosswalk(dir, { publicKeyPem: kp.publicKeyPem });
    assert.equal(blocked.verdict, 'BLOCKED'); assert.equal(blocked.exitCode, 1); assert.equal(blocked.summary.invalidEnvelopes, 1);
    assert.ok(blocked.notChecked.some((n) => n.code === 'invalid-json') && blocked.deduplicatedFindings.some((f) => f.ruleId === INVALID_SIG_RULE && f.severity === 'BLOCKED'));
  });

  it('propagates honesty/NOT CHECKED flags, synthesizes BLOCKED on merge-attestation & bare BLOCKED, and orders verdicts', () => {
    for (const payload of [
      { verdict: 'NOT CHECKED', checks: [{ ruleId: 'security:secret-leak', passed: true, cwe: 'CWE-798' }] },
      { verdict: 'PASSED', notChecked: [{ path: 'src/x.js', code: 'parse-error', reason: 'SyntaxError' }], rulesChecked: ['secret-leak'] },
      { verdict: 'PASSED', unparsedFiles: 2, rulesChecked: ['secret-leak'] }, { verdict: 'PASSED', reportOnly: true, checks: [{ ruleId: 'security:secret-leak', passed: true }] },
      { verdict: 'PASSED', nothingChecked: true, rulesChecked: ['secret-leak'] }, { verdict: 'PASSED', budgetLimited: true, rulesChecked: ['secret-leak'] }, { verdict: 'PASSED', interrupted: true, rulesChecked: ['secret-leak'] },
    ]) {
      const d = tmpDir(); fs.writeFileSync(path.join(d, 'inc.json'), JSON.stringify(payload));
      const rep = aggregateCrosswalk(d);
      assert.equal(rep.verdict, 'NOT CHECKED'); assert.equal(rep.exitCode, 2); assert.ok(rep.notChecked.length > 0); assert.equal(rep.frameworks.SOC2.status, 'NOT CHECKED'); assert.equal(rep.frameworks.SOC2.evidenceArtifactCount, 0);
    }
    const bare = tmpDir(); fs.writeFileSync(path.join(bare, 'fail.json'), JSON.stringify({ gateStatus: 'FAILED', module: 'auth' }));
    assert.equal(aggregateCrosswalk(bare).verdict, 'BLOCKED'); assert.equal(aggregateCrosswalk(bare).exitCode, 1);
    const maDir = tmpDir(); const kp = generateAttestationKeypair();
    fs.writeFileSync(path.join(maDir, 'merge.dsse.json'), JSON.stringify(signRaw(buildMergeAttestation({ gateStatus: 'BLOCKED', passed: false, results: [{ module: 'security', checks: [{ ruleId: 'sqli', passed: false, severity: 'error' }] }] }, { repo: 'acme/app' }), kp)));
    const maRep = aggregateCrosswalk(maDir, { publicKeyPem: kp.publicKeyPem });
    assert.equal(maRep.verdict, 'BLOCKED'); assert.equal(maRep.exitCode, 1); assert.equal(maRep.frameworks.SOC2.status, 'BLOCKED'); assert.ok(maRep.deduplicatedFindings.some((f) => f.ruleId === 'dsse-verdict-blocked' && f.severity === 'BLOCKED'));
    const advNc = tmpDir(); fs.writeFileSync(path.join(advNc, 'adv.json'), JSON.stringify({ findings: [{ ruleId: 'ai-model-pickle', severity: 'ADVISORY' }] })); fs.writeFileSync(path.join(advNc, 'bad.json'), '{bad');
    assert.equal(aggregateCrosswalk(advNc).verdict, 'NOT CHECKED'); assert.equal(aggregateCrosswalk(advNc).exitCode, 2);
  });

  it('uses token-boundary matching, enforces walk/symlink bounds, neutralizes CSV formulas, and deduplicates CSV rows', () => {
    for (const benign of ['enforce-naming', 'resource-leak', 'no-deprecated-api', 'windows-eol', 'todos', 'social-share']) assert.deepEqual(mapFindingToFrameworks({ ruleId: benign }).frameworks, []);
    assert.ok(mapFindingToFrameworks({ ruleId: 'security:rce' }).frameworks.includes('PCI_DSS_4') && mapFindingToFrameworks({ ruleId: 'sqli' }).frameworks.includes('SOC2'));
    assert.ok(mapFindingToFrameworks({ ruleId: 'dep-audit' }).frameworks.includes('EU_CRA') && mapFindingToFrameworks({ ruleId: 'dos' }).frameworks.includes('DORA'));
    const empty = tmpDir(); assert.equal(aggregateCrosswalk(empty).verdict, 'NOT CHECKED'); assert.equal(aggregateCrosswalk(path.join(empty, 'missing')).exitCode, 2);
    const realDir = tmpDir(); fs.writeFileSync(path.join(realDir, 'ok.json'), JSON.stringify({ verdict: 'PASSED', rulesChecked: ['secret-leak'] }));
    const linkDir = path.join(tmpDir(), 'sym-dir'); fs.symlinkSync(realDir, linkDir); assert.equal(aggregateCrosswalk(linkDir).notChecked[0].code, 'symlink-refused');
    const withSymFile = tmpDir(); fs.symlinkSync(path.join(realDir, 'ok.json'), path.join(withSymFile, 'escape.json')); assert.equal(aggregateCrosswalk(withSymFile).exitCode, 2);
    const deep = tmpDir(); fs.mkdirSync(path.join(deep, 'a', 'b', 'c'), { recursive: true });
    fs.writeFileSync(path.join(deep, 'ok.json'), JSON.stringify({ verdict: 'PASSED', rulesChecked: ['secret-leak'] })); fs.writeFileSync(path.join(deep, 'a', 'b', 'c', 'd.json'), JSON.stringify({ verdict: 'PASSED', rulesChecked: ['crypto-tls'] }));
    assert.ok(aggregateCrosswalk(deep, { maxWalkDepth: 1 }).notChecked.some((n) => n.code === 'walk-depth-exceeded'));
    const many = tmpDir(); for (let i = 0; i < 4; i += 1) fs.writeFileSync(path.join(many, `f${i}.json`), JSON.stringify({ verdict: 'PASSED', rulesChecked: ['secret-leak'] }));
    const lim = aggregateCrosswalk(many, { maxWalkFiles: 2 });
    assert.equal(lim.verdict, 'NOT CHECKED'); assert.equal(lim.summary.artifactsIngested, 2); assert.ok(lim.notChecked.some((n) => n.code === 'walk-file-limit-exceeded'));
    for (const d of ['=SUM(A1)', '+cmd|calc', '-2+3', '@SUM(1+1)', '\t=1+1', '\r=1+1', '  =1+1']) assert.ok(csvCell(d).startsWith(`"'`));
    assert.equal(csvCell('safe-value'), 'safe-value');
    const csv = renderCsv({
      frameworks: Object.fromEntries(FRAMEWORKS.map((fw) => [fw, { status: fw === 'SOC2' ? 'BLOCKED' : 'NOT CHECKED', controls: fw === 'SOC2' ? ['CC6.1'] : [] }])),
      highLeverageFindings: [{ ruleId: 'dup-rule', severity: 'BLOCKED', frameworkCount: 2, occurrenceCount: 2, artifacts: ['a.json'], controls: { SOC2: ['CC6.1'], HIPAA: ['164.312(a)(1)'] }, message: '=HYPERLINK("http://evil")' }],
      deduplicatedFindings: [{ ruleId: 'dup-rule', severity: 'BLOCKED', frameworkCount: 1, artifacts: ['a.json'], controls: { SOC2: ['CC6.1'] }, message: 'dup' }],
    });
    assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil""\)"/); assert.equal(csv.split('\r\n').filter((l) => l.startsWith('SOC2,') && l.includes('dup-rule')).length, 1);
  });

  it('hardens verifyCrosswalkAttestation and enforces CLI exit codes 0 / 1 / 2 + mutually exclusive flags', () => {
    const dir = tmpDir(); const outDir = tmpDir(); const kp = generateAttestationKeypair();
    const [pubPath, privPath, dssePath, csvPath, mdPath, outPath] = ['pub.pem', 'priv.pem', 'master.dsse.json', 'x.csv', 'x.md', 'x.json'].map((f) => path.join(outDir, f));
    fs.writeFileSync(pubPath, kp.publicKeyPem); fs.writeFileSync(privPath, kp.privateKeyPem);
    fs.writeFileSync(path.join(dir, 'adv.json'), JSON.stringify({ findings: [{ ruleId: 'ai-prompt-injection', severity: 'ADVISORY', cwe: 'CWE-1427', file: 'agent.js', line: 3, message: 'Advisory prompt guard' }] }));
    assert.equal(runCli(['--help']).status, 0); assert.equal(runCli(['--unknown']).status, 2);
    const advRun = runCli(['--in-dir', dir, '--sign-key', privPath, '--dsse', dssePath, '--csv', csvPath, '--md', mdPath, '--out', outPath, '--json']);
    assert.equal(advRun.status, 0, advRun.stderr); assert.equal(JSON.parse(advRun.stdout).verdict, 'ADVISORY'); assert.ok(fs.existsSync(csvPath) && fs.existsSync(mdPath) && FRAMEWORKS.length === 10);
    assert.equal(JSON.parse(runCli(['--verify-envelope', dssePath, '--verify-pub', pubPath, '--json']).stdout).verified, true);
    assert.equal(runCli(['--in-dir', dir, '--verify-envelope', dssePath, '--verify-pub', pubPath]).status, 2);
    const env = JSON.parse(fs.readFileSync(dssePath, 'utf8')); const badPath = path.join(outDir, 'bad.dsse.json');
    fs.writeFileSync(badPath, JSON.stringify({ ...env, payload: Buffer.from(JSON.stringify({ ...verifyCrosswalkAttestation(env, kp.publicKeyPem).statement, predicate: { verdict: 'PASSED', frameworks: {} } })).toString('base64') }));
    assert.equal(runCli(['--verify-envelope', badPath, '--verify-pub', pubPath]).status, 1);
    const okDir = tmpDir(); fs.writeFileSync(path.join(okDir, 'ok.json'), JSON.stringify({ verdict: 'PASSED', checks: [{ ruleId: 'security:secret-leak', passed: true, cwe: 'CWE-798' }] }));
    const validRep = aggregateCrosswalk(okDir); const validStmt = verifyCrosswalkAttestation(signCrosswalkAttestation(validRep, kp.privateKeyPem), kp.publicKeyPem).statement;
    const withDigest = (p) => ({ ...p, crosswalkDigestSha256: crypto.createHash('sha256').update(canonicalJson({ schemaVersion: p.schemaVersion, verdict: p.verdict, summary: p.summary, frameworks: p.frameworks, highLeverageFindings: p.highLeverageFindings, deduplicatedFindings: p.deduplicatedFindings, artifacts: p.artifacts, notChecked: p.notChecked })).digest('hex') });
    assert.equal(verifyCrosswalkAttestation(signRaw({ ...validStmt, subject: [] }, kp), kp.publicKeyPem).verified, false);
    assert.equal(verifyCrosswalkAttestation(signRaw({ ...validStmt, subject: [{ name: 'sovereign-compliance-crosswalk', digest: { sha256: '0'.repeat(64) } }] }, kp), kp.publicKeyPem).verified, false);
    for (const bad of [undefined, null, '1', 0, -2]) assert.equal(verifyCrosswalkAttestation(signCrosswalkAttestation(withDigest({ ...validRep, frameworks: { ...validRep.frameworks, SOC2: { ...validRep.frameworks.SOC2, status: 'PASSED', evidenceArtifactCount: bad } } }), kp.privateKeyPem), kp.publicKeyPem).verified, false);
    for (const forged of [
      withDigest({ ...validRep, verdict: 'PASSED', notChecked: [{ path: 'a.json', code: 'x', reason: 'y' }] }), withDigest({ ...validRep, verdict: 'PASSED', artifacts: [] }),
      withDigest({ ...validRep, verdict: 'PASSED', frameworks: Object.fromEntries(FRAMEWORKS.map((fw) => [fw, { status: 'NOT CHECKED', blockedCount: 0, advisoryCount: 0, evidenceArtifactCount: 0, controls: [] }])) }),
      withDigest({ ...validRep, verdict: 'PASSED', frameworks: { ...validRep.frameworks, EU_AI_ACT: { status: 'ADVISORY', blockedCount: 0, advisoryCount: 1, evidenceArtifactCount: 1, controls: ['Art.9/Art.15'] } } }),
      withDigest({ ...validRep, deduplicatedFindings: null }), withDigest({ ...validRep, verdict: 'ADVISORY', notChecked: [{ path: 'a.json', code: 'x', reason: 'y' }] }),
      withDigest({ ...validRep, verdict: 'ADVISORY', frameworks: { ...validRep.frameworks, SOC2: { ...validRep.frameworks.SOC2, status: 'BLOCKED', blockedCount: 1 } } }),
      withDigest({ ...validRep, verdict: 'ADVISORY', frameworks: { ...validRep.frameworks, SOC2: { ...validRep.frameworks.SOC2, status: 'ADVISORY', blockedCount: 1, advisoryCount: 1 } } }),
    ]) assert.equal(verifyCrosswalkAttestation(signCrosswalkAttestation(forged, kp.privateKeyPem), kp.publicKeyPem).verified, false);
    const uKeyId = `\u0130${'0'.repeat(62)}`; const uSigned = signCrosswalkAttestation(validRep, kp.privateKeyPem);
    assert.equal(verifyCrosswalkAttestation({ ...uSigned, signatures: [{ ...uSigned.signatures[0], keyid: uKeyId }] }, kp.publicKeyPem).verified, false);
    const uDir = tmpDir(); const uEv = signEv({ verdict: 'PASSED', checks: [{ ruleId: 'crypto-tls', passed: true, cwe: 'CWE-327' }] }, kp);
    fs.writeFileSync(path.join(uDir, 'u.dsse.json'), JSON.stringify({ ...uEv, signatures: [{ ...uEv.signatures[0], keyid: uKeyId }] }));
    const uAgg = aggregateCrosswalk(uDir, { publicKeyPem: kp.publicKeyPem }); assert.equal(uAgg.verdict, 'BLOCKED'); assert.equal(uAgg.exitCode, 1); assert.equal(uAgg.summary.invalidEnvelopes, 1);
  });
});
