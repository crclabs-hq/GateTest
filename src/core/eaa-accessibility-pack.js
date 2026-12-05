'use strict';

const crypto = require('crypto');

const WCAG_PRINCIPLES = Object.freeze(['Perceivable', 'Operable', 'Understandable', 'Robust']);
const CONFORMANCE_LABELS = Object.freeze({
  conformant: 'Fully conformant',
  partial_not_checked: 'Partially conformant — manual/unexecuted checks remain',
  non_conformant: 'Not conformant — remediation required',
});
const PRINCIPLE_BY_PREFIX = Object.freeze({ '1.': 'Perceivable', '2.': 'Operable', '3.': 'Understandable', '4.': 'Robust' });

const RULE_PRINCIPLE_MAP = Object.freeze({
  'img-alt': { principle: 'Perceivable', criterion: '1.1.1' }, 'non-text-content': { principle: 'Perceivable', criterion: '1.1.1' },
  'input-label': { principle: 'Perceivable', criterion: '1.3.1' }, 'contrast-static': { principle: 'Perceivable', criterion: '1.4.3' },
  'contrast-live': { principle: 'Perceivable', criterion: '1.4.3' }, 'color-contrast': { principle: 'Perceivable', criterion: '1.4.3' },
  'keyboard-nav': { principle: 'Operable', criterion: '2.1.1' }, 'reduced-motion-css': { principle: 'Operable', criterion: '2.3.3' },
  'reduced-motion-js': { principle: 'Operable', criterion: '2.3.3' }, 'landmark-main': { principle: 'Operable', criterion: '2.4.1' },
  'page-title': { principle: 'Operable', criterion: '2.4.2' }, 'tabindex-positive': { principle: 'Operable', criterion: '2.4.3' },
  'heading-hierarchy': { principle: 'Operable', criterion: '2.4.6' }, 'focus-outline': { principle: 'Operable', criterion: '2.4.7' },
  'html-lang': { principle: 'Understandable', criterion: '3.1.1' }, 'form-labels': { principle: 'Understandable', criterion: '3.3.2' },
  'html-parsing': { principle: 'Robust', criterion: '4.1.1' }, 'invalid-role': { principle: 'Robust', criterion: '4.1.2' },
  'aria-valid': { principle: 'Robust', criterion: '4.1.2' }, 'status-messages': { principle: 'Robust', criterion: '4.1.3' },
});

const NOT_ASSESSED_LIMITATIONS = Object.freeze([
  'Automated checks provide supporting evidence only and do not constitute legal certification under Directive (EU) 2019/882 (EAA) or EN 301 549.',
  'Manual testing (keyboard-only walkthroughs, reading order, meaningful alternative text, and language clarity) requires human evaluation.',
  'Assistive-technology testing (screen readers, magnifiers, voice control, switch navigation) is outside automated checks.',
  'Non-web deliverables (native apps, PDF/office documents, media captions, audio descriptions, hardware) require separate assessment.',
]);

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  return out;
}

const canonicalStringify = (value) => JSON.stringify(canonicalize(value));

function extractRuleName(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const parts = s.split(':');
  return parts[0] === 'a11y' && parts[1] ? parts[1] : s;
}

function resolvePrincipleAndCriterion(entry) {
  const rawP = typeof entry.principle === 'string' ? entry.principle.trim().toLowerCase() : '';
  let principle = WCAG_PRINCIPLES.find((p) => p.toLowerCase() === rawP) || null;
  let criterion = typeof entry.criterion === 'string' && entry.criterion.trim()
    ? entry.criterion.trim()
    : (typeof entry.wcag === 'string' && entry.wcag.trim() ? entry.wcag.trim() : null);
  const rule = extractRuleName(entry.rule || entry.id || entry.name);
  if (!criterion && rule && /^\d+\.\d+\.\d+/.test(rule)) criterion = rule;
  const mapped = rule ? RULE_PRINCIPLE_MAP[rule] : null;
  if (!criterion && mapped) criterion = mapped.criterion;
  if (!principle && criterion) principle = PRINCIPLE_BY_PREFIX[criterion.slice(0, 2)] || null;
  if (!principle && mapped) principle = mapped.principle;
  return { principle, criterion, rule };
}

function normalizeStatus(raw, fallback) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  if (s === 'passed' || s === 'pass' || s === 'ok') return 'passed';
  if (s === 'failed' || s === 'fail' || s === 'blocked' || s === 'error') return 'failed';
  if (s === 'not_checked' || s === 'skipped' || s === 'unexecuted') return 'not_checked';
  return fallback || 'not_checked';
}

