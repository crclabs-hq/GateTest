'use strict';
/**
 * Telemetry Uploader — best-effort central upload of the local scan-findings
 * buffer. Client machines (CLI / MCP) accumulate anonymized records in
 * ~/.gatetest/telemetry/scan-findings.jsonl (see scan-telemetry.js); this
 * module ships them to the central ingest endpoint when it's reachable.
 *
 * CONTRACTS:
 *   - NEVER throws, NEVER blocks a scan. Fire-and-forget; a dead/slow endpoint
 *     is silently tolerated and the records stay buffered for next time.
 *   - Only uploads what the recorder already anonymized — no re-reading of any
 *     other source. Uploaded lines are dropped from the buffer on 2xx.
 *   - Bounded buffer: the local file is trimmed to MAX_BUFFER_LINES so an
 *     offline machine can never grow it without limit.
 *   - Zero new npm dependencies — global fetch (Node 18+) only.
 *   - The upload body also carries `installId`, a random UUID (install-id.js)
 *     created only when telemetry is on; see that file for the consent rule.
 *   - When GATETEST_API_KEY is set, the SAME upload carries it as a Bearer
 *     header so the server can show the scan in the customer's usage view.
 *     That is not a second call and not a second consent: it rides the
 *     telemetryEnabled gate below, so telemetry off means no upload at all.
 *
 * The website records server-side directly into the central store, so it does
 * NOT use this uploader — this is purely the client → central path.
 */

const fs   = require('fs');
const path = require('path');

const { SCAN_FINDINGS_FILE, telemetryEnabled, narrowRecord } = require('./scan-telemetry');
const { classListAvailable, CLASS_LIST_NOT_CHECKED } = require('./rule-identity');
const { DEFAULT_SITE_URL, resolveSiteUrl } = require('./site-url');
const { isOffline } = require('./offline');
const { resolveInstallId } = require('./install-id');

const INGEST_PATH = '/api/telemetry/scan';

/**
 * The one host an upload may go to: the host of DEFAULT_SITE_URL. Not a second
 * literal — a domain move edits site-url.js and this follows. A build that
 * still names a dead domain is what issue #801 was: every install of it posted
 * scan stats to a name we no longer own.
 */
const TELEMETRY_HOST = new URL(DEFAULT_SITE_URL).host;

/**
 * Where an upload would go, and whether it may. Refuses any host other than
 * TELEMETRY_HOST unless GATETEST_TELEMETRY_ALLOW_HOST=1 (self-hosters who run
 * their own ingest). Pure: takes the environment, touches nothing.
 *
 * @param {Record<string,string|undefined>} [env]
 * @param {string} [override] an explicit URL (flush opts.url)
 * @returns {{ url: string, host: string|null, allowed: boolean }}
 */
function resolveTelemetryTarget(env = process.env, override) {
  const url = override || env.GATETEST_TELEMETRY_URL || `${resolveSiteUrl(env)}${INGEST_PATH}`;
  let host = null;
  try { host = new URL(url).host; } catch { /* unparsable → refused */ } // error-ok
  const allow = env.GATETEST_TELEMETRY_ALLOW_HOST;
  const allowAny = Boolean(allow) && allow !== '0' && String(allow).toLowerCase() !== 'false';
  return { url, host, allowed: host !== null && (host === TELEMETRY_HOST || allowAny) };
}

/**
 * The account key to attach to an upload, or null. It identifies WHOSE usage
 * the anonymized record is (the Fifty, move 51) and nothing else; the record
 * itself is unchanged. Attached only when the upload is going to the one
 * TELEMETRY_HOST — a self-hoster's GATETEST_TELEMETRY_ALLOW_HOST target never
 * receives a gatetest.io credential — and only when it is a single printable
 * token, so a stray newline cannot split the header.
 *
 * @param {Record<string,string|undefined>} env
 * @param {{ host: string|null }} target
 * @returns {string|null}
 */
function resolveUploadKey(env, target) {
  const raw = typeof env.GATETEST_API_KEY === 'string' ? env.GATETEST_API_KEY.trim() : '';
  if (!raw || !/^[\x21-\x7e]{8,200}$/.test(raw)) return null;
  return target && target.host === TELEMETRY_HOST ? raw : null;
}

const DEFAULT_URL = resolveTelemetryTarget().url;
const DEFAULT_BATCH = 200;
const MAX_BUFFER_LINES = 5000;
const UPLOAD_TIMEOUT_MS = 4000;

function _readLines(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return raw.split('\n').filter((l) => l.trim());
  } catch {
    return [];
  }
}

