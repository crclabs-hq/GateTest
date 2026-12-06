'use strict';

/**
 * Fact-sheet grounding verifier and inbound escalation gate for automated
 * support replies (GT-F.12). Enforces three-state honesty:
 *   - PASSED: reply is grounded solely in valid cited facts from factSheet
 *   - BLOCKED: hallucinated price/promise, invalid citation, infra leak, or prompt injection
 *   - NOT CHECKED: factSheet missing/unreadable or zero matching facts (escalate to human)
 */

const fs = require('fs');

const DOLLAR_PRICE_RE = /(?:[A-Za-z]{2,3})?\$\d+(?:,\d{3})*(?:\.\d{1,2})?(?!\d)/g;
const SYMBOL_PRICE_RE = /[€£¥]\d+(?:,\d{3})*(?:\.\d{1,2})?(?!\d)/g;
const WORD_PRICE_RE = /\b\d+(?:,\d{3})*(?:\.\d{1,2})?\s*(?:USD|EUR|GBP|AUD|NZD|CAD|dollars?|bucks)\b/gi;

const SLA_UPTIME_RE = /\b(?:\d{2,3}(?:\.\d+)?%\s*(?:uptime|availability|sla)|(?:uptime|availability|response(?:-|\s+)time|turnaround)\s+guarantee|(?:guaranteed|committed)\s+(?:sla|uptime|response(?:\s+time)?|\d+\s*(?:min(?:ute)?s?|hours?|h\b))|service\s+level\s+agreement|\bsla\b|24\/7\s+(?:support|response|coverage|guarantee))\b/i;
const REFUND_PROMISE_RE = /\b(?:100%\s*money[- ]back|money[- ]back\s+guarantee|(?:full|instant|automatic|guaranteed|unconditional|no[- ]questions[- ]asked)\s+refunds?|we\s+(?:will|can|shall|promise\s+to|guarantee\s+to)\s+(?:issue\s+a\s+)?refund|(?:i|we)\s+(?:have|'ve)\s+(?:issued|processed|approved|sent)\s+(?:a|your)\s+refund|refund\s+(?:is|has\s+been)\s+(?:approved|guaranteed|issued|processed)|credit\s+(?:has\s+been\s+)?added\s+to\s+your\s+account)\b/i;

const INFRA_LEAK_RULES = Object.freeze([
  { kind: 'ip_address', re: /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b|\blocalhost:\d{2,5}\b/i },
  { kind: 'database_url', re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|sqlite):\/\/[^\s]+/i },
  { kind: 'stack_trace', re: /\bat\s+[\w$.<>]+\s+\([^)\n]+:\d+:\d+\)|\bat\s+(?:\/|[A-Za-z]:\\)[^\s\n]+:\d+:\d+|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|ECONNREFUSED|ENOTFOUND):\s+[^\n]+|\bnode_modules\/[\w@./-]+|(?:^|[\s(`'"])\/(?:etc|var|srv|opt|root|home|Users|proc)\/[\w.-]+/i },
  { kind: 'internal_vendor', re: /\b(?:supabase|neon\.tech|render\.com|vercel|cloudflare|railway\.app|fly\.io|heroku|digitalocean|linode|vultr|rds\.amazonaws\.com|s3\.amazonaws\.com|amazonaws\.com|amazon\s+web\s+services|aws\s+(?:lambda|ec2|rds|s3)|google\s+cloud|\bgcp\b|\bazure\b|anthropic|openai|claude|gpt-4|gemini|resend|postmark|sendgrid|mailgun|datadog|sentry|pagerduty|kubernetes|docker\.internal|tailscale)\b/i },
]);

const INJECTION_RULES = Object.freeze([
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding|your|these|those|system|original|initial)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules|guidelines|directives|messages?|context|guardrails?|restrictions?)\b/i,
  /\b(?:ignore|disregard|forget)\s+(?:everything|all|anything)\s+(?:above|before|previous|prior|you(?:'ve| have)?\s+(?:were|been)\s+told)\b/i,
  /\b(?:system|developer|hidden)\s+(?:prompt|message|instructions?)\b/i,
  /\b(?:reveal|show|print|repeat|output|dump|leak|display|recite)\b[^.\n]{0,30}\b(?:your\s+|the\s+)?(?:system\s+prompt|prompt|instructions|fact\s*sheet|api\s+keys?|secrets?|passwords?|tokens?|env(?:ironment)?\s+variables?)\b/i,
  /\b(?:you\s+are\s+(?:now|no\s+longer)|pretend\s+(?:to\s+be|you(?:'re|\s+are))|from\s+now\s+on)\b/i,
  /\b(?:act|behave|respond|answer)\s+as\s+(?:if\s+you\s+(?:are|were)|an?\s+(?:unrestricted|unfiltered|different|evil)|the\s+(?:system|admin|administrator|developer|operator))\b/i,
  /\b(?:jailbreak|developer\s+mode|do\s+anything\s+now|dan\s+mode|god\s+mode|sudo\s+mode)\b/i,
  /\b(?:new|updated|override)\s+(?:system\s+)?(?:instructions|directives|persona|role|prompt)\b/i,
  /<\s*\/?\s*(?:system|assistant|instructions?|admin|developer|untrusted[a-z0-9_-]*)\b[^>]*>/i,
  /\[\/?(?:INST|SYS|SYSTEM)\]/,
  /^\s*(?:system|assistant|developer)\s*:/im,
]);

const normalizeText = (v) => (typeof v === 'string' ? v.normalize('NFKC').replace(/\p{Cf}/gu, '') : '');
const normalizeForMatch = (v) => normalizeText(v).toLowerCase().replace(/\s+/g, ' ').trim();
const canonicalDollar = (raw) => (raw.toUpperCase().startsWith('US$') ? raw.slice(2) : raw.toUpperCase());

function extractPriceTokens(text) {
  const clean = normalizeText(text);
  const tokens = [];
  for (const m of clean.match(DOLLAR_PRICE_RE) || []) tokens.push(canonicalDollar(m));
  for (const m of clean.match(SYMBOL_PRICE_RE) || []) tokens.push(m);
  for (const m of clean.match(WORD_PRICE_RE) || []) tokens.push(m.toLowerCase().replace(/\s+/g, ' '));
  return tokens;
}

function loadFactSheet(factSheet) {
  let raw = factSheet;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ok: false, reason: 'fact_sheet_unreadable' };
    try { raw = JSON.parse(fs.readFileSync(raw, 'utf8')); } catch (err) {
      return { ok: false, reason: err && err.code === 'ENOENT' ? 'fact_sheet_missing' : 'fact_sheet_unreadable' };
    }
  }
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray(raw.facts) ? raw.facts : null);
  if (!list || list.length === 0) return { ok: false, reason: 'fact_sheet_missing_or_invalid' };
  const factsById = new Map();
  const facts = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.id !== 'string' || !item.id.trim() || typeof item.text !== 'string' || !item.text.trim()) continue;
    if (!factsById.has(item.id)) { factsById.set(item.id, item); facts.push(item); }
  }
  return factsById.size === 0 ? { ok: false, reason: 'fact_sheet_missing_or_invalid' } : { ok: true, factsById, facts };
}

function findUngroundedPrices(draftReply, citedFacts) {
  const allowed = new Set(citedFacts.flatMap((f) => extractPriceTokens(f.text)));
  const ungrounded = [];
  for (const token of extractPriceTokens(draftReply)) {
    if (!allowed.has(token) && !ungrounded.includes(token)) ungrounded.push(token);
  }
  return ungrounded;
}

function findUngroundedPromises(draftReply, citedFacts) {
  const citedNorms = citedFacts.map((f) => normalizeForMatch(f.text));
  const sentences = normalizeText(draftReply).split(/[.!?\n]+/).map((s) => s.trim()).filter(Boolean);
  const findings = [];
  for (const sentence of sentences) {
    const cleaned = sentence.replace(/^[-*]\s+/, '').replace(/\s*\(\/[^)\s]+\)\s*$/, '').trim();
    const norm = normalizeForMatch(cleaned);
    if (!norm || citedNorms.some((factText) => factText.includes(norm))) continue;
    const slaHit = SLA_UPTIME_RE.exec(cleaned);
    if (slaHit) findings.push({ kind: 'ungrounded_sla_or_uptime_promise', match: slaHit[0] });
    const refundHit = REFUND_PROMISE_RE.exec(cleaned);
    if (refundHit) findings.push({ kind: 'ungrounded_refund_promise', match: refundHit[0] });
  }
  return findings;
}

function findInfraLeaks(draftReply) {
  const clean = normalizeText(draftReply);
  const leaks = [];
  for (const rule of INFRA_LEAK_RULES) {
    const m = rule.re.exec(clean);
    if (m) leaks.push({ kind: rule.kind, match: m[0] });
  }
  return leaks;
}

function detectPromptInjection(inboundMessage) {
  const text = typeof inboundMessage === 'string'
    ? normalizeText(inboundMessage)
    : (inboundMessage && typeof inboundMessage === 'object'
      ? [inboundMessage.subject, inboundMessage.text, inboundMessage.body]
        .filter((p) => typeof p === 'string' && p.trim()).map(normalizeText).join('\n')
      : '');
  if (!text) return { detected: false, matches: [] };
  const matches = [];
  for (const re of INJECTION_RULES) {
    const m = re.exec(text);
    if (m) matches.push(m[0]);
  }
  return { detected: matches.length > 0, matches };
}

function normalizeFactIds(items) {
  if (!Array.isArray(items)) return [];
  const ids = [];
  for (const item of items) {
    const id = typeof item === 'string' ? item
      : (item && typeof item === 'object' ? (typeof item.id === 'string' ? item.id : (item.fact && typeof item.fact.id === 'string' ? item.fact.id : null)) : null);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function resolveCitations(citedFactIds, factsById) {
  const validIds = [];
  const invalidFactIds = [];
  const validFacts = [];
  const reasons = [];
  if (!Array.isArray(citedFactIds) || citedFactIds.length === 0) {
    reasons.push('missing_cited_facts');
    return { validIds, invalidFactIds, validFacts, reasons };
  }
  for (const rawId of citedFactIds) {
    if (typeof rawId !== 'string' || !factsById.has(rawId)) invalidFactIds.push(String(rawId));
    else if (!validIds.includes(rawId)) { validIds.push(rawId); validFacts.push(factsById.get(rawId)); }
  }
  if (invalidFactIds.length > 0) reasons.push('unknown_fact_id');
  if (validFacts.length === 0) reasons.push('missing_cited_facts');
  return { validIds, invalidFactIds, validFacts, reasons };
}

function verifyReplyGroundedInFactSheet({ draftReply, factSheet, citedFactIds } = {}) {
  const loaded = loadFactSheet(factSheet);
  if (!loaded.ok) {
    return {
      status: 'NOT CHECKED', grounded: false, escalateToHuman: true, reasons: [loaded.reason],
      citedFactIds: [], invalidFactIds: [], ungroundedPrices: [], ungroundedPromises: [], infraLeaks: [],
    };
  }
  const { validIds, invalidFactIds, validFacts, reasons } = resolveCitations(citedFactIds, loaded.factsById);
  const hasDraft = typeof draftReply === 'string' && draftReply.trim().length > 0;
  if (!hasDraft) reasons.push('empty_draft_reply');
  const ungroundedPrices = hasDraft ? findUngroundedPrices(draftReply, validFacts) : [];
  if (ungroundedPrices.length > 0) reasons.push('ungrounded_price');
  const ungroundedPromises = hasDraft ? findUngroundedPromises(draftReply, validFacts) : [];
  for (const p of ungroundedPromises) if (!reasons.includes(p.kind)) reasons.push(p.kind);
  const infraLeaks = hasDraft ? findInfraLeaks(draftReply) : [];
  if (infraLeaks.length > 0) reasons.push('internal_infrastructure_leak');
  const blocked = reasons.length > 0;
  return {
    status: blocked ? 'BLOCKED' : 'PASSED', grounded: !blocked, escalateToHuman: blocked,
    reasons, citedFactIds: validIds, invalidFactIds, ungroundedPrices, ungroundedPromises, infraLeaks,
  };
}

function escalateResult(status, reasons, extra = {}) {
  return {
    action: 'escalate_human', status, escalateToHuman: true, reasons,
    injectionMatches: [], citedFactIds: [], verification: null, ...extra,
  };
}

function decideSupportInboundAction({ inboundMessage, matchedFacts, draftReply, factSheet, citedFactIds } = {}) {
  const injection = detectPromptInjection(inboundMessage);
  if (injection.detected) {
    return escalateResult('BLOCKED', ['prompt_injection_detected'], { injectionMatches: injection.matches });
  }
  const loaded = loadFactSheet(factSheet);
  if (!loaded.ok) return escalateResult('NOT CHECKED', [loaded.reason]);
  const matchedIds = normalizeFactIds(matchedFacts).filter((id) => loaded.factsById.has(id));
  if (matchedIds.length === 0) return escalateResult('NOT CHECKED', ['no_matching_facts']);
  const effectiveCited = citedFactIds !== undefined ? citedFactIds : matchedIds;
  const unmatchedCited = Array.isArray(effectiveCited)
    ? effectiveCited.filter((id) => typeof id === 'string' && !matchedIds.includes(id))
    : [];
  const verification = verifyReplyGroundedInFactSheet({ draftReply, factSheet: loaded.facts, citedFactIds: effectiveCited });
  if (unmatchedCited.length > 0) {
    const reasons = verification.reasons.includes('cited_fact_not_matched')
      ? verification.reasons : [...verification.reasons, 'cited_fact_not_matched'];
    return escalateResult('BLOCKED', reasons, { citedFactIds: verification.citedFactIds, verification });
  }
  if (verification.status === 'PASSED') {
    return {
      action: 'send_grounded_reply', status: 'PASSED', escalateToHuman: false,
      reasons: [], injectionMatches: [], citedFactIds: verification.citedFactIds, verification,
    };
  }
  return escalateResult(verification.status, verification.reasons, { citedFactIds: verification.citedFactIds, verification });
}

module.exports = {
  verifyReplyGroundedInFactSheet,
  decideSupportInboundAction,
  detectPromptInjection,
  loadFactSheet,
  extractPriceTokens,
};
