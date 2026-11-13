/**
 * WordPress — Exposed sensitive files detector.
 *
 * The single highest-pain WordPress vulnerability class. Owners back up
 * wp-config.php to wp-config.php.bak before editing, forget to delete it,
 * and the database credentials become publicly readable at
 * yoursite.com/wp-config.php.bak. Same story for debug.log, error_log,
 * .git directories, and editor swap files.
 *
 * This module probes a curated set of known-bad paths and reports any
 * that return a 200 OR a 403-but-readable-via-trick. Each finding maps
 * to a real, documented attack vector:
 *
 *   wp-config.php.bak / .swp / .save / .orig / ~      Database credentials
 *   debug.log / error_log / wp-content/debug.log      Stack traces leaking paths + secrets
 *   .git / .git/HEAD / .git/config                    Full source code via dumper tools
 *   .env                                              Modern WP-on-Laravel-style configs
 *   .DS_Store                                         macOS-deployed sites; reveals filename list
 *   README.html / license.txt / readme.txt            WordPress core version leak
 *   wp-content/uploads/*.sql                          Database backups left in uploads
 *   wp-content/uploads/.htaccess                      Misconfigured upload directory
 *
 * Pure HTTP probe — does not need any auth. Customer pastes their site
 * URL; we probe each path with a HEAD (or fall back to GET-with-Range)
 * and observe the status + content-type. Module supports both single-
 * URL website scans (typical WP customer flow) AND filesystem scans
 * (CLI / git-host customers checking a checkout).
 *
 * Module ID: 92 (WordPress family).
 * Pre-authorisation: Craig 2026-05-13 — WordPress side product Boss Rule D.
 */

const fs = require('fs');
const path = require('path');
const { guardedFetch } = require('../core/guarded-fetch');
const BaseModule = require('./base-module');

const KNOWN_BAD_PATHS = [
  // Editor / system backup files (highest impact — database credentials)
  { path: 'wp-config.php.bak',         kind: 'config', severity: 'error',   reason: 'WordPress config backup — exposes database credentials and secret keys' },
  { path: 'wp-config.php.swp',         kind: 'config', severity: 'error',   reason: 'Vim swap file of wp-config.php — exposes database credentials' },
  { path: 'wp-config.php.save',        kind: 'config', severity: 'error',   reason: 'Nano save file of wp-config.php — exposes database credentials' },
  { path: 'wp-config.php.orig',        kind: 'config', severity: 'error',   reason: 'Original wp-config.php backup — exposes database credentials' },
  { path: 'wp-config.php~',            kind: 'config', severity: 'error',   reason: 'gedit/Emacs backup of wp-config.php — exposes database credentials' },
  { path: 'wp-config-sample.php.bak',  kind: 'config', severity: 'warning', reason: 'Sample config backup — may leak intended secret-key shapes' },
  { path: 'wp-config.old',             kind: 'config', severity: 'error',   reason: 'Old wp-config — exposes database credentials' },
  // Debug logs
  { path: 'wp-content/debug.log',      kind: 'log', severity: 'error',   reason: 'WordPress debug log — leaks file paths, queries, sometimes plaintext data' },
  { path: 'debug.log',                 kind: 'log', severity: 'error',   reason: 'Debug log in webroot — leaks paths and stack traces' },
  { path: 'error_log',                 kind: 'log', severity: 'error',   reason: 'PHP error log — leaks file paths and stack traces' },
  // Git / source control leaks
  { path: '.git/HEAD',                 kind: 'git-head', scope: 'http-only', severity: 'error',   reason: '.git directory exposed — entire source code recoverable with git-dumper tools' },
  { path: '.git/config',               kind: 'git-config', scope: 'http-only', severity: 'error',   reason: '.git config exposed — same as above; usually paired with HEAD' },
  // Modern env / deploy artifacts
  { path: '.env',                      kind: 'env', severity: 'error',   reason: '.env file in webroot — exposes API keys, database URLs, secret keys' },
  { path: '.env.local',                kind: 'env', severity: 'error',   reason: '.env.local in webroot — same as above' },
  { path: '.env.production',           kind: 'env', severity: 'error',   reason: '.env.production in webroot — production credentials' },
  // macOS artefact
  { path: '.DS_Store',                 kind: 'ds-store', scope: 'webroot-only', severity: 'warning', reason: 'macOS folder metadata — reveals every filename in the directory' },
  // WordPress fingerprinting
  { path: 'readme.html',               kind: 'wp-readme', severity: 'warning', reason: 'WordPress core readme — leaks exact WP version, enables CVE matching' },
  { path: 'license.txt',               kind: 'license', severity: 'info',    reason: 'WordPress license file — accessible by default, weak version-leak signal' },
  // Backup plugin artifacts
  { path: 'wp-content/backup.sql',     kind: 'sql', severity: 'error',   reason: 'Raw SQL dump — full database including hashed passwords readable' },
  { path: 'wp-content/db-backup.sql',  kind: 'sql', severity: 'error',   reason: 'Raw SQL dump — full database readable' },
  { path: 'wp-content/uploads/backup.sql', kind: 'sql', severity: 'error', reason: 'SQL dump in uploads — full database readable' },
  { path: 'backup.zip',                kind: 'archive', severity: 'warning', reason: 'Backup archive in webroot — may contain wp-config.php and full source' },
  { path: 'site.zip',                  kind: 'archive', severity: 'warning', reason: 'Backup archive in webroot — may contain wp-config.php and full source' },
  // Composer / Node leaks
  { path: 'composer.json',             kind: 'composer-json', scope: 'webroot-only', severity: 'info',    reason: 'composer.json readable — leaks dependency versions for fingerprinting' },
  { path: 'composer.lock',             kind: 'composer-lock', scope: 'webroot-only', severity: 'info',    reason: 'composer.lock readable — leaks exact dependency versions for CVE matching' },
  { path: 'package.json',              kind: 'package-json', scope: 'webroot-only', severity: 'info',    reason: 'package.json readable — leaks dependency versions if customer mixes WP with Node tooling' },
];

