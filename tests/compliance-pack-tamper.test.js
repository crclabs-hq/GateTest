'use strict';
/**
 * GT-D.14: every claim-carrying field of the --pci and --cra packs is under
 * the signature. Control: an untouched pack verifies. Each edit below must fail
 * with a message naming the field that no longer matches. A pack signed by the
 * old format still verifies, with a "legacy pack" warning saying what is uncovered.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { makeTempDir } = require('./helpers/tmp-dir');
const { writePciPack } = require('../src/reporters/pci-reporter');
const { CraReporter } = require('../src/reporters/cra-reporter');
const { verifyReport, signatureFor, canonicalJson } = require('../src/core/report-provenance');
const crypto = require('crypto');

const KEY = 't'.repeat(32);
const clone = (o) => JSON.parse(JSON.stringify(o));
const sha = (v) => crypto.createHash('sha256').update(canonicalJson(v)).digest('hex');
const noBrowser = async () => ({ ok: false, reason: 'no browser engine installed' });
let page = '<script>var a=1;</script>';
const fetchImpl = async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html' } });
const pciConfig = (dir) => ({ projectRoot: dir, get: (k) => (k === 'reporting.outputDir' ? 'out' : undefined), _silent: true });

async function pciPack() {
  const dir = makeTempDir('gt-tamper-pci-');
  process.env.GATETEST_REPORT_SIGNING_KEY = KEY;
  try {
    page = '<script>var a=1;</script>';
    await writePciPack(pciConfig(dir), 'http://pay.example.invalid/pay', { fetchImpl, runtimeCapture: noBrowser, hosted: false });
    page = '<script>var a=2;</script>';
    const second = await writePciPack(pciConfig(dir), 'http://pay.example.invalid/pay', { fetchImpl, runtimeCapture: noBrowser });
    return second.report;
  } finally { delete process.env.GATETEST_REPORT_SIGNING_KEY; }
}

function craPack() {
  const dir = makeTempDir('gt-tamper-cra-');
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'd', version: '1.0.0' }, 'node_modules/left-pad': { version: '1.3.0' } } }));
  fs.writeFileSync(path.join(dir, 'Pipfile.lock'), JSON.stringify({ default: { requests: { version: '==2.32.0' } } }));
  process.env.GATETEST_REPORT_SIGNING_KEY = KEY;
  try {
    const runner = new EventEmitter();
    const r = new CraReporter(runner, { projectRoot: dir, _silent: true, get: (k) => (k === 'reporting.outputDir' ? 'out' : undefined) });
    runner.emit('suite:end', { timestamp: '2026-10-30T00:00:00.000Z', gateStatus: 'PASSED', results: [] });
    return JSON.parse(fs.readFileSync(r.lastPaths.json, 'utf8'));
  } finally { delete process.env.GATETEST_REPORT_SIGNING_KEY; }
}

function mustFail(pack, edit, field) {
  const p = clone(pack);
  edit(p);
  const v = verifyReport(p, KEY);
  assert.equal(v.ok, false, `edit of ${field} must fail`);
  assert.match(v.reason, new RegExp(`edited after signing: ${field}\\b`));
}

test('PCI pack: untouched verifies; each claim field edited fails by name', async () => {
  const pack = await pciPack();
  assert.equal(pack.changeDetection.status, 'changes');
  assert.ok(pack.notAssessed.length > 0 && pack.notChecked.length > 0, 'fixture must carry both lists');
  const ok = verifyReport(pack, KEY);
  assert.equal(ok.ok, true, ok.reason);
  assert.doesNotMatch(ok.reason, /legacy/);
  mustFail(pack, (p) => { p.changeDetection.status = 'unchanged'; }, 'changeDetection');
  mustFail(pack, (p) => { p.notAssessed = []; }, 'notAssessed');
  mustFail(pack, (p) => { p.notChecked = []; }, 'notChecked');
  mustFail(pack, (p) => { delete p.notAssessed; }, 'notAssessed');
  mustFail(pack, (p) => { p.inventory.scripts[0].sha256 = 'f'.repeat(64); }, 'inventory');
  mustFail(pack, (p) => { p.framework = 'something else'; }, 'framework');
});

test('CRA pack: untouched verifies; each claim field edited fails by name', () => {
  const pack = craPack();
  assert.ok(pack.notChecked.length > 0, 'fixture must carry a notChecked lockfile');
  const ok = verifyReport(pack, KEY);
  assert.equal(ok.ok, true, ok.reason);
  mustFail(pack, (p) => { p.notAssessed = []; }, 'notAssessed');
  mustFail(pack, (p) => { p.notChecked = []; }, 'notChecked');
  mustFail(pack, (p) => { p.sbom.document.components.pop(); }, 'sbom');
  mustFail(pack, (p) => { p.sbom.status = 'failed'; }, 'sbom');
  mustFail(pack, (p) => { p.vulnerabilityHandlingLog.status = 'recorded'; }, 'vulnerabilityHandlingLog');
});

test('control: removing the digest map from provenance breaks the signature', async () => {
  const pack = await pciPack();
  delete pack.provenance.artifacts.packClaims;
  const v = verifyReport(pack, KEY);
  assert.equal(v.ok, false);
  assert.match(v.reason, /signature does not match/);
});

test('legacy pack (signed inventory digest only) verifies with an explicit warning', async () => {
  const pack = clone(await pciPack());
  pack.provenance.artifacts = { pciInventorySha256: sha(pack.inventory) };
  process.env.GATETEST_REPORT_SIGNING_KEY = KEY;
  try { pack.signature = signatureFor(pack.provenance); } finally { delete process.env.GATETEST_REPORT_SIGNING_KEY; }
  const v = verifyReport(pack, KEY);
  assert.equal(v.ok, true, v.reason);
  assert.match(v.reason, /legacy pack: changeDetection, notChecked and notAssessed are not covered by the signature/);
});

function mustFailWith(pack, edit, re) {
  const p = clone(pack);
  edit(p);
  const v = verifyReport(p, KEY);
  assert.equal(v.ok, false);
  assert.match(v.reason, re);
}

test('the unsigned-looking envelope is signed: gateStatus and kind forged fail (both packs)', async () => {
  for (const pack of [await pciPack(), craPack()]) {
    const other = pack.gatetest.gateStatus === 'PASSED' ? 'FAILED' : 'PASSED';
    mustFailWith(pack, (p) => { p.gatetest.gateStatus = other; }, /gate status in the report/);
    mustFailWith(pack, (p) => { p.gatetest.kind = 'something-else'; }, /edited after signing: gatetest/);
    mustFailWith(pack, (p) => { p.gatetest.version = '0.0.0'; }, /edited after signing: gatetest/);
  }
});

test('gateStatus forged on a plain signed report is rejected too (not only packs)', () => {
  const { buildProvenance, signatureFor: sf } = require('../src/core/report-provenance');
  process.env.GATETEST_REPORT_SIGNING_KEY = KEY;
  try {
    const summary = { timestamp: 't', gateStatus: 'FAILED', results: [] };
    const provenance = buildProvenance(summary, {});
    const report = { gatetest: { gateStatus: 'FAILED' }, results: [], provenance, signature: sf(provenance) };
    assert.equal(verifyReport(report, KEY).ok, true);
    report.gatetest.gateStatus = 'PASSED';
    assert.equal(verifyReport(report, KEY).ok, false);
  } finally { delete process.env.GATETEST_REPORT_SIGNING_KEY; }
});

test('emptied or partial packClaims is refused, not "verified with zero checks"', async () => {
  const pack = await pciPack();
  const resign = (p) => { process.env.GATETEST_REPORT_SIGNING_KEY = KEY; try { p.signature = signatureFor(p.provenance); } finally { delete process.env.GATETEST_REPORT_SIGNING_KEY; } };
  const empty = clone(pack); empty.provenance.artifacts.packClaims = {}; resign(empty);
  const v = verifyReport(empty, KEY);
  assert.equal(v.ok, false);
  assert.match(v.reason, /do not cover required field/);
  const partial = clone(pack); delete partial.provenance.artifacts.packClaims.notAssessed; resign(partial);
  assert.match(verifyReport(partial, KEY).reason, /notAssessed/);
});

test('an extra top-level key fails naming it; null differs from deleted', async () => {
  for (const pack of [await pciPack(), craPack()]) {
    mustFailWith(pack, (p) => { p.certified = true; }, /unsigned top-level key\(s\).*certified/);
  }
  const pack = await pciPack();
  mustFailWith(pack, (p) => { p.notChecked = null; }, /edited after signing: notChecked/);
});
