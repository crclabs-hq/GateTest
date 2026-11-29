'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');
const { CSP_POLICY, buildBoardReportBundle, writeBoardReportBundle, signBoardBundleEnvelope, verifyBoardBundleEnvelope } = require('../src/core/sovereign-board-bundle');

const CLI_BIN = path.join(__dirname, '..', 'bin', 'gatetest-board-bundle.js');
const tmpDirs = [];
const mkTmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

function makeSignedEnv(subjectName, predicate, privateKeyPem) {
  const priv = crypto.createPrivateKey(privateKeyPem);
  const stmt = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: subjectName, digest: { sha256: crypto.createHash('sha256').update(canonicalJson(predicate)).digest('hex') } }], predicateType: 'https://gatetest.io/attestation/merge-verdict/v1', predicate };
  const buf = Buffer.from(canonicalJson(stmt), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: buf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(priv)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, buf), priv).toString('base64') }] };
}

afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('sovereign-board-bundle', () => {
  it('aggregates clean verified DSSE + JSON reports to PASSED Grade A with zero-egress CSP HTML and strict escaping', () => {
    const keys = genKeypair();
    const inDir = mkTmp('gt-board-in-'); const outDir = mkTmp('gt-board-out-');
    const xss = '<script>alert(1)</script>';
    fs.writeFileSync(path.join(inDir, '01-attest.dsse.json'), JSON.stringify(makeSignedEnv(`svc-${xss}`, { verdict: 'PASSED', findings: [] }, keys.privateKey)));
    fs.writeFileSync(path.join(inDir, '02-audit.json'), JSON.stringify({ verdict: 'PASSED', subject: 'core-api', findings: [] }));
    const bundle = buildBoardReportBundle(inDir, { org: `Acme & ${xss}`, verifyPublicKeyPem: keys.publicKey });
    assert.equal(bundle.summary.verdict, 'PASSED');
    assert.equal(bundle.summary.grade, 'A');
    assert.equal(bundle.summary.postureScore, 100);
    assert.equal(bundle.summary.counts.verifiedEnvelopes, 1);
    const written = writeBoardReportBundle(bundle, outDir, { signKeyPem: keys.privateKey });
    for (const p of [written.summaryPath, written.markdownPath, written.htmlPath, written.envelopePath]) assert.ok(fs.existsSync(p));
    const html = fs.readFileSync(written.htmlPath, 'utf8');
    assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${CSP_POLICY}">`));
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.doesNotMatch(html, /<script/i);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('catches blocking finding XSS payloads and tampered DSSE envelopes as BLOCKED', () => {
    const keys = genKeypair();
    const inDir = mkTmp('gt-board-bad-');
    const xss = '<script>alert(1)</script>';
    const env = makeSignedEnv('payments', { verdict: 'PASSED', findings: [] }, keys.privateKey);
    env.payload = Buffer.from(JSON.stringify({ _type: IN_TOTO_STATEMENT_TYPE, predicate: { verdict: 'PASSED', tampered: true } }), 'utf8').toString('base64');
    fs.writeFileSync(path.join(inDir, 'tampered.dsse.json'), JSON.stringify(env));
    fs.writeFileSync(path.join(inDir, 'blocking.json'), JSON.stringify({ verdict: 'BLOCKED', findings: [{ ruleId: 'sec:xss-sink', severity: 'BLOCKED', title: `Sink ${xss}`, message: `Found ${xss}`, path: `src/${xss}.js`, line: 12 }] }));
    const bundle = buildBoardReportBundle(inDir, { org: 'FinCorp', verifyPublicKeyPem: keys.publicKey });
    assert.equal(bundle.summary.verdict, 'BLOCKED');
    assert.equal(bundle.summary.grade, 'F');
    assert.ok(bundle.summary.postureScore < 60);
    assert.ok(bundle.summary.findings.some((f) => f.ruleId === 'board-envelope-signature-invalid'));
    assert.doesNotMatch(bundle.html, /<script/i);
    assert.ok(bundle.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  it('enforces 4-state honesty (NOT CHECKED, Grade N/A) on empty input directory and refuses symlinks', () => {
    const emptyDir = mkTmp('gt-board-empty-');
    const res = buildBoardReportBundle(emptyDir, { org: 'EmptyOrg' });
    assert.equal(res.summary.verdict, 'NOT CHECKED');
    assert.equal(res.summary.grade, 'N/A');
    assert.equal(res.summary.postureScore, null);
    const outside = path.join(mkTmp('gt-board-ext-'), 'secret.json');
    fs.writeFileSync(outside, JSON.stringify({ verdict: 'PASSED', findings: [] }));
    fs.symlinkSync(outside, path.join(emptyDir, 'link.json'));
    const symRes = buildBoardReportBundle(emptyDir);
    assert.equal(symRes.summary.verdict, 'NOT CHECKED');
    assert.ok(symRes.summary.notChecked.some((n) => n.code === 'symlink-refused'));
  });

  it('signs, verifies, and rejects tampered master Ed25519 DSSE envelopes', () => {
    const keys = genKeypair(); const other = genKeypair();
    const inDir = mkTmp('gt-board-sign-');
    fs.writeFileSync(path.join(inDir, 'ok.json'), JSON.stringify({ verdict: 'PASSED', findings: [] }));
    const env = signBoardBundleEnvelope(buildBoardReportBundle(inDir, { org: 'VaultCo' }), keys.privateKey);
    const verified = verifyBoardBundleEnvelope(env, keys.publicKey);
    assert.equal(verified.ok, true);
    assert.equal(verified.grade, 'A');
    assert.equal(verifyBoardBundleEnvelope(env, other.publicKey).ok, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('VaultCo', 'EvilCo'), 'utf8').toString('base64') };
    assert.equal(verifyBoardBundleEnvelope(tampered, keys.publicKey).ok, false);
  });

  it('runs CLI end-to-end with exit codes 0 (clean/verify), 1 (blocked), 2 (empty/NOT CHECKED)', () => {
    const keys = genKeypair();
    const work = mkTmp('gt-board-cli-');
    const inDir = path.join(work, 'in'); const outDir = path.join(work, 'out'); const emptyDir = path.join(work, 'empty');
    fs.mkdirSync(inDir); fs.mkdirSync(emptyDir);
    const pubPath = path.join(work, 'pub.pem'); const privPath = path.join(work, 'priv.pem');
    fs.writeFileSync(pubPath, keys.publicKey); fs.writeFileSync(privPath, keys.privateKey);
    fs.writeFileSync(path.join(inDir, 'clean.dsse.json'), JSON.stringify(makeSignedEnv('api', { verdict: 'PASSED', findings: [] }, keys.privateKey)));
    const genOut = JSON.parse(execFileSync(process.execPath, [CLI_BIN, '--in-dir', inDir, '--out-dir', outDir, '--org', 'SovereignCo', '--verify-pub', pubPath, '--sign-key', privPath, '--json'], { encoding: 'utf8' }));
    assert.equal(genOut.verdict, 'PASSED');
    assert.equal(genOut.grade, 'A');
    const verOut = JSON.parse(execFileSync(process.execPath, [CLI_BIN, '--verify-envelope', genOut.envelopePath, '--verify-pub', pubPath, '--json'], { encoding: 'utf8' }));
    assert.equal(verOut.ok, true);
    assert.throws(() => execFileSync(process.execPath, [CLI_BIN, '--in-dir', emptyDir, '--out-dir', path.join(work, 'out-empty')], { encoding: 'utf8', stdio: 'pipe' }), (e) => e.status === 2);
    fs.writeFileSync(path.join(inDir, 'fail.json'), JSON.stringify({ verdict: 'BLOCKED', findings: [{ ruleId: 'sec:sql', severity: 'BLOCKED', title: 'SQLi', message: 'Untrusted input' }] }));
    assert.throws(() => execFileSync(process.execPath, [CLI_BIN, '--in-dir', inDir, '--out-dir', path.join(work, 'out-fail'), '--verify-pub', pubPath], { encoding: 'utf8', stdio: 'pipe' }), (e) => e.status === 1);
  });

  it('junk input is never a clean report; board-brief.md neutralises HTML in the org name and every untrusted string', () => {
    const junkDir = mkTmp('gt-board-junk-');
    fs.writeFileSync(path.join(junkDir, 'empty-results.json'), JSON.stringify({ results: [] }));
    fs.writeFileSync(path.join(junkDir, 'pkg.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
    const junk = buildBoardReportBundle(junkDir, { org: 'Acme' });
    assert.equal(junk.summary.verdict, 'NOT CHECKED'); assert.equal(junk.summary.grade, 'N/A');
    assert.equal(junk.summary.counts.passedReports, 0);
    const okDir = mkTmp('gt-board-ok-');
    fs.writeFileSync(path.join(okDir, 'ok.json'), JSON.stringify({ verdict: 'PASSED', findings: [] }));
    assert.equal(buildBoardReportBundle(okDir, { org: 'Acme' }).summary.verdict, 'PASSED');
    const xss = '<img src=x onerror=alert(1)>';
    const evilDir = mkTmp('gt-board-md-');
    fs.writeFileSync(path.join(evilDir, `${'a'}.json`), JSON.stringify({ subject: xss, verdict: 'BLOCKED', findings: [{ ruleId: `r<${xss}`, severity: 'BLOCKED', title: xss, message: `a & b ${xss}`, path: xss, line: 1 }] }));
    const md = buildBoardReportBundle(evilDir, { org: `<script>alert(1)</script>${xss}` }).markdown;
    assert.doesNotMatch(md, /<script|<img|<\/script/i);
    assert.ok(md.includes('&lt;script&gt;alert\\(1\\)&lt;/script&gt;')); assert.ok(md.includes('a &amp; b'));
  });

  it('board-brief.md renders no live link, heading or image from a hostile title; a normal title stays readable', () => {
    const dir = mkTmp('gt-board-mdinj-');
    const titles = ['[click](javascript:alert(1))', 'Totally fine\n# H ![i](http://evil/x.png)', 'Hardcoded secret in config'];
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ verdict: 'BLOCKED', findings: titles.map((title, i) => ({ ruleId: `r${i}`, severity: 'BLOCKED', title, message: 'm' })) }));
    const md = buildBoardReportBundle(dir, { org: 'Acme' }).markdown;
    assert.doesNotMatch(md, /(?<!\\)\]\(/, 'no unescaped link/image opener');
    assert.doesNotMatch(md, /^# H/m, 'no injected heading');
    assert.equal(md.split('\n').filter((l) => /^# /.test(l)).length, 1, 'only the report title is an H1');
    assert.ok(md.includes('Hardcoded secret in config'), 'normal title renders readably');
  });

  it('code-span text is not backslash-escaped, and a hostile rule id cannot break out of its span', () => {
    const dir = mkTmp('gt-board-span-');
    const evil = 'a`b](javascript:x)';
    fs.writeFileSync(path.join(dir, 'a.json'), JSON.stringify({ verdict: 'BLOCKED', findings: [{ ruleId: 'safe-rule', severity: 'BLOCKED', title: 't1', message: 'm' }, { ruleId: evil, severity: 'BLOCKED', title: 't2', message: 'm' }] }));
    const md = buildBoardReportBundle(dir, { org: 'Acme' }).markdown;
    assert.ok(md.includes('`safe-rule`'), 'plain rule id renders as a clean code span');
    assert.ok(!md.includes('safe\\-rule'), 'no literal backslash inside the span');
    const line = md.split('\n').find((l) => l.includes('t2'));
    const span = /\*\*\[[^\]]*\] `([^`]*)`\*\*/.exec(line);
    assert.ok(span, 'the span is closed exactly once, after the whole id');
    assert.ok(!/<[a-z]/i.test(md), 'no raw HTML');
    assert.doesNotMatch(line.replace(/`[^`]*`/g, ''), /\]\(/, 'no live link outside the span');
  });
});
