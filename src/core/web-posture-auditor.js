'use strict';

/**
 * Universal Owner-Verified Passive Web & API Security Posture Auditor (`web-posture-auditor.js`).
 *
 * Strictly defensive, zero-exploit, read-only posture evaluator for WordPress and non-WordPress
 * web apps and APIs. Operates on deterministic HTTP/TLS snapshots and exposes an optional
 * fail-closed live passive collector gated on `target-ownership-guard.js`.
 */

const http = require('node:http');
const https = require('node:https');
const { verifyTargetOwnership } = require('./target-ownership-guard');

const MIN_HSTS_MAX_AGE = 15552000;
const CERT_EXPIRY_ADVISORY_DAYS = 30;
const MS_PER_DAY = 86400000;
const MAX_SNIPPET_BYTES = 2048;
const DEFAULT_PROBE_PATHS = Object.freeze([
  '/.env', '/.git/HEAD', '/config.json', '/wp-config.php.bak',
  '/wp-content/debug.log', '/xmlrpc.php', '/readme.html', '/wp-json/wp/v2/users',
]);
const WEAK_TLS = new Set(['sslv2', 'sslv3', 'tlsv1', 'tlsv1.0', 'tlsv1.1', 'none', 'http']);
const STRONG_TLS = new Set(['tlsv1.2', 'tlsv1.3']);
const SESSION_COOKIE_RE = /(?:sess|session|sid|token|auth|jwt|csrf|xsrf|wordpress_logged_in|wp_logged_in|wordpress_sec|phpsessid|connect\.sid|next-auth)/i;
const VERSION_BANNER_RE = /[a-z0-9_-]+\/\d+(?:\.\d+)+/i;
const ENV_LINE_RE = /(?:^|\n)\s*[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/;

const ctl = (asvs, soc2, iso, pci, cra) => Object.freeze({ 'OWASP-ASVS': asvs, SOC2: soc2, ISO27001: iso, 'PCI-DSS-4.0': pci, 'EU-CRA': cra });
const CONTROLS = Object.freeze({
  hsts: ctl('V14.4.5', 'CC6.7', 'A.8.24', 'Req 4.2.1', 'Annex I §1(2)(e)'),
  csp: ctl('V14.4.3', 'CC6.6', 'A.8.26', 'Req 6.4.3', 'Annex I §1(2)(c)'),
  nosniff: ctl('V14.4.4', 'CC6.6', 'A.8.26', 'Req 6.2.4', 'Annex I §1(2)(c)'),
  framing: ctl('V14.4.7', 'CC6.6', 'A.8.26', 'Req 6.2.4', 'Annex I §1(2)(c)'),
  referrer: ctl('V14.4.6', 'CC6.7', 'A.8.11', 'Req 6.2.4', 'Annex I §1(2)(f)'),
  permissions: ctl('V14.4.1', 'CC6.6', 'A.8.9', 'Req 2.2.2', 'Annex I §1(2)(b)'),
  cache: ctl('V8.2.1', 'CC6.1', 'A.8.11', 'Req 3.3.1', 'Annex I §1(2)(f)'),
  disclosure: ctl('V14.3.3', 'CC6.6', 'A.8.9', 'Req 2.2.5', 'Annex I §1(2)(b)'),
  cookies: ctl('V3.4.1', 'CC6.1', 'A.8.5', 'Req 6.2.4', 'Annex I §1(2)(d)'),
  cors: ctl('V14.5.3', 'CC6.1', 'A.8.20', 'Req 6.2.4', 'Annex I §1(2)(d)'),
  tls: ctl('V9.1.1', 'CC6.7', 'A.8.24', 'Req 4.2.1', 'Annex I §1(2)(e)'),
  exposure: ctl('V14.3.2', 'CC6.1', 'A.8.12', 'Req 2.2.2', 'Annex I §1(2)(b)'),
});

function normalizeHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').toLowerCase().trim();
    if (key && v !== undefined && v !== null) out[key] = Array.isArray(v) ? v.map(String) : String(v);
  }
  return out;
}

