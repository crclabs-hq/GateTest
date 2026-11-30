'use strict';

/** Offline Data-Classification, GDPR/HIPAA/PCI Retention & Sovereignty Residency Auditor. */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 2000;
const MAX_DEPTH = 20;
const MAX_RETENTION_DAYS = 2555;
const MAX_ERASURE_SLA_DAYS = 30;
const POLICY_FILE_RE = /(?:data-policy|retention|classification|gdpr).*\.(?:json|ya?ml)$/i;
const PREDICATE_TYPE = 'https://gatetest.io/attestation/data-retention-policy/v1';
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const RULES = Object.freeze({
  RETENTION: 'data-integrity:pii-retention-missing-or-unbounded',
  PCI_STORAGE: 'data-integrity:pci-pan-or-cvv-stored',
  RESIDENCY: 'security:data-residency-region-violation',
  ERASURE: 'data-integrity:data-erasure-hook-missing',
});

const SENSITIVE_CLASSES = new Set(['PII', 'PHI', 'RESTRICTED', 'CONFIDENTIAL']);
const ERASURE_CLASSES = new Set(['PII', 'PHI']);
const PCI_SAD_RE = /^(?:cvv2?|cvc2?|cid|pin[_-]?block|track[_-]?[12]?|track[_-]?data|(?:full[_-]?)?magnetic[_-]?stripe)$/i;
const PCI_PAN_RE = /^(?:pan|card[_-]?num(?:ber)?|primary[_-]?account[_-]?number|credit[_-]?card(?:[_-]?number)?)$/i;
const VALID_TRANSFER_RE = /^(?:scc|bcr|adequacy|standard[_ -]?contractual[_ -]?clauses|binding[_ -]?corporate[_ -]?rules)$/i;
const REGION_ALLOW = Object.freeze({
  EU: /^(?:eu(?:-[a-z0-9-]+)?|europe-[a-z0-9-]+|(?:west|north)europe|(?:germany|france|ireland|netherlands|sweden|spain|italy|poland|belgium|finland|austria)[a-z0-9-]*)$/i,
  AU: /^(?:au(?:-[a-z0-9-]+)?|ap-southeast-[24]|australia[a-z0-9-]*|sydney|melbourne)$/i,
  NZ: /^(?:nz(?:-[a-z0-9-]+)?|ap-southeast-6|newzealand[a-z0-9-]*|auckland|wellington)$/i,
  SOVEREIGN: /^(?:sovereign[a-z0-9-]*|on-?prem[a-z0-9-]*|airgap[a-z0-9-]*|local[a-z0-9-]*|gov-[a-z0-9-]+)$/i,
});

function readRegularFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'Not a regular file' };
    if (st.size > maxBytes) return { ok: false, reason: `Exceeds size ceiling (${st.size} > ${maxBytes} bytes)` };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ELOOP' ? 'Symlink refused (O_NOFOLLOW)' : (err.message || String(err)) };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { void e; } } }
}

