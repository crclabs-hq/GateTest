'use strict';
// GT-F.263 / KI 200: extract same-origin `/api/...` HTTP client calls from non-test JS/TS files.
const { maskSource } = require('./source-strip');
const { repoRelative } = require('./repo-path');
const { safeReadTextFile } = require('./module-file-guard');

const CLIENT_CALL_RE = /(?<![\w$.])(?:fetch|(?:axios|ky|apiClient|httpClient)(?:\s*\.\s*(?:get|post|put|patch|delete|head|request))?)\s*\(\s*(['"`])/g;
const DYNAMIC_SEG = '__gt_param__';

function normalizeApiPath(rawLit, quote) {
  if (!rawLit || !rawLit.startsWith('/api/')) return null;
  let s = rawLit.split(/[?#]/, 1)[0];
  if (quote === '`') {
    s = s.replace(/(?<!\/)\$\{[^}]*\}$/, '');
    s = s.replace(/\$\{[^}]*\}/g, DYNAMIC_SEG);
    if (s === `/api/${DYNAMIC_SEG}` || s.startsWith(`/api/${DYNAMIC_SEG}/`)) return null;
  }
  s = s.replace(/\/+$/, '');
  return (s.startsWith('/api/') && !/[\s\\<>]/.test(s) && !s.includes('//')) ? s : null;
}

function extractClientApiCallsFromText(raw, filePath) {
  if (!raw || !raw.includes('/api/')) return [];
  const masked = maskSource(raw, filePath);
  const out = [];
  CLIENT_CALL_RE.lastIndex = 0;
  for (let m; (m = CLIENT_CALL_RE.exec(masked)) !== null;) {
    const q = m[1]; const open = m.index + m[0].length - 1;
    if (raw[open] !== q) continue;
    let close = -1;
    for (let i = open + 1; i < raw.length && i - open <= 300; i += 1) {
      if (raw[i] === '\\') { i += 1; continue; }
      if (q !== '`' && (raw[i] === '\n' || raw[i] === '\r')) break;
      if (raw[i] === q) { close = i; break; }
    }
    const apiPath = close > open ? normalizeApiPath(raw.slice(open + 1, close), q) : null;
    if (apiPath) out.push({ file: filePath, line: raw.slice(0, m.index).split(/\r?\n/).length, path: apiPath });
  }
  return out;
}

function collectClientApiCalls(mod, projectRoot) {
  const out = [];
  for (const file of mod._collectFiles(projectRoot, ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'])) {
    if (mod._isTestPath(repoRelative(projectRoot, file))) continue;
    const read = safeReadTextFile(file);
    if (read.ok) out.push(...extractClientApiCallsFromText(read.content, file));
  }
  return out;
}

function clientPathMatchesRoutes(urlPath, routes, pathMatches) {
  if (routes.some((r) => pathMatches(urlPath, r))) return true;
  if (!urlPath.includes(DYNAMIC_SEG)) return false;
  const u = urlPath.split('/').filter(Boolean);
  return routes.some((r) => { const s = r.split('/').filter(Boolean); return s.length === u.length && u.every((seg, i) => seg === DYNAMIC_SEG || seg === s[i] || /[:*[{(]/.test(s[i])); });
}

module.exports = { extractClientApiCallsFromText, collectClientApiCalls, clientPathMatchesRoutes };
