'use strict';

/**
 * Defensive WordPress Plugin Update-Diff Supply-Chain Auditor (`wp-diff-auditor.js`).
 * Statically compares two WordPress plugin versions (`N-1` vs `N`, from disk or
 * in-memory maps) via `ast-php-lexer.js` and `ast-php.js`. Zero external deps;
 * verdicts: `BLOCKED` | `REVIEW_REQUIRED` | `SAFE_TO_UPDATE` | `NOT_CHECKED`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { tokenizePhp } = require('./ast-php-lexer');
const { analyzePhpWordPress } = require('./ast-php');
const { isExcludedDir } = require('./walk-excludes');

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 25;

const DYNAMIC_EXEC_FNS = new Set(['eval', 'assert', 'create_function']);
const OBFUSCATION_FNS = new Set(['base64_decode', 'gzinflate', 'gzuncompress', 'str_rot13', 'hex2bin']);
const OUTBOUND_HTTP_FNS = new Set([
  'wp_remote_post', 'wp_remote_get', 'wp_remote_request', 'wp_remote_head',
  'wp_safe_remote_post', 'wp_safe_remote_get', 'wp_safe_remote_request',
  'curl_exec', 'curl_init', 'fsockopen', 'stream_socket_client',
]);
const URL_STREAM_FNS = new Set(['file_get_contents', 'fopen']);
const SECURITY_GUARD_FNS = new Set(['current_user_can', 'check_ajax_referer', 'wp_verify_nonce', 'check_admin_referer']);
const PAIRED_DELIMS = { '(': ')', '[': ']', '{': '}', '<': '>' };

const errCode = (err, fallback) => (err && err.code ? err.code : fallback);
const isMemberPrev = (prev) => Boolean(prev && prev.type === 'op' && (prev.value === '->' || prev.value === '?->' || prev.value === '::'));

function findMatchingDelim(tokens, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].value === openChar) depth += 1;
    else if (tokens[i].value === closeChar && --depth === 0) return i;
  }
  return tokens.length - 1;
}

function splitTopLevelArgs(tokens, startIdx, endIdx) {
  const args = [];
  let cur = [];
  let p = 0; let b = 0; let c = 0;
  for (let i = startIdx; i < endIdx; i += 1) {
    const v = tokens[i].value;
    if (v === '(') p += 1; else if (v === ')') p -= 1;
    else if (v === '[') b += 1; else if (v === ']') b -= 1;
    else if (v === '{') c += 1; else if (v === '}') c -= 1;
    if (v === ',' && p === 0 && b === 0 && c === 0) { args.push(cur); cur = []; continue; }
    cur.push(tokens[i]);
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function isStandaloneCall(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.type !== 'ident' || !tokens[idx + 1] || tokens[idx + 1].value !== '(') return false;
  const prev = tokens[idx - 1];
  return !isMemberPrev(prev) && !(prev && prev.type === 'ident' && /^(?:function|new|class)$/i.test(prev.value));
}

function isVarFuncCall(tokens, idx) {
  const t = tokens[idx];
  return Boolean(t && t.type === 'var' && tokens[idx + 1] && tokens[idx + 1].value === '(' && !isMemberPrev(tokens[idx - 1]));
}

function hasPregReplaceEvalModifier(argTokens) {
  for (const tok of argTokens) {
    if (tok.type !== 'string' || tok.value.length < 3) continue;
    const raw = tok.value.trim();
    const open = raw[0];
    if (!open || /[a-zA-Z0-9\\]/.test(open)) continue;
    const close = PAIRED_DELIMS[open] || open;
    for (let i = raw.length - 1; i > 0; i -= 1) {
      if (raw[i] !== close) continue;
      let bs = 0;
      while (i - 1 - bs >= 0 && raw[i - 1 - bs] === '\\') bs += 1;
      if (bs % 2 === 0) {
        if (/^[imsxuADSUXJ]*e[imsxuADSUXJ]*$/.test(raw.slice(i + 1))) return true;
        break;
      }
    }
  }
  return false;
}

function extractHttpUrlHost(argTokens) {
  for (const tok of argTokens) {
    if (tok.type !== 'string') continue;
    const trimmed = tok.value.trim();
    if (!/^https?:\/\//i.test(trimmed)) continue;
    try { return new URL(trimmed).host.toLowerCase() || 'http-url'; } catch { return 'http-url'; }
  }
  return null;
}

function extractScopes(tokens) {
  const scopes = [];
  const fnRanges = [];
  let currentClass = null;
  let classEnd = -1;

  for (let i = 0; i < tokens.length; i += 1) {
    if (classEnd >= 0 && i > classEnd) { currentClass = null; classEnd = -1; }
    const t = tokens[i];
    const low = t.type === 'ident' ? t.value.toLowerCase() : '';
    if (low === 'class' && tokens[i + 1] && tokens[i + 1].type === 'ident') {
      let b = i + 2;
      while (b < tokens.length && tokens[b].value !== '{' && tokens[b].value !== ';') b += 1;
      if (tokens[b] && tokens[b].value === '{') {
        currentClass = tokens[i + 1].value;
        classEnd = findMatchingDelim(tokens, b, '{', '}');
      }
    } else if (low === 'function' && tokens[i + 1] && tokens[i + 1].type === 'ident' && tokens[i + 2] && tokens[i + 2].value === '(') {
      let b = findMatchingDelim(tokens, i + 2, '(', ')') + 1;
      while (b < tokens.length && tokens[b].value !== '{' && tokens[b].value !== ';') b += 1;
      if (tokens[b] && tokens[b].value === '{') {
        const end = findMatchingDelim(tokens, b, '{', '}');
        const name = currentClass ? `${currentClass}::${tokens[i + 1].value}` : tokens[i + 1].value;
        scopes.push({
          key: `fn:${name}`, shortName: tokens[i + 1].value.toLowerCase(), line: t.line,
          startLine: t.line, endLine: tokens[end] ? tokens[end].line : t.line, bodyTokens: tokens.slice(b + 1, end),
        });
        fnRanges.push([i, end]);
      }
    } else if (isStandaloneCall(tokens, i) && (low === 'add_action' || low === 'add_filter')) {
      const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
      const hookTok = args[0] && args[0][0];
      const handlerArg = args[1] || [];
      const b = hookTok && hookTok.type === 'string' ? handlerArg.findIndex((tok) => tok.value === '{') : -1;
      if (b >= 0) {
        const end = findMatchingDelim(handlerArg, b, '{', '}');
        scopes.push({
          key: `hook:${hookTok.value}`, shortName: null, line: t.line,
          startLine: t.line, endLine: handlerArg[end] ? handlerArg[end].line : t.line, bodyTokens: handlerArg.slice(b + 1, end),
        });
      }
    }
  }
  const topTokens = tokens.filter((_, idx) => !fnRanges.some(([s, e]) => idx >= s && idx <= e));
  scopes.push({ key: 'top-level', shortName: null, line: 1, startLine: 1, endLine: Infinity, bodyTokens: topTokens });
  return scopes;
}

function classifyPermissionCallback(valTokens) {
  if (!valTokens || valTokens.length === 0) return 'missing';
  if (valTokens[0].type === 'string' && valTokens[0].value.toLowerCase() === '__return_true') return 'open';
  const joined = valTokens.map((t) => t.value.toLowerCase()).join(' ');
  return /^(?:fn\s*\([^)]*\)\s*=>\s*true|function\s*\([^)]*\)\s*\{\s*return\s+true\s*;?\s*\})$/.test(joined) ? 'open' : 'guarded';
}

function sliceUntilBoundary(tokens, startIdx) {
  let p = 0; let b = 0; let c = 0; let end = startIdx;
  for (; end < tokens.length; end += 1) {
    const v = tokens[end].value;
    if (v === '(') p += 1; else if (v === ')') { if (p === 0) break; p -= 1; }
    else if (v === '[') b += 1; else if (v === ']') { if (b === 0) break; b -= 1; }
    else if (v === '{') c += 1; else if (v === '}') { if (c === 0) break; c -= 1; }
    else if (v === ',' && p === 0 && b === 0 && c === 0) break;
  }
  return tokens.slice(startIdx, end);
}

function extractRestPermissionCallbacks(tokens) {
  const routes = new Map();
  let seq = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isStandaloneCall(tokens, i) || tokens[i].value.toLowerCase() !== 'register_rest_route') continue;
    const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
    const ns = args[0] && args[0][0] && args[0][0].type === 'string' ? args[0][0].value : `ns#${seq}`;
    const rt = args[1] && args[1][0] && args[1][0].type === 'string' ? args[1][0].value : `route#${seq}`;
    seq += 1;
    const cfg = args[2] || [];
    const statuses = [];
    for (let k = 0; k < cfg.length - 2; k += 1) {
      if (cfg[k].type === 'string' && cfg[k].value.toLowerCase() === 'permission_callback' && cfg[k + 1].value === '=>') {
        statuses.push({ status: classifyPermissionCallback(sliceUntilBoundary(cfg, k + 2)), line: cfg[k].line });
      }
    }
    routes.set(`${ns}/${rt}`, { line: tokens[i].line, statuses });
  }
  return routes;
}

function collectSignals(tokens) {
  const obfuscated = [];
  const outboundHttp = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (isVarFuncCall(tokens, i)) { obfuscated.push({ key: `var-func:${t.value}`, construct: `${t.value}(...)`, line: t.line }); continue; }
    if (!isStandaloneCall(tokens, i)) continue;
    const low = t.value.toLowerCase();
    const args = splitTopLevelArgs(tokens, i + 2, findMatchingDelim(tokens, i + 1, '(', ')'));
    if (DYNAMIC_EXEC_FNS.has(low) || OBFUSCATION_FNS.has(low)) {
      obfuscated.push({ key: low, construct: `${low}()`, line: t.line });
    } else if (low === 'preg_replace' && args[0] && hasPregReplaceEvalModifier(args[0])) {
      obfuscated.push({ key: 'preg_replace:/e', construct: 'preg_replace(/e)', line: t.line });
    } else if (OUTBOUND_HTTP_FNS.has(low)) {
      const host = args[0] ? extractHttpUrlHost(args[0]) : null;
      outboundHttp.push({ key: host ? `${low}:${host}` : low, construct: `${low}()`, host, line: t.line });
    } else if (URL_STREAM_FNS.has(low) && args[0]) {
      const host = extractHttpUrlHost(args[0]);
      if (host) outboundHttp.push({ key: `${low}:${host}`, construct: `${low}(${host})`, host, line: t.line });
    }
  }
  return { obfuscated, outboundHttp };
}

function diffMultiset(prevItems, nextItems, keyPrev, keyNext = keyPrev) {
  const prevCounts = new Map();
  for (const item of prevItems) { const k = keyPrev(item); prevCounts.set(k, (prevCounts.get(k) || 0) + 1); }
  const seen = new Map();
  const added = [];
  for (const item of nextItems) {
    const k = keyNext(item);
    const idx = seen.get(k) || 0;
    seen.set(k, idx + 1);
    if (idx >= (prevCounts.get(k) || 0)) added.push(item);
  }
  return added;
}

function collectScopeGuards(bodyTokens) {
  const guards = new Map();
  const calls = new Set();
  for (let i = 0; i < bodyTokens.length; i += 1) {
    if (!isStandaloneCall(bodyTokens, i)) continue;
    const low = bodyTokens[i].value.toLowerCase();
    calls.add(low);
    if (SECURITY_GUARD_FNS.has(low)) guards.set(low, (guards.get(low) || 0) + 1);
  }
  return { guards, calls };
}

const findEnclosingScope = (scopes, line) => (
  (scopes.find((s) => s.key !== 'top-level' && line >= s.startLine && line <= s.endLine) || { key: 'top-level' }).key
);

function diffSecurityGuards(relPath, prevTokens, nextTokens, prevScopes, nextScopes, findings) {
  const prevMap = new Map(prevScopes.map((s) => [s.key, { ...s, ...collectScopeGuards(s.bodyTokens) }]));
  const nextMap = new Map(nextScopes.map((s) => [s.key, { ...s, ...collectScopeGuards(s.bodyTokens) }]));
  const nextByShort = new Map([...nextMap.values()].filter((s) => s.shortName).map((s) => [s.shortName, s]));

  for (const [scopeKey, prevScope] of prevMap.entries()) {
    const nextScope = nextMap.get(scopeKey);
    if (!nextScope) continue;
    for (const [guard, prevCount] of prevScope.guards.entries()) {
      let nextCount = nextScope.guards.get(guard) || 0;
      if (nextCount < prevCount) {
        for (const callee of nextScope.calls) nextCount += (nextByShort.get(callee)?.guards.get(guard) || 0);
      }
      if (nextCount < prevCount) {
        findings.push({ rule: 'wp-diff:removed-security-guard', severity: 'error', risk: 'BLOCKED', file: relPath, line: nextScope.line, scope: scopeKey, guard, message: `Plugin update removed security guard ${guard}() from ${scopeKey} in ${relPath}`, suggestion: 'Restore capability/nonce verification before approving this plugin update.' });
      }
    }
  }

  const nextRoutes = extractRestPermissionCallbacks(nextTokens);
  for (const [routeKey, prevRoute] of extractRestPermissionCallbacks(prevTokens).entries()) {
    const nextRoute = nextRoutes.get(routeKey);
    if (!nextRoute) continue;
    const prevGuarded = prevRoute.statuses.filter((s) => s.status === 'guarded').length;
    const nextGuarded = nextRoute.statuses.filter((s) => s.status === 'guarded').length;
    if (prevGuarded > 0 && nextGuarded < prevGuarded) {
      const nextOpen = nextRoute.statuses.find((s) => s.status === 'open');
      findings.push({ rule: 'wp-diff:removed-security-guard', severity: 'error', risk: 'BLOCKED', file: relPath, line: nextOpen ? nextOpen.line : nextRoute.line, scope: `rest:${routeKey}`, guard: 'permission_callback', message: `REST route "${routeKey}" ${nextOpen ? 'downgraded permission_callback to __return_true' : 'removed non-trivial permission_callback'} in ${relPath}`, suggestion: 'Enforce a capability check in permission_callback before approving this update.' });
    }
  }
}

function diffSinglePhpFile(relPath, prevSource, nextSource, findings) {
  const prevTokens = prevSource ? tokenizePhp(prevSource) : [];
  const nextTokens = nextSource ? tokenizePhp(nextSource) : [];
  const prevSig = collectSignals(prevTokens);
  const nextSig = collectSignals(nextTokens);
  for (const h of diffMultiset(prevSig.obfuscated, nextSig.obfuscated, (x) => x.key)) {
    findings.push({ rule: 'wp-diff:added-obfuscated-exec', severity: 'error', risk: 'BLOCKED', file: relPath, line: h.line, construct: h.construct, message: `Plugin update introduced obfuscated or dynamic execution construct ${h.construct} in ${relPath}`, suggestion: 'Block the update and audit the diff for supply-chain tampering before deployment.' });
  }
  for (const h of diffMultiset(prevSig.outboundHttp, nextSig.outboundHttp, (x) => x.key)) {
    findings.push({ rule: 'wp-diff:added-outbound-http', severity: 'warning', risk: 'REVIEW_REQUIRED', file: relPath, line: h.line, construct: h.construct, host: h.host, message: `Plugin update introduced outbound network call ${h.construct}${h.host ? ` targeting ${h.host}` : ''} in ${relPath}`, suggestion: 'Verify the destination domain and payload against the plugin changelog before updating.' });
  }
  const prevScopes = extractScopes(prevTokens);
  const nextScopes = extractScopes(nextTokens);
  if (prevSource && nextSource) diffSecurityGuards(relPath, prevTokens, nextTokens, prevScopes, nextScopes, findings);

  const prevAst = prevSource ? analyzePhpWordPress(prevSource, relPath).findings : [];
  const nextAst = nextSource ? analyzePhpWordPress(nextSource, relPath).findings : [];
  const newAst = diffMultiset(prevAst, nextAst, (f) => `${f.rule}|${findEnclosingScope(prevScopes, f.line)}|${f.message}`, (f) => `${f.rule}|${findEnclosingScope(nextScopes, f.line)}|${f.message}`);
  for (const f of newAst) {
    findings.push({ rule: 'wp-diff:new-ast-finding', severity: f.severity || 'error', risk: 'BLOCKED', file: relPath, line: f.line, scope: findEnclosingScope(nextScopes, f.line), upstreamRule: f.rule, message: `Plugin update introduced ${f.rule} in ${relPath}: ${f.message}`, suggestion: f.suggestion || 'Fix the newly introduced PHP security vulnerability before updating.' });
  }
}

const isSafeRelPath = (rel) => typeof rel === 'string' && rel.length > 0 && !rel.includes('\0')
  && !rel.startsWith('/') && !rel.startsWith('\\') && !/^[a-zA-Z]:/.test(rel)
  && !rel.split(/[\\/]/).some((s) => s === '..' || s === '');

const isContainedInRoot = (realRoot, targetPath) => {
  const rel = path.relative(realRoot, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function readRegularFileNoFollow(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: 'file-too-large' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: errCode(err, 'read-error') };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

function collectPhpFilesFromDir(dirPath, opts = {}) {
  const maxFileBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const files = {}; const skipped = [];
  const skip = (p, reason) => skipped.push({ path: p, reason });
  if (typeof dirPath !== 'string' || dirPath.trim() === '') return { ok: false, reason: 'invalid-directory-path', files, skipped };

  let realRoot; let rootEntries;
  try { realRoot = fs.realpathSync(dirPath); rootEntries = fs.readdirSync(realRoot, { withFileTypes: true }); }
  catch (err) { return { ok: false, reason: errCode(err, 'unreadable-directory'), files, skipped }; }

  const queue = [{ dir: realRoot, relPrefix: '', depth: 0, entries: rootEntries }];
  let count = 0;
  while (queue.length > 0 && count < maxFiles) {
    const { dir, relPrefix, depth, entries: pre } = queue.shift();
    if (depth > maxDepth) { skip(relPrefix || '.', 'max-depth'); continue; }
    let entries = pre;
    if (!entries) {
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) { skip(relPrefix || '.', errCode(err, 'readdir-error')); continue; }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count >= maxFiles) break;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (!isSafeRelPath(rel)) { skip(rel, 'unsafe-path'); continue; }
      if (!isContainedInRoot(realRoot, full)) { skip(rel, 'outside-root'); continue; }
      if (entry.isSymbolicLink()) { skip(rel, 'symlink-rejected'); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDir(entry.name)) continue;
        try {
          const realSub = fs.realpathSync(full);
          if (!isContainedInRoot(realRoot, realSub)) skip(rel, 'outside-root');
          else queue.push({ dir: realSub, relPrefix: rel, depth: depth + 1, entries: null });
        } catch (err) { skip(rel, errCode(err, 'dir-realpath-error')); }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.php')) {
        const res = readRegularFileNoFollow(full, maxFileBytes);
        if (res.ok) { files[rel] = res.content; count += 1; } else skip(rel, res.reason);
      }
    }
  }
  return { ok: true, files, skipped };
}

function normalizeFileMap(rawMap, maxFileBytes, skipped) {
  if (!rawMap || typeof rawMap !== 'object') return null;
  const out = {};
  for (const [rawKey, content] of rawMap instanceof Map ? rawMap.entries() : Object.entries(rawMap)) {
    const key = String(rawKey).replace(/\\/g, '/');
    if (!isSafeRelPath(key)) { skipped.push({ path: key, reason: 'unsafe-path' }); continue; }
    if (!key.toLowerCase().endsWith('.php')) continue;
    if (typeof content !== 'string') { skipped.push({ path: key, reason: 'non-string-content' }); continue; }
    if (Buffer.byteLength(content, 'utf8') > maxFileBytes) { skipped.push({ path: key, reason: 'file-too-large' }); continue; }
    out[key] = content;
  }
  return out;
}

const buildNotChecked = (reason, startMs, skipped = []) => ({
  verdict: 'NOT_CHECKED', reason,
  summary: { filesCompared: 0, addedFiles: 0, removedFiles: 0, modifiedFiles: 0, blockedFindings: 0, reviewFindings: 0, newProverFindings: 0, removedGuards: 0, addedObfuscation: 0, addedOutboundHttp: 0 },
  inventory: { added: [], removed: [], modified: [], unchanged: [], skipped },
  findings: [], durationMs: Date.now() - startMs,
});

function auditWordPressFilesDiff(prevFiles, nextFiles, opts = {}) {
  const startMs = Date.now();
  const maxFileBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const skipped = Array.isArray(opts._skipped) ? [...opts._skipped] : [];
  const prev = normalizeFileMap(prevFiles, maxFileBytes, skipped);
  const next = normalizeFileMap(nextFiles, maxFileBytes, skipped);
  if (!prev || !next) return buildNotChecked('invalid-file-map', startMs, skipped);

  const allPaths = [...new Set([...Object.keys(prev), ...Object.keys(next)])].sort();
  if (allPaths.length === 0) return buildNotChecked('no-php-files-to-compare', startMs, skipped);

  const added = []; const removed = []; const modified = []; const unchanged = []; const findings = [];
  for (const relPath of allPaths) {
    const hasPrev = Object.prototype.hasOwnProperty.call(prev, relPath);
    const hasNext = Object.prototype.hasOwnProperty.call(next, relPath);
    if (!hasPrev && hasNext) { added.push(relPath); diffSinglePhpFile(relPath, '', next[relPath], findings); }
    else if (hasPrev && !hasNext) removed.push(relPath);
    else if (prev[relPath] === next[relPath]) unchanged.push(relPath);
    else { modified.push(relPath); diffSinglePhpFile(relPath, prev[relPath], next[relPath], findings); }
  }

  const count = (pred) => findings.filter(pred).length;
  const blockedFindings = count((f) => f.risk === 'BLOCKED');
  const reviewFindings = count((f) => f.risk === 'REVIEW_REQUIRED');
  return {
    verdict: blockedFindings > 0 ? 'BLOCKED' : (reviewFindings > 0 ? 'REVIEW_REQUIRED' : 'SAFE_TO_UPDATE'),
    summary: {
      filesCompared: allPaths.length, addedFiles: added.length, removedFiles: removed.length, modifiedFiles: modified.length,
      blockedFindings, reviewFindings, newProverFindings: count((f) => f.rule === 'wp-diff:new-ast-finding'),
      removedGuards: count((f) => f.rule === 'wp-diff:removed-security-guard'),
      addedObfuscation: count((f) => f.rule === 'wp-diff:added-obfuscated-exec'),
      addedOutboundHttp: count((f) => f.rule === 'wp-diff:added-outbound-http'),
    },
    inventory: { added, removed, modified, unchanged, skipped },
    findings, durationMs: Date.now() - startMs,
  };
}

function auditWordPressPluginDiff(prevDir, nextDir, opts = {}) {
  const startMs = Date.now();
  const prevRes = collectPhpFilesFromDir(prevDir, opts);
  if (!prevRes.ok) return buildNotChecked(`prevDir:${prevRes.reason}`, startMs, prevRes.skipped);
  const nextRes = collectPhpFilesFromDir(nextDir, opts);
  if (!nextRes.ok) return buildNotChecked(`nextDir:${nextRes.reason}`, startMs, [...prevRes.skipped, ...nextRes.skipped]);
  return auditWordPressFilesDiff(prevRes.files, nextRes.files, { ...opts, _skipped: [...prevRes.skipped, ...nextRes.skipped] });
}

module.exports = { auditWordPressPluginDiff, auditWordPressFilesDiff };