function normalizeCheck(item, fallbackStatus) {
  const e = typeof item === 'string' ? { id: item } : (item && typeof item === 'object' ? item : {});
  const { principle, criterion, rule } = resolvePrincipleAndCriterion(e);
  return {
    id: String(e.id || e.name || e.rule || criterion || 'unnamed-check'),
    rule: rule || null, criterion: criterion || null, principle: principle || null,
    required: e.required !== false, status: normalizeStatus(e.status, fallbackStatus),
    message: e.message ? String(e.message) : (e.reason ? String(e.reason) : null),
    file: e.file ? String(e.file) : null,
    line: Number.isInteger(e.line) && e.line > 0 ? e.line : null,
  };
}

function sortChecks(list) {
  return [...list].sort((a, b) => (
    String(a.criterion || '').localeCompare(String(b.criterion || ''))
    || a.id.localeCompare(b.id)
    || String(a.file || '').localeCompare(String(b.file || ''))
    || (a.line || 0) - (b.line || 0)
  ));
}

function parseUnparsedFiles(raw) {
  if (Array.isArray(raw)) { const list = raw.map(String).sort(); return { unparsedFileList: list, unparsedFilesCount: list.length }; }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return { unparsedFileList: [], unparsedFilesCount: Math.trunc(raw) };
  if (raw !== undefined && raw !== null) throw new TypeError('scanResult.unparsedFiles must be a non-negative integer or array of file paths');
  return { unparsedFileList: [], unparsedFilesCount: 0 };
}

function collectChecks(scanResult, wcagChecks) {
  const sr = scanResult && typeof scanResult === 'object' ? scanResult : {};
  const buckets = { passed: [], failed: [], not_checked: [] };
  const add = (item, fb) => { const c = normalizeCheck(item, fb); buckets[c.status].push(c); };
  for (const item of Array.isArray(sr.passedChecks) ? sr.passedChecks : []) add(item, 'passed');
  for (const item of Array.isArray(sr.failedChecks) ? sr.failedChecks : []) add(item, 'failed');
  for (const item of Array.isArray(sr.notCheckedChecks) ? sr.notCheckedChecks : []) add(item, 'not_checked');
  for (const item of Array.isArray(wcagChecks) ? wcagChecks : []) add(item, 'not_checked');
  return {
    passedChecks: sortChecks(buckets.passed),
    failedChecks: sortChecks(buckets.failed),
    notCheckedChecks: sortChecks(buckets.not_checked),
    ...parseUnparsedFiles(sr.unparsedFiles),
  };
}

function buildPrinciplesSummary(passedChecks, failedChecks, notCheckedChecks) {
  const principles = {};
  for (const name of WCAG_PRINCIPLES) {
    const p = passedChecks.filter((c) => c.principle === name);
    const f = failedChecks.filter((c) => c.principle === name);
    const n = notCheckedChecks.filter((c) => c.principle === name);
    const status = f.length > 0 ? 'BLOCKED' : (n.some((c) => c.required !== false) || p.length === 0 ? 'NOT CHECKED' : 'PASSED');
    principles[name] = { status, passedCount: p.length, failedCount: f.length, notCheckedCount: n.length, checks: { passed: p, failed: f, notChecked: n } };
  }
  return principles;
}

function evaluateConformance(passedChecks, failedChecks, notCheckedChecks, unparsedFilesCount) {
  const reqNotChecked = notCheckedChecks.filter((c) => c.required !== false).length;
  if (failedChecks.length > 0) return { status: 'BLOCKED', conformanceStatus: 'non_conformant', requiredNotCheckedCount: reqNotChecked };
  if (reqNotChecked > 0 || unparsedFilesCount > 0 || passedChecks.length === 0) {
    return { status: 'NOT CHECKED', conformanceStatus: 'partial_not_checked', requiredNotCheckedCount: reqNotChecked };
  }
  return { status: 'PASSED', conformanceStatus: 'conformant', requiredNotCheckedCount: 0 };
}

function signCanonicalPayload(canonicalPayload, signingPrivateKeyPem, keyId) {
  const contentDigest = crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
  const integrity = { algorithm: 'sha256', canonicalFormat: 'sorted-keys-json-v1', contentDigest };
  if (!signingPrivateKeyPem) return { integrity, signature: null };
  const sigBuf = crypto.sign(null, Buffer.from(canonicalPayload, 'utf8'), signingPrivateKeyPem);
  return { integrity, signature: { algorithm: 'ed25519', keyId: keyId ? String(keyId) : null, value: sigBuf.toString('base64') } };
}

