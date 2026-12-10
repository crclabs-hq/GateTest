'use strict';

/** First-party, server-side Refund-Eligibility Evaluator, Anti-Keylogging Sanitiser & Stripe Dispute Packet Builder. */
const crypto = require('node:crypto');

const EVIDENCE_ACTIONS = Object.freeze({
  CONSENT_ACCEPTED: 'legal.consent_accepted', AUTH_VERIFIED: 'scan.auth_verified',
  SCAN_STARTED: 'scan.started', SCAN_COMPLETED: 'scan.completed', SCAN_FAILED: 'scan.failed',
  REPORT_VIEWED: 'report.viewed', REPORT_DOWNLOADED: 'report.downloaded',
  REPORT_EMAIL_DELIVERED: 'report.email_delivered', REPORT_GIT_POSTED: 'report.git_posted', MCP_API_CALLED: 'mcp.api_called',
});
const CUSTOMER_DELIVERY_ACTIONS = new Set([
  EVIDENCE_ACTIONS.REPORT_VIEWED, EVIDENCE_ACTIONS.REPORT_DOWNLOADED, EVIDENCE_ACTIONS.MCP_API_CALLED,
]);
const SYSTEM_DELIVERY_ACTIONS = new Set([
  EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED, EVIDENCE_ACTIONS.REPORT_GIT_POSTED,
]);
const DELIVERY_ACTIONS = new Set([...CUSTOMER_DELIVERY_ACTIONS, ...SYSTEM_DELIVERY_ACTIONS]);
const SYSTEM_ACTORS = new Set(['system', 'sys']);
const NON_CUSTOMER_ACTOR_RE = /^(?:system|sys|admin|support|staff|internal|bot|anonymous|anon|unknown|guest|cron|worker|medic)(?:[:/_\s-].*)?$/i;

const FORBIDDEN_PRIVACY_KEYS = new Set([
  'keystrokes', 'keystroke', 'keydown', 'keyup', 'rawinput', 'inputtext', 'formtext', 'domsnapshot', 'sessionreplay',
  'password', 'passwd', 'secret', 'apikey', 'token', 'sourcecode', 'code', 'filecontent', 'cookie', 'cookies', 'cardnumber', 'cvv', 'cvc', 'pan',
]);
const PII_HASH_KEYS = new Set(['ipHash', 'emailHash', 'userAgentHash']);
const HASH_KEY_SET = new Set([...PII_HASH_KEYS, 'targetHash']);
const HEX_HASH_RE = /^[0-9a-f]{32,64}$/;
const MIN_HMAC_SECRET_LEN = 16;
const SAFE_METADATA_KEYS = new Set([
  'policyVersion', 'policySetDate', 'b2bInTrade', 'immediateDeliveryConsent', 'targetAuthorised', 'checkoutSessionId',
  'authMethod', 'targetType', 'tier', 'modulesCount', 'findingsCount', 'verdict', 'commitSha', 'failureOrigin',
  'channel', 'format', 'providerMessageId', 'gitHost', 'artifactType', 'externalRef', 'toolName', 'jurisdiction',
  'amountCents', 'currency', ...HASH_KEY_SET,
]);
const HASH_ON_INGEST_LOWER = Object.freeze({ ip: 'ipHash', email: 'emailHash', useragent: 'userAgentHash', target: 'targetHash' });
const BILLING_ERROR_REASONS = new Set(['duplicate_charge', 'wrong_amount', 'unauthorised_charge']);
const EU_UK_JURISDICTIONS = new Set([
  'EU', 'UK', 'GB', 'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT',
  'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'NO', 'IS', 'LI',
]);
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const ABUSE_THRESHOLD = 2;
const CHAIN_INTEGRITY_DISCLOSURE = 'Audit rows are SHA-256 hash-chained in PostgreSQL (audit_log) and verified across the spanning global chain [minId..maxId] before packet generation. Known limitation (audit-log-store.js): the chain tail is not externally anchored, so mid-chain alteration or deletion is detected, while deletion of the newest rows after the verified span is not externally anchored.';

