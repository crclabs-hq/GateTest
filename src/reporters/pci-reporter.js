'use strict';
/**
 * PCI reporter — writes the PCI DSS 6.4.3 / 11.6.1 payment-page script
 * evidence pack (`--pci <url>`): the inventory, its change report, and a
 * statement of what it does not cover, under the same provenance + signature
 * as every JSON report, so `gatetest verify-report` verifies it unchanged.
 */
const fs = require('fs');
const path = require('path');
const PKG_VERSION = require('../../package.json').version;
const { buildProvenance, signatureFor, packClaimDigests } = require('../core/report-provenance');
const { inventoryPage, diffInventories } = require('../core/pci-script-inventory');
const { resolveReportDir } = require('../core/report-paths');

// Every field that carries a claim; all of them go under the signature.
const PCI_CLAIM_FIELDS = Object.freeze(['framework', 'inventory', 'changeDetection', 'notChecked', 'notAssessed']);

const NOT_ASSESSED = Object.freeze([
  'Not a PCI DSS assessment: this is not a QSA assessment and not PCI compliance certification; it is supporting evidence only.',
  'Requirement 6.4.3 also requires each script to be authorised and its need justified: that is a human process and is not assessed.',
  'Content served inside payment iframes by a payment service provider is out of scope; only scripts of the inventoried page are listed.',
  'Integrity and CSP columns are read from the page markup and headers as fetched; CSP coverage is indicative, not a browser enforcement test.',
  'Only the single page given is inventoried; other pages of the checkout flow are not.',
]);

function readBaseline(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ok: true, inventory: j.inventory || j };
  } catch (err) { return { ok: false, reason: `baseline unreadable (${file}): ${err.message}` }; }
}

/** Build, sign and write the pack. Returns `{ report, jsonPath }`. */
async function writePciPack(config, url, opts = {}) {
  const absDir = resolveReportDir(config);
  fs.mkdirSync(absDir, { recursive: true });
  const latest = path.join(absDir, 'gatetest-pci-latest.json');
  // Read the baseline BEFORE this run overwrites -latest.
  const baselineFile = opts.baseline || (fs.existsSync(latest) ? latest : null);
  let baseline = null;
  let baselineReason = null;
  if (baselineFile) {
    const b = readBaseline(baselineFile);
    if (b.ok) baseline = b.inventory; else baselineReason = b.reason;
  }

  const inventory = await inventoryPage(url, { hosted: opts.hosted === true, fetchImpl: opts.fetchImpl, runtimeCapture: opts.runtimeCapture, dnsAdapter: opts.dnsAdapter });
  const changes = inventory.status === 'inventoried'
    ? diffInventories(inventory, baseline)
    : { status: 'not_checked', reason: 'inventory not produced: change detection not checked' };
  if (changes.status === 'not_checked' && baselineReason) changes.reason = `${baselineReason}; change detection not checked`;

  const timestamp = new Date().toISOString();
  const summary = { timestamp, gateStatus: inventory.status === 'inventoried' ? 'PASSED' : 'NOT_CHECKED', results: [] };
  const provenance = buildProvenance(summary, { projectRoot: config.projectRoot });
  const report = {
    gatetest: { version: PKG_VERSION, timestamp, gateStatus: summary.gateStatus, kind: 'pci-evidence' },
    framework: 'PCI DSS v4.0 requirements 6.4.3 and 11.6.1, payment-page script inventory',
    inventory,
    changeDetection: changes,
    notChecked: inventory.notChecked || [],
    notAssessed: NOT_ASSESSED,
    results: [],
    provenance,
  };
  provenance.artifacts = { packClaims: packClaimDigests(report, PCI_CLAIM_FIELDS) };
  report.signature = signatureFor(provenance);
  const body = JSON.stringify(report, null, 2);
  const jsonPath = path.join(absDir, `gatetest-pci-${timestamp.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(jsonPath, body);
  fs.writeFileSync(latest, body);
  return { report, jsonPath };
}

function printPciSummary(report, jsonPath, projectRoot) {
  const inv = report.inventory;
  const c = report.changeDetection;
  console.log(`\n  [GateTest] PCI evidence: ${path.relative(projectRoot, jsonPath)}`);
  if (inv.status !== 'inventoried') { console.log(`  INVENTORY NOT CHECKED: ${inv.reason}`); return; }
  const s = inv.summary;
  console.log(`  ${s.total} scripts (${s.external} external, ${s.inline} inline, ${s.thirdParty} third-party) · SRI on ${s.withIntegrity}/${s.external} external${report.signature.signature ? ' · signed' : ' · unsigned'}`);
  if (c.status === 'not_checked') console.log(`  ${c.reason}`);
  else if (c.status === 'unchanged') console.log(`  11.6.1: unchanged vs baseline (${c.baselineScripts} scripts)`);
  else console.log(`  11.6.1: ${c.added.length} added, ${c.removed.length} removed, ${c.changed.length} changed vs baseline`);
  for (const u of report.notChecked) console.log(`  not checked: ${u}`);
}

module.exports = { writePciPack, printPciSummary, NOT_ASSESSED };