function writeFileNoFollow(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refused non-regular output: ${filePath}`);
    fs.writeFileSync(fd, content, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { void e; } } }
}

function yamlNodeToJs(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'scalar') return node.value;
  if (node.type === 'seq') return (node.items || []).map(yamlNodeToJs);
  if (node.type !== 'map') return null;
  const out = {};
  for (const [k, v] of Object.entries(node.map || {})) out[k] = yamlNodeToJs(v);
  return out;
}

function collectPolicyFiles(targetPath) {
  const abs = path.resolve(targetPath);
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink()) throw Object.assign(new Error('Target symlink refused (O_NOFOLLOW)'), { code: 'ELOOP' });
  if (st.isFile()) return [abs];
  if (!st.isDirectory()) throw new Error(`Unsupported target path: ${targetPath}`);
  const found = [];
  const walk = (dir, ancestors, depth) => {
    if (depth > MAX_DEPTH || found.length >= MAX_FILES) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= MAX_FILES || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name], depth + 1); }
      else if (entry.isFile() && POLICY_FILE_RE.test(entry.name)) found.push(full);
    }
  };
  walk(abs, [], 0);
  return found;
}

const toList = (v) => (Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean) : (typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : []));

function extractDatasets(doc) {
  if (Array.isArray(doc)) return doc.filter((x) => x && typeof x === 'object');
  if (!doc || typeof doc !== 'object') return [];
  const defaults = doc.defaults && typeof doc.defaults === 'object' ? doc.defaults : {};
  const list = doc.datasets || doc.tables || doc.collections || doc.schemas || doc.dataAssets;
  if (Array.isArray(list)) return list.filter((x) => x && typeof x === 'object').map((d) => ({ ...defaults, ...d }));
  if (doc.classification || doc.dataClass || doc.fields || doc.columns || doc.residency || 'retentionDays' in doc) return [{ ...defaults, ...doc }];
  return [];
}

function extractFields(ds) {
  const src = ds.fields || ds.columns || ds.attributes || ds.storedFields;
  if (Array.isArray(src)) return src.map((f) => (typeof f === 'string' ? { name: f } : (f && typeof f === 'object' ? f : null))).filter(Boolean);
  if (src && typeof src === 'object') return Object.entries(src).map(([name, m]) => (m && typeof m === 'object' ? { name, ...m } : { name, stored: m !== false }));
  return [];
}

function auditDataset(ds, relFile, idx, findings, summary) {
  const dsName = String(ds.name || ds.id || ds.dataset || `dataset-${idx + 1}`);
  const classes = new Set([
    ...toList(ds.classification), ...toList(ds.dataClass), ...toList(ds.dataClassification),
    ...toList(ds.sensitivity), ...toList(ds.tags), ...toList(ds.categories),
  ].map((s) => s.toUpperCase()));
  const fields = extractFields(ds);
  const hasPciField = fields.some((f) => PCI_SAD_RE.test(String(f.name || '')) || PCI_PAN_RE.test(String(f.name || '')));
  if (classes.has('PII')) summary.piiDatasets += 1;
  if (classes.has('PHI')) summary.phiDatasets += 1;
  if (classes.has('PCI') || classes.has('PCI-DSS') || classes.has('CHD') || hasPciField) summary.pciDatasets += 1;
  const push = (rule, severity, message, remediation) => findings.push({ rule, severity, blocking: severity === 'error', file: relFile, dataset: dsName, message, remediation });

  if ([...classes].some((c) => SENSITIVE_CLASSES.has(c))) {
    const ret = ds.retentionDays;
    const validRet = typeof ret === 'number' && Number.isFinite(ret) && ret > 0 && ret <= MAX_RETENTION_DAYS;
    const validAnon = typeof ds.anonymizeAfterDays === 'number' && Number.isFinite(ds.anonymizeAfterDays) && ds.anonymizeAfterDays > 0 && ds.anonymizeAfterDays <= MAX_RETENTION_DAYS;
    if (!validRet && ds.legalHold !== true && !validAnon) {
      push(RULES.RETENTION, 'error', `Dataset "${dsName}" (${[...classes].join('/')}) has missing or unbounded retentionDays (${JSON.stringify(ret ?? null)}) without legalHold or anonymizeAfterDays.`, 'Set bounded retentionDays (1-2555) or configure legalHold / anonymizeAfterDays.');
    }
  }

  for (const field of fields) {
    if (field.stored === false || field.persist === false) continue;
    const fname = String(field.name || field.field || '').trim();
    if (!fname) continue;
    if (PCI_SAD_RE.test(fname)) {
      push(RULES.PCI_STORAGE, 'error', `Dataset "${dsName}" stores prohibited PCI sensitive authentication data field "${fname}".`, 'Remove post-authorization storage of CVV/CVC, PIN blocks, and track data.');
    } else if (PCI_PAN_RE.test(fname) && !((field.encrypted === true || field.tokenized === true) && field.encrypted !== false && field.tokenized !== false)) {
      push(RULES.PCI_STORAGE, 'error', `Dataset "${dsName}" stores PCI PAN field "${fname}" without encryption or tokenization.`, 'Tokenize or strongly encrypt PAN fields (tokenized: true or encrypted: true).');
    }
  }

  const residency = typeof ds.residency === 'string' ? ds.residency.trim().toUpperCase() : '';
  if (residency) {
    const regions = [...toList(ds.storageRegions), ...toList(ds.replicationRegions), ...toList(ds.regions)];
    const explicit = toList(ds.allowedRegions).map((r) => r.toLowerCase());
    const matcher = REGION_ALLOW[residency];
    const bad = regions.filter((r) => (explicit.length > 0 ? !explicit.includes(r.toLowerCase()) : (matcher ? !matcher.test(r) : false)));
    if (bad.length > 0) push(RULES.RESIDENCY, 'error', `Dataset "${dsName}" requires "${residency}" residency but allows non-matching region(s): ${bad.join(', ')}.`, `Restrict storageRegions and replicationRegions to ${residency}-compliant regions.`);
    if (ds.allowCrossBorderTransfer === true && !VALID_TRANSFER_RE.test(String(ds.transferMechanism || '').trim())) {
      push(RULES.RESIDENCY, 'error', `Dataset "${dsName}" enables allowCrossBorderTransfer without a valid transferMechanism (SCC/BCR/adequacy).`, 'Disable allowCrossBorderTransfer or specify SCC, BCR, or adequacy.');
    }
  }

  if ([...classes].some((c) => ERASURE_CLASSES.has(c))) {
    const wf = ds.deletionWorkflow || ds.erasureWorkflow || ds.erasureHook;
    const hasWf = typeof wf === 'string' ? wf.trim().length > 0 : Boolean(wf);
    const sla = ds.erasureSlaDays;
    const validSla = typeof sla === 'number' && Number.isFinite(sla) && sla > 0 && sla <= MAX_ERASURE_SLA_DAYS;
    if (ds.rightToErasure === false || !hasWf || !validSla) {
      push(RULES.ERASURE, 'warning', `Dataset "${dsName}" lacks compliant right-to-erasure automation (rightToErasure=${ds.rightToErasure !== false}, deletionWorkflow=${hasWf}, erasureSlaDays=${sla ?? 'missing'}).`, 'Enable rightToErasure, define deletionWorkflow, and enforce erasureSlaDays <= 30.');
    }
  }
}

function auditDataRetentionPolicies(targetPath, opts = {}) {
  const absTarget = path.resolve(targetPath || '.');
  const findings = [];
  const parseErrors = [];
  const summary = { filesAudited: 0, datasetsAudited: 0, piiDatasets: 0, phiDatasets: 0, pciDatasets: 0, blocking: 0, advisory: 0 };

  for (const file of collectPolicyFiles(absTarget)) {
    const rel = path.relative(absTarget, file).replace(/\\/g, '/') || path.basename(file);
    const read = readRegularFileNoFollow(file);
    if (!read.ok) { parseErrors.push({ file: rel, reason: read.reason }); continue; }
    let docs;
    try { docs = /\.json$/i.test(file) ? [JSON.parse(read.content)] : parseYamlDocuments(read.content).map(yamlNodeToJs).filter((d) => d !== null); }
    catch (err) { parseErrors.push({ file: rel, reason: err.message || String(err) }); continue; }
    summary.filesAudited += 1;
    let dsIdx = 0;
    for (const doc of docs) {
      for (const ds of extractDatasets(doc)) { summary.datasetsAudited += 1; auditDataset(ds, rel, dsIdx++, findings, summary); }
    }
  }

  for (const f of findings) { if (f.blocking) summary.blocking += 1; else summary.advisory += 1; }
  const status = (summary.filesAudited === 0 || summary.datasetsAudited === 0) ? 'NOT CHECKED' : (summary.blocking > 0 ? 'BLOCKED' : (summary.advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const report = { schemaVersion: '1.0', tool: 'gatetest-data-policy', target: absTarget, status, summary, findings, ...(parseErrors.length > 0 ? { parseErrors } : {}) };
  if (opts.privateKeyPem) report.dsse = signDsse(report, opts.privateKeyPem, opts);
  return report;
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    `# GateTest Data Retention & Sovereignty Policy Audit — ${report.status}`, '',
    `- Files audited: ${s.filesAudited} | Datasets: ${s.datasetsAudited} (PII: ${s.piiDatasets}, PHI: ${s.phiDatasets}, PCI: ${s.pciDatasets})`,
    `- Blocking: ${s.blocking} | Advisory: ${s.advisory}`,
  ];
  if (report.findings.length === 0) lines.push('', report.status === 'NOT CHECKED' ? 'No data-classification or retention policy manifests found.' : 'No policy violations detected.');
  else {
    lines.push('', '| Severity | Rule | File | Dataset | Message |', '| --- | --- | --- | --- | --- |');
    for (const f of report.findings) lines.push(`| ${f.blocking ? 'BLOCKING' : 'ADVISORY'} | \`${f.rule}\` | \`${f.file}\` | \`${f.dataset}\` | ${f.message.replace(/\|/g, '\\|')} |`);
  }
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'GateTest Data Retention Policy Auditor', version: '1.0.0', rules: Object.values(RULES).map((id) => ({ id, shortDescription: { text: id } })) } },
      results: report.findings.map((f) => ({
        ruleId: f.rule, level: f.blocking ? 'error' : 'warning',
        message: { text: `${f.message} (${f.remediation})` },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.file } } }],
      })),
    }],
  };
}