const headerVal = (h, k) => (Array.isArray(h[k]) ? (h[k][0] || '').trim() : typeof h[k] === 'string' ? h[k].trim() : '');
const verdictOf = (list) => (list.some((f) => f.severity === 'BLOCKED') ? 'BLOCKED' : list.some((f) => f.severity === 'ADVISORY') ? 'ADVISORY' : 'PASSED');
const finding = (slug, domain, severity, title, detail, remediation, ctlKey) => ({
  ruleId: `security:posture-${slug}`, domain, severity, title, detail, remediation,
  controls: { ...(CONTROLS[ctlKey] || CONTROLS.exposure) },
});

function parseCsp(cspValue) {
  const map = {};
  for (const seg of String(cspValue || '').split(';')) {
    const toks = seg.trim().split(/\s+/).filter(Boolean);
    if (toks.length && !map[toks[0].toLowerCase()]) map[toks[0].toLowerCase()] = toks.slice(1).map((t) => t.toLowerCase());
  }
  return map;
}

function auditSecurityHeaders(rawHeaders, opts = {}) {
  const h = normalizeHeaders(rawHeaders);
  const findings = [];
  const add = (slug, sev, title, detail, rem, key) => findings.push(finding(slug, 'headers', sev, title, detail, rem, key));

  const hsts = headerVal(h, 'strict-transport-security');
  if (!hsts) {
    add('hsts-missing', 'BLOCKED', 'Missing Strict-Transport-Security header', 'HTTPS transport enforcement is absent.', 'Send Strict-Transport-Security: max-age=31536000; includeSubDomains.', 'hsts');
  } else {
    const m = /max-age\s*=\s*(\d+)/i.exec(hsts);
    const maxAge = m ? Number.parseInt(m[1], 10) : -1;
    if (!Number.isFinite(maxAge) || maxAge <= 0) add('hsts-invalid-max-age', 'BLOCKED', 'Invalid HSTS max-age directive', `HSTS "${hsts}" lacks a positive max-age.`, 'Set HSTS max-age >= 15552000.', 'hsts');
    else if (maxAge < MIN_HSTS_MAX_AGE) add('hsts-short-max-age', 'ADVISORY', 'Short HSTS max-age duration', `HSTS max-age=${maxAge} < ${MIN_HSTS_MAX_AGE}s.`, 'Increase HSTS max-age to at least 15552000 seconds.', 'hsts');
  }

  const csp = headerVal(h, 'content-security-policy');
  const dirs = csp ? parseCsp(csp) : {};
  if (!csp) {
    add('csp-missing', 'BLOCKED', 'Missing Content-Security-Policy header', 'No CSP restricts script or resource origins.', 'Deploy a strict Content-Security-Policy with explicit script-src and frame-ancestors.', 'csp');
  } else {
    const scriptSrc = dirs['script-src'] || dirs['default-src'] || [];
    if (Object.values(dirs).flat().includes("'unsafe-eval'")) add('csp-unsafe-eval', 'BLOCKED', 'CSP allows unsafe-eval', 'CSP permits dynamic code execution via unsafe-eval.', "Remove 'unsafe-eval' from CSP.", 'csp');
    if (scriptSrc.includes("'unsafe-inline'")) add('csp-unsafe-inline-script', 'BLOCKED', 'CSP allows unsafe-inline in script-src', 'Effective script-src permits inline script execution.', "Replace 'unsafe-inline' in script-src with nonces or hashes.", 'csp');
    if (scriptSrc.includes('*') || (dirs['default-src'] || []).includes('*')) add('csp-wildcard-source', 'BLOCKED', 'CSP uses wildcard (*) source', 'Wildcard * in script-src/default-src trusts arbitrary origins.', 'Replace * with explicit trusted origins.', 'csp');
  }

  const nosniff = headerVal(h, 'x-content-type-options').toLowerCase();
  if (nosniff !== 'nosniff') add('x-content-type-options-missing', 'BLOCKED', 'Missing X-Content-Type-Options: nosniff', `Value "${nosniff || '(missing)'}" allows MIME sniffing.`, 'Set X-Content-Type-Options: nosniff.', 'nosniff');

  const xfo = headerVal(h, 'x-frame-options').toUpperCase();
  const hasFrameAncestors = Array.isArray(dirs['frame-ancestors']) && dirs['frame-ancestors'].length > 0;
  if (!hasFrameAncestors && xfo !== 'DENY' && xfo !== 'SAMEORIGIN') add('clickjacking-protection-missing', 'BLOCKED', 'Missing clickjacking protection', 'Neither CSP frame-ancestors nor X-Frame-Options (DENY/SAMEORIGIN) is set.', "Configure CSP frame-ancestors 'none' or X-Frame-Options: DENY.", 'framing');

  const ref = headerVal(h, 'referrer-policy').toLowerCase();
  if (!ref || ref === 'unsafe-url') add('referrer-policy-weak', 'ADVISORY', 'Missing or unsafe Referrer-Policy', `Referrer-Policy is "${ref || '(missing)'}".`, 'Set Referrer-Policy: strict-origin-when-cross-origin.', 'referrer');
  if (!headerVal(h, 'permissions-policy')) add('permissions-policy-missing', 'ADVISORY', 'Missing Permissions-Policy header', 'Browser feature permissions are unrestricted.', 'Set Permissions-Policy disabling unused capabilities.', 'permissions');
  if (opts.isAuthEndpoint === true) {
    const cc = headerVal(h, 'cache-control').toLowerCase();
    if (!cc.split(',').map((d) => d.trim()).includes('no-store')) add('auth-cache-control-missing-no-store', 'BLOCKED', 'Authenticated endpoint missing Cache-Control: no-store', `Cache-Control is "${cc || '(missing)'}".`, 'Set Cache-Control: private, no-store on authenticated/API endpoints.', 'cache');
  }

  const srv = headerVal(h, 'server');
  if (srv && VERSION_BANNER_RE.test(srv)) add('server-version-disclosure', 'ADVISORY', 'Server version banner disclosed', `Server header exposes "${srv}".`, 'Strip version numbers from Server responses.', 'disclosure');
  for (const hName of ['x-powered-by', 'x-aspnet-version']) {
    const val = headerVal(h, hName);
    if (val) add(`disclosure-${hName}`, 'ADVISORY', `Framework header ${hName} disclosed`, `Response leaks "${hName}: ${val}".`, `Remove the ${hName} header.`, 'disclosure');
  }

  return { domain: 'headers', checked: true, verdict: verdictOf(findings), findings };
}