function buildEaaAccessibilityEvidencePack(options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('options object is required');
  const serviceName = typeof options.serviceName === 'string' ? options.serviceName.trim() : '';
  if (!serviceName) throw new TypeError('serviceName must be a non-empty string');
  const targetUrl = typeof options.targetUrl === 'string' && options.targetUrl.trim() ? options.targetUrl.trim() : null;
  const evaluatedAt = typeof options.evaluatedAt === 'string' && options.evaluatedAt.trim() ? options.evaluatedAt.trim() : new Date().toISOString();
  const { passedChecks, failedChecks, notCheckedChecks, unparsedFileList, unparsedFilesCount } = collectChecks(options.scanResult, options.wcagChecks);
  const { status, conformanceStatus, requiredNotCheckedCount } = evaluateConformance(passedChecks, failedChecks, notCheckedChecks, unparsedFilesCount);
  const unmappedChecks = [...passedChecks, ...failedChecks, ...notCheckedChecks].filter((c) => !c.principle);
  const payload = {
    schemaVersion: '1.0.0', packType: 'eaa-accessibility-evidence',
    standard: 'WCAG 2.1 AA / EN 301 549 v3.2.1 (Directive (EU) 2019/882)',
    serviceName, targetUrl, evaluatedAt, status, conformanceStatus,
    summary: { passed: passedChecks.length, failed: failedChecks.length, notChecked: notCheckedChecks.length, requiredNotChecked: requiredNotCheckedCount, unparsedFiles: unparsedFilesCount },
    principles: buildPrinciplesSummary(passedChecks, failedChecks, notCheckedChecks),
    passedChecks, failedChecks, notCheckedChecks, unparsedFiles: unparsedFileList, unmappedChecks,
    notAssessed: [...NOT_ASSESSED_LIMITATIONS],
  };
  return { ...payload, ...signCanonicalPayload(canonicalStringify(payload), options.signingPrivateKeyPem, options.keyId) };
}

function verifyEaaEvidencePack(pack, publicKeyPem) {
  if (!pack || typeof pack !== 'object' || !pack.integrity || typeof pack.integrity.contentDigest !== 'string') {
    return { valid: false, digestValid: false, signatureValid: false, keyId: null, reason: 'invalid evidence pack structure' };
  }
  const { integrity, signature, ...payload } = pack;
  const canonicalPayload = canonicalStringify(payload);
  const expected = crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
  const keyId = signature ? signature.keyId || null : null;
  const digestOk = expected.length === integrity.contentDigest.length
    && crypto.timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(integrity.contentDigest, 'utf8'));
  if (!digestOk) return { valid: false, digestValid: false, signatureValid: false, keyId, reason: 'content digest mismatch' };
  if (!signature && !publicKeyPem) return { valid: true, digestValid: true, signatureValid: null, keyId: null, reason: null };
  if (!signature) return { valid: false, digestValid: true, signatureValid: false, keyId: null, reason: 'evidence pack is unsigned' };
  if (!publicKeyPem) return { valid: false, digestValid: true, signatureValid: false, keyId, reason: 'publicKeyPem is required to verify signed pack' };
  if (signature.algorithm !== 'ed25519' || typeof signature.value !== 'string' || !signature.value) {
    return { valid: false, digestValid: true, signatureValid: false, keyId, reason: 'unsupported or malformed signature' };
  }
  try {
    const ok = crypto.verify(null, Buffer.from(canonicalPayload, 'utf8'), publicKeyPem, Buffer.from(signature.value, 'base64'));
    return { valid: Boolean(ok), digestValid: true, signatureValid: Boolean(ok), keyId, reason: ok ? null : 'Ed25519 signature verification failed' };
  } catch (err) {
    return { valid: false, digestValid: true, signatureValid: false, keyId, reason: `signature verification error: ${err.message}` };
  }
}

function formatCheckLine(check) {
  const ref = [check.criterion ? `WCAG ${check.criterion}` : null, check.principle, check.id].filter(Boolean).join(' · ');
  const loc = check.file ? ` (${check.file}${check.line ? `:${check.line}` : ''})` : '';
  return `- **${ref}**${loc}${check.message ? ` — ${check.message}` : ''}`;
}