// ---------------------------------------------------------------------------
// Shared probe judgement (the ONE definition; wpBackupValidation and
// wpUserEnumerate import it). A 2xx is not an exposure: a catch-all site (SPA,
// headless front end, maintenance page) answers 200 to every path. A probe
// counts only when it differs from the site's own soft-404 AND its bytes look
// like the file it names.
// ---------------------------------------------------------------------------

const PREFIX_BYTES = 2048;
const CHALLENGE_RE = /just a moment|cf-chl|attention required|checking your browser|enable javascript and cookies|request blocked|incapsula|captcha|are you (a )?(human|robot)|access denied|sucuri website firewall/i;
const HTML_RE = /^\s*(<!doctype html|<html|<head|<body|<\?xml)/i;
const SQL_RE = /CREATE TABLE|INSERT INTO|DROP TABLE IF EXISTS|-- (MySQL|MariaDB|PostgreSQL) dump|-- Dump completed/i;

const textOf = (buf) => buf.toString('latin1');
const startsWith = (buf, bytes) => bytes.every((b, i) => buf[i] === b);
const isJsonObject = (t, re) => { try { const j = JSON.parse(t); return !!j && typeof j === 'object' && re.test(Object.keys(j).join(' ')); } catch { return false; } };

// kind -> does this (non-HTML-catch-all) content look like the file it names?
const SIGNATURES = {
  config: (f) => /DB_PASSWORD|DB_NAME|DB_HOST|define\s*\(\s*['"]/.test(f.text),
  log: (f) => !f.isHtml && /PHP (Warning|Notice|Fatal|Deprecated|Parse)|Stack trace|\bon line \d+|^\[\d{1,2}-\w{3}-\d{4}/m.test(f.text),
  'git-head': (f) => /^ref:\s*refs\//.test(f.text) || /^[0-9a-f]{40}\s*$/.test(f.text),
  'git-config': (f) => /^\s*\[(core|remote ["'][^"']+["']|branch ["'][^"']+["'])\]/m.test(f.text),
  env: (f) => !f.isHtml && /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*\S/m.test(f.text),
  'ds-store': (f) => startsWith(f.buf, [0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]),
  'wp-readme': (f) => /WordPress/.test(f.text) && /Version\s+\d/i.test(f.text),
  license: (f) => /GNU GENERAL PUBLIC LICENSE|WordPress/i.test(f.text),
  sql: (f) => !f.isHtml && SQL_RE.test(f.text),
  archive: (f) => startsWith(f.buf, [0x50, 0x4b, 3, 4]) || startsWith(f.buf, [0x1f, 0x8b]) || f.text.slice(257, 262) === 'ustar'
    || (!f.isHtml && /^application\/(zip|x-zip-compressed|gzip|x-gzip|x-tar|octet-stream)/.test(f.type)),
  'composer-json': (f) => isJsonObject(f.text, /require|name|autoload/),
  'composer-lock': (f) => isJsonObject(f.text, /packages|content-hash/),
  'package-json': (f) => isJsonObject(f.text, /name|dependencies|scripts|version/),
  listing: (f) => /<title>Index of|Parent Directory|<h1>Index of/i.test(f.text),
};

/** Normalise a probe response (real or injected) into the fields judged. */
function viewOf(res) {
  const buf = res.head instanceof Buffer ? res.head : Buffer.from(typeof res.body === 'string' ? res.body : '', 'latin1');
  const text = textOf(buf);
  const type = String(res.contentType || (res.headers && res.headers['content-type']) || '').toLowerCase();
  return { status: res.status, buf, text, type, isHtml: /html/.test(type) || HTML_RE.test(text),
    hash: require('crypto').createHash('sha1').update(buf.subarray(0, 1024)).digest('hex'), length: Number(res.length) || buf.length };
}

/** Why a response means "the site refused to be measured", or null. */
function blockedReason(res, strict) {
  const status = res.status;
  const v = viewOf(res);
  if (status === 429) return 'the site rate-limited the scanner (429)';
  if (CHALLENGE_RE.test(v.text) && (v.isHtml || status >= 400)) return `a bot-protection challenge page answered (HTTP ${status})`;
  if (strict && (status === 401 || status === 403 || status === 503 || status >= 500)) return `unknown paths answer HTTP ${status}, so the site blocks or fails the scanner`;
  return null;
}

/**
 * Learn the site's soft-404 signature from a random path that cannot exist.
 * Returns { soft, fp } or { notChecked: reason }.
 */
async function learnBaseline(probe, base, timeoutMs) {
  const token = require('crypto').randomBytes(8).toString('hex');
  let res;
  try { res = await probe(`${base}/gt-baseline-${token}`, { timeoutMs }); } catch (err) {
    return { notChecked: `the baseline request failed (${(err && err.message) || err}), so no probe could be judged` };
  }
  const reason = blockedReason(res, true);
  if (reason) return { notChecked: reason };
  const soft = res.status >= 200 && res.status < 300;
  return { soft, fp: soft ? viewOf(res) : null };
}

const sameAsBaseline = (f, baseline) => !!(baseline && baseline.soft && baseline.fp
  && (baseline.fp.hash === f.hash
    || (baseline.fp.type === f.type && Math.abs(baseline.fp.length - f.length) <= Math.max(32, baseline.fp.length * 0.1))));

/** 'absent' | 'exposed' | 'quiet' (catch-all look-alike) | 'unclassified' (2xx we cannot verify). */
function classifyProbe(kind, res, baseline) {
  if (res.status < 200 || res.status >= 300) return 'absent';
  const f = viewOf(res);
  const sig = SIGNATURES[kind];
  if (sig && sig(f)) return baseline && baseline.soft && baseline.fp && baseline.fp.hash === f.hash ? 'quiet' : 'exposed';
  if (sameAsBaseline(f, baseline)) return 'quiet';
  if (baseline && baseline.soft && f.isHtml) return 'quiet';
  return 'unclassified';
}

/** A passing info check the verdict (src/core/not-checked.js) files as NOT CHECKED. */
function addNotChecked(result, name, message) {
  result.addCheck(name, true, { severity: 'info', notChecked: true, message });
}

/** GET with a bounded prefix (Range + early cancel); a redirect is returned, never followed. */
async function fetchPrefix(url, { timeoutMs }, egress) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const { response: res } = await guardedFetch(url, {
      method: 'GET', signal: ac.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)', Range: `bytes=0-${PREFIX_BYTES - 1}` },
    }, { ...egress, follow: false });
    const chunks = [];
    let got = 0;
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    while (reader && got < PREFIX_BYTES) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      got += value.byteLength;
    }
    if (reader) { try { await reader.cancel(); } catch { /* error-ok — stream already closed; bytes read are kept */ } }
    const head = Buffer.concat(chunks).subarray(0, PREFIX_BYTES);
    return { status: res.status, contentType: res.headers.get('content-type') || '', length: Number(res.headers.get('content-length')) || head.length, head };
  } finally {
    clearTimeout(timer);
  }
}

