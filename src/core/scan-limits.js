'use strict';
/**
 * Scan limits — the one definition of "is this file too big to read as source",
 * and the ledger of files a scan did NOT read because of it.
 *
 * Measured 2026-10-21 (stress run): a single 50 MB `.js` file cost 154 s and
 * 4.4 GB RSS on the quick suite; a 5 MB minified bundle ~6 s and 640 MB. Every
 * module parses, masks and regex-scans its files in memory, several times over,
 * so cost grows faster than size (10x the bytes was ~25x the time). A bundle or
 * generated file is not what a human reviews and no rule is calibrated for it.
 *
 * Default ceiling: 1 MiB per content-scanned file. Semgrep skips targets over
 * 1,000,000 bytes (`--max-target-bytes`) and SonarQube's JS/TS analyser skips
 * files over 1000 KB (`sonar.javascript.maxFileSize`); hand-written source is
 * almost never that large — across the twenty third-party repositories in
 * `reliability-corpus/real-world.json` the only non-generated text file over it
 * is a 1.4 MB `pnpm-lock.yaml`. Override: `.gatetest.json` `maxFileSize`
 * (bytes, or a string such as "4mb"; `0` / "off" removes the ceiling).
 *
 * A file over the ceiling is NEVER silently skipped (Doctrine #1 and #6): it is
 * recorded here, and the console, the JSON report and its provenance say
 * "not checked: <path> (<size>) exceeds <limit>". Binary / asset extensions are
 * not subject to the ceiling — they are not read as text, and `performance`
 * collects images precisely to measure their size.
 *
 * Seam: `BaseModule._collectFiles` applies it to every module's file set; the
 * two modules that still carry a private walk (`undefinedRef`, `crossFileTaint`)
 * and the import graph call `admit()` themselves.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;

// Not content-scanned as source, so the ceiling does not apply to them.
const ASSET_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.avif', '.ico', '.icns', '.tif', '.tiff', '.heic',
  '.mp3', '.mp4', '.m4a', '.wav', '.ogg', '.webm', '.mov', '.avi', '.mkv', '.flac',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar', '.jar', '.war', '.whl', '.nupkg',
  '.pdf', '.psd', '.sketch', '.fig',
  '.so', '.dll', '.dylib', '.exe', '.a', '.o', '.lib', '.class', '.pyc', '.wasm', '.bin',
]);

const UNITS = { b: 1, kb: 1024, kib: 1024, mb: 1024 ** 2, mib: 1024 ** 2, gb: 1024 ** 3, gib: 1024 ** 3 };

/**
 * Resolve the configured ceiling.
 * @param {*} value  `.gatetest.json` `maxFileSize`
 * @returns {{bytes:number, source:'default'|'config', warning:string|null}}
 *   `bytes` is Infinity when the ceiling was switched off.
 */
function resolveMaxFileBytes(value) {
  if (value === undefined || value === null || value === '') {
    return { bytes: DEFAULT_MAX_FILE_BYTES, source: 'default', warning: null };
  }
  if (value === false || value === 0 || (typeof value === 'string' && /^(0|off|none|false|unlimited)$/i.test(value.trim()))) {
    return { bytes: Infinity, source: 'config', warning: null };
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { bytes: Math.floor(value), source: 'config', warning: null };
  }
  if (typeof value === 'string') {
    const m = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(value.trim());
    const unit = m ? (m[2] === '' ? 'b' : m[2].toLowerCase()) : null;
    if (m && UNITS[unit]) return { bytes: Math.floor(Number(m[1]) * UNITS[unit]), source: 'config', warning: null };
  }
  // A bad value must not silently become the default (Doctrine #1).
  return {
    bytes: DEFAULT_MAX_FILE_BYTES,
    source: 'default',
    warning: `.gatetest.json maxFileSize ${JSON.stringify(value)} is not a size (use bytes, or a string like "4mb", or 0 to disable) — the ${formatBytes(DEFAULT_MAX_FILE_BYTES)} default applies`,
  };
}

function formatBytes(n) {
  if (!Number.isFinite(n)) return 'unlimited';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

class ScanLimits {
  /**
   * @param {{maxFileSize?:*, projectRoot?:string}} [opts]
   */
  constructor(opts = {}) {
    const r = resolveMaxFileBytes(opts.maxFileSize);
    this.maxFileBytes = r.bytes;
    this.source = r.source;
    this.warning = r.warning;
    this.projectRoot = opts.projectRoot || null;
    this._sizes = new Map();      // abs path -> bytes (one stat per file per run)
    this._notChecked = new Map(); // abs path -> entry
  }

  /** Size in bytes, or null when the file cannot be stat'ed. Cached. */
  _sizeOf(abs) {
    if (this._sizes.has(abs)) return this._sizes.get(abs);
    let size = null;
    try { size = fs.statSync(abs).size; } catch { /* error-ok — unreadable here: the reader that opens it reports it */ }
    this._sizes.set(abs, size);
    return size;
  }

  /**
   * May this file be read as source? Records the refusal when not.
   * @param {string} abs
   * @param {string} [root]  repo root for the relative path in the notice
   */
  admit(abs, root) {
    if (!Number.isFinite(this.maxFileBytes)) return true;
    if (ASSET_EXTENSIONS.has(path.extname(abs).toLowerCase())) return true;
    const size = this._sizeOf(abs);
    if (size === null || size <= this.maxFileBytes) return true;
    if (!this._notChecked.has(abs)) {
      const rel = repoRelative(root || this.projectRoot || path.dirname(abs), abs);
      this._notChecked.set(abs, {
        kind: 'file-too-large',
        path: rel,
        bytes: size,
        limitBytes: this.maxFileBytes,
        message: `not checked: ${rel} (${formatBytes(size)}) exceeds ${formatBytes(this.maxFileBytes)}`,
      });
    }
    return false;
  }

  /** @param {string[]} files absolute paths @returns {string[]} those that may be read */
  filter(files, root) {
    if (!Number.isFinite(this.maxFileBytes)) return files;
    return files.filter((f) => this.admit(f, root));
  }

  /** Every file refused so far, largest first (stable order for the report). */
  notChecked() {
    return [...this._notChecked.values()].sort((a, b) => (b.bytes - a.bytes) || a.path.localeCompare(b.path));
  }
}



/**
 * The lines every human-facing reporter prints for the files not read. The
 * full list is in the JSON report; the console shows the first `max` and says
 * how many more there are, so a repo with hundreds of generated bundles does
 * not drown the verdict — but the count is never hidden.
 * @param {{notChecked?: object[]}} summary
 * @returns {string[]}
 */
function describeNotChecked(summary, max = 10) {
  const list = Array.isArray(summary && summary.notChecked) ? summary.notChecked : [];
  const lines = [];
  if (list.length === 0) return lines;
  lines.push(`Not checked: ${list.length} file(s) over the ${formatBytes(list[0].limitBytes)} size limit were not read (raise "maxFileSize" in .gatetest.json to include them)`);
  for (const n of list.slice(0, max)) lines.push(`  ${n.message}`);
  if (list.length > max) lines.push(`  ...and ${list.length - max} more (all listed in the JSON report)`);
  return lines;
}

module.exports = { ScanLimits, describeNotChecked,resolveMaxFileBytes, formatBytes, DEFAULT_MAX_FILE_BYTES, ASSET_EXTENSIONS };