const normKey = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, '');
const normActor = (v) => (typeof v === 'string' ? v.trim() : '');
const isNonCustomerActor = (actor) => { const a = normActor(actor); return !a || NON_CUSTOMER_ACTOR_RE.test(a); };
const cleanText = (v, max = 200) => String(v).replace(/[\r\n]/g, ' ').slice(0, max);

function resolveHmacSecret(hmacSecret) {
  const secret = typeof hmacSecret === 'string' ? hmacSecret : (process.env.GATETEST_EVIDENCE_HMAC_SECRET || '');
  return secret.trim().length >= MIN_HMAC_SECRET_LEN ? secret : null;
}

function hashEvidenceField(domain, val, { hmacSecret } = {}) {
  const secret = resolveHmacSecret(hmacSecret);
  if (!secret) {
    throw new Error(`GATETEST_EVIDENCE_HMAC_SECRET must be set (>= ${MIN_HMAC_SECRET_LEN} chars) to hash evidence fields`);
  }
  return crypto.createHmac('sha256', secret).update(`gt-evidence:${domain}:${String(val).trim().toLowerCase()}`).digest('hex').slice(0, 32);
}

function stripExternalPiiHashes(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (!PII_HASH_KEYS.has(k)) out[k] = v;
  }
  return out;
}

function assertNoNestedForbiddenKeys(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return;
  const entries = Array.isArray(obj) ? obj.map((v, i) => [String(i), v]) : Object.entries(obj);
  for (const [k, v] of entries) {
    if (!Array.isArray(obj) && FORBIDDEN_PRIVACY_KEYS.has(normKey(k))) {
      throw new Error(`forbidden evidence field "${k}": raw keystrokes, secrets, PII, and source code must never be logged`);
    }
    if (v && typeof v === 'object') assertNoNestedForbiddenKeys(v, depth + 1);
  }
}

function sanitizeEvidenceMetadata(raw, { strict = true, hmacSecret } = {}) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw new Error('evidence metadata must be a plain object');
    return {};
  }
  if (strict) assertNoNestedForbiddenKeys(raw);
  const clean = {};
  const hashedFromRaw = new Set();
  for (const [key, val] of Object.entries(raw)) {
    const nk = normKey(key);
    if (FORBIDDEN_PRIVACY_KEYS.has(nk)) {
      if (strict) throw new Error(`forbidden evidence field "${key}": raw keystrokes, secrets, PII, and source code must never be logged`);
      continue;
    }
    if (val === undefined || val === null) continue;
    if (Object.prototype.hasOwnProperty.call(HASH_ON_INGEST_LOWER, nk)) {
      if (typeof val === 'string' && val.trim().length > 0) {
        if (strict || resolveHmacSecret(hmacSecret)) {
          const dest = HASH_ON_INGEST_LOWER[nk];
          clean[dest] = hashEvidenceField(nk, val, { hmacSecret });
          hashedFromRaw.add(dest);
        }
      }
      continue;
    }
    if (!SAFE_METADATA_KEYS.has(key)) continue;
    if (HASH_KEY_SET.has(key)) {
      if (typeof val === 'string' && HEX_HASH_RE.test(val)) {
        if (!hashedFromRaw.has(key)) clean[key] = val;
      } else if (strict) {
        throw new Error(`invalid hash field "${key}": expected 32-64 char lowercase hex digest`);
      }
      continue;
    }
    if (typeof val === 'number' && !Number.isFinite(val)) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      clean[key] = typeof val === 'string' ? cleanText(val) : val;
    }
  }
  return clean;
}

function parseTs(v) {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) { const p = Date.parse(v); return Number.isFinite(p) ? p : null; }
  return null;
}
const formatIso = (v) => { const ms = parseTs(v); return ms === null ? null : new Date(ms).toISOString(); };
const outcome = (decision, reason, recommendedAction, policyRef, summary, deliveryProof = [], abuseFlag = false) =>
  ({ decision, reason, recommendedAction, policyRef, abuseFlag, summary, deliveryProof });

