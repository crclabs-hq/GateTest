'use strict';

/**
 * Production SecurityModule wiring for the 5 red-team AST security analyzers:
 *   - GT-F.144: path-prefix allow-list bypasses (security:path-prefix-allowlist)
 *   - GT-F.145: Playwright/Puppeteer route-only network containment (security:playwright-route-sole-containment)
 *   - GT-F.146: unbounded untrusted-page browser calls (security:untrusted-page-*)
 *   - GT-F.147: HTML/CSS design-data template injection (security:design-template-injection)
 *   - GT-F.148: unbounded request body reads on route handlers (security:unbounded-request-body)
 *
 * All findings run advisory (`severity: 'warning'`) until proven on judged real
 * third-party code in website/app/data/rule-standing.json (Doctrine 16).
 * Unparseable files are recorded honestly as `notChecked: true`.
 */

const path = require('path');
const { analyzePathPrefixAllowlist } = require('./path-prefix-allowlist');
const { analyzePlaywrightRouteContainment } = require('./playwright-route-containment');
const { analyzeUntrustedPageTimeouts } = require('./untrusted-page-timeout');
const { analyzeDesignTemplateInjection } = require('./design-template-injection');
const { analyzeUnboundedRequestBody } = require('./unbounded-request-body');
const { repoRelative } = require('./repo-path');
const { isOwnGateTestRepo } = require('./repo-root');
const { honoured } = require('./inline-markers');
const { isIllustrationPath } = require('./scan-scope');
const { safeReadTextFile, recordFileNotChecked } = require('./module-file-guard');

const EXTS = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'];
const JS_INDEX_EXTS = new Set(['.js', '.mjs', '.cjs']);
const MAX_AST_FILE_BYTES = 1024 * 1024;
const PAGE_RECEIVER_TOKENS = ['page', 'frame', 'popup', 'opener', 'context', 'ctx', 'locator', 'getby'];
const BODY_READ_TOKENS = ['.json', '.text', '.arrayBuffer', '.blob', '.formData', '.bytes', "'data'", '"data"', '`data`'];

const TIMEOUT_RULE_MAP = {
  'reliability:untrusted-page-infinite-timeout': 'security:untrusted-page-infinite-timeout',
  'reliability:untrusted-page-eval-no-deadline': 'security:untrusted-page-eval-no-deadline',
  'reliability:untrusted-page-no-timeout': 'security:untrusted-page-no-timeout',
};

const SUGGESTIONS = {
  'security:path-prefix-allowlist': 'Canonicalize paths with path.resolve/realpathSync and verify a trailing path.sep (or use path.relative) before prefix allow-list checks.',
  'security:playwright-route-sole-containment': 'Add an egress proxy plus addInitScript removing RTCPeerConnection, or run the browser offline / in an isolated network namespace.',
  'security:untrusted-page-infinite-timeout': 'Use a finite positive timeout on untrusted browser calls; never pass 0 or Infinity to timeout / setDefaultTimeout.',
  'security:untrusted-page-eval-no-deadline': 'Bound untrusted page evaluate calls with Promise.race, a timeout wrapper, or AbortSignal.timeout.',
  'security:untrusted-page-no-timeout': 'Pass a finite per-call timeout option, set page.setDefaultTimeout(<ms>), or enforce an overall job deadline.',
  'security:design-template-injection': 'Validate or escape design/request values for the target HTML/CSS/URL context (escapeHtml, CSS.escape, encodeURIComponent, or a strict allow-list) before template interpolation.',
  'security:unbounded-request-body': 'Enforce a finite byte cap returning HTTP 413 both with Content-Length and for chunked requests without Content-Length.',
};

function hasAnyToken(text, tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (text.includes(tokens[i])) return true;
  }
  return false;
}

function isSkippedPath(rel, ownRepo, mod) {
  if (rel.endsWith('.d.ts')) return true;
  if (ownRepo && (rel.startsWith('src/modules/') || rel.startsWith('src/core/') || rel.startsWith('tests/'))) return true;
  if (rel.startsWith('tests/') || rel.includes('/tests/')) return true;
  if (typeof mod._isTestPath === 'function' && mod._isTestPath(rel)) return true;
  return isIllustrationPath(rel.toLowerCase());
}

function isSuppressedAt(lines, lineNum) {
  const idx = lineNum - 1;
  const hit = (lines[idx] || '').includes('gatetest-pattern-ok')
    || (idx > 0 && (lines[idx - 1] || '').includes('gatetest-pattern-ok'));
  return honoured('gatetest-pattern-ok', hit);
}

