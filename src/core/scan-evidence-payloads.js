'use strict';

/**
 * Pure payload builders & privacy-safe actor helpers for GT-C.2 evidence callers.
 * Keeps `website/` wrappers thin and guarantees:
 *  - PII fields (`email`, `ip`, `userAgent`, `target`) are passed ONLY when
 *    `GATETEST_EVIDENCE_HMAC_SECRET` (>= 16 chars) is configured so
 *    `sanitizeEvidenceMetadata(..., { strict: true })` never throws in dev/test
 *    and never persists raw PII or unsalted hashes.
 *  - `REPORT_VIEWED` / `REPORT_DOWNLOADED` strictly require a verified customer
 *    actor (never `system`, `admin`, `anonymous`, or raw email addresses).
 *  - `SCAN_STARTED` / `SCAN_COMPLETED` / `SCAN_FAILED` / `REPORT_EMAIL_DELIVERED`
 *    use `actor: 'system'`.
 */

const { EVIDENCE_ACTIONS, hashEvidenceField } = require('./refund-eligibility');
const { buildSarifReport } = require('./sarif-builder');

const SARIF_LEVELS = { error: 'error', blocking: 'error', warning: 'warning', warn: 'warning', info: 'note', note: 'note' };

const MIN_HMAC_SECRET_LEN = 16;
const NON_CUSTOMER_ACTOR_RE = /^(?:system|sys|admin|support|staff|internal|bot|anonymous|anon|unknown|guest|cron|worker|medic)(?:[:/_\s-].*)?$/i;
const CUSTOMER_ACCESS_ACTIONS = new Set([EVIDENCE_ACTIONS.REPORT_VIEWED, EVIDENCE_ACTIONS.REPORT_DOWNLOADED]);
const INVALID_REPO_URL_RE = /^Invalid .*repository URL/i;
const SAFE_ID_CHARS_RE = /[^a-zA-Z0-9._:-]/g;

function hasEvidenceHmacSecret(hmacSecret) {
  const secret = typeof hmacSecret === 'string' ? hmacSecret : (process.env.GATETEST_EVIDENCE_HMAC_SECRET || '');
  return secret.trim().length >= MIN_HMAC_SECRET_LEN;
}

function isCustomerActor(actor) {
  if (typeof actor !== 'string') return false;
  const trimmed = actor.trim();
  if (!trimmed || trimmed.includes('@')) return false;
  return !NON_CUSTOMER_ACTOR_RE.test(trimmed);
}

function cleanHandle(val, max = 96) {
  if (typeof val !== 'string') return '';
  return val.trim().replace(SAFE_ID_CHARS_RE, '').slice(0, max);
}

/**
 * Resolve a privacy-safe, deterministic customer actor (NEVER `system`, NEVER raw email).
 * Prefers opaque `accountId`, then HMAC-keyed email hash (when secret is configured),
 * then verified `login`, then an opaque authenticated `sessionId`.
 */
function resolveCustomerActor({ accountId, email, login, sessionId, hmacSecret } = {}) {
  if (isCustomerActor(accountId)) return accountId.trim();
  if (typeof email === 'string' && email.trim() && hasEvidenceHmacSecret(hmacSecret)) {
    return `customer:${hashEvidenceField('email', email, { hmacSecret })}`;
  }
  const safeLogin = cleanHandle(login);
  if (safeLogin && isCustomerActor(`customer:${safeLogin}`)) return `customer:${safeLogin.toLowerCase()}`;
  const safeSession = cleanHandle(sessionId);
  if (safeSession && isCustomerActor(`session:${safeSession}`)) return `session:${safeSession}`;
  return null;
}

/** Attach non-null base fields and (only when HMAC secret is configured) hash-on-ingest PII fields. */
function withOptionalPii(base, pii, { hmacSecret } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(base || {})) {
    if (v !== undefined && v !== null && v !== '') out[k] = v;
  }
  if (pii && typeof pii === 'object' && hasEvidenceHmacSecret(hmacSecret)) {
    for (const key of ['email', 'ip', 'userAgent', 'target']) {
      if (typeof pii[key] === 'string' && pii[key].trim().length > 0) out[key] = pii[key].trim();
    }
  }
  return out;
}