function extractCookies(input) {
  if (!input) return [];
  if (typeof input === 'string') return [input];
  if (Array.isArray(input)) return input.filter((c) => typeof c === 'string' && c.trim());
  if (typeof input === 'object') {
    const sc = normalizeHeaders(input)['set-cookie'];
    return Array.isArray(sc) ? sc.filter((c) => c.trim()) : typeof sc === 'string' && sc.trim() ? [sc] : [];
  }
  return [];
}

function auditCookies(setCookieInput) {
  const cookies = extractCookies(setCookieInput);
  const findings = [];
  for (const raw of cookies) {
    const parts = raw.split(';').map((p) => p.trim()).filter(Boolean);
    if (!parts.length) continue;
    const eq = parts[0].indexOf('=');
    const name = (eq !== -1 ? parts[0].slice(0, eq) : parts[0]).trim();
    const attrs = new Map();
    for (let i = 1; i < parts.length; i += 1) {
      const aEq = parts[i].indexOf('=');
      attrs.set(aEq === -1 ? parts[i].toLowerCase() : parts[i].slice(0, aEq).trim().toLowerCase(), aEq === -1 ? true : parts[i].slice(aEq + 1).trim());
    }
    const isSession = SESSION_COOKIE_RE.test(name);
    const hasHttpOnly = attrs.has('httponly');
    const hasSecure = attrs.has('secure');
    const sameSite = typeof attrs.get('samesite') === 'string' ? attrs.get('samesite').toLowerCase() : '';
    const pathVal = typeof attrs.get('path') === 'string' ? attrs.get('path') : '';

    if (!hasHttpOnly) findings.push(finding('cookie-missing-httponly', 'cookies', isSession ? 'BLOCKED' : 'ADVISORY', `Cookie "${name}" missing HttpOnly`, 'Cookie is accessible to client-side scripts.', 'Add HttpOnly to Set-Cookie.', 'cookies'));
    if (!hasSecure) findings.push(finding('cookie-missing-secure', 'cookies', 'BLOCKED', `Cookie "${name}" missing Secure`, 'Cookie may transmit over plaintext HTTP.', 'Add Secure to Set-Cookie.', 'cookies'));
    if (sameSite !== 'lax' && sameSite !== 'strict') {
      const sev = (isSession || (sameSite === 'none' && !hasSecure)) ? 'BLOCKED' : 'ADVISORY';
      findings.push(finding('cookie-weak-samesite', 'cookies', sev, `Cookie "${name}" missing SameSite=Lax|Strict`, `SameSite is "${sameSite || '(missing)'}".`, 'Set SameSite=Lax or SameSite=Strict.', 'cookies'));
    }
    if (name.startsWith('__Host-')) {
      const issues = [];
      if (!hasSecure) issues.push('missing Secure');
      if (pathVal !== '/') issues.push(`Path must be "/" (got "${pathVal || '(missing)'}")`);
      if (attrs.has('domain')) issues.push('must not set Domain');
      if (issues.length) findings.push(finding('cookie-host-prefix-violation', 'cookies', 'BLOCKED', `Cookie "${name}" violates __Host- prefix`, `Violations: ${issues.join(', ')}.`, 'Set Secure, Path=/, and omit Domain on __Host- cookies.', 'cookies'));
    }
  }
  return { domain: 'cookies', checked: true, cookiesEvaluated: cookies.length, verdict: verdictOf(findings), findings };
}

