'use strict';

/**
 * First-party, server-side Refund-Eligibility Evaluator, Anti-Keylogging
 * Metadata Sanitiser, and Stripe Chargeback Dispute Evidence Packet Builder.
 * Never logs raw keystrokes, DOM inputs, passwords, source code, or raw PII.
 */
const crypto = require('node:crypto');

const EVIDENCE_ACTIONS = Object.freeze({
  CONSENT_ACCEPTED: 'legal.consent_accepted',
  AUTH_VERIFIED: 'scan.auth_verified',
  SCAN_STARTED: 'scan.started',
  SCAN_COMPLETED: 'scan.completed',
  SCAN_FAILED: 'scan.failed',
  REPORT_VIEWED: 'report.viewed',
  REPORT_DOWNLOADED: 'report.downloaded',
  REPORT_EMAIL_DELIVERED: 'report.email_delivered',
  REPORT_GIT_POSTED: 'report.git_posted',
  MCP_API_CALLED: 'mcp.api_called',
});

const DELIVERY_ACTIONS = new Set([
  EVIDENCE_ACTIONS.REPORT_VIEWED,
  EVIDENCE_ACTIONS.REPORT_DOWNLOADED,
  EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED,
  EVIDENCE_ACTIONS.REPORT_GIT_POSTED,
  EVIDENCE_ACTIONS.MCP_API_CALLED,
]);

const FORBIDDEN_PRIVACY_KEYS = new Set([
  'keystrokes', 'keystroke', 'keydown', 'keyup', 'rawinput', 'inputtext', 'formtext',
  'domsnapshot', 'sessionreplay', 'password', 'passwd', 'secret', 'apikey', 'token',
  'sourcecode', 'code', 'filecontent', 'cookie', 'cookies', 'cardnumber', 'cvv', 'cvc', 'pan',
]);

const SAFE_METADATA_KEYS = new Set([
  'policyVersion', 'policySetDate', 'b2bInTrade', 'immediateDeliveryConsent',
  'targetAuthorised', 'checkoutSessionId', 'authMethod', 'targetType', 'tier',
  'modulesCount', 'findingsCount', 'verdict', 'commitSha', 'failureOrigin',
  'channel', 'format', 'providerMessageId', 'gitHost', 'artifactType',
  'externalRef', 'toolName', 'jurisdiction', 'amountCents', 'currency',
  'ipHash', 'emailHash', 'userAgentHash', 'targetHash',
]);

const HASH_ON_INGEST = Object.freeze({ ip: 'ipHash', email: 'emailHash', userAgent: 'userAgentHash', target: 'targetHash' });
const BILLING_ERROR_REASONS = new Set(['duplicate_charge', 'wrong_amount', 'unauthorised_charge']);
const EU_UK_JURISDICTIONS = new Set(['EU', 'UK', 'GB', 'DE', 'FR', 'NL', 'IE', 'ES', 'IT', 'SE', 'PL', 'BE', 'AT', 'DK', 'FI', 'PT', 'CZ', 'RO', 'GR', 'HU', 'NO', 'IS', 'LI']);
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const ABUSE_THRESHOLD = 2;

function hashEvidenceField(domain, value) {
  return crypto.createHash('sha256').update(`gt-evidence:${domain}:${String(value).trim().toLowerCase()}`).digest('hex').slice(0, 32);
}

function sanitizeEvidenceMetadata(raw, { strict = true } = {}) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('evidence metadata must be a plain object');
  }
  const clean = {};
  for (const [key, val] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_PRIVACY_KEYS.has(lower)) {
      if (strict) throw new Error(`forbidden evidence field "${key}": raw keystrokes, secrets, PII, and source code must never be logged`);
      continue;
    }
    if (val === undefined || val === null) continue;
    if (Object.prototype.hasOwnProperty.call(HASH_ON_INGEST, key)) {
      if (typeof val === 'string' && val.trim().length > 0) clean[HASH_ON_INGEST[key]] = hashEvidenceField(key, val);
      continue;
    }
    if (!SAFE_METADATA_KEYS.has(key)) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      clean[key] = typeof val === 'string' ? val.slice(0, 200) : val;
    }
  }
  return clean;
}

