'use strict';

/** Thin server-side wrappers around `recordEvidenceEvent(..., { safe: true })` (GT-C.2). */
const { recordEvidenceEvent } = require('./refund-evidence-ledger');
const { clientIp } = require('../../../lib/client-ip');
const p = require('../../../src/core/scan-evidence-payloads');

const withIp = (o) => (o && !o.ip && o.req ? { ...o, ip: clientIp(o.req) } : o);

async function emitSafe(sqlOrProvider, buildFn, opts = {}) {
  try {
    const event = buildFn(opts);
    if (!event) return null;
    const sql = sqlOrProvider && typeof sqlOrProvider.getDb === 'function' ? sqlOrProvider.getDb() : sqlOrProvider;
    if (!opts.auditStore && typeof sql !== 'function') return null;
    return await recordEvidenceEvent(sql, { ...event, safe: true, hmacSecret: opts.hmacSecret, ...(opts.auditStore ? { auditStore: opts.auditStore } : {}) });
  } catch (err) { // error-ok — evidence logging must never crash customer scans, emails, or report access
    console.warn('[scan-evidence] write failed:', err && err.message ? err.message : String(err));
    return null;
  }
}

module.exports = {
  recordConsentAccepted: (sql, o) => emitSafe(sql, (x) => p.buildConsentAcceptedEvent(withIp(x)), o),
  recordScanStarted: (sql, o) => emitSafe(sql, p.buildScanStartedEvent, o),
  recordScanCompleted: (sql, o) => emitSafe(sql, p.buildScanCompletedEvent, o),
  recordScanFailed: (sql, o) => emitSafe(sql, p.buildScanFailedEvent, o),
  recordScanOutcome: (sql, o) => emitSafe(sql, p.buildScanOutcomeEvent, o),
  recordReportEmailDelivered: (sql, o) => emitSafe(sql, p.buildReportEmailDeliveredEvent, o),
  recordReportViewed: (sql, o) => emitSafe(sql, (x) => p.buildReportAccessEvent({ ...x, action: p.EVIDENCE_ACTIONS.REPORT_VIEWED }), o),
  recordReportDownloaded: (sql, o) => emitSafe(sql, (x) => p.buildReportAccessEvent({ ...x, action: p.EVIDENCE_ACTIONS.REPORT_DOWNLOADED }), o),
  recordStatusViewed: (sql, o) => emitSafe(sql, (x) => p.buildStatusViewedEvent(withIp(x)), o),
  recordStatusDownloaded: (sql, o) => emitSafe(sql, (x) => p.buildStatusDownloadedEvent(withIp(x)), o),
  recordClientReportDownloaded: (sql, o) => emitSafe(sql, (x) => p.buildClientReportDownloadedEvent(withIp(x)), o),
  recordAccountExportDownloaded: async (sql, o) => {
    try { const out = []; for (const ev of p.buildAccountExportDownloadedEvents(withIp(o))) out.push(await emitSafe(sql, () => ev, o)); return out; }
    catch (err) { console.warn('[scan-evidence] export write failed:', err && err.message ? err.message : String(err)); return []; } // error-ok
  },
};
