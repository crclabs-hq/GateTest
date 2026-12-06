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
const { failureDetails } = require('../core/diagnostic');
const path = require('path');
const BaseModule = require('./base-module');
const { redirectReason, learnBaseline, classifyProbe, blockedReason, addNotChecked, fetchPrefix, isWebRoot } = require('./wp-probe-judge');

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

const FS_MAX_DEPTH = 2;
const FS_MAX_DIRS = 200;
const FS_SKIP_DIRS = new Set(['node_modules', 'vendor', 'wp-includes', 'wp-admin', 'dist', 'build']);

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
   *
   * With no URL this module runs FILESYSTEM mode rather than reporting NOT
   * CHECKED, on purpose: unlike the other WordPress probes it has a real
   * second way to look (a checkout that commits wp-config.php.bak, a dump or a
   * .env is a true finding before any deploy), and that scan really happens.
   */
  async run(result, config) {
    const moduleConfig = (config && config.wpExposedFiles) || {};
    const url = moduleConfig.url
      || this._liveTargetUrl(config);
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
        + 'exposed backups and config files may still be public.', baseline.diagnostic);
      return;
    }

    const tally = { probed: 0, errors: 0, found: 0, unverified: 0, redirects: 0 };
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
        severity: 'info', ...failureDetails(`Could not probe ${entry.path}.`, err),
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
    if (res.status >= 300 && res.status < 400) tally.redirects += 1;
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
    if (baseline.redirect && tally.probed > 0 && tally.redirects === tally.probed) {
      // Redirects are deliberately not followed (SSRF guard), so nothing was inspected.
      addNotChecked(result, 'wp-exposed-files:summary', `wpExposedFiles: NOT CHECKED — on ${base}, ${redirectReason(baseline)}. `
        + 'This is not a clean result.');
      return;
    }
    if (baseline.refused && tally.found + tally.unverified === 0) {
      addNotChecked(result, 'wp-exposed-files:summary', `wpExposedFiles: NOT CHECKED — ${baseline.refused}. This is not a clean result.`);
      return;
    }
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
    // any checkout; they are reported only in a directory that is evidently a
    // deployable WordPress web root (wp-load.php beside wp-includes/). The root
    // and its subfolders down to FS_MAX_DEPTH are searched (a site often lives
    // in wp/ or public_html/), each judged as its own directory.
    const { dirs, cut } = this._collectDirs(projectRoot);
    let foundCount = 0;
    let checked = 0;
    for (const dir of dirs) {
      const webRoot = isWebRoot(dir);
      const entries = KNOWN_BAD_PATHS.filter((e) => e.scope !== 'http-only' && (webRoot || e.scope !== 'webroot-only'));
      checked += entries.length;
      for (const entry of entries) {
        if (!this._safeExists(path.join(dir, entry.path))) continue;
        foundCount += 1;
        const rel = path.relative(projectRoot, path.join(dir, entry.path)).split(path.sep).join('/');
        result.addCheck(`wp-exposed-files:fs:${rel}`, false, {
          severity: entry.severity,
          message: `FILE PRESENT: ${rel} — ${entry.reason}. Delete before deploying.`,
        });
      }
    }
    result.addCheck('wp-exposed-files:fs-summary', true, {
      severity: 'info', evidence: true,
      message: `wpExposedFiles (filesystem mode): checked ${checked} known-bad path(s) across ${dirs.length} director${dirs.length === 1 ? 'y' : 'ies'} (depth <= ${FS_MAX_DEPTH}); ${foundCount} found in checkout`,
    });
    if (cut.capped || cut.deeper > 0) {
      const why = [cut.capped ? `the ${FS_MAX_DIRS}-directory cap stopped the walk (more directories exist)` : '',
        cut.deeper > 0 ? `${cut.deeper} deeper director${cut.deeper === 1 ? 'y was' : 'ies were'} beyond the depth bound of ${FS_MAX_DEPTH}` : ''].filter(Boolean).join('; ');
      addNotChecked(result, 'wp-exposed-files:fs-not-checked',
        `wpExposedFiles (filesystem mode): NOT CHECKED for part of the tree — ${why}. A "0 found" above covers only the ${dirs.length} director${dirs.length === 1 ? 'y' : 'ies'} searched.`);
    }
  }

  /** projectRoot plus its subfolders to FS_MAX_DEPTH (segments, bounded count, no dot-dirs / dependency dirs). */
  _collectDirs(projectRoot) {
    const out = [projectRoot];
    const cut = { capped: false, deeper: 0 };
    const walk = (dir, depth) => {
      let names;
      try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; } // error-ok — unreadable directory: skipped
      const subs = names.filter((d) => d.isDirectory() && !d.name.startsWith('.') && !FS_SKIP_DIRS.has(d.name));
      if (depth >= FS_MAX_DEPTH) { cut.deeper += subs.length; return; }
      for (const d of subs) {
        if (out.length >= FS_MAX_DIRS) { cut.capped = true; return; }
        out.push(path.join(dir, d.name));
        walk(path.join(dir, d.name), depth + 1);
      }
    };
    walk(projectRoot, 0);
    return { dirs: out, cut };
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
// Exported for tests
module.exports.KNOWN_BAD_PATHS = KNOWN_BAD_PATHS;