function auditCorsPolicy(rawHeaders, requestOrigin, opts = {}) {
  const h = normalizeHeaders(rawHeaders);
  const findings = [];
  const acao = headerVal(h, 'access-control-allow-origin');
  const acac = headerVal(h, 'access-control-allow-credentials').toLowerCase() === 'true';
  const origin = String(requestOrigin || '').trim();
  const allowed = new Set(Array.isArray(opts.allowedOrigins) ? opts.allowedOrigins.map((o) => String(o).trim()) : []);

  if (acao === '*' && acac) findings.push(finding('cors-wildcard-credentials', 'cors', 'BLOCKED', 'CORS wildcard (*) paired with credentials', 'ACAO: * combined with ACAC: true.', 'Use an explicit origin allowlist with credentials.', 'cors'));
  else if (acao === 'null' && acac) findings.push(finding('cors-null-origin-credentials', 'cors', 'BLOCKED', 'CORS allows null origin with credentials', 'Sandboxed iframes can read credentialed responses via Origin: null.', 'Reject Origin: null.', 'cors'));
  else if (acao === 'null') findings.push(finding('cors-null-origin', 'cors', 'ADVISORY', 'CORS allows null origin', 'ACAO: null exposes responses to sandboxed origins.', 'Replace null with explicit trusted origins.', 'cors'));
  else if (origin && acao === origin && !allowed.has(origin) && acac) findings.push(finding('cors-reflected-origin-credentials', 'cors', 'BLOCKED', 'CORS reflects arbitrary Origin with credentials', `Echoed untrusted Origin "${origin}" with ACAC: true.`, 'Validate Origin against a static allowlist.', 'cors'));
  else if (acao === '*' && opts.isAuthEndpoint === true) findings.push(finding('cors-wildcard-auth-endpoint', 'cors', 'ADVISORY', 'Wildcard CORS on authenticated endpoint', 'Authenticated endpoint returns ACAO: *.', 'Restrict CORS to explicit origins.', 'cors'));

  return { domain: 'cors', checked: true, verdict: verdictOf(findings), findings };
}