const NOT_RUN_STATUSES = new Set(['skipped', 'pending', 'running', 'error', 'timeout', 'not_checked', 'deferred']);

function isModuleNotRun(m) {
  if (!m || typeof m !== 'object') return true;
  if (Boolean(m.skipped) || Boolean(m.crashed) || Boolean(m.notChecked)) return true;
  return typeof m.status === 'string' && NOT_RUN_STATUSES.has(m.status.toLowerCase());
}

function isRanModule(m) {
  if (isModuleNotRun(m)) return false;
  const st = typeof m.status === 'string' ? m.status.toLowerCase() : '';
  return st === 'passed' || st === 'failed';
}

function verdictOfScanResult(result) {
  if (!result || typeof result !== 'object') return 'NOT_CHECKED';
  const gate = result.engineMeta && typeof result.engineMeta.gateStatus === 'string'
    ? result.engineMeta.gateStatus.trim().toUpperCase()
    : '';
  const rc = result.readCoverage && typeof result.readCoverage === 'object' ? result.readCoverage : null;
  const rcIntended = rc ? Number(rc.intended) || 0 : 0;
  const rcUnread = rc ? Number(rc.unread) || 0 : 0;
  if (gate === 'NOT_CHECKED' || result.notChecked || (rcIntended > 0 && rcUnread >= rcIntended)) return 'NOT_CHECKED';
  const mods = Array.isArray(result.modules) ? result.modules : [];
  if (mods.length === 0) return 'NOT_CHECKED';
  const ranMods = mods.filter(isRanModule);
  if (ranMods.length === 0) return 'NOT_CHECKED';
  const hasBlocking = gate === 'BLOCKED' || (Number(result.totalIssues) || 0) > 0 || ranMods.some((m) => String(m.status).toLowerCase() === 'failed');
  if (hasBlocking) return 'BLOCKED';
  const isPartial = gate === 'PARTIAL' || ranMods.length < mods.length || Boolean(result.coverageTruncated) || rcUnread > 0;
  if (isPartial) return 'PARTIAL';
  return gate || 'PASSED';
}

function isDeliveredScanResult(result) {
  return Boolean(result && result.status === 'complete' && !result.error && verdictOfScanResult(result) !== 'NOT_CHECKED');
}

function isCheckedStoredScan(scan) {
  if (!scan || typeof scan !== 'object' || !scan.id) return false;
  if (scan.status !== 'completed' && scan.status !== 'complete') return false;
  let results = scan.results;
  if (typeof results === 'string') {
    try { results = JSON.parse(results); } catch { results = null; } // error-ok — unparseable results fail closed as not checked
  }
  if (!results || typeof results !== 'object') return false;
  const gate = !Array.isArray(results)
    ? String((results.engineMeta && results.engineMeta.gateStatus) || results.gateStatus || '').trim().toUpperCase()
    : '';
  if (gate === 'NOT_CHECKED' || (!Array.isArray(results) && results.checked === 'not_checked')) return false;
  const mods = Array.isArray(results)
    ? results
    : Array.isArray(results.modules)
      ? results.modules
      : Array.isArray(results.results)
        ? results.results
        : null;
  if (mods !== null) return mods.some(isRanModule);
  return Array.isArray(results.findings) && results.findings.length > 0;
}

function failureOriginOfScanResult(result, { notReadable = false } = {}) {
  if (notReadable) return 'external_access';
  const reason = result && typeof result.notCheckedReason === 'string' ? result.notCheckedReason : '';
  if (reason === 'gitlab:not-accessible') return 'external_access';
  if (reason.startsWith('git-host:') && reason !== 'git-host:server_credential_rejected') return 'external_access';
  if (result && typeof result.error === 'string' && INVALID_REPO_URL_RE.test(result.error)) return 'external_access';
  return 'gatetest_fault';
}

function normalizeScanId(scanId) {
  if (typeof scanId !== 'string' && typeof scanId !== 'number') return null;
  const s = String(scanId).trim();
  return s.length > 0 ? s : null;
}