function isQualifyingDeliveryEvent(event, { claimActor, consentActor }) {
  if (!event || !DELIVERY_ACTIONS.has(event.action)) return false;
  const actor = normActor(event.actor);
  if (!actor) return false;
  if (CUSTOMER_DELIVERY_ACTIONS.has(event.action)) {
    if (isNonCustomerActor(actor)) return false;
    if (claimActor && (isNonCustomerActor(claimActor) || actor !== claimActor)) return false;
    if (consentActor && actor !== consentActor) return false;
    return true;
  }
  if (SYSTEM_ACTORS.has(actor.toLowerCase())) return true;
  if (isNonCustomerActor(actor)) return false;
  if (claimActor && (isNonCustomerActor(claimActor) || actor !== claimActor)) return false;
  if (consentActor && actor !== consentActor) return false;
  return Boolean(claimActor || consentActor);
}

function evaluateRefundEligibility(events, claimInput) {
  const claim = claimInput && typeof claimInput === 'object' ? claimInput : {};
  const list = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : [];
  const claimReason = typeof claim.reason === 'string' ? claim.reason.trim().toLowerCase() : 'unspecified';
  const jurisdiction = typeof claim.jurisdiction === 'string' ? claim.jurisdiction.trim().toUpperCase() : '';
  const priorFalseClaims = Number.isInteger(claim.priorFalseNonDeliveryClaims) ? claim.priorFalseNonDeliveryClaims : 0;
  const nowMs = parseTs(claim.requestedAt) ?? Date.now();
  const emptySummary = { delivered: false, hasConsentRecord: false, b2bInTrade: false, immediateConsent: false, deliveryCount: 0 };

  if (BILLING_ERROR_REASONS.has(claimReason)) {
    return outcome('QUALIFIES_REFUND', 'BILLING_ERROR_ALWAYS_CORRECTED', 'Refund disputed billing error via Stripe within 3 business days.', '/legal/refunds#billing-errors', emptySummary);
  }
  if (list.length === 0) {
    return outcome('HUMAN_LEGAL_REVIEW', 'NO_EVIDENCE_EVENTS_RECORDED', 'No server-side audit events exist for this scan ID; verify Stripe receipt and scan logs manually.', '/legal/refunds#scan-did-not-complete', emptySummary);
  }

  const lastOf = (act) => { const f = list.filter((e) => e.action === act); return f[f.length - 1] || null; };
  const consentEvent = lastOf(EVIDENCE_ACTIONS.CONSENT_ACCEPTED);
  const completedEvent = lastOf(EVIDENCE_ACTIONS.SCAN_COMPLETED);
  const latestFailedEvent = lastOf(EVIDENCE_ACTIONS.SCAN_FAILED);
  const claimActor = normActor(claim.customerActor ?? claim.ownerActor);
  const consentActor = consentEvent && !isNonCustomerActor(consentEvent.actor) ? normActor(consentEvent.actor) : '';
  const deliveryEvents = list.filter((e) => isQualifyingDeliveryEvent(e, { claimActor, consentActor }));
  const consentMeta = consentEvent ? sanitizeEvidenceMetadata(consentEvent.metadata, { strict: false }) : null;
  const deliveryProof = deliveryEvents.map((e) => {
    const m = sanitizeEvidenceMetadata(e.metadata, { strict: false });
    return {
      action: e.action, at: formatIso(e.created_at ?? e.createdAt), channel: m.channel || e.action,
      format: m.format || null, externalRef: m.externalRef || m.providerMessageId || null,
      rowHash: typeof (e.row_hash ?? e.rowHash) === 'string' ? (e.row_hash ?? e.rowHash) : null,
    };
  });

  const delivered = Boolean(completedEvent && deliveryEvents.length > 0);
  const abuseFlag = delivered && claimReason === 'non_delivery' && priorFalseClaims >= ABUSE_THRESHOLD;
  const b2bInTrade = Boolean(consentMeta && consentMeta.b2bInTrade === true);
  const immediateConsent = Boolean(consentMeta && consentMeta.immediateDeliveryConsent === true);
  const summary = { delivered, hasConsentRecord: Boolean(consentEvent), b2bInTrade, immediateConsent, deliveryCount: delivered ? deliveryProof.length : 0 };

  if (!delivered) {
    const failMeta = latestFailedEvent ? sanitizeEvidenceMetadata(latestFailedEvent.metadata, { strict: false }) : {};
    const failureOrigin = failMeta.failureOrigin || 'gatetest_fault';
    const failSummary = { ...summary, failureOrigin };
    if (failureOrigin === 'external_access') {
      return outcome('QUALIFIES_RERUN_ONLY', 'EXTERNAL_CAUSE_RERUN_ONLY', 'Offer one free re-run once repository/site access is restored.', '/legal/refunds#scan-did-not-complete', failSummary);
    }
    if (claim.priorRerunFailed === true) {
      return outcome('QUALIFIES_REFUND', 'NON_DELIVERED_RERUN_FAILED', 'Issue full refund via Stripe because GateTest could not complete the re-run.', '/legal/refunds#scan-did-not-complete', failSummary);
    }
    return outcome('QUALIFIES_RERUN_ONLY', 'NON_DELIVERED_RERUN_FIRST', 'Fix the fault and re-run at no cost first; refund only if a re-run cannot be provided.', '/legal/refunds#scan-did-not-complete', failSummary);
  }
  if (b2bInTrade) {
    return outcome('DOES_NOT_QUALIFY', 'DELIVERED_FINAL_B2B_CGA_FTA_EXCLUDED', 'Decline refund citing delivered digital service + NZ CGA s 43 / FTA s 5D B2B contracting-out; attach Dispute Evidence Packet if charged back.', '/legal/refunds#scan-delivered-no-refund', summary, deliveryProof, abuseFlag);
  }
  if (claimReason === 'statutory_substantial_failure') {
    return outcome('HUMAN_LEGAL_REVIEW', 'CONSUMER_STATUTORY_REMEDY_CHECK', 'Route to human support/counsel to verify NZ CGA 1993 / ACL / UK CRA statutory guarantee claim.', '/legal/refunds#scan-delivered-no-refund', summary, deliveryProof, abuseFlag);
  }

  const consentJurisdiction = consentMeta && typeof consentMeta.jurisdiction === 'string' ? consentMeta.jurisdiction.trim().toUpperCase() : '';
  const effectiveJurisdiction = jurisdiction || consentJurisdiction;
  const purchaseMs = parseTs(consentEvent && (consentEvent.created_at ?? consentEvent.createdAt)) ?? parseTs(completedEvent && (completedEvent.created_at ?? completedEvent.createdAt));
  const within14Days = purchaseMs === null ? true : (nowMs - purchaseMs) <= FOURTEEN_DAYS_MS;
  if (EU_UK_JURISDICTIONS.has(effectiveJurisdiction) && within14Days && !immediateConsent) {
    return outcome('HUMAN_LEGAL_REVIEW', 'EU_UK_WITHDRAWAL_WAIVER_MISSING', 'EU/UK consumer within 14 days (or missing timestamp) without affirmative immediate-delivery waiver: verify withdrawal right.', '/legal/refunds#scan-delivered-no-refund', summary, deliveryProof);
  }
  const reason = consentEvent ? 'DELIVERED_FINAL_WITH_CONSENT' : 'DELIVERED_FINAL_NO_CLICKWRAP_RECORD';
  const action = consentEvent
    ? 'Decline refund citing completed scan, verified delivery proof, and accepted Refund Policy; attach Dispute Evidence Packet if charged back.'
    : 'Decline refund citing completed scan and verified server-side delivery proof (note: no clickwrap consent event recorded).';
  return outcome('DOES_NOT_QUALIFY', reason, action, '/legal/refunds#scan-delivered-no-refund', summary, deliveryProof, abuseFlag);
}