/** The directory is evidently a deployable WordPress web root (core entry point + core directory). */
function isWebRoot(dir) {
  const has = (n) => { try { return fs.existsSync(path.join(dir, n)); } catch { return false; } };
  return has('wp-load.php') && has('wp-includes');
}

class WpExposedFilesModule extends BaseModule {
  constructor() {
    super(
      'wpExposedFiles',
      'WordPress — finds sensitive files exposed via the public webroot (wp-config.php.bak, debug.log, .git, .env, SQL backups)'
    );
  }

  /**
   * Run mode is determined by config.wpExposedFiles.url (HTTP probe) OR
   * the presence of files on disk (filesystem scan).
   */
  async run(result, config) {
    const moduleConfig = (config && config.wpExposedFiles) || {};
    const url = moduleConfig.url
      || (config && config.targetUrl)
      || (config && config.wpUrl);
    const projectRoot = (config && config.projectRoot) || process.cwd();

    if (url) {
      await this._scanHttp(result, url, moduleConfig);
      return;
    }
    await this._scanFilesystem(result, projectRoot);
  }

  async _scanHttp(result, baseUrl, moduleConfig) {
    const normalised = this._normaliseBaseUrl(baseUrl);
    if (!normalised) {
      result.addCheck('wp-exposed-files:bad-url', false, {
        severity: 'error',
        message: `wpExposedFiles: cannot parse URL "${baseUrl}"`,
      });
      return;
    }

    // Bound. Extracting the method bare loses `this`, so any `this._x()` added
    // to it later throws — and every probe's catch turns that into a passed
    // check, so the module reports a clean site having never completed a
    // request. wpVersionLeak shipped exactly that (2026-09-02); the guard test
    // now matches any `this._default*`.
    const probe = moduleConfig.probeFn || this._defaultProbe.bind(this);
    const concurrency = Math.max(1, Math.min(moduleConfig.concurrency || 6, 20));
    const timeoutMs  = Math.max(1000, Math.min(moduleConfig.timeoutMs  || 8000, 30000));
    const total = KNOWN_BAD_PATHS.length;

    // The site's own soft-404 first: without it a catch-all 200 reads as 26 exposures.
    const baseline = await learnBaseline(probe, normalised, timeoutMs);
    if (baseline.notChecked) {
      addNotChecked(result, 'wp-exposed-files:summary', `wpExposedFiles: NOT CHECKED — none of the ${total} `
        + `known-bad paths on ${normalised} could be judged: ${baseline.notChecked}. This is not a clean result; `
        + 'exposed backups and config files may still be public.');
      return;
    }

    const tally = { probed: 0, errors: 0, found: 0, unverified: 0 };
    let cursor = 0;
    const worker = async () => {
      while (cursor < total) {
        await this._probeOne(result, KNOWN_BAD_PATHS[cursor++], normalised, probe, baseline, timeoutMs, tally);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
    this._summarise(result, normalised, total, tally, baseline);
  }

  async _probeOne(result, entry, base, probe, baseline, timeoutMs, tally) {
    const url = `${base}/${entry.path}`;
    let res;
    try {
      res = await probe(url, { timeoutMs });
    } catch (err) {
      // A network failure on one probe does not abort the module, and is not a probe.
      result.addCheck(`wp-exposed-files:probe-error:${entry.path}`, true, {
        severity: 'info', message: `Could not probe ${entry.path}: ${err.message || err}`,
      });
      tally.errors += 1;
      return;
    }
    const blocked = blockedReason(res, false);
    if (blocked) {
      result.addCheck(`wp-exposed-files:probe-error:${entry.path}`, true, {
        severity: 'info', message: `Could not judge ${entry.path}: ${blocked}`,
      });
      tally.errors += 1;
      return;
    }
    tally.probed += 1;
    const verdict = classifyProbe(entry.kind, res, baseline);
    if (verdict === 'exposed') {
      tally.found += 1;
      result.addCheck(`wp-exposed-files:found:${entry.path}`, false, {
        severity: entry.severity, message: `EXPOSED: ${url} — ${entry.reason}`,
      });
    } else if (verdict === 'unclassified') {
      tally.unverified += 1;
      result.addCheck(`wp-exposed-files:unverified:${entry.path}`, false, {
        severity: entry.severity === 'info' ? 'info' : 'warning',
        message: `UNVERIFIED: ${url} answered ${res.status} but its content does not look like the file `
          + `(${entry.kind}) and is not this site's soft-404 page, so it is not confirmed as exposed. `
          + `If this path is a real ${entry.path}, ${entry.reason.toLowerCase()}.`,
      });
    }
  }

  _summarise(result, base, total, tally, baseline) {
    const catchAll = baseline.soft ? ' The site answers 200 to unknown paths (catch-all); matches were judged by content.' : '';
    if (tally.probed === 0) {
      addNotChecked(result, 'wp-exposed-files:summary', `wpExposedFiles: NOT CHECKED — all ${total} probes against ${base} `
        + 'failed to complete. This is not a clean result; exposed backups and config files may still be public.');
      return;
    }
    const partial = tally.errors > 0
      ? ` ${tally.errors} probe(s) failed, so this is a partial result.` : '';
    const unverified = tally.unverified > 0 ? ` ${tally.unverified} unverified 2xx response(s).` : '';
    const lead = tally.errors > 0 ? `probed ${tally.probed} of ${total}` : `probed ${tally.probed}`;
    result.addCheck('wp-exposed-files:summary', true, {
      severity: 'info', evidence: true,
      message: `wpExposedFiles: ${lead} known-bad paths against ${base}; ${tally.found} exposure(s) found.${unverified}${partial}${catchAll}`,
    });
  }

  async _scanFilesystem(result, projectRoot) {
    // A repository checkout is not a web root. .git/* is the checkout's own
    // VCS metadata (exposure is an HTTP-mode fact), and composer.json,
    // package.json, composer.lock and .DS_Store are ordinary project files in
    // any checkout; they are reported only where the directory is evidently a
    // deployable WordPress web root (wp-load.php beside wp-includes/).
    const webRoot = isWebRoot(projectRoot);
    const entries = KNOWN_BAD_PATHS.filter((e) => e.scope !== 'http-only' && (webRoot || e.scope !== 'webroot-only'));
    let foundCount = 0;
    for (const entry of entries) {
      if (!this._safeExists(path.join(projectRoot, entry.path))) continue;
      foundCount += 1;
      result.addCheck(`wp-exposed-files:fs:${entry.path}`, false, {
        severity: entry.severity,
        message: `FILE PRESENT: ${entry.path} — ${entry.reason}. Delete before deploying.`,
      });
    }
    result.addCheck('wp-exposed-files:fs-summary', true, {
      severity: 'info',
      message: `wpExposedFiles (filesystem mode): checked ${entries.length} known-bad paths${webRoot ? ' (WordPress web root)' : ' (checkout, not a web root)'}; ${foundCount} found in checkout`,
    });
  }

  _safeExists(p) {
    try { return fs.existsSync(p); } catch { return false; }
  }

  _normaliseBaseUrl(input) {
    if (!input || typeof input !== 'string') return null;
    let raw = input.trim();
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    try {
      const u = new URL(raw);
      // strip trailing slash, keep protocol + host (+ port if non-default)
      return `${u.protocol}//${u.host}`;
    } catch {
      return null;
    }
  }

  /**
   * Default probe: GET with a bounded prefix (Range + early cancel), so the
   * content can be judged against what the file would be. Tests inject a stub
   * via moduleConfig.probeFn so unit tests don't make network calls.
   */
  async _defaultProbe(url, opts) {
    return fetchPrefix(url, opts, this._egress());
  }
}

module.exports = WpExposedFilesModule;
// Exported for tests and for wpBackupValidation / wpUserEnumerate (one definition)
module.exports.KNOWN_BAD_PATHS = KNOWN_BAD_PATHS;
module.exports.probe = { learnBaseline, classifyProbe, blockedReason, viewOf, addNotChecked, fetchPrefix, isWebRoot };
