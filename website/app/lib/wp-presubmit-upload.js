'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveEngineEntry } = require('./engine-entry-resolver');
const { publicError } = require('./api-error');
const { customerDetail, isFindingFilePath } = require('./not-checked-copy');

const MAX_UPLOAD_ZIP_BYTES = 10 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_UPLOAD_ZIP_BYTES + 256 * 1024;
const MAX_HOSTED_UNPACKED_BYTES = 16 * 1024 * 1024;
const MAX_HOSTED_ZIP_ENTRIES = 1000;
const CACHE_CONTROL_HEADERS = Object.freeze({ 'Cache-Control': 'private, no-store' });
const NOT_CHECKED_NOTES = Object.freeze({
  'zip-unreadable': 'The uploaded file could not be read as a valid ZIP archive.',
  'zip-too-many-entries': 'The ZIP archive contains too many entries to inspect.',
  'zip-path-traversal': 'The ZIP archive contains unsafe path-traversal entries and was refused.',
  'zip-entry-attributes-unreadable': 'The ZIP archive uses unsupported entry metadata and could not be inspected.',
  'zip-special-entry-rejected': 'The ZIP archive contains symlinks or special file entries and was refused.',
  'zip-too-large-unpacked': 'The unpacked plugin size exceeds the safety limit.',
  'no-php-files-found': 'No PHP plugin files were found inside the ZIP archive.',
  'unsupported-file-type': 'Only .zip plugin archives are supported.',
  'tool-missing:unzip': 'Archive inspection is temporarily unavailable.',
});
const hasZipMagic = (b) => b && b.byteLength >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const clampCap = (v, ceiling) => (Number.isFinite(v) && v > 0 ? Math.min(v, ceiling) : ceiling);
const safeText = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 160) : null);
const knownReason = (r) => (typeof r === 'string' && Object.prototype.hasOwnProperty.call(NOT_CHECKED_NOTES, r) ? r : null);
const loadRunWpPresubmit = () => require(/* turbopackIgnore: true */ path.join(path.dirname(resolveEngineEntry()), 'core', 'wp-presubmit.js')).runWpPresubmit;
const sanitizeFinding = (f, root, blocking) => ({ ruleId: String(f && f.ruleId ? f.ruleId : 'wp-presubmit'), file: isFindingFilePath(f && f.file) ? f.file : 'plugin.zip', line: Number.isInteger(f && f.line) && f.line > 0 ? f.line : 1, blocking: Boolean(blocking), message: customerDetail(f && f.message ? f.message : '', root), remediation: f && f.remediation ? customerDetail(f.remediation, root) : null, guideline: safeText(f && f.guideline) });

function validateUploadedZipBuffer(bytes, opts = {}) {
  const maxBytes = Number.isFinite(opts.maxUploadBytes) && opts.maxUploadBytes > 0 ? opts.maxUploadBytes : MAX_UPLOAD_ZIP_BYTES;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return { ok: false, httpStatus: 400, payload: { error: 'Uploaded ZIP file is empty.', code: 'invalid_request' } };
  if (bytes.byteLength > maxBytes) return { ok: false, httpStatus: 413, payload: { error: 'Uploaded ZIP exceeds the 10 MiB limit.', code: 'invalid_request' } };
  if (!hasZipMagic(bytes)) return { ok: false, httpStatus: 400, payload: { error: 'Uploaded file is not a valid ZIP archive.', code: 'invalid_request' } };
  let tmpDir = null;
  try {
    const runner = typeof opts.runWpPresubmit === 'function' ? opts.runWpPresubmit : loadRunWpPresubmit();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wp-upload-'));
    const zipPath = path.join(tmpDir, 'plugin.zip');
    fs.writeFileSync(zipPath, bytes, { mode: 0o600 });
    const raw = runner(zipPath, {
      maxUnpackedBytes: clampCap(opts.maxUnpackedBytes, MAX_HOSTED_UNPACKED_BYTES),
      maxEntries: clampCap(opts.maxEntries, MAX_HOSTED_ZIP_ENTRIES),
      ledger: opts.ledger,
    });
    const blocking = (raw && raw.blocking ? raw.blocking : []).map((f) => sanitizeFinding(f, tmpDir, true));
    const advisory = (raw && raw.advisory ? raw.advisory : []).map((f) => sanitizeFinding(f, tmpDir, false));
    const notChecked = (Array.isArray(raw && raw.notChecked) ? raw.notChecked : []).map((n) => {
      const k = knownReason(n && n.reason);
      return { path: isFindingFilePath(n && n.path) ? n.path : 'plugin.zip', reason: k || 'unreadable', note: k ? NOT_CHECKED_NOTES[k] : 'Part of the archive could not be inspected.' };
    });
    const findings = [...blocking, ...advisory];
    const status = !raw || raw.verdict === 'NOT CHECKED' ? 'NOT CHECKED' : blocking.length > 0 || raw.verdict === 'BLOCKED' ? 'BLOCKED' : advisory.length > 0 ? 'ADVISORY' : raw.verdict === 'PASSED' && notChecked.length === 0 ? 'PASSED' : 'NOT CHECKED';
    const h = raw && raw.headers && typeof raw.headers === 'object' ? raw.headers : null;
    const headers = h ? { pluginName: safeText(h.pluginName), version: safeText(h.version), requiresPhp: safeText(h.requiresPhp), license: safeText(h.license) } : null;
    const summary = { phpFiles: Number(raw && raw.summary && raw.summary.phpFiles) || 0, manifestFiles: Number(raw && raw.summary && raw.summary.manifestFiles) || 0, blocking: blocking.length, advisory: advisory.length, notChecked: notChecked.length, totalFindings: findings.length };
    return { ok: true, httpStatus: 200, payload: { schema: (raw && raw.schema) || 'gatetest/wp-presubmit/v1', status, verdict: status, headers, summary, findings, blocking, advisory, notChecked } };
  } catch (err) {
    return { ok: false, httpStatus: 500, payload: publicError(err, 'scan_failed', 'wp presubmit') };
  } finally {
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* error-ok: temp upload dir cleanup */ } }
  }
}

module.exports = { MAX_UPLOAD_ZIP_BYTES, MAX_MULTIPART_BYTES, MAX_HOSTED_UNPACKED_BYTES, MAX_HOSTED_ZIP_ENTRIES, CACHE_CONTROL_HEADERS, hasZipMagic, validateUploadedZipBuffer };
