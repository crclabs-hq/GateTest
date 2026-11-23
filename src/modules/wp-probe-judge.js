/**
 * Shared judgement for the WordPress HTTP probe modules (the ONE definition;
 * wpExposedFiles, wpBackupValidation, wpUserEnumerate, wpAdminProtection,
 * wpVersionLeak and wpXmlrpcExposed import it). Not a registered module: the
 * registry names its modules explicitly, so this file is never instantiated.
 *
 * A 2xx is not an exposure. A catch-all site (SPA, headless front end,
 * maintenance page) answers 200 to every path. A probe counts only when it
 * differs from the site's own soft-404 AND its bytes look like the file it
 * names. A bot-protection CHALLENGE is a challenge, not a mention of the word
 * "captcha": a normal page with a reCAPTCHA widget is judged like any other.
 */

const crypto = require('crypto');
const { failureDetails, diagnosticText } = require('../core/diagnostic');
const fs = require('fs');
const path = require('path');
const { guardedFetch } = require('../core/guarded-fetch');

const PREFIX_BYTES = 2048;

// A challenge answered with an error status: the block page may say any of these.
const BLOCK_PAGE_RE = /just a moment|cf[-_]chl|cdn-cgi\/challenge|challenge-platform|attention required|checking your browser|enable javascript and cookies|request blocked|incapsula|_Incapsula_Resource|sucuri website firewall|access denied|you have been blocked|captcha|are you (a )?(human|robot)|akamai|reference #[0-9a-f]+\./i;
// A challenge answered 200 (an interstitial): BOTH a specific title AND a
// challenge-only marker (or Cloudflare's cf-mitigated: challenge header), in a
// SHORT page. A small page titled "Are you human?" or an article that quotes
// cf_chl_opt is a page, not a challenge.
const INTERSTITIAL_TITLE_RE = /<title[^>]*>\s*(just a moment|attention required|checking your browser|please wait[^<]*|one more step|security check|are you (a )?human\??|verify you are human|access denied|request blocked|you have been blocked)[^<]*<\/title>/i;
const INTERSTITIAL_MARKER_RE = /cf[-_]chl[-_]|__cf_chl|cf_chl_opt|_Incapsula_Resource|Checking your browser before accessing|Pardon Our Interruption/i;
const INTERSTITIAL_MAX_BYTES = 16 * 1024;

const HTML_RE = /^\s*(<!doctype html|<html|<head|<body|<\?xml)/i;
const SQL_RE = /CREATE TABLE|INSERT INTO|DROP TABLE IF EXISTS|LOCK TABLES|^-- (MySQL|MariaDB|PostgreSQL) (database )?dump|^-- (Server version|Host: .*Database:|Dumping data for table|Table structure for table|Dump completed)|^SET (NAMES|SQL_MODE|FOREIGN_KEY_CHECKS|statement_timeout|client_encoding|@OLD_)|^\/\*!\d{5}/im;

const startsWith = (buf, bytes) => bytes.every((b, i) => buf[i] === b);
const isJsonObject = (t, re) => { try { const j = JSON.parse(t); return !!j && typeof j === 'object' && re.test(Object.keys(j).join(' ')); } catch { return false; } };
const mediaType = (type) => String(type || '').split(';')[0].trim().toLowerCase();