function renderStatementGaps(evidencePack) {
  const lines = ['', '## Known Non-Conformities', ''];
  const failed = Array.isArray(evidencePack.failedChecks) ? evidencePack.failedChecks : [];
  if (failed.length === 0) lines.push('No automated non-conformities were recorded in executed checks.');
  else for (const item of failed) lines.push(formatCheckLine(item));
  lines.push('', '## Unchecked Areas & Scope Limitations', '');
  const unchecked = Array.isArray(evidencePack.notCheckedChecks) ? evidencePack.notCheckedChecks : [];
  const unparsedCount = evidencePack.summary ? Number(evidencePack.summary.unparsedFiles || 0) : 0;
  const unparsedFiles = Array.isArray(evidencePack.unparsedFiles) ? evidencePack.unparsedFiles : [];
  if (unchecked.length > 0) for (const item of unchecked) lines.push(formatCheckLine(item));
  else lines.push('- No automated checks were marked unexecuted.');
  if (unparsedCount > 0) {
    lines.push(`- **Unparsed files (${unparsedCount})** could not be evaluated and prevent a full conformance claim${unparsedFiles.length ? `: ${unparsedFiles.join(', ')}` : ''}.`);
  }
  for (const note of Array.isArray(evidencePack.notAssessed) ? evidencePack.notAssessed : NOT_ASSESSED_LIMITATIONS) lines.push(`- ${note}`);
  return lines;
}

function renderAccessibilityStatementDraft(evidencePack) {
  if (!evidencePack || typeof evidencePack !== 'object' || !evidencePack.serviceName) throw new TypeError('valid evidencePack is required');
  const label = CONFORMANCE_LABELS[evidencePack.conformanceStatus] || CONFORMANCE_LABELS.non_conformant;
  const sigText = evidencePack.signature
    ? `Signed (${evidencePack.signature.algorithm}${evidencePack.signature.keyId ? `, keyId: ${evidencePack.signature.keyId}` : ''})`
    : 'Unsigned';
  const lines = [
    `# Accessibility Statement (DRAFT) — ${evidencePack.serviceName}`, '',
    '> **DRAFT — LEGAL & HUMAN REVIEW REQUIRED:** This draft statement was generated from automated accessibility evidence. It is not a legal attestation of conformance with Directive (EU) 2019/882 (European Accessibility Act) or EN 301 549 and must be reviewed, completed, and approved by qualified accessibility and legal reviewers before publication.', '',
    '## Assessment Summary', '',
    `- **Service:** ${evidencePack.serviceName}`, `- **Target URL:** ${evidencePack.targetUrl || 'Not specified'}`,
    `- **Standard:** ${evidencePack.standard || 'WCAG 2.1 AA / EN 301 549 v3.2.1'}`, `- **Evaluation Date:** ${evidencePack.evaluatedAt || 'Not specified'}`,
    `- **Evidence Gate Status:** ${evidencePack.status}`, `- **Conformance Status:** ${label}`,
    `- **Evidence Digest (SHA-256):** \`${evidencePack.integrity ? evidencePack.integrity.contentDigest : 'unavailable'}\``,
    `- **Signature:** ${sigText}`, '',
    '## WCAG 2.1 / EN 301 549 Principles', '',
    '| Principle | Status | Passed | Failed | Not Checked |', '| --- | --- | ---: | ---: | ---: |',
  ];
  for (const name of WCAG_PRINCIPLES) {
    const p = (evidencePack.principles && evidencePack.principles[name]) || { status: 'NOT CHECKED', passedCount: 0, failedCount: 0, notCheckedCount: 0 };
    lines.push(`| ${name} | ${p.status} | ${p.passedCount} | ${p.failedCount} | ${p.notCheckedCount} |`);
  }
  lines.push(...renderStatementGaps(evidencePack), '', '## Required Review Before Publication', '',
    '- Confirm responsible organization details, public feedback channel, and competent Member State enforcement authority.',
    '- Supplement automated evidence with manual keyboard, screen-reader, and assistive-technology evaluation.',
    '- Obtain human accessibility and legal sign-off prior to publishing this accessibility statement.');
  return lines.join('\n');
}

module.exports = {
  WCAG_PRINCIPLES, CONFORMANCE_LABELS, RULE_PRINCIPLE_MAP, NOT_ASSESSED_LIMITATIONS,
  canonicalStringify, buildEaaAccessibilityEvidencePack, verifyEaaEvidencePack, renderAccessibilityStatementDraft,
};