function auditTlsPosture(tlsInfo, opts = {}) {
  if (!tlsInfo || typeof tlsInfo !== 'object') return { domain: 'tls', checked: false, verdict: 'NOT CHECKED', reason: 'missing_tls_telemetry', findings: [] };
  const findings = [];
  const proto = String(tlsInfo.protocol || '').trim().toLowerCase();
  if (!proto) findings.push(finding('tls-protocol-unknown', 'tls', 'ADVISORY', 'TLS protocol unavailable', 'Negotiated TLS protocol missing from snapshot.', 'Enforce TLSv1.2+ (prefer TLSv1.3).', 'tls'));
  else if (WEAK_TLS.has(proto) || !STRONG_TLS.has(proto)) findings.push(finding('tls-weak-protocol', 'tls', 'BLOCKED', `Weak TLS protocol (${tlsInfo.protocol})`, `Protocol "${tlsInfo.protocol}" is deprecated or insecure.`, 'Disable SSLv3/TLSv1.0/TLSv1.1 and enforce TLSv1.2+.', 'tls'));
  if (tlsInfo.certValid === false) findings.push(finding('tls-cert-invalid', 'tls', 'BLOCKED', 'TLS certificate validation failed', 'Server presented an invalid or mismatched certificate.', 'Deploy a valid CA-signed certificate.', 'tls'));

  const nowMs = Date.parse(tlsInfo.now || opts.now || '') || Date.now();
  let daysRemaining = typeof tlsInfo.daysRemaining === 'number' && Number.isFinite(tlsInfo.daysRemaining) ? tlsInfo.daysRemaining : null;
  if (daysRemaining === null && (tlsInfo.validTo || tlsInfo.certExpiresAt)) {
    const expMs = Date.parse(tlsInfo.validTo || tlsInfo.certExpiresAt);
    if (Number.isFinite(expMs)) daysRemaining = Math.floor((expMs - nowMs) / MS_PER_DAY);
  }
  if (tlsInfo.expired === true || (daysRemaining !== null && daysRemaining <= 0)) findings.push(finding('tls-cert-expired', 'tls', 'BLOCKED', 'TLS certificate expired', `Certificate expired (${daysRemaining === null ? 'expired' : `${daysRemaining}d remaining`}).`, 'Renew the TLS certificate immediately.', 'tls'));
  else if (daysRemaining !== null && daysRemaining < CERT_EXPIRY_ADVISORY_DAYS) findings.push(finding('tls-cert-expiring-soon', 'tls', 'ADVISORY', 'TLS certificate expiring within 30 days', `Certificate expires in ${daysRemaining} day(s).`, 'Renew certificate ahead of expiry.', 'tls'));

  if (tlsInfo.httpRedirectsToHttps !== undefined || tlsInfo.httpRedirectStatus !== undefined) {
    const loc = String(tlsInfo.httpRedirectLocation || '').trim().toLowerCase();
    const code = Number(tlsInfo.httpRedirectStatus || 0);
    const statusOk = code >= 300 && code < 400 && loc.startsWith('https://');
    if (!(tlsInfo.httpRedirectsToHttps === true || (tlsInfo.httpRedirectsToHttps !== false && statusOk))) {
      findings.push(finding('tls-no-https-redirect', 'tls', 'BLOCKED', 'HTTP does not redirect to HTTPS', 'Plaintext HTTP is not redirected to HTTPS.', 'Configure 301/308 redirect from http:// to https://.', 'tls'));
    }
  }
  return { domain: 'tls', checked: true, daysRemaining, verdict: verdictOf(findings), findings };
}

function isHtmlLike(ct, snippet) {
  const c = String(ct || '').toLowerCase();
  const s = String(snippet || '').trim().toLowerCase();
  return c.includes('text/html') || c.includes('application/xhtml') || s.startsWith('<!doctype html') || s.startsWith('<html');
}