function _writeLines(filePath, lines) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, lines.length ? lines.join('\n') + '\n' : '', 'utf-8');
  } catch { /* best-effort */ } // error-ok
}

/**
 * Flush buffered scan-findings to the central endpoint. Uploads up to
 * batchSize records; on a 2xx response those records are removed from the
 * local buffer. NEVER throws.
 *
 * @param {object} [opts]
 * @param {string} [opts.url]         — ingest endpoint (default: public origin)
 * @param {string} [opts.filePath]    — buffer path (default scan-findings.jsonl)
 * @param {number} [opts.batchSize]   — max records per flush
 * @param {string} [opts.projectRoot] — consent check
 * @param {string} [opts.installIdFile] — install id path (tests)
 * @param {function} [opts._fetch]    — injectable fetch (tests)
 * @returns {Promise<{uploaded: number, remaining: number, reason?: string}>}
 */
async function flush(opts = {}) {
  const {
    url: urlOverride,
    filePath = SCAN_FINDINGS_FILE,
    batchSize = DEFAULT_BATCH,
    projectRoot,
    installIdFile, // tests: where the install id lives (default: install-id.js installIdFile())
    _fetch = (typeof fetch === 'function' ? fetch : null),
  } = opts;

  try {
    if (isOffline()) return { uploaded: 0, remaining: 0, reason: 'offline' };
    if (!telemetryEnabled(projectRoot)) return { uploaded: 0, remaining: 0, reason: 'opted-out' };
    const target = resolveTelemetryTarget(process.env, urlOverride);
    if (!target.allowed) return { uploaded: 0, remaining: 0, reason: 'host-not-allowed' };
    const url = target.url;
    if (!_fetch) return { uploaded: 0, remaining: 0, reason: 'no-fetch' };

    let lines = _readLines(filePath);
    if (lines.length === 0) return { uploaded: 0, remaining: 0, reason: 'empty' };
    // No class list, no way to tell our ids from a customer's: send nothing, keep every line.
    if (!classListAvailable()) return { uploaded: 0, remaining: lines.length, reason: CLASS_LIST_NOT_CHECKED };

    // Bound the buffer first — drop the oldest beyond the cap so a long
    // offline stretch can't grow the file unboundedly.
    if (lines.length > MAX_BUFFER_LINES) {
      lines = lines.slice(-MAX_BUFFER_LINES);
      _writeLines(filePath, lines);
    }

    const batch = lines.slice(0, batchSize);
    const records = [];
    for (const l of batch) {
      try { records.push(narrowRecord(JSON.parse(l))); } catch { /* skip malformed line */ } // error-ok
    }
    if (records.length === 0) {
      // All parsed lines were malformed — drop them so they don't wedge the buffer.
      _writeLines(filePath, lines.slice(batch.length));
      return { uploaded: 0, remaining: lines.length - batch.length, reason: 'malformed' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    let ok = false;
    try {
      const headers = { 'Content-Type': 'application/json' };
      const apiKey = resolveUploadKey(process.env, target);
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      // The anonymous install id (install-id.js) rides the same upload, behind
      // the same consent decision; absent when telemetry is off or it cannot persist.
      const install = resolveInstallId({ projectRoot, file: installIdFile });
      const res = await _fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(install.id ? { records, installId: install.id } : { records }),
        signal: controller.signal,
      });
      ok = res && res.status >= 200 && res.status < 300;
    } catch {
      ok = false; // network error / timeout — keep the buffer for next time
    } finally {
      clearTimeout(timer);
    }

    if (!ok) return { uploaded: 0, remaining: lines.length, reason: 'endpoint-unreachable' };

    // Drop the uploaded batch, keep the rest.
    const remaining = lines.slice(batch.length);
    _writeLines(filePath, remaining);
    return { uploaded: records.length, remaining: remaining.length };
  } catch {
    return { uploaded: 0, remaining: 0, reason: 'exception' };
  }
}

/**
 * Fire-and-forget flush — never awaited by a scan. Swallows everything.
 * Call this at the end of a CLI scan; if the endpoint is down (e.g. the site
 * is stale pre-Vapron) it's a silent no-op and records stay buffered.
 */
function flushInBackground(opts = {}) {
  try {
    Promise.resolve(flush(opts)).catch(() => {}); // error-ok: telemetry is fire-and-forget; must never break a scan
  } catch { /* never throw */ } // error-ok
}

module.exports = { flush, flushInBackground, resolveTelemetryTarget, resolveUploadKey, TELEMETRY_HOST, DEFAULT_URL, MAX_BUFFER_LINES };