function parseTs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function evaluateRefundEligibility(events, claim = {}) {
  const list = Array.isArray(events) ? events : [];
  const claimReason = typeof claim.reason === 'string' ? claim.reason.trim().toLowerCase() : 'unspecified';
  const jurisdiction = typeof claim.jurisdiction === 'string' ? claim.jurisdiction.trim().toUpperCase() : '';
  const priorFalseClaims = Number.isInteger(claim.priorFalseNonDeliveryClaims) ? claim.priorFalseNonDeliveryClaims : 0;
  const nowMs = parseTs(claim.requestedAt) ?? Date.now();

  const consentEvent = list.find((e) => e && e.action === EVIDENCE_ACTIONS.CONSENT_ACCEPTED) || null;
  const completedEvent = list.find((e) => e && e.action === EVIDENCE_ACTIONS.SCAN_COMPLETED) || null;
  const failedEvent = list.find((e) => e && e.action === EVIDENCE_ACTIONS.SCAN_FAILED) || null;
  const deliveryEvents = list.filter((e) => e && DELIVERY_ACTIONS.has(e.action));

  const deliveryProof = deliveryEvents.map((e) => ({
    action: e.action,
    at: e.created_at || e.createdAt || null,
    channel: (e.metadata && e.metadata.channel) || e.action,
    format: (e.metadata && e.metadata.format) || null,
    externalRef: (e.metadata && (e.metadata.externalRef || e.metadata.providerMessageId)) || null,
    rowHash: e.row_hash || e.rowHash || null,
  }));

  const delivered = Boolean(completedEvent && deliveryEvents.length > 0);
  const abuseFlag = delivered && claimReason === 'non_delivery' && priorFalseClaims >= ABUSE_THRESHOLD;
  const b2bInTrade = Boolean((consentEvent && consentEvent.metadata && consentEvent.metadata.b2bInTrade === true) || claim.b2bInTrade === true);
  const immediateConsent = Boolean(consentEvent && consentEvent.metadata && consentEvent.metadata.immediateDeliveryConsent === true);
  const summary = { delivered, b2bInTrade, immediateConsent, deliveryCount: deliveryProof.length };

  if (BILLING_ERROR_REASONS.has(claimReason)) {
    return {
      decision: 'QUALIFIES_REFUND',
      reason: 'BILLING_ERROR_ALWAYS_CORRECTED',
      recommendedAction: 'Refund disputed billing error via Stripe within 3 business days.',
      policyRef: '/legal/refunds#billing-errors',
      abuseFlag: false,
      summary,
      deliveryProof,
    };
  }

  if (!delivered) {
    const failureOrigin = (failedEvent && failedEvent.metadata && failedEvent.metadata.failureOrigin) || 'gatetest_fault';
    const failSummary = { ...summary, failureOrigin };
    if (failureOrigin === 'external_access') {
      return {
        decision: 'QUALIFIES_RERUN_ONLY',
        reason: 'EXTERNAL_CAUSE_RERUN_ONLY',
        recommendedAction: 'Offer one free re-run once repository/site access is restored (no cash refund unless consumer law requires).',
        policyRef: '/legal/refunds#scan-did-not-complete',
        abuseFlag: false,
        summary: failSummary,
        deliveryProof: [],
      };
    }
    if (claim.priorRerunFailed === true) {
      return {
        decision: 'QUALIFIES_REFUND',
        reason: 'NON_DELIVERED_RERUN_FAILED',
        recommendedAction: 'Issue full refund via Stripe because GateTest could not complete the re-run within a reasonable time.',
        policyRef: '/legal/refunds#scan-did-not-complete',
        abuseFlag: false,
        summary: failSummary,
        deliveryProof: [],
      };
    }
    return {
      decision: 'QUALIFIES_RERUN_ONLY',
      reason: 'NON_DELIVERED_RERUN_FIRST',
      recommendedAction: 'Fix the fault and re-run the scan at no cost first; refund only if a re-run cannot be provided.',
      policyRef: '/legal/refunds#scan-did-not-complete',
      abuseFlag: false,
      summary: failSummary,
      deliveryProof: [],
    };
  }

  if (b2bInTrade) {
    return {
      decision: 'DOES_NOT_QUALIFY',
      reason: 'DELIVERED_FINAL_B2B_CGA_FTA_EXCLUDED',
      recommendedAction: 'Decline refund citing delivered digital service + NZ CGA s 43 / FTA s 5D B2B contracting-out; attach Dispute Evidence Packet if charged back.',
      policyRef: '/legal/refunds#scan-delivered-no-refund',
      abuseFlag,
      summary,
      deliveryProof,
    };
  }

  if (claimReason === 'statutory_substantial_failure') {
    return {
      decision: 'HUMAN_LEGAL_REVIEW',
      reason: 'CONSUMER_STATUTORY_REMEDY_CHECK',
      recommendedAction: 'Route to human support/counsel to verify NZ CGA 1993 / ACL / UK CRA statutory guarantee claim.',
      policyRef: '/legal/refunds#your-legal-rights',
      abuseFlag,
      summary,
      deliveryProof,
    };
  }

  const purchaseMs = parseTs((consentEvent && (consentEvent.created_at || consentEvent.createdAt)) || (completedEvent && (completedEvent.created_at || completedEvent.createdAt)));
  const within14Days = purchaseMs !== null && (nowMs - purchaseMs) <= FOURTEEN_DAYS_MS;
  if (EU_UK_JURISDICTIONS.has(jurisdiction) && within14Days && !immediateConsent) {
    return {
      decision: 'HUMAN_LEGAL_REVIEW',
      reason: 'EU_UK_WITHDRAWAL_WAIVER_MISSING',
      recommendedAction: 'EU/UK consumer within 14 days without logged affirmative immediate-delivery waiver: verify withdrawal right before declining.',
      policyRef: '/legal/refunds#your-legal-rights',
      abuseFlag: false,
      summary,
      deliveryProof,
    };
  }

  return {
    decision: 'DOES_NOT_QUALIFY',
    reason: 'DELIVERED_FINAL_WITH_CONSENT',
    recommendedAction: 'Decline refund citing completed scan, verified delivery proof, and accepted Refund Policy; attach Dispute Evidence Packet if charged back.',
    policyRef: '/legal/refunds#scan-delivered-no-refund',
    abuseFlag,
    summary,
    deliveryProof,
  };
}