function buildScanStartedEvent({ scanId, tier, target, email, hmacSecret } = {}) {
  const resourceId = normalizeScanId(scanId);
  if (!resourceId) return null;
  return {
    actor: 'system',
    action: EVIDENCE_ACTIONS.SCAN_STARTED,
    resourceType: 'scan',
    resourceId,
    metadata: withOptionalPii({ tier: typeof tier === 'string' ? tier : undefined }, { target, email }, { hmacSecret }),
  };
}

function buildScanCompletedEvent({ scanId, tier, result, target, email, hmacSecret } = {}) {
  const resourceId = normalizeScanId(scanId);
  if (!resourceId) return null;
  const verdict = verdictOfScanResult(result);
  if (verdict === 'NOT_CHECKED') return null;
  const modulesCount = Array.isArray(result && result.modules)
    ? result.modules.length
    : (Number.isFinite(result && result.totalModules) ? result.totalModules : 0);
  const findingsCount = Number.isFinite(result && result.totalIssues) ? result.totalIssues : 0;
  return {
    actor: 'system',
    action: EVIDENCE_ACTIONS.SCAN_COMPLETED,
    resourceType: 'scan',
    resourceId,
    metadata: withOptionalPii(
      { tier: typeof tier === 'string' ? tier : undefined, verdict, modulesCount, findingsCount },
      { target, email },
      { hmacSecret },
    ),
  };
}

function buildScanFailedEvent({ scanId, tier, result, notReadable = false, target, email, hmacSecret } = {}) {
  const resourceId = normalizeScanId(scanId);
  if (!resourceId) return null;
  return {
    actor: 'system',
    action: EVIDENCE_ACTIONS.SCAN_FAILED,
    resourceType: 'scan',
    resourceId,
    metadata: withOptionalPii(
      { tier: typeof tier === 'string' ? tier : undefined, failureOrigin: failureOriginOfScanResult(result, { notReadable }) },
      { target, email },
      { hmacSecret },
    ),
  };
}

function buildScanOutcomeEvent(opts = {}) {
  return isDeliveredScanResult(opts.result) ? buildScanCompletedEvent(opts) : buildScanFailedEvent(opts);
}

function buildReportEmailDeliveredEvent({ scanId, providerMessageId, email, target, hmacSecret } = {}) {
  const resourceId = normalizeScanId(scanId);
  if (!resourceId) return null;
  return {
    actor: 'system',
    action: EVIDENCE_ACTIONS.REPORT_EMAIL_DELIVERED,
    resourceType: 'scan',
    resourceId,
    metadata: withOptionalPii(
      { channel: 'email', providerMessageId: typeof providerMessageId === 'string' ? providerMessageId : undefined },
      { email, target },
      { hmacSecret },
    ),
  };
}

function buildConsentAcceptedEvent({
  receiptId, scanId, checkoutSessionId, tier, input, account, req, ip: rawIp, userAgent: rawUa, target, hmacSecret,
} = {}) {
  const explicitScanId = normalizeScanId(scanId);
  const normalizedReceiptId = normalizeScanId(receiptId);
  const resourceId = explicitScanId || normalizedReceiptId;
  if (!resourceId) return null;
  const inp = input && typeof input === 'object' ? input : {};
  if (inp.termsAccepted !== true || inp.immediateDeliveryWaiver !== true) return null;
  if (inp.businessInTrade !== 'business' && inp.businessInTrade !== 'consumer') return null;
  const verified = account && account.state === 'verified' ? account : null;
  const actor = verified
    ? (resolveCustomerActor({ email: verified.email, login: verified.login, sessionId: normalizedReceiptId || resourceId, hmacSecret }) || 'anonymous:consent')
    : 'anonymous:consent';
  const reqPii = extractRequestPii(req, rawIp);
  const userAgent = typeof rawUa === 'string' && rawUa.trim() ? rawUa.trim() : reqPii.userAgent;
  const resolvedTarget = (typeof target === 'string' && target.trim())
    || (typeof inp.repoUrl === 'string' && inp.repoUrl.trim())
    || (typeof inp.url === 'string' && inp.url.trim())
    || undefined;
  const jurisdiction = typeof inp.jurisdiction === 'string' && inp.jurisdiction.trim()
    ? inp.jurisdiction.trim().toUpperCase()
    : undefined;
  return {
    actor,
    action: EVIDENCE_ACTIONS.CONSENT_ACCEPTED,
    resourceType: explicitScanId ? 'scan' : 'consent_receipt',
    resourceId,
    metadata: withOptionalPii(
      {
        policyVersion: typeof inp.termsVersion === 'string' ? inp.termsVersion : undefined,
        b2bInTrade: inp.businessInTrade === 'business',
        immediateDeliveryConsent: true,
        tier: typeof tier === 'string' ? tier : undefined,
        checkoutSessionId: typeof checkoutSessionId === 'string' ? checkoutSessionId : undefined,
        externalRef: normalizedReceiptId || undefined,
        jurisdiction,
      },
      { email: verified && verified.email, ip: reqPii.ip, userAgent, target: resolvedTarget },
      { hmacSecret },
    ),
  };
}

