'use strict';

/** Thin server-side wrappers around `recordEvidenceEvent(..., { safe: true })` (GT-C.2). */
const { recordEvidenceEvent } = require('./refund-evidence-ledger');
const p = require('../../../src/core/scan-evidence-payloads');

async function emitSafe(sql, event, { hmacSecret, auditStore } = {}) {
  if (!event || (!auditStore && typeof sql !== 'function')) return null;
  try {
    return await recordEvidenceEvent(sql, { ...event, safe: true, hmacSecret, ...(auditStore ? { auditStore } : {}) });
  } catch (err) {
    console.warn('[scan-evidence] write failed:', err && err.message ? err.message : String(err));
    return null;
  }
}

module.exports = {
  recordScanStarted: (sql, o) => emitSafe(sql, p.buildScanStartedEvent(o), o),
  recordScanCompleted: (sql, o) => emitSafe(sql, p.buildScanCompletedEvent(o), o),
  recordScanFailed: (sql, o) => emitSafe(sql, p.buildScanFailedEvent(o), o),
  recordReportEmailDelivered: (sql, o) => emitSafe(sql, p.buildReportEmailDeliveredEvent(o), o),
  recordReportViewed: (sql, o) => emitSafe(sql, p.buildReportAccessEvent({ ...o, action: p.EVIDENCE_ACTIONS.REPORT_VIEWED }), o),
  recordReportDownloaded: (sql, o) => emitSafe(sql, p.buildReportAccessEvent({ ...o, action: p.EVIDENCE_ACTIONS.REPORT_DOWNLOADED }), o),
  recordStatusViewed: (sql, o) => emitSafe(sql, p.buildStatusViewedEvent(o), o),
  recordAccountExportDownloaded: async (sql, o) => { const out = []; for (const ev of p.buildAccountExportDownloadedEvents(o)) out.push(await emitSafe(sql, ev, o)); return out; },
};