function buildDisputeEvidencePacket(events, metaInput) {
  const meta = metaInput && typeof metaInput === 'object' ? metaInput : {};
  const list = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : [];
  const assessment = evaluateRefundEligibility(list, meta);
  const lastOf = (act) => { const f = list.filter((e) => e.action === act); return f[f.length - 1] || null; };
  const consent = lastOf(EVIDENCE_ACTIONS.CONSENT_ACCEPTED);
  const completed = lastOf(EVIDENCE_ACTIONS.SCAN_COMPLETED);
  const completedMeta = completed ? sanitizeEvidenceMetadata(completed.metadata, { strict: false }) : {};
  const safeTier = (typeof meta.tier === 'string' ? cleanText(meta.tier, 80) : null) || completedMeta.tier || 'GateTest Hosted Scan';
  const activityLog = list.map((e) => ({
    timestamp: formatIso(e.created_at ?? e.createdAt), action: e.action,
    resourceId: e.resource_id || e.resourceId || meta.scanId || null,
    metadata: stripExternalPiiHashes(sanitizeEvidenceMetadata(e.metadata, { strict: false })),
    rowHash: typeof (e.row_hash ?? e.rowHash) === 'string' ? (e.row_hash ?? e.rowHash) : null,
  }));
  const serviceDate = completed ? formatIso(completed.created_at ?? completed.createdAt) : null;
  const consentMeta = consent ? stripExternalPiiHashes(sanitizeEvidenceMetadata(consent.metadata, { strict: false })) : null;
  const deliveryLines = assessment.deliveryProof.map(
    (d) => `- ${d.at || 'recorded'}: ${d.action} (channel=${d.channel}${d.format ? `, format=${d.format}` : ''}${d.externalRef ? `, ref=${d.externalRef}` : ''}, sha256=${d.rowHash || 'n/a'})`,
  );
  const markdown = [
    `# GateTest Dispute Evidence Packet (${meta.scanId || 'scan'})`,
    `- **Decision:** ${assessment.decision} (${assessment.reason})`,
    `- **Tier / Product:** ${safeTier} | **Completed:** ${serviceDate || 'not completed'} | **Abuse Flag:** ${assessment.abuseFlag ? 'YES' : 'No'}`,
    '## 1. Affirmative Consent Receipt',
    consentMeta
      ? `- Accepted ${formatIso(consent.created_at ?? consent.createdAt) || 'recorded'} | version=${consentMeta.policyVersion || 'current'} | b2bInTrade=${consentMeta.b2bInTrade === true} | immediateDeliveryConsent=${consentMeta.immediateDeliveryConsent === true} | sha256=${consent.row_hash || consent.rowHash || 'n/a'}`
      : '- No clickwrap consent event recorded for this scan ID.',
    '## 2. Server-Side Delivery & Consumption Proof (Zero Keystroke Logging)',
    ...(deliveryLines.length ? deliveryLines : ['- No delivery events recorded.']),
    '## 3. Rebuttal Summary', assessment.recommendedAction,
    '## 4. Ledger Integrity & Known Limitation', CHAIN_INTEGRITY_DISCLOSURE,
  ].join('\n');

  return {
    schemaVersion: '1.1', scanId: meta.scanId || null, decision: assessment.decision, reason: assessment.reason, abuseFlag: assessment.abuseFlag,
    product_description: `GateTest automated digital code/site analysis (${safeTier}), delivered immediately on demand.`,
    service_date: serviceDate,
    cancellation_policy_disclosure: 'Published at https://gatetest.io/legal/refunds and https://gatetest.io/legal/terms (and full compendium at /legal-compendium).',
    cancellation_rebuttal: assessment.recommendedAction,
    chain_integrity_disclosure: CHAIN_INTEGRITY_DISCLOSURE,
    consent_receipt: consentMeta ? { at: formatIso(consent.created_at ?? consent.createdAt), ...consentMeta, rowHash: consent.row_hash || consent.rowHash || null } : null,
    access_activity_log: activityLog, markdown,
  };
}

module.exports = {
  EVIDENCE_ACTIONS, DELIVERY_ACTIONS, CUSTOMER_DELIVERY_ACTIONS, SYSTEM_DELIVERY_ACTIONS,
  FORBIDDEN_PRIVACY_KEYS, PII_HASH_KEYS, SAFE_METADATA_KEYS, EU_UK_JURISDICTIONS, CHAIN_INTEGRITY_DISCLOSURE,
  hashEvidenceField, sanitizeEvidenceMetadata, evaluateRefundEligibility, buildDisputeEvidencePacket,
};
