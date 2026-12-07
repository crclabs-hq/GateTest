'use strict';

/**
 * ADR-034 Thin GPL WordPress Connector Boundary Guard & API Client Contract.
 * Enforces GPL/IP boundary between thin WP plugin and proprietary engine, and
 * validates/executes API-only scan requests with three-state honesty.
 */

const net = require('net');
const { isPrivateOrReservedIp, isMetadataHost } = require('./ssrf-guard');

const DEFAULT_API_BASE_URL = 'https://gatetest.io';
const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 60000;
const MAX_ACTIVE_PLUGINS = 100;
const MAX_MANIFEST_BYTES = 16384;

const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'NOT CHECKED']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const INTERNAL_TLD_RE = /\.(?:localhost|local|internal|lan|corp)$/i;
const PLUGIN_NAME_HEADER_RE = /^\s*(?:\*\s*)?Plugin Name:\s*\S/im;
const GPL_LICENSE_HEADER_RE = /^\s*(?:\*\s*)?License:\s*(?:GPL-2\.0-or-later|GPLv2\s+or\s+later|GPL-2\.0\+)\b/im;

const ENGINE_PATH_RULES = [
  { re: /(?:^|\/)src\/(?:core|modules)\//i, reason: 'proprietary src/core or src/modules path inside plugin tree' },
  { re: /(?:^|\/)packs\/[^/]+\//i, reason: 'proprietary packs/ directory inside plugin tree' },
  { re: /(?:^|\/)(?:ast|cfg)-[a-z0-9-]+\.(?:[cm]?js|ts|php)$/i, reason: 'AST/CFG analysis engine file inside plugin tree' },
  { re: /(?:^|\/)(?:base-module|parse-index|rule-standing|taint-engine|scan-engine|wp-probe-judge)\.(?:[cm]?js|ts)$/i, reason: 'proprietary GateTest engine core file inside plugin tree' },
  { re: /(?:^|\/)wp-[a-z0-9-]+\.(?:[cm]?js|ts)$/i, reason: 'proprietary GateTest WordPress scanner module inside plugin tree' },
];

const ENGINE_MARKER_RULES = [
  { re: /\bextends\s+BaseModule\b/, reason: 'declares GateTest BaseModule scanner subclass' },
  { re: /require\s*\(\s*['"][^'"]*(?:src\/(?:core|modules)\/|\/(?:base-module|parse-index|rule-standing|guarded-fetch|wp-probe-judge|ast-[a-z0-9-]+|cfg-[a-z0-9-]+))[^'"]*['"]\s*\)/, reason: 'imports proprietary GateTest engine module' },
  { re: /\bfrom\s+['"][^'"]*(?:src\/(?:core|modules)\/|\/(?:base-module|parse-index|rule-standing|ast-[a-z0-9-]+|cfg-[a-z0-9-]+))[^'"]*['"]/, reason: 'ESM-imports proprietary GateTest engine module' },
  { re: /\b(?:tokenizePhp|ParseIndex|buildCfg|runTaintAnalysis|analyzeAstTaint|evaluateRuleStanding)\b/, reason: 'contains AST/CFG taint or rule-standing engine symbol' },
  { re: /\b(?:result\.addCheck|addNotChecked)\s*\(\s*['"]/, reason: 'invokes internal GateTest scanner check API' },
  { re: /\bmodule\.exports\s*=\s*(?:class\s+\w+Module\b|\{[^}]*\b(?:runScan|runSuite|addNotChecked|PROVEN_BOUND)\b)/, reason: 'exports internal GateTest scanner module API' },
];

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeRelPath(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '');
}

function scanFileForEngineLeaks(relPath, content) {
  const violations = [];
  for (const rule of ENGINE_PATH_RULES) {
    if (rule.re.test(relPath)) violations.push({ path: relPath, kind: 'path', reason: rule.reason });
  }
  for (const rule of ENGINE_MARKER_RULES) {
    if (rule.re.test(content)) violations.push({ path: relPath, kind: 'marker', reason: rule.reason });
  }
  return violations;
}

function auditWpPluginGplBoundary(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, status: 'NOT CHECKED', licenseHeaderFound: false, engineLeakViolations: [], missingHeaderFiles: [], reason: 'no plugin files provided' };
  }
  const engineLeakViolations = [];
  const phpFiles = [];
  const mainPluginFiles = [];
  for (const entry of files) {
    if (!entry || typeof entry.path !== 'string' || !entry.path.trim() || typeof entry.content !== 'string') {
      return { ok: false, status: 'NOT CHECKED', licenseHeaderFound: false, engineLeakViolations, missingHeaderFiles: [], reason: 'unreadable or malformed plugin file entry' };
    }
    const relPath = normalizeRelPath(entry.path);
    engineLeakViolations.push(...scanFileForEngineLeaks(relPath, entry.content));
    if (relPath.toLowerCase().endsWith('.php')) {
      phpFiles.push({ path: relPath, content: entry.content });
      if (PLUGIN_NAME_HEADER_RE.test(entry.content)) mainPluginFiles.push({ path: relPath, content: entry.content });
    }
  }
  const missingHeaderFiles = [];
  let validMainCount = 0;
  if (mainPluginFiles.length === 0) {
    const candidates = phpFiles.filter((f) => !/(?:^|\/)uninstall\.php$/i.test(f.path)).map((f) => f.path);
    missingHeaderFiles.push(...(candidates.length > 0 ? candidates : ['<plugin-entry.php>']));
  } else {
    for (const mainFile of mainPluginFiles) {
      if (GPL_LICENSE_HEADER_RE.test(mainFile.content)) validMainCount += 1;
      else missingHeaderFiles.push(mainFile.path);
    }
  }
  const licenseHeaderFound = validMainCount > 0 && missingHeaderFiles.length === 0;
  const status = licenseHeaderFound && engineLeakViolations.length === 0 ? 'PASSED' : 'BLOCKED';
  return { ok: status === 'PASSED', status, licenseHeaderFound, engineLeakViolations, missingHeaderFiles };
}

function stripUrlCredentials(parsed) {
  const clean = new URL(parsed.href);
  clean.username = '';
  clean.password = '';
  return clean.href;
}

function validateApiBaseUrl(rawUrl, allowLoopbackForTest) {
  const input = rawUrl === undefined ? DEFAULT_API_BASE_URL : rawUrl;
  if (typeof input !== 'string' || !input.trim()) throw makeError('INVALID_API_BASE_URL', 'apiBaseUrl must be a non-empty URL string');
  let parsed;
  try { parsed = new URL(input.trim()); } catch (err) { throw makeError('INVALID_API_BASE_URL', `apiBaseUrl is invalid: ${err.message}`); }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || isMetadataHost(host)) throw makeError('SSRF_BLOCKED', 'apiBaseUrl targets blocked metadata or empty host');
  if (LOOPBACK_HOSTS.has(host)) {
    if (allowLoopbackForTest !== true) throw makeError('SSRF_BLOCKED', 'apiBaseUrl targets loopback host');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw makeError('INVALID_API_BASE_URL', 'apiBaseUrl must use http or https');
  } else {
    if (parsed.protocol !== 'https:') throw makeError('INVALID_API_BASE_URL', 'apiBaseUrl must use https');
    if ((net.isIP(host) && isPrivateOrReservedIp(host)) || INTERNAL_TLD_RE.test(host)) {
      throw makeError('SSRF_BLOCKED', 'apiBaseUrl targets private or internal network host');
    }
  }
  return stripUrlCredentials(parsed).replace(/\/+$/, '');
}

function validateSiteUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw makeError('INVALID_SITE_URL', 'siteUrl must be a non-empty URL string');
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch (err) { throw makeError('INVALID_SITE_URL', `siteUrl is invalid: ${err.message}`); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw makeError('INVALID_SITE_URL', 'siteUrl must use http or https');
  return stripUrlCredentials(parsed);
}

const cleanVersion = (value) => (typeof value === 'string' ? value.trim().slice(0, 32) : '');

function boundActivePlugins(activePlugins) {
  if (!Array.isArray(activePlugins)) return { plugins: [], truncated: false };
  const plugins = [];
  let bytes = 2;
  let truncated = activePlugins.length > MAX_ACTIVE_PLUGINS;
  for (const item of activePlugins.slice(0, MAX_ACTIVE_PLUGINS)) {
    const slug = typeof item === 'string' ? item.trim().slice(0, 128) : (item && typeof item.slug === 'string' ? item.slug.trim().slice(0, 128) : '');
    if (!slug) continue;
    const entry = { slug, version: typeof item === 'object' && item ? cleanVersion(item.version) : '' };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    if (bytes + entryBytes > MAX_MANIFEST_BYTES) { truncated = true; break; }
    bytes += entryBytes;
    plugins.push(entry);
  }
  return { plugins, truncated };
}

function buildWpConnectorScanRequest(options) {
  if (!options || typeof options !== 'object') throw makeError('INVALID_OPTIONS', 'options object is required');
  const apiBase = validateApiBaseUrl(options.apiBaseUrl, options.allowLoopbackForTest === true);
  const siteUrl = validateSiteUrl(options.siteUrl);
  const wpVersion = cleanVersion(options.wpVersion);
  const phpVersion = cleanVersion(options.phpVersion);
  const pluginVersion = cleanVersion(options.pluginVersion);
  const { plugins: activePlugins, truncated: activePluginsTruncated } = boundActivePlugins(options.activePlugins);
  const rawToken = typeof options.apiToken === 'string' ? options.apiToken.trim() : '';
  const endpoint = `${apiBase}/api/wp/scan`;
  const payload = {
    url: siteUrl,
    fullReport: options.fullReport === true,
    source: 'wordpress-plugin',
    siteUrl,
    wpVersion,
    phpVersion,
    pluginVersion,
    activePlugins,
    activePluginsTruncated,
  };
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `gatetest-wp-connector/${pluginVersion || '0.1.0'}; WordPress/${wpVersion || 'unknown'}`,
  };
  if (rawToken) headers.Authorization = `Bearer ${rawToken}`;
  const summary = {
    endpoint,
    siteUrl,
    wpVersion,
    phpVersion,
    hasApiToken: Boolean(rawToken),
    apiToken: rawToken ? '[REDACTED]' : null,
    pluginCount: activePlugins.length,
    activePluginsTruncated,
  };
  return { endpoint, method: 'POST', headers, body: JSON.stringify(payload), payload, summary };
}

function notCheckedResult(summary, httpStatus, error, reason) {
  return { ok: false, status: 'NOT CHECKED', verdict: 'NOT CHECKED', httpStatus, findings: [], notChecked: [{ reason }], summary, error };
}

function normalizeVerdict(data) {
  const raw = typeof data.status === 'string' ? data.status : data.verdict;
  const candidate = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!VALID_STATUSES.has(candidate)) return 'NOT CHECKED';
  const hasUnchecked = Array.isArray(data.notChecked) && data.notChecked.length > 0;
  const hasUnparsed = typeof data.unparsedFiles === 'number' && data.unparsedFiles > 0;
  return candidate === 'PASSED' && (hasUnchecked || hasUnparsed) ? 'NOT CHECKED' : candidate;
}

async function executeWpConnectorScan(options, fetchImpl) {
  const req = buildWpConnectorScanRequest(options);
  const fetcher = fetchImpl !== undefined ? fetchImpl : globalThis.fetch;
  if (typeof fetcher !== 'function') return notCheckedResult(req.summary, null, 'fetch implementation is required', 'missing-fetch');
  const rawTimeout = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, rawTimeout)) : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetcher(req.endpoint, { method: req.method, headers: req.headers, body: req.body, signal: controller.signal });
  } catch (err) {
    const timedOut = controller.signal.aborted || (err && err.name === 'AbortError');
    return notCheckedResult(req.summary, null, timedOut ? 'scan request timed out' : `transport error: ${err && err.message ? err.message : String(err)}`, timedOut ? 'timeout' : 'transport-error');
  } finally {
    clearTimeout(timer);
  }
  const httpStatus = response && typeof response.status === 'number' ? response.status : null;
  if (!response || httpStatus === null || httpStatus < 200 || httpStatus >= 300) {
    return notCheckedResult(req.summary, httpStatus, `GateTest API returned HTTP ${httpStatus === null ? 'unknown' : httpStatus}`, 'http-error');
  }
  let data;
  try {
    const rawText = typeof response.text === 'function' ? await response.text() : JSON.stringify(await response.json());
    data = JSON.parse(rawText);
  } catch (err) {
    return notCheckedResult(req.summary, httpStatus, `malformed JSON response: ${err && err.message ? err.message : String(err)}`, 'malformed-json');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return notCheckedResult(req.summary, httpStatus, 'API response body must be a JSON object', 'malformed-json');
  }
  const status = normalizeVerdict(data);
  return {
    ok: status === 'PASSED',
    status,
    verdict: status,
    httpStatus,
    findings: Array.isArray(data.findings) ? data.findings : [],
    notChecked: Array.isArray(data.notChecked) ? data.notChecked : [],
    summary: req.summary,
    error: status === 'NOT CHECKED' ? (typeof data.error === 'string' && data.error ? data.error : 'scan verdict incomplete or unverified') : null,
  };
}

module.exports = {
  DEFAULT_API_BASE_URL,
  MAX_ACTIVE_PLUGINS,
  MAX_MANIFEST_BYTES,
  auditWpPluginGplBoundary,
  buildWpConnectorScanRequest,
  executeWpConnectorScan,
};