function signDsse(report, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const clean = { ...report };
  delete clean.dsse;
  const digest = crypto.createHash('sha256').update(canonicalJson(clean)).digest('hex');
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: path.basename(report.target || 'data-policy'), digest: { sha256: digest } }],
    predicateType: PREDICATE_TYPE,
    predicate: { timestamp: opts.issuedAt || new Date().toISOString(), status: report.status, summary: report.summary, findingsDigest: digest },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, verified: false, status: 'invalid', reason });
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE || !Array.isArray(envelope.signatures)) return fail('Invalid DSSE envelope structure');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Invalid canonical base64 payload');
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail('Expected ed25519 public key');
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const expectedBuf = Buffer.from(expectedKeyId, 'utf8');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const sigOk = envelope.signatures.some((entry) => {
    if (!entry || typeof entry.keyid !== 'string') return false;
    const keyBuf = Buffer.from(entry.keyid, 'utf8');
    if (keyBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(keyBuf, expectedBuf)) return false;
    const sigBuf = decodeStrictBase64(entry.sig);
    return Boolean(sigBuf && sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf));
  });
  if (!sigOk) return fail('Ed25519 DSSE signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return fail('Unexpected in-toto statement or predicateType');
  return { ok: true, verified: true, status: 'verified', reason: 'DSSE v1 Ed25519 attestation verified', keyId: expectedKeyId, statement };
}

module.exports = { RULES, PREDICATE_TYPE, auditDataRetentionPolicies, formatMarkdown, formatSarif, signDsse, verifyDsse, readRegularFileNoFollow, writeFileNoFollow };