// kind -> does this content look like the file it names?
const SIGNATURES = {
  config: (f) => /DB_PASSWORD|DB_NAME|DB_HOST|DB_USER|\$table_prefix|AUTH_KEY|define\s*\(\s*['"]/.test(f.text),
  log: (f) => !f.isHtml && /PHP (Warning|Notice|Fatal|Deprecated|Parse)|Stack trace|\bon line \d+|^\[\d{1,2}-\w{3}-\d{4}/m.test(f.text),
  'git-head': (f) => /^ref:\s*refs\//.test(f.text) || /^[0-9a-f]{40}\s*$/.test(f.text),
  'git-config': (f) => /^\s*\[(core|remote ["'][^"']+["']|branch ["'][^"']+["'])\]/m.test(f.text),
  env: (f) => !f.isHtml && /^(export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*\S/m.test(f.text),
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

const isChallengeHeader = (res) => String(res.mitigated || (res.headers && res.headers['cf-mitigated']) || '').toLowerCase() === 'challenge';

/** First <title> and the first tag names: a cheap structural signature for "is this the same page template". */
function templateOf(text) {
  const t = text.match(/<title[^>]*>([^<]*)</i);
  const tags = (text.match(/<[a-zA-Z][a-zA-Z0-9-]*/g) || []).slice(0, 40).join('').toLowerCase();
  return { title: t ? t[1].trim() : '', shape: crypto.createHash('sha256').update(tags).digest('hex') };
}

/** Normalise a probe response (real or injected) into the fields judged. */
function viewOf(res) {
  const buf = res.head instanceof Buffer ? res.head : Buffer.from(typeof res.body === 'string' ? res.body : '', 'latin1');
  const text = buf.toString('latin1');
  const type = mediaType(res.contentType || (res.headers && res.headers['content-type']));
  return {
    status: res.status, buf, text, type, isHtml: /html/.test(type) || HTML_RE.test(text),
    hash: crypto.createHash('sha256').update(buf.subarray(0, 1024)).digest('hex'),
    length: Number(res.length) || buf.length,
    ...templateOf(text),
  };
}

/**
 * Why a response means "the site refused to be measured", or null.
 * An error status (>= 400) carrying a block-page signature, a 429, or a short
 * 2xx interstitial page. A full page that merely contains a captcha widget is
 * not a challenge. `strict` (the baseline request) also treats a bare
 * 401/403/503/5xx as blocked: every unknown path being refused leaves nothing
 * to compare against.
 */
function blockedReason(res, strict) {
  const status = res.status;
  if (status === 429) return 'the site rate-limited the scanner (429)';
  const v = viewOf(res);
  const head = v.text.slice(0, 4096);
  if (status >= 400 && BLOCK_PAGE_RE.test(head)) return `a bot-protection block page answered (HTTP ${status})`;
  if (status >= 200 && status < 300 && v.isHtml && v.buf.length < INTERSTITIAL_MAX_BYTES
    && ((INTERSTITIAL_TITLE_RE.test(head) && INTERSTITIAL_MARKER_RE.test(head)) || isChallengeHeader(res))) {
    return `a bot-protection interstitial page answered (HTTP ${status})`;
  }
  if (strict && (status === 401 || status === 403 || status === 405 || status === 503 || status >= 500)) {
    return `unknown paths answer HTTP ${status}, so the site blocks or fails the scanner`;
  }
  return null;
}

/**
 * One control request to an address that cannot exist. `kind` 'file' asks for a random .php file, 'dir' for a random
 * directory: a site that treats the two differently (a framework that 404s files and catches routes) is judged on both.
 */
async function baselineProbe(probe, base, timeoutMs, kind = 'file') {
  const token = crypto.randomBytes(8).toString('hex');
  const target = kind === 'dir' ? `${base}/gt-baseline-${token}/` : `${base}/gt-baseline-${token}.php`;
  try { return { res: await probe(target, { timeoutMs }) }; } catch (err) {
    return { err: diagnosticText(err) || 'request failed' };
  }
}

/**
 * Learn the site's soft-404 signature from TWO random paths that cannot exist
 * (a catch-all whose body varies per path still shares its content type and
 * shape). Returns { soft, fps, redirect } or { notChecked: reason }.
 */
async function learnBaseline(probe, base, timeoutMs) {
  const tries = [await baselineProbe(probe, base, timeoutMs, 'file'), await baselineProbe(probe, base, timeoutMs, 'dir')];
  for (const t of tries) {
    if (t.err) return { notChecked: 'the baseline request failed, so no probe could be judged', diagnostic: t.err };
    const reason = blockedReason(t.res, true);
    if (reason) return { notChecked: reason };
  }
  const soft = tries.filter((t) => t.res.status >= 200 && t.res.status < 300);
  const redirect = tries.every((t) => t.res.status >= 300 && t.res.status < 400);
  return { statuses: tries.map((t) => t.res.status), soft: soft.length > 0, fps: soft.map((t) => viewOf(t.res)), redirect, target: redirect ? redirectTarget(tries[0].res, base) : '' };
}

/** origin + path of a redirect's Location (no query string, no fragment), or ''. */
function redirectTarget(res, base) {
  try {
    const u = new URL(String(res.location || (res.headers && res.headers.location) || ''), base);
    return `${u.origin}${u.pathname}`;
  } catch { return ''; }
}

/** The NOT CHECKED reason for a site that redirects every path (redirects are never followed: SSRF guard). */
function redirectReason(baseline) {
  const to = baseline.target ? ` (to ${baseline.target})` : '';
  return `every path answers with a redirect${to} and redirects are not followed, so nothing was inspected`
    + (baseline.target ? `; scan ${baseline.target} instead` : '');
}

const sameAsBaseline = (f, baseline) => !!(baseline && baseline.soft
  && baseline.fps.some((fp) => fp.hash === f.hash || (fp.type === f.type && (f.type !== '' || fp.isHtml === f.isHtml))));

// Kinds whose silence on a catch-all site would hide a likely-sensitive file.
const HIGH_VALUE = new Set(['config', 'log', 'env', 'git-head', 'git-config', 'sql', 'archive', 'listing']);

/** Different length AND title AND template from EVERY baseline sample: not just another page of the catch-all. */
const differsMaterially = (f, fps) => fps.every((fp) => Math.abs(fp.length - f.length) > Math.max(64, fp.length * 0.25)
  && fp.title !== f.title && fp.shape !== f.shape);

/**
 * 'absent' | 'exposed' | 'quiet' (catch-all look-alike) | 'unclassified' (2xx we cannot verify).
 * ORDER IS LOAD-BEARING: a content signature is judged BEFORE "same type as the
 * catch-all", or a real file served with the catch-all's content type goes quiet.
 */
function classifyProbe(kind, res, baseline) {
  if (res.status < 200 || res.status >= 300) return 'absent';
  const f = viewOf(res);
  const soft = !!(baseline && baseline.soft);
  const sig = SIGNATURES[kind];
  // A signature the catch-all page itself satisfies (it echoes define( or SET NAMES) proves nothing here.
  const sigUsable = sig && !(soft && baseline.fps.some((fp) => sig(fp)));
  if (sigUsable && sig(f)) return soft && baseline.fps.some((fp) => fp.hash === f.hash) ? 'quiet' : 'exposed';
  if (soft && HIGH_VALUE.has(kind) && f.isHtml && differsMaterially(f, baseline.fps)) return 'unclassified';
  if (sameAsBaseline(f, baseline)) return 'quiet';
  if (soft && f.isHtml) return 'quiet';
  return 'unclassified';
}

/** Why a site cannot be judged by what its addresses answer, or null when it can: refuses everything, redirects everything, or answers 200 to everything. */
const CATCH_ALL_REASON = 'this site answers every address the same way, so the address test cannot tell whether this path exists';
function untestableReason(baseline) {
  if (!baseline) return null;
  if (baseline.notChecked) return baseline.notChecked;
  if (baseline.redirect) return redirectReason(baseline);
  if (baseline.soft) return CATCH_ALL_REASON;
  return null;
}

/**
 * Positive evidence that the site is WordPress, recorded by a module that verified it from CONTENT (a login form in the
 * body, the xmlrpc.php fingerprint text, the readme's WordPress heading, a users API in WordPress's own shape). The
 * scan result reads these, never a bare status. One definition: the state builder looks for exactly this prefix.
 */
const WP_EVIDENCE_PREFIX = 'wp-evidence:';
function addWpEvidence(result, signal) {
  result.addCheck(`${WP_EVIDENCE_PREFIX}${signal}`, true, { severity: 'info', message: `WordPress confirmed from content: ${signal}` });
}

/** A passing info check the verdict (src/core/not-checked.js) files as NOT CHECKED. */
function addNotChecked(result, name, message, err) {
  result.addCheck(name, true, failureDetails(message, err, { severity: 'info', notChecked: true }));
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
    return {
      status: res.status, contentType: res.headers.get('content-type') || '', location: res.headers.get('location') || '',
      mitigated: res.headers.get('cf-mitigated') || '',
      length: Number(res.headers.get('content-length')) || head.length, head,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** The directory is evidently a deployable WordPress web root (core entry point + core directory). */
function isWebRoot(dir) {
  const has = (n) => { try { return fs.existsSync(path.join(dir, n)); } catch { return false; } };
  return has('wp-load.php') && has('wp-includes');
}

module.exports = { CATCH_ALL_REASON, WP_EVIDENCE_PREFIX, untestableReason, addWpEvidence, redirectReason, learnBaseline, classifyProbe, blockedReason, viewOf, addNotChecked, fetchPrefix, isWebRoot };