function buildDisputeEvidencePacket(events, meta = {}) {
  const list = Array.isArray(events) ? events : [];
  const assessment = evaluateRefundEligibility(list, meta);
  const consent = list.find((e) => e && e.action === EVIDENCE_ACTIONS.CONSENT_ACCEPTED) || null;
  const completed = list.find((e) => e && e.action === EVIDENCE_ACTIONS.SCAN_COMPLETED) || null;
  const activityLog = list.map((e) => ({
    timestamp: e.created_at || e.createdAt || null,
    action: e.action,
    resourceId: e.resource_id || e.resourceId || meta.scanId || null,
    metadata: sanitizeEvidenceMetadata(e.metadata || {}, { strict: false }),
    rowHash: e.row_hash || e.rowHash || null,
  }));

  const serviceDate = (completed && (completed.created_at || completed.createdAt)) || null;
  const consentMeta = consent ? sanitizeEvidenceMetadata(consent.metadata || {}, { strict: false }) : null;
  const deliveryLines = assessment.deliveryProof.map(
    (d) => `- ${d.at || 'recorded'}: ${d.action} (channel=${d.channel}${d.format ? `, format=${d.format}` : ''}${d.externalRef ? `, ref=${d.externalRef}` : ''}, sha256=${d.rowHash || 'n/a'})`,
  );

  const markdown = [
    `# GateTest Dispute Evidence Packet (${meta.scanId || 'scan'})`,
    `- **Decision:** ${assessment.decision} (${assessment.reason})`,
    `- **Tier / Product:** ${meta.tier || (completed && completed.metadata && completed.metadata.tier) || 'GateTest Hosted Scan'}`,
    `- **Service Completed At:** ${serviceDate || 'not completed'}`,
    `- **Policy Reference:** ${assessment.policyRef}`,
    `- **Abuse Pattern Flag:** ${assessment.abuseFlag ? 'YES (repeated false non-delivery claims)' : 'No'}`,
    '',
    '## 1. Affirmative Consent Receipt',
    consentMeta
      ? `- Accepted at ${consent.created_at || consent.createdAt || 'recorded'} | policyVersion=${consentMeta.policyVersion || 'current'} | b2bInTrade=${Boolean(consentMeta.b2bInTrade)} | immediateDeliveryConsent=${Boolean(consentMeta.immediateDeliveryConsent)} | targetAuthorised=${Boolean(consentMeta.targetAuthorised)} | rowHash=${consent.row_hash || consent.rowHash || 'n/a'}`
      : '- No clickwrap consent event recorded for this scan ID.',
    '',
    '## 2. Server-Side Delivery & Consumption Proof (Zero Keystroke Logging)',
    ...(deliveryLines.length ? deliveryLines : ['- No delivery events recorded.']),
    '',
    '## 3. Rebuttal Summary',
    assessment.recommendedAction,
  ].join('\n');

  return {
    schemaVersion: '1.0',
    scanId: meta.scanId || null,
    decision: assessment.decision,
    reason: assessment.reason,
    abuseFlag: assessment.abuseFlag,
    product_description: `GateTest automated digital code/site analysis (${meta.tier || 'hosted scan'}), delivered immediately on demand.`,
    service_date: serviceDate,
    cancellation_policy_disclosure: 'Published at https://gatetest.io/legal/refunds and https://gatetest.io/legal/terms (and full compendium at /legal/full-text).',
    cancellation_rebuttal: assessment.recommendedAction,
    consent_receipt: consentMeta ? { at: consent.created_at || consent.createdAt || null, ...consentMeta, rowHash: consent.row_hash || consent.rowHash || null } : null,
    access_activity_log: activityLog,
    markdown,
  };
}

module.exports = {
  EVIDENCE_ACTIONS,
  DELIVERY_ACTIONS,
  FORBIDDEN_PRIVACY_KEYS,
  SAFE_METADATA_KEYS,
  hashEvidenceField,
  sanitizeEvidenceMetadata,
  evaluateRefundEligibility,
  buildDisputeEvidencePacket,
};