function buildReportAccessEvent({ action, actor, scanId, resourceType = 'scan', channel, format, externalRef, email, ip, userAgent, target, hmacSecret } = {}) {
  const resourceId = normalizeScanId(scanId);
  const resolvedType = typeof resourceType === 'string' && resourceType.trim() ? resourceType.trim() : 'scan';
  if (!resourceId || !CUSTOMER_ACCESS_ACTIONS.has(action) || !isCustomerActor(actor)) return null;
  return {
    actor: actor.trim(),
    action,
    resourceType: resolvedType,
    resourceId,
    metadata: withOptionalPii(
      {
        channel: typeof channel === 'string' ? channel : undefined,
        format: typeof format === 'string' ? format : undefined,
        externalRef: typeof externalRef === 'string' ? externalRef : undefined,
      },
      { email, ip, userAgent, target },
      { hmacSecret },
    ),
  };
}

function extractRequestPii(req, ip) {
  const headers = req && req.headers && typeof req.headers.get === 'function' ? req.headers : null;
  const resolvedIp = typeof ip === 'string' && ip.trim() && ip.trim() !== 'unknown' ? ip.trim() : undefined;
  const userAgent = headers ? (headers.get('user-agent') || '').trim() : '';
  return { ip: resolvedIp, userAgent: userAgent || undefined };
}

function authorizeStatusViewer({ viewer, scan, fallbackScanId, hmacSecret } = {}) {
  if (!viewer || viewer.state !== 'verified' || typeof viewer.email !== 'string') return null;
  const viewerEmail = viewer.email.trim().toLowerCase();
  if (!viewerEmail.includes('@')) return null;
  const ownerEmail = scan && typeof scan.customer_email === 'string' ? scan.customer_email.trim().toLowerCase() : '';
  if (!ownerEmail || ownerEmail !== viewerEmail) return null;
  const actor = resolveCustomerActor({
    email: viewerEmail,
    login: viewer.login,
    sessionId: (scan && (scan.session_id || scan.id)) || fallbackScanId,
    hmacSecret,
  });
  return actor ? { actor, email: viewerEmail } : null;
}

function buildStatusAccessEvent({ action, viewer, scan, fallbackScanId, format, req, ip: rawIp, hmacSecret } = {}) {
  const auth = authorizeStatusViewer({ viewer, scan, fallbackScanId, hmacSecret });
  if (!auth) return null;
  const { ip, userAgent } = extractRequestPii(req, rawIp);
  const scanId = (scan && scan.id) || fallbackScanId;
  return buildReportAccessEvent({
    action, actor: auth.actor, scanId, channel: 'web_ui', format,
    email: auth.email, ip, userAgent, target: scan && scan.repo_url, hmacSecret,
  });
}

function buildStatusViewedEvent(opts = {}) {
  return buildStatusAccessEvent({ ...opts, action: EVIDENCE_ACTIONS.REPORT_VIEWED });
}

function buildStatusDownloadedEvent(opts = {}) {
  return buildStatusAccessEvent({ ...opts, action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, format: opts.format || 'json' });
}

