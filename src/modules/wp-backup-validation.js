/**
 * WordPress — Backup-existence + exposed-backup detection.
 *
 * Painkiller #7 from docs/wp-painkillers-v1.md: "No tested backup —
 * host had an outage and I lost a week." The single most common reason
 * for catastrophic data loss in WordPress is "I assumed my host was
 * backing up; they weren't / the backup was corrupt / I couldn't
 * restore it." Owners who SAW a recent backup file referenced sleep
 * better than owners who didn't.
 *
 * Detection strategy:
 *
 *   1. Backup plugin fingerprinting:
 *      Detect installed backup plugins via the same plugin-asset URL
 *      pattern as wpPluginCveCheck (UpdraftPlus, BackWPup, Duplicator,
 *      BlogVault, WPBackItUp, UpdraftCentral, etc.).
 *      → Tells the customer they HAVE a backup tool.
 *
 *   2. Exposed-backup detection:
 *      Probe known backup-output paths for accessible files. Find any
 *      and the finding is CRITICAL — anyone can download your full
 *      site. Paths probed include the canonical output directories
 *      for UpdraftPlus, BackWPup, Duplicator, All-in-One WP Migration,
 *      plus generic /backup.zip /backup.sql /site.zip in the webroot.
 *
 *   3. Missing-backup signal:
 *      Host-level and server-side backups are invisible from outside, and a
 *      custom domain says nothing about the host, so "no backup plugin
 *      visible" is an info note ("not detectable from outside"), never a
 *      warning. Exposure probes are judged against the site's own soft-404
 *      and the bytes of the file (see wp-exposed-files.js `probe`).
 *
 * Module ID: 101 (WordPress family).
 * Pre-authorisation: Craig 2026-05-13 — WordPress side product Boss Rule D.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { guardedFetch } = require('../core/guarded-fetch');
const { readBoundedText } = require('../core/bounded-body');
const { redirectReason, learnBaseline, classifyProbe, blockedReason, addNotChecked, fetchPrefix } = require('./wp-probe-judge');

const BACKUP_PLUGIN_SLUGS = [
  'updraftplus',
  'backwpup',
  'duplicator',
  'duplicator-pro',
  'wpbackitup',
  'blogvault',
  'all-in-one-wp-migration',
  'wp-time-capsule',
  'backupbuddy',
  'jetpack-backup',
  'vaultpress',
  'wpvivid-backuprestore',
  'wp-database-backup',
];

// Known exposed-backup paths to probe. Each entry is a known artefact of
// a popular backup plugin.
const EXPOSED_BACKUP_PATHS = [
  // UpdraftPlus
  { path: 'wp-content/updraft/', kind: 'listing', severity: 'error', plugin: 'UpdraftPlus' },
  { path: 'wp-content/uploads/updraft/', kind: 'listing', severity: 'error', plugin: 'UpdraftPlus' },
  // BackWPup
  { path: 'wp-content/uploads/backwpup-logs/', kind: 'listing', severity: 'error', plugin: 'BackWPup' },
  // Duplicator
  { path: 'wp-snapshots/', kind: 'listing', severity: 'error', plugin: 'Duplicator' },
  { path: 'wp-content/uploads/duplicator/', kind: 'listing', severity: 'error', plugin: 'Duplicator' },
  // All-in-One WP Migration
  { path: 'wp-content/ai1wm-backups/', kind: 'listing', severity: 'error', plugin: 'All-in-One WP Migration' },
  // Generic / manual backups in webroot
  { path: 'backup.zip', kind: 'archive', severity: 'error', plugin: 'manual backup file' },
  { path: 'backup.sql', kind: 'sql', severity: 'error', plugin: 'manual backup file' },
  { path: 'site.zip', kind: 'archive', severity: 'error', plugin: 'manual backup file' },
  { path: 'dump.sql', kind: 'sql', severity: 'error', plugin: 'manual backup file' },
  { path: 'database.sql', kind: 'sql', severity: 'error', plugin: 'manual backup file' },
  { path: 'wp-content/uploads/backup.sql', kind: 'sql', severity: 'error', plugin: 'manual backup in uploads' },
  { path: 'wp-content/uploads/db-backup.sql', kind: 'sql', severity: 'error', plugin: 'manual backup in uploads' },
];

const PLUGIN_URL_REGEX = /\/wp-content\/plugins\/([a-z0-9-]+)\//gi;

class WpBackupValidationModule extends BaseModule {
  constructor() {
    super(
      'wpBackupValidation',
      'WordPress — checks whether a backup plugin is installed AND whether any backup files are publicly exposed (catastrophic data leak)'
    );
  }

  async run(result, config) {
    const moduleConfig = (config && config.wpBackupValidation) || {};
    const url = moduleConfig.url
      || this._liveTargetUrl(config);
    if (!url) {
      addNotChecked(result, 'wp-backup:no-url',
        'wpBackupValidation: NOT CHECKED — no site URL was provided (this module probes a live WordPress site, not a checkout).');
      return;
    }
    const normalised = this._normaliseBaseUrl(url);
    if (!normalised) {
      result.addCheck('wp-backup:bad-url', false, {
        severity: 'error',
        message: `wpBackupValidation: cannot parse URL "${url}"`,
      });
      return;
    }

    // Bound (not extracted bare): a bare method reference loses `this`, every
    // probe then throws and each catch emits a passed check (wpVersionLeak,
    // 2026-09-02; the guard test matches any `this._default*`).
    const fetchFn = moduleConfig.fetchFn || this._defaultFetch.bind(this);
    const probeFn = moduleConfig.probeFn || this._defaultProbe.bind(this);
    const timeoutMs = Math.max(1000, Math.min(moduleConfig.timeoutMs || 8000, 30000));

    const home = await this._readHomepage(result, fetchFn, normalised, timeoutMs);
    this._reportPlugins(result, home);
    const exposure = await this._probeExposure(result, probeFn, normalised, timeoutMs);
    this._summarise(result, home, exposure);
  }

  /** Homepage HTML for plugin fingerprinting; `failed` when it could not be read. */
  async _readHomepage(result, fetchFn, base, timeoutMs) {
    const home = { html: '', failed: false, slugs: new Set() };
    try {
      const res = await fetchFn(`${base}/`, { timeoutMs });
      const blocked = blockedReason(res, false);
      if (blocked) {
        home.failed = true;
        result.addCheck('wp-backup:homepage-unusable', true, {
          severity: 'info', message: `Homepage could not be judged: ${blocked} — plugin detection could not run`,
        });
      } else if (res.status >= 200 && res.status < 300 && typeof res.body === 'string') {
        home.html = res.body;
      } else {
        // A 403/500/redirect-loop homepage yields no HTML to search either.
        home.failed = true;
        result.addCheck('wp-backup:homepage-unusable', true, {
          severity: 'info',
          message: `Homepage returned ${res.status} with no usable HTML — plugin detection could not run`,
        });
      }
    } catch (err) {
      home.failed = true;
      result.addCheck('wp-backup:homepage-error', true, {
        severity: 'info', ...failureDetails('Could not fetch the homepage.', err),
      });
    }
    const re = new RegExp(PLUGIN_URL_REGEX.source, 'gi');
    let m;
    while ((m = re.exec(home.html)) !== null) {
      if (BACKUP_PLUGIN_SLUGS.includes(m[1])) home.slugs.add(m[1]);
    }
    return home;
  }

  _reportPlugins(result, home) {
    if (home.slugs.size > 0) {
      result.addCheck('wp-backup:plugin-detected', true, {
        severity: 'info', evidence: true,
        message:
          `wpBackupValidation: backup plugin(s) detected on the site: ${[...home.slugs].join(', ')}. ` +
          `Good. Confirm your most recent backup is recent (last 7 days) and that you've TESTED a restore — ` +
          `an untested backup is no backup.`,
      });
    } else if (home.failed) {
      // WE NEVER READ THE HOMEPAGE, SO WE CANNOT SAY WHAT IS NOT ON IT
      // (measured 2026-09-04: a failed fetch produced a blocking warning).
      addNotChecked(result, 'wp-backup:not-checked',
        'wpBackupValidation: NOT CHECKED — the homepage could not be read, so no backup '
        + 'plugin detection was possible. This is neither a pass nor a finding; re-run when '
        + 'the site is reachable.');
    } else {
      // Host-level and server-side backups (managed hosts, cPanel, snapshots)
      // leave no trace in the page, and a custom domain says nothing about the
      // host. Not seeing a plugin from outside is not a defect.
      result.addCheck('wp-backup:plugin-not-visible', true, {
        severity: 'info', evidence: true,
        message:
          'wpBackupValidation: no backup plugin is visible from outside. Host-level and server-side backups '
          + 'cannot be detected from outside, so this is not a finding. Verify in your hosting dashboard or '
          + 'plugin list that a backup runs on a schedule and that you have TESTED a restore.',
      });
    }
  }

  /** Probe the backup paths against the site's soft-404; returns tallies, or { notChecked }. */
  async _probeExposure(result, probeFn, base, timeoutMs) {
    const baseline = await learnBaseline(probeFn, base, timeoutMs);
    if (baseline.notChecked) return { notChecked: baseline.notChecked, total: EXPOSED_BACKUP_PATHS.length };
    const t = { total: EXPOSED_BACKUP_PATHS.length, found: 0, unverified: 0, errors: 0, redirects: 0, redirectAll: false, baseline };
    for (const entry of EXPOSED_BACKUP_PATHS) {
      const probeUrl = `${base}/${entry.path}`;
      let res;
      try {
        res = await probeFn(probeUrl, { timeoutMs });
      } catch {
        t.errors += 1; // Not "this backup is not exposed" — we never got an answer.
        continue;
      }
      if (blockedReason(res, false)) { t.errors += 1; continue; }
      if (res.status >= 300 && res.status < 400) t.redirects += 1;
      const verdict = classifyProbe(entry.kind, res, baseline);
      if (verdict === 'exposed') {
        t.found += 1;
        result.addCheck(`wp-backup:exposed:${entry.path}`, false, {
          severity: entry.severity,
          message:
            `EXPOSED BACKUP: ${probeUrl} returns ${res.status} with content that matches a ${entry.plugin} backup. ` +
            `Anyone on the internet can download it; it contains your ENTIRE database (including hashed admin passwords) and uploaded files. ` +
            `This is a catastrophic data leak. ` +
            `Fix immediately: (1) delete the file or directory from the server, ` +
            `(2) rotate ALL WordPress passwords + your database password, ` +
            `(3) generate fresh WordPress secret keys (https://api.wordpress.org/secret-key/1.1/salt/), ` +
            `(4) audit recent admin logins for unauthorised access.`,
        });
      } else if (verdict === 'unclassified') {
        t.unverified += 1;
        result.addCheck(`wp-backup:unverified:${entry.path}`, false, {
          severity: 'warning',
          message: `UNVERIFIED: ${probeUrl} answered ${res.status} but the content does not look like a ${entry.plugin} backup `
            + `and is not this site's soft-404 page, so it is not confirmed as exposed. Check it by hand.`,
        });
      }
    }
    // Redirects are not followed (SSRF guard): a site that redirects every path was not inspected.
    t.redirectAll = baseline.redirect && t.redirects > 0 && t.redirects === t.total - t.errors;
    return t;
  }

  _summarise(result, home, t) {
    if (t.redirectAll) {
      t.notChecked = redirectReason(t.baseline);
    }
    if (!t.notChecked && t.found + t.unverified === 0) t.notChecked = t.baseline.refused;
    if (t.notChecked || t.errors >= t.total) {
      addNotChecked(result, 'wp-backup:summary',
        `wpBackupValidation: NOT CHECKED — ${t.notChecked ? `the ${t.total} exposed-backup probes were not run: ${t.notChecked}`
          : `all ${t.total} exposed-backup probes failed to complete`}. `
        + 'This is not a clean result; the site could not be measured.');
      return;
    }
    const plugins = home.failed ? 'not checked' : home.slugs.size;
    const tail = t.errors > 0 || home.failed
      ? ` across the ${t.total - t.errors} of ${t.total} paths that could be probed — partial result.`
      : '. Best state: at least one plugin detected AND zero exposed files.';
    const unverified = t.unverified > 0 ? ` unverified=${t.unverified},` : '';
    result.addCheck('wp-backup:summary', true, {
      severity: 'info', evidence: true,
      message: `wpBackupValidation: plugins detected=${plugins},${unverified} exposed-backup files=${t.found}${tail}`,
    });
  }

  _normaliseBaseUrl(input) {
    if (!input || typeof input !== 'string') return null;
    let raw = input.trim();
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    try {
      const u = new URL(raw);
      return `${u.protocol}//${u.host}`;
    } catch {
      return null;
    }
  }

  async _defaultFetch(url, { timeoutMs }) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      // A hosted scan (our box, a stranger's URL) re-validates every redirect hop
      // (src/core/guarded-fetch.js); only the CLI on the operator's own machine (hosted === false) does not.
      const { response: res } = await guardedFetch(url, {
        method: 'GET',
        signal: ac.signal,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)' },
      }, this._egress());
      const text = await readBoundedText(res, { maxBytes: 64 * 1024, signal: ac.signal });
      return { status: res.status, body: text };
    } finally {
      clearTimeout(timer);
    }
  }

  async _defaultProbe(url, opts) {
    // Bounded GET prefix (not HEAD): the bytes are judged against the file the path names.
    return fetchPrefix(url, opts, this._egress());
  }
}

module.exports = WpBackupValidationModule;
module.exports.BACKUP_PLUGIN_SLUGS = BACKUP_PLUGIN_SLUGS;
module.exports.EXPOSED_BACKUP_PATHS = EXPOSED_BACKUP_PATHS;