function auditExposedArtifacts(probeResponses) {
  if (!Array.isArray(probeResponses)) return { domain: 'artifacts', checked: false, verdict: 'NOT CHECKED', reason: 'missing_probe_observations', findings: [] };
  const findings = [];
  const add = (slug, sev, title, detail, rem, key = 'exposure') => findings.push(finding(slug, 'artifacts', sev, title, detail, rem, key));
  for (const probe of probeResponses) {
    if (!probe || typeof probe !== 'object') continue;
    const rawPath = String(probe.path || '').trim();
    const p = rawPath.toLowerCase();
    const status = Number(probe.status || 0);
    const ct = String(probe.contentType || '').toLowerCase();
    const snip = String(probe.bodySnippet || '');
    const html = isHtmlLike(ct, snip);

    if (status === 200 && (/<title>\s*index of \//i.test(snip) || snip.includes('Directory listing for'))) add('exposed-directory-index', 'BLOCKED', `Directory listing enabled at ${rawPath}`, 'Web server returns an auto-generated directory index.', 'Disable directory autoindex.');
    else if ((p === '/.env' || p.startsWith('/.env.')) && status === 200 && (!html || ENV_LINE_RE.test(snip))) add('exposed-env-file', 'BLOCKED', `Environment file exposed at ${rawPath}`, 'Publicly readable environment file.', 'Deny access to dot-files and rotate secrets.');
    else if ((p === '/.git/head' || p === '/.git/config') && status === 200 && (!html || snip.includes('ref: refs/') || snip.includes('[core]'))) add('exposed-git-metadata', 'BLOCKED', `Git metadata exposed at ${rawPath}`, 'Repository metadata is publicly downloadable.', 'Deny HTTP access to /.git/*.');
    else if ((p.endsWith('/config.json') || p.endsWith('/appsettings.json')) && status === 200 && (ct.includes('json') || snip.trim().startsWith('{'))) add('exposed-config-json', 'BLOCKED', `Configuration JSON exposed at ${rawPath}`, 'App config file is publicly accessible.', 'Remove config files from public webroot.');
    else if ((p.endsWith('.js.map') || p.endsWith('.css.map')) && status === 200 && (!html || snip.includes('"mappings"'))) add('exposed-source-map', 'ADVISORY', `Source map exposed at ${rawPath}`, 'Public source map reveals original source structure.', 'Restrict production source maps to private storage.');
    else if ((p.includes('wp-config.php.bak') || p.includes('wp-config.bak') || p.includes('wp-config.php~')) && status === 200 && (!html || snip.includes('DB_NAME') || snip.includes('DB_PASSWORD') || snip.includes('<?php'))) add('wp-exposed-config-backup', 'BLOCKED', `WordPress config backup exposed at ${rawPath}`, 'Backup of wp-config.php is downloadable.', 'Delete backup files, block *.bak/*~, and rotate credentials.');
    else if (p.endsWith('/wp-content/debug.log') && status === 200 && (!html || snip.includes('PHP ') || snip.includes('Stack trace'))) add('wp-exposed-debug-log', 'BLOCKED', 'WordPress debug.log publicly exposed', 'PHP debug log is publicly readable.', 'Disable public WP_DEBUG_LOG and deny direct access.');
    else if (p.endsWith('/xmlrpc.php') && ((status === 405 && snip.includes('XML-RPC')) || (status === 200 && (!html || snip.includes('XML-RPC'))))) add('wp-xmlrpc-enabled', 'ADVISORY', 'WordPress xmlrpc.php enabled', 'XML-RPC widens credential-stuffing and pingback surface.', 'Disable xmlrpc.php unless required.');
    else if (p.endsWith('/readme.html') && status === 200 && snip.toLowerCase().includes('wordpress')) add('wp-readme-exposed', 'ADVISORY', 'WordPress readme.html exposed', 'Default readme.html exposes WordPress metadata.', 'Remove or block readme.html.', 'disclosure');
    else if (p.includes('/wp-json/wp/v2/users') && status === 200 && (ct.includes('json') || (snip.includes('"slug"') && snip.includes('"id"')))) add('wp-user-enumeration', 'ADVISORY', 'WordPress REST API user enumeration enabled', '/wp-json/wp/v2/users discloses users unauthenticated.', 'Require authentication for /wp/v2/users.', 'disclosure');
  }
  return { domain: 'artifacts', checked: true, probesEvaluated: probeResponses.length, verdict: verdictOf(findings), findings };
}

function summarizeCompliance(findings) {
  const fw = { 'OWASP-ASVS': {}, SOC2: {}, ISO27001: {}, 'PCI-DSS-4.0': {}, 'EU-CRA': {} };
  for (const f of findings) {
    for (const k of Object.keys(fw)) {
      const c = f.controls && f.controls[k];
      if (c) {
        if (!fw[k][c]) fw[k][c] = [];
        if (!fw[k][c].includes(f.ruleId)) fw[k][c].push(f.ruleId);
      }
    }
  }
  return fw;
}

function evaluateWebPosture(snapshot, opts = {}) {
  const mode = opts.mode || (snapshot && snapshot.mode) || 'live';
  const ownershipVerified = opts.ownershipVerified === true || (snapshot && snapshot.ownershipVerified === true);
  const target = (snapshot && snapshot.target) || opts.target || null;
  const evaluatedAt = opts.now || (snapshot && snapshot.now) || new Date().toISOString();

  if (!ownershipVerified && mode !== 'offline-snapshot') {
    return {
      schemaVersion: '1.0.0', verdict: 'NOT CHECKED', mode, ownershipVerified: false, target,
      reason: 'ownership_not_verified', domains: {}, findings: [],
      summary: { total: 0, blocked: 0, advisory: 0, checkedDomains: 0, passedDomains: 0 },
      compliance: summarizeCompliance([]), evaluatedAt,
    };
  }

  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const isAuth = Boolean(snap.isAuthEndpoint || opts.isAuthEndpoint);
  const domains = {
    headers: snap.headers ? auditSecurityHeaders(snap.headers, { isAuthEndpoint: isAuth }) : { domain: 'headers', checked: false, verdict: 'NOT CHECKED', findings: [] },
    cookies: (snap.cookies !== undefined || snap.headers) ? auditCookies(snap.cookies !== undefined ? snap.cookies : snap.headers) : { domain: 'cookies', checked: false, verdict: 'NOT CHECKED', findings: [] },
    cors: (snap.corsHeaders || snap.headers) ? auditCorsPolicy(snap.corsHeaders || snap.headers, snap.requestOrigin || opts.requestOrigin, { allowedOrigins: snap.allowedOrigins || opts.allowedOrigins, isAuthEndpoint: isAuth }) : { domain: 'cors', checked: false, verdict: 'NOT CHECKED', findings: [] },
    tls: auditTlsPosture(snap.tls, { now: evaluatedAt }),
    artifacts: auditExposedArtifacts(snap.probeResponses),
  };

  const findings = Object.values(domains).flatMap((d) => d.findings || []);
  const checkedDomains = Object.values(domains).filter((d) => d.checked).length;
  const passedDomains = Object.values(domains).filter((d) => d.checked && d.verdict === 'PASSED').length;
  const blocked = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  const verdict = blocked > 0 ? 'BLOCKED' : advisory > 0 ? 'ADVISORY' : (checkedDomains === 0 || (opts.requireAllDomains === true && checkedDomains < 5)) ? 'NOT CHECKED' : 'PASSED';

  return {
    schemaVersion: '1.0.0', verdict, mode, ownershipVerified, target, domains, findings,
    summary: { total: findings.length, blocked, advisory, checkedDomains, passedDomains },
    compliance: summarizeCompliance(findings), evaluatedAt,
  };
}

function renderWebPostureMarkdown(report) {
  const r = report && typeof report === 'object' ? report : { verdict: 'NOT CHECKED', domains: {}, findings: [] };
  const lines = [
    '# Web & API Security Posture Audit', '',
    `- **Target:** ${r.target || 'unspecified'}`,
    `- **Verdict:** \`${r.verdict || 'NOT CHECKED'}\``,
    `- **Mode:** \`${r.mode || 'unknown'}\` | **Ownership Verified:** ${r.ownershipVerified === true ? 'yes' : 'no'}`,
  ];
  if (r.verdict === 'NOT CHECKED' && r.reason) return [...lines, `- **Reason:** \`${r.reason}\``].join('\n');
  lines.push('', '## Domain Summary', '', '| Domain | Verdict | Findings |', '| --- | --- | ---: |');
  for (const [name, dom] of Object.entries(r.domains || {})) lines.push(`| ${name} | \`${dom.verdict}\` | ${(dom.findings || []).length} |`);
  lines.push('', '## Findings', '');
  if (!Array.isArray(r.findings) || r.findings.length === 0) {
    lines.push('No posture findings detected across evaluated domains.');
  } else {
    for (const f of r.findings) {
      const c = f.controls || {};
      const ctrl = `OWASP-ASVS ${c['OWASP-ASVS'] || '-'} | SOC2 ${c.SOC2 || '-'} | ISO27001 ${c.ISO27001 || '-'} | PCI-DSS-4.0 ${c['PCI-DSS-4.0'] || '-'} | EU-CRA ${c['EU-CRA'] || '-'}`;
      lines.push(`- **[${f.severity}] \`${f.ruleId}\`** — ${f.title}: ${f.detail} _Controls:_ ${ctrl}. _Remediation:_ ${f.remediation}`);
    }
  }
  return lines.join('\n');
}

function passiveHttpRequest(urlObj, method, headers, lookup, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    const req = (urlObj.protocol === 'https:' ? https : http).request(urlObj, { method, headers, lookup, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (body.length < MAX_SNIPPET_BYTES) body += chunk.slice(0, MAX_SNIPPET_BYTES - body.length); });
      res.on('end', () => {
        const sock = res.socket;
        const protocol = sock && typeof sock.getProtocol === 'function' ? sock.getProtocol() : null;
        const cert = sock && typeof sock.getPeerCertificate === 'function' ? sock.getPeerCertificate() : null;
        done({ ok: true, status: res.statusCode || 0, headers: res.headers || {}, bodySnippet: body, tls: protocol ? { protocol, validTo: cert && cert.valid_to ? cert.valid_to : null } : null });
      });
    });
    req.on('timeout', () => { req.destroy(); done({ ok: false, reason: 'timeout' }); });
    req.on('error', (err) => done({ ok: false, reason: err ? err.code || err.message || 'network_error' : 'network_error' }));
    req.end();
  });
}