function buildClientReportDownloadedEvent({ email, login, reportId, period, format, req, ip: rawIp, hmacSecret } = {}) {
  if (typeof email !== 'string' || !email.trim().includes('@')) return null;
  const safePeriod = cleanHandle(period, 16) || 'current';
  const safeId = cleanHandle(reportId, 64);
  const resourceId = safeId ? `client:${safeId}:${safePeriod}` : `attribution:${safePeriod}`;
  const actor = resolveCustomerActor({ email, login, sessionId: resourceId, hmacSecret });
  if (!actor) return null;
  const { ip, userAgent } = extractRequestPii(req, rawIp);
  return buildReportAccessEvent({
    action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED,
    actor,
    scanId: resourceId,
    resourceType: 'client_report',
    channel: 'client_report',
    format: typeof format === 'string' ? format : undefined,
    externalRef: safeId || safePeriod,
    email,
    ip,
    userAgent,
    hmacSecret,
  });
}

function buildV1ScanSarif(scanId, response) {
  const findings = response && Array.isArray(response.findings) ? response.findings : [];
  const safeFile = (f) => {
    const raw = (f && typeof f.file === 'string' && f.file.trim()) || (response && typeof response.url === 'string' && response.url.trim()) || 'repository';
    const segs = raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/*/, '').replace(/\\/g, '/')
      .split('/').filter((x) => x && x !== '.' && x !== '..').map((x) => x.replace(/[\x00-\x1f\x7f]/g, ''));
    return segs.length ? segs.join('/') : 'repository';
  };
  return buildSarifReport({
    toolName: 'GateTest',
    items: findings.filter((f) => f && typeof f === 'object'),
    runProperties: { scanId: String(scanId || ''), suite: (response && response.suite) || 'web', checked: (response && response.checked) || 'full' },
    mapItem: (f) => {
      const ruleId = String(f.ruleId || f.rule || f.module || 'gatetest-finding').slice(0, 200);
      const level = SARIF_LEVELS[String(f.severity || '').toLowerCase()] || 'warning';
      const mapped = {
        ruleId,
        ruleText: String(f.title || f.module || ruleId).slice(0, 200),
        level,
        message: String(f.body || f.message || f.title || ruleId).slice(0, 2000),
        uri: safeFile(f),
      };
      if (Number.isInteger(f.line) && f.line > 0) mapped.line = f.line;
      return mapped;
    },
  });
}

function buildAccountExportDownloadedEvents({ account, scanIds, format, req, ip: rawIp, hmacSecret } = {}) {
  if (!account || account.state !== 'verified' || !Array.isArray(scanIds) || scanIds.length === 0) return [];
  const { ip, userAgent } = extractRequestPii(req, rawIp);
  const events = [];
  for (const scanId of scanIds.slice(0, 50)) {
    const actor = resolveCustomerActor({ email: account.email, login: account.login, sessionId: scanId, hmacSecret });
    const ev = actor
      ? buildReportAccessEvent({ action: EVIDENCE_ACTIONS.REPORT_DOWNLOADED, actor, scanId, channel: 'account_export', format, email: account.email, ip, userAgent, hmacSecret })
      : null;
    if (ev) events.push(ev);
  }
  return events;
}

module.exports = {
  EVIDENCE_ACTIONS,
  hasEvidenceHmacSecret,
  isCustomerActor,
  resolveCustomerActor,
  withOptionalPii,
  verdictOfScanResult,
  isDeliveredScanResult,
  isCheckedStoredScan,
  failureOriginOfScanResult,
  buildConsentAcceptedEvent,
  buildScanStartedEvent,
  buildScanCompletedEvent,
  buildScanFailedEvent,
  buildScanOutcomeEvent,
  buildReportEmailDeliveredEvent,
  buildReportAccessEvent,
  buildStatusViewedEvent,
  buildStatusDownloadedEvent,
  buildClientReportDownloadedEvent,
  buildAccountExportDownloadedEvents,
  buildV1ScanSarif,
  extractRequestPii,
  authorizeStatusViewer,
};