function readSourceText(mod, file, rel, result) {
  if (typeof mod._readSafe === 'function') return mod._readSafe(file, rel, result);
  const read = safeReadTextFile(file);
  if (!read.ok) { recordFileNotChecked(result, 'security', rel, read); return null; }
  return read.content;
}

function resolveRuleKey(rawKey, fallbackKey) {
  if (rawKey && Object.prototype.hasOwnProperty.call(TIMEOUT_RULE_MAP, rawKey)) return TIMEOUT_RULE_MAP[rawKey];
  return fallbackKey;
}

function runSingleAnalyzer(fn, text, opts, rel, unparsed) {
  try {
    const out = fn(text, opts);
    if (!out || out.unparsed || out.status === 'not_checked') {
      unparsed.add(rel);
      return [];
    }
    return Array.isArray(out.findings) ? out.findings : [];
  } catch (err) {
    unparsed.add(rel);
    return err ? [] : [];
  }
}

function emitFindings(result, rel, lines, seen, findings, fallbackKey) {
  for (let i = 0; i < findings.length; i += 1) {
    const f = findings[i];
    if (!f) continue;
    const line = Number.isInteger(f.line) && f.line > 0 ? f.line : 1;
    if (isSuppressedAt(lines, line)) continue;
    const ruleKey = resolveRuleKey(f.ruleId, fallbackKey);
    const dedupe = `${ruleKey}:${line}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    result.addCheck(`${ruleKey}:${rel}:${line}`, false, {
      file: rel,
      line,
      ...(typeof f.column === 'number' ? { column: f.column } : {}),
      severity: 'warning',
      impact: 'medium',
      message: `${rel}:${line} ${f.message}`,
      suggestion: f.suggestion || SUGGESTIONS[ruleKey],
    });
  }
}

function scanZoobiconSecurityRules(mod, projectRoot, result) {
  const ownRepo = isOwnGateTestRepo(projectRoot);
  const unparsed = new Set();
  for (const file of mod._within(mod._collectFiles(projectRoot, EXTS))) {
    const rel = repoRelative(projectRoot, file).split('\\').join('/');
    if (isSkippedPath(rel, ownRepo, mod)) continue;
    const text = readSourceText(mod, file, rel, result);
    if (text === null) continue;
    if (Buffer.byteLength(text, 'utf8') > MAX_AST_FILE_BYTES) {
      unparsed.add(rel);
      continue;
    }

    const ext = path.extname(rel).toLowerCase();
    const run144 = text.includes('.startsWith');
    const run145 = text.includes('.route') || text.includes('setRequestInterception');
    const run146 = hasAnyToken(text.toLowerCase(), PAGE_RECEIVER_TOKENS);
    const run147 = text.includes('`') && text.includes('${');
    const run148 = hasAnyToken(text, BODY_READ_TOKENS);
    if (!run144 && !run145 && !run146 && !run147 && !run148) continue;

    const opts = { filePath: rel };
    const lines = text.split('\n');
    const seen = new Set();

    if (run144) emitFindings(result, rel, lines, seen, runSingleAnalyzer(analyzePathPrefixAllowlist, text, opts, rel, unparsed), 'security:path-prefix-allowlist');
    if (run145) emitFindings(result, rel, lines, seen, runSingleAnalyzer(analyzePlaywrightRouteContainment, text, opts, rel, unparsed), 'security:playwright-route-sole-containment');
    if (run146) emitFindings(result, rel, lines, seen, runSingleAnalyzer(analyzeUntrustedPageTimeouts, text, opts, rel, unparsed), 'security:untrusted-page-no-timeout');
    if (run147) {
      const dtiOpts = JS_INDEX_EXTS.has(ext) && mod._parseIndex ? { filePath: rel, parseIndex: mod._parseIndex } : opts;
      emitFindings(result, rel, lines, seen, runSingleAnalyzer(analyzeDesignTemplateInjection, text, dtiOpts, rel, unparsed), 'security:design-template-injection');
    }
    if (run148) emitFindings(result, rel, lines, seen, runSingleAnalyzer(analyzeUnboundedRequestBody, text, opts, rel, unparsed), 'security:unbounded-request-body');
  }

  if (unparsed.size > 0) {
    const items = [...unparsed];
    result.addCheck('security:ast-security-not-checked', true, {
      severity: 'info',
      notChecked: true,
      reasonKind: 'not-examined',
      partial: true,
      message: `Red-team AST security analyzers: ${items.length} file(s) could not be parsed and were not checked (${items.slice(0, 3).join(', ')}${items.length > 3 ? ', ...' : ''})`,
    });
  }
}

module.exports = { scanZoobiconSecurityRules };
