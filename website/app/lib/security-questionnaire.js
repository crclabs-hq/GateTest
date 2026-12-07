'use strict';
/**
 * Shared validator and summary helper for website/app/data/security-questionnaire.json (GT-F.57).
 */
const fs = require('node:fs');
const path = require('node:path');

const VALID_STATUSES = Object.freeze(['available', 'partial', 'not_available']);
const VALID_STATUS_SET = new Set(VALID_STATUSES);
const REQUIRED_UNBUILT_IDS = Object.freeze([
  'soc2-type-2', 'iso-27001', 'saml-sso', 'customer-managed-kms', 'hipaa-baa',
]);

const CERT_CLAIM_RE = /\bSOC\s?2\b|\bpen(?:etration)?[- ]?test(?:ing|s)?\b|\bISO(?:\/IEC)?\s*27001\b|\bHIPAA\s+(?:BAA|Business\s+Associate\s+Agreement)\b/i;
const NEGATION_RE = /\b(no|not|never|neither|nor|without)\b/i;

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel.trim() || path.isAbsolute(rel) || rel.includes('\\')) return false;
  return rel.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..');
}

function unnegatedCertClaims(text) {
  if (typeof text !== 'string') return [];
  return text.split(/(?<=[.!?])\s+|\n/).filter((s) => CERT_CLAIM_RE.test(s) && !NEGATION_RE.test(s));
}

function summarizeQuestionnaire(data) {
  const counts = { available: 0, partial: 0, not_available: 0, total: 0 };
  for (const row of Array.isArray(data && data.rows) ? data.rows : []) {
    if (row && VALID_STATUS_SET.has(row.status)) { counts[row.status] += 1; counts.total += 1; }
  }
  return counts;
}

function validateSecurityQuestionnaire(data, opts = {}) {
  const repoRoot = opts.repoRoot || path.resolve(__dirname, '..', '..', '..');
  const existsSync = opts.existsSync || fs.existsSync;
  const errors = [];

  if (!data || typeof data !== 'object') {
    return { valid: false, errors: ['questionnaire must be an object'], counts: summarizeQuestionnaire(null) };
  }
  if (typeof data.schemaVersion !== 'number' || data.schemaVersion < 1) errors.push('schemaVersion must be a positive number');
  if (typeof data.lastVerified !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.lastVerified)) errors.push('lastVerified must be an ISO YYYY-MM-DD date');
  if (!Array.isArray(data.categories) || data.categories.length === 0) errors.push('categories must be a non-empty array');
  if (!Array.isArray(data.rows) || data.rows.length === 0) errors.push('rows must be a non-empty array');

  const categoryIds = new Set();
  for (const cat of Array.isArray(data.categories) ? data.categories : []) {
    if (!cat || typeof cat.id !== 'string' || !cat.id.trim()) { errors.push('category missing id'); continue; }
    if (categoryIds.has(cat.id)) errors.push(`duplicate category id: ${cat.id}`);
    categoryIds.add(cat.id);
    if (typeof cat.title !== 'string' || !cat.title.trim()) errors.push(`category ${cat.id} missing title`);
  }

  const seenRowIds = new Set();
  for (const row of Array.isArray(data.rows) ? data.rows : []) {
    const id = row && typeof row.id === 'string' ? row.id : '<missing>';
    if (!row || typeof row.id !== 'string' || !row.id.trim()) { errors.push('row missing id'); continue; }
    if (seenRowIds.has(id)) errors.push(`duplicate row id: ${id}`);
    seenRowIds.add(id);

    if (!categoryIds.has(row.category)) errors.push(`row ${id}: unknown category "${row.category}"`);
    if (!VALID_STATUS_SET.has(row.status)) errors.push(`row ${id}: invalid status "${row.status}"`);
    if (typeof row.question !== 'string' || !row.question.trim()) errors.push(`row ${id}: missing question`);
    if (typeof row.answer !== 'string' || !row.answer.trim()) errors.push(`row ${id}: missing answer`);

    if (!Array.isArray(row.codeEvidence)) {
      errors.push(`row ${id}: codeEvidence must be an array`);
    } else {
      if ((row.status === 'available' || row.status === 'partial') && row.codeEvidence.length === 0) {
        errors.push(`row ${id}: status "${row.status}" requires at least 1 codeEvidence path`);
      }
      for (const rel of row.codeEvidence) {
        if (!isSafeRelativePath(rel)) { errors.push(`row ${id}: invalid codeEvidence path "${String(rel)}"`); continue; }
        if (!existsSync(path.join(repoRoot, rel))) errors.push(`row ${id}: codeEvidence path does not exist on disk: ${rel}`);
      }
    }
    if (unnegatedCertClaims(row.answer).length > 0) errors.push(`row ${id}: unnegated certification/attestation claim (SOC 2, ISO 27001, HIPAA BAA, or penetration-test) in answer`);
  }

  return { valid: errors.length === 0, errors, counts: summarizeQuestionnaire(data) };
}

module.exports = { VALID_STATUSES, REQUIRED_UNBUILT_IDS, unnegatedCertClaims, summarizeQuestionnaire, validateSecurityQuestionnaire };