async function collectPassiveSnapshot(targetUrl, opts = {}) {
  if (opts.ownershipVerified !== true) return { ok: false, verdict: 'NOT CHECKED', reason: 'ownership_not_verified' };
  let parsed;
  try { parsed = new URL(String(targetUrl || '')); } catch (err) { return { ok: false, verdict: 'NOT CHECKED', reason: err ? 'invalid_url' : 'invalid_url' }; }
  if (parsed.protocol !== 'https:') return { ok: false, verdict: 'NOT CHECKED', reason: 'https_required_for_live_audit' };
  const decision = await verifyTargetOwnership(targetUrl, { ...opts, allowLoopback: false });
  if (!decision || decision.authorized !== true || decision.verified !== true) return { ok: false, verdict: 'NOT CHECKED', reason: (decision && decision.reason) || 'ownership_refused' };

  const requestFn = typeof opts.requestFn === 'function' ? opts.requestFn : passiveHttpRequest;
  const timeoutMs = Number(opts.timeoutMs) || 5000;
  const probeOrigin = opts.requestOrigin || 'https://untrusted-audit-origin.invalid';
  const mainRes = await requestFn(parsed, 'GET', { Origin: probeOrigin }, decision.pinnedLookup, timeoutMs);
  if (!mainRes || !mainRes.ok) return { ok: false, verdict: 'NOT CHECKED', reason: `target_unreachable:${(mainRes && mainRes.reason) || 'unknown'}` };

  const httpUrl = new URL(parsed.href);
  httpUrl.protocol = 'http:';
  const redirRes = await requestFn(httpUrl, 'HEAD', {}, decision.pinnedLookup, timeoutMs);
  const probeResponses = [];
  for (const p of (Array.isArray(opts.probePaths) ? opts.probePaths : DEFAULT_PROBE_PATHS).slice(0, 16)) {
    const res = await requestFn(new URL(p, parsed.origin), 'GET', {}, decision.pinnedLookup, timeoutMs);
    if (res && res.ok) probeResponses.push({ path: p, status: res.status, contentType: (res.headers && res.headers['content-type']) || '', bodySnippet: res.bodySnippet || '' });
  }
  return {
    ok: true,
    snapshot: {
      target: parsed.origin, mode: 'live', ownershipVerified: true, headers: mainRes.headers, requestOrigin: probeOrigin,
      tls: { ...(mainRes.tls || {}), httpRedirectStatus: redirRes && redirRes.ok ? redirRes.status : 0, httpRedirectLocation: redirRes && redirRes.ok && redirRes.headers ? redirRes.headers.location || '' : '' },
      probeResponses,
    },
  };
}

module.exports = {
  auditSecurityHeaders, auditCookies, auditCorsPolicy, auditTlsPosture, auditExposedArtifacts,
  evaluateWebPosture, renderWebPostureMarkdown, collectPassiveSnapshot, DEFAULT_PROBE_PATHS,
};
