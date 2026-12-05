'use strict';

/**
 * Deterministic Offline SQL / PostgreSQL / Supabase Migration Security & Safety Prover.
 * Zero external deps, zero network calls, linear-time SQL statement splitter (`--`,
 * nested block comments, `'...'` with `''`/`E'...'`, `"..."` quoted identifiers, and
 * `$$ ... $$` / `$tag$ ... $tag$` dollar-quoted bodies). Verdicts: PASSED | BLOCKED | ADVISORY | NOT CHECKED.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;

const SQL_MIGRATION_RULES = Object.freeze([
  Object.freeze({ id: 'sql-rls-disabled', cwe: 'CWE-284', verdict: 'BLOCKED', severity: 'error', title: 'Row-level security disabled on table', description: 'ALTER TABLE ... DISABLE ROW LEVEL SECURITY removes row-level isolation controls.' }),
  Object.freeze({ id: 'sql-rls-permissive-policy', cwe: 'CWE-284', verdict: 'BLOCKED', severity: 'error', title: 'Overly permissive RLS write or ALL policy', description: 'CREATE POLICY for ALL/INSERT/UPDATE/DELETE with unconditional USING (true) or WITH CHECK (true) bypasses authorization.' }),
  Object.freeze({ id: 'sql-security-definer-no-search-path', cwe: 'CWE-269', verdict: 'BLOCKED', severity: 'error', title: 'SECURITY DEFINER function missing explicit SET search_path', description: 'SECURITY DEFINER functions without an explicit SET search_path clause are vulnerable to search_path hijacking.' }),
  Object.freeze({ id: 'sql-public-or-anon-grant-all', cwe: 'CWE-732', verdict: 'BLOCKED', severity: 'error', title: 'Excessive GRANT ALL privileges to PUBLIC or anon role', description: 'Granting ALL privileges to PUBLIC or anon exposes schema objects to unauthenticated callers.' }),
  Object.freeze({ id: 'sql-lock-unsafe-index', cwe: 'CWE-400', verdict: 'ADVISORY', severity: 'warning', title: 'Blocking index creation without CONCURRENTLY on existing table', description: 'Non-concurrent index creation acquires a SHARE lock blocking writes on existing tables.' }),
]);

const RULE_BY_ID = new Map(SQL_MIGRATION_RULES.map((r) => [r.id, r]));
const TABLE_MODIFIERS = new Set(['TEMP', 'TEMPORARY', 'UNLOGGED', 'GLOBAL', 'LOCAL']);
const POLICY_COMMANDS = new Set(['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE']);
const RISKY_GRANTEES = new Set(['public', 'anon']);

const isIdentStart = (ch) => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
const isDigit = (ch) => ch >= '0' && ch <= '9';
const isIdentPart = (ch) => isIdentStart(ch) || isDigit(ch) || ch === '$';
const isWord = (tok, ...words) => Boolean(tok && tok.type === 'word' && (words.length === 0 || words.includes(tok.upper)));
const isPunct = (tok, ch) => Boolean(tok && tok.type === 'punct' && tok.value === ch);
const isNameTok = (tok) => Boolean(tok && (tok.type === 'word' || tok.type === 'ident'));

function readDollarTag(src, start) {
  if (src[start] !== '$') return null;
  if (src[start + 1] === '$') return '$$';
  const limit = Math.min(src.length, start + 65);
  let j = start + 1;
  if (j >= limit || !isIdentStart(src[j])) return null;
  for (j += 1; j < limit; j += 1) {
    if (src[j] === '$') return src.slice(start, j + 1);
    if (!isIdentStart(src[j]) && !isDigit(src[j])) return null;
  }
  return null;
}

function readQuotedToken(src, contentStart, quote, allowBackslash, startLine) {
  let i = contentStart;
  let line = startLine;
  while (i < src.length) {
    const c = src[i];
    if (allowBackslash && c === '\\' && i + 1 < src.length) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
    if (c === quote && src[i + 1] === quote) { i += 2; continue; }
    if (c === quote) { i += 1; break; }
    if (c === '\n') line += 1;
    i += 1;
  }
  const body = src.slice(contentStart, src[i - 1] === quote ? i - 1 : i);
  return { next: i, line, value: quote === "'" ? body.replace(/''/g, "'") : body.replace(/""/g, '"') };
}

/** Linear-time SQL tokenizer and top-level `;` statement splitter preserving exact 1-based line numbers. */
function splitSqlStatements(source) {
  const src = String(source || '');
  const n = src.length;
  const statements = [];
  let tokens = []; let stmtStart = -1; let stmtEnd = 0; let parenDepth = 0; let line = 1;
  const pushTok = (tok, rawStart, rawEnd) => { if (stmtStart === -1) stmtStart = rawStart; stmtEnd = rawEnd; tokens.push(tok); };
  const flush = () => {
    if (tokens.length === 0) return;
    const last = tokens[tokens.length - 1];
    statements.push({ text: src.slice(stmtStart, stmtEnd).trim(), tokens, startLine: tokens[0].line, endLine: last.endLine || last.line });
    tokens = []; stmtStart = -1; stmtEnd = 0; parenDepth = 0;
  };
  for (let i = 0; i < n; ) {
    const ch = src[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') { i += 1; continue; }
    if (ch === '-' && src[i + 1] === '-') { i += 2; while (i < n && src[i] !== '\n') i += 1; continue; }
    if (ch === '/' && src[i + 1] === '*') {
      let depth = 1; i += 2;
      while (i < n && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') { depth += 1; i += 2; continue; }
        if (src[i] === '*' && src[i + 1] === '/') { depth -= 1; i += 2; continue; }
        if (src[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    const isEscapeStr = (ch === 'E' || ch === 'e') && src[i + 1] === "'";
    if (ch === "'" || isEscapeStr || ch === '"') {
      const startLine = line;
      const isDouble = ch === '"';
      const q = readQuotedToken(src, isEscapeStr ? i + 2 : i + 1, isDouble ? '"' : "'", isEscapeStr, line);
      line = q.line;
      pushTok(isDouble ? { type: 'ident', value: q.value, quoted: true, line: startLine, endLine: line } : { type: 'string', value: q.value, line: startLine, endLine: line }, i, q.next);
      i = q.next; continue;
    }
    if (ch === '$') {
      const tag = readDollarTag(src, i);
      if (tag) {
        const tokStart = i; const startLine = line;
        i += tag.length;
        const contentStart = i;
        let closed = false;
        while (i < n) {
          if (src[i] === '$' && src.startsWith(tag, i)) {
            const val = src.slice(contentStart, i); i += tag.length;
            pushTok({ type: 'dollar', tag, value: val, line: startLine, endLine: line }, tokStart, i);
            closed = true; break;
          }
          if (src[i] === '\n') line += 1;
          i += 1;
        }
        if (!closed) pushTok({ type: 'dollar', tag, value: src.slice(contentStart, n), line: startLine, endLine: line }, tokStart, n);
        continue;
      }
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(src[j]) && !(src[j] === '$' && readDollarTag(src, j))) j += 1;
      const value = src.slice(i, j);
      pushTok({ type: 'word', value, upper: value.toUpperCase(), line }, i, j);
      i = j; continue;
    }
    if (isDigit(ch)) {
      let j = i + 1;
      while (j < n && (isDigit(src[j]) || src[j] === '.')) j += 1;
      pushTok({ type: 'number', value: src.slice(i, j), line }, i, j);
      i = j; continue;
    }
    if (ch === ';' && parenDepth === 0) { flush(); i += 1; continue; }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    pushTok({ type: 'punct', value: ch, line }, i, i + 1);
    i += 1;
  }
  flush();
  return statements;
}

function readQualifiedName(tokens, start) {
  const parts = [];
  let j = start;
  while (j < tokens.length && isNameTok(tokens[j])) {
    parts.push(tokens[j].value); j += 1;
    if (isPunct(tokens[j], '.')) j += 1; else break;
  }
  if (parts.length === 0) return null;
  const schema = parts.length > 1 ? parts.slice(0, -1).join('.').toLowerCase() : null;
  return { parts, schema, table: parts[parts.length - 1].toLowerCase(), qualifiedName: parts.join('.'), next: j };
}

function findTopLevelWord(tokens, start, ...words) {
  for (let i = start, depth = 0; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], '(')) depth += 1;
    else if (isPunct(tokens[i], ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isWord(tokens[i], ...words)) return i;
  }
  return -1;
}

const tableRefMatchesCreated = (target, createdList) => Boolean(target && createdList.some((c) => c.table === target.table && (
  (c.schema && target.schema) ? c.schema === target.schema : (!c.schema || c.schema === 'public') && (!target.schema || target.schema === 'public')
)));

function extractBalancedParens(tokens, openIdx) {
  if (!isPunct(tokens[openIdx], '(')) return null;
  for (let i = openIdx, depth = 0; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], '(')) depth += 1;
    else if (isPunct(tokens[i], ')') && --depth === 0) return { inner: tokens.slice(openIdx + 1, i), next: i + 1 };
  }
  return null;
}

function unwrapOuterParens(expr) {
  let slice = expr;
  while (slice.length >= 2 && isPunct(slice[0], '(') && isPunct(slice[slice.length - 1], ')')) {
    let wrapsAll = true;
    for (let i = 0, depth = 0; i < slice.length - 1; i += 1) {
      if (isPunct(slice[i], '(')) depth += 1; else if (isPunct(slice[i], ')')) depth -= 1;
      if (depth === 0) { wrapsAll = false; break; }
    }
    if (!wrapsAll) break;
    slice = slice.slice(1, -1);
  }
  return slice;
}

function isBranchUnconditionallyTrue(tokens) {
  const expr = unwrapOuterParens(tokens);
  if (expr.length === 1 && isWord(expr[0], 'TRUE')) return true;
  if (expr.length === 2 && isWord(expr[0], 'NOT') && isWord(expr[1], 'FALSE')) return true;
  if (expr.length === 3 && expr[0].type === 'number' && isPunct(expr[1], '=') && expr[2].type === 'number' && expr[0].value === expr[2].value) return true;
  return expr.length === 4 && expr[0].type === 'string' && /^(?:true|t)$/i.test(expr[0].value) && isPunct(expr[1], ':') && isPunct(expr[2], ':') && isWord(expr[3], 'BOOL', 'BOOLEAN');
}

function isUnconditionallyTrueExpr(tokens) {
  const unwrapped = unwrapOuterParens(tokens);
  if (unwrapped.length === 0) return false;
  const branches = []; let cur = [];
  for (let i = 0, depth = 0; i < unwrapped.length; i += 1) {
    const tok = unwrapped[i];
    if (isPunct(tok, '(')) depth += 1;
    else if (isPunct(tok, ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isWord(tok, 'OR')) { branches.push(cur); cur = []; continue; }
    cur.push(tok);
  }
  branches.push(cur);
  return branches.some(isBranchUnconditionallyTrue);
}

const buildFinding = (ruleId, file, line, endLine, message, suggestion) => {
  const meta = RULE_BY_ID.get(ruleId);
  return { ruleId: meta.id, rule: meta.id, cwe: meta.cwe, verdict: meta.verdict, severity: meta.severity, file, line, endLine, message, suggestion };
};

function checkAlterTableRls(stmt, file, findings) {
  const toks = stmt.tokens;
  if (!isWord(toks[0], 'ALTER') || !isWord(toks[1], 'TABLE')) return;
  let j = 2 + (isWord(toks[2], 'IF') && isWord(toks[3], 'EXISTS') ? 2 : 0);
  if (isWord(toks[j], 'ONLY')) j += 1;
  const tbl = readQualifiedName(toks, j);
  if (!tbl) return;
  for (let i = tbl.next, depth = 0; i <= toks.length - 4; i += 1) {
    if (isPunct(toks[i], '(')) { depth += 1; continue; }
    if (isPunct(toks[i], ')')) { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && isWord(toks[i], 'DISABLE') && isWord(toks[i + 1], 'ROW') && isWord(toks[i + 2], 'LEVEL') && isWord(toks[i + 3], 'SECURITY')) {
      findings.push(buildFinding('sql-rls-disabled', file, toks[i].line, stmt.endLine,
        `Table "${tbl.qualifiedName}" disables row-level security (DISABLE ROW LEVEL SECURITY).`,
        'Keep row-level security enabled with ENABLE ROW LEVEL SECURITY and explicit tenant-scoped policies.'));
      return;
    }
  }
}

function checkCreatePolicy(stmt, file, findings) {
  const toks = stmt.tokens;
  if (!isWord(toks[0], 'CREATE') || !isWord(toks[1], 'POLICY') || !isWord(toks[3], 'ON')) return;
  const policyName = isNameTok(toks[2]) ? toks[2].value : '<unnamed>';
  const tbl = readQualifiedName(toks, 4);
  if (!tbl) return;
  let command = 'ALL'; let restrictive = false; const badClauses = [];
  for (let i = tbl.next; i < toks.length; i += 1) {
    if (isPunct(toks[i], '(')) { const grp = extractBalancedParens(toks, i); if (grp) { i = grp.next - 1; continue; } }
    if (isWord(toks[i], 'AS') && isWord(toks[i + 1], 'RESTRICTIVE')) { restrictive = true; i += 1; }
    else if (isWord(toks[i], 'FOR') && isWord(toks[i + 1]) && POLICY_COMMANDS.has(toks[i + 1].upper)) { command = toks[i + 1].upper; i += 1; }
    else if (isWord(toks[i], 'USING') && isPunct(toks[i + 1], '(')) {
      const grp = extractBalancedParens(toks, i + 1);
      if (grp) { if (isUnconditionallyTrueExpr(grp.inner)) badClauses.push('USING (true)'); i = grp.next - 1; }
    } else if (isWord(toks[i], 'WITH') && isWord(toks[i + 1], 'CHECK') && isPunct(toks[i + 2], '(')) {
      const grp = extractBalancedParens(toks, i + 2);
      if (grp) { if (isUnconditionallyTrueExpr(grp.inner)) badClauses.push('WITH CHECK (true)'); i = grp.next - 1; }
    }
  }
  if (restrictive || command === 'SELECT' || badClauses.length === 0) return;
  findings.push(buildFinding('sql-rls-permissive-policy', file, stmt.startLine, stmt.endLine,
    `Policy "${policyName}" on "${tbl.qualifiedName}" (FOR ${command}) uses unconditional ${badClauses.join(' and ')}.`,
    'Scope USING / WITH CHECK predicates to the authenticated owner or tenant identity (e.g., auth.uid() = user_id).'));
}

function checkSecurityDefinerFunction(stmt, file, findings) {
  const toks = stmt.tokens;
  if (!isWord(toks[0], 'CREATE')) return;
  const j = (isWord(toks[1], 'OR') && isWord(toks[2], 'REPLACE')) ? 3 : 1;
  if (!isWord(toks[j], 'FUNCTION', 'PROCEDURE')) return;
  const fnRef = readQualifiedName(toks, j + 1);
  if (!fnRef) return;
  let securityMode = 'INVOKER'; let hasExplicitSearchPath = false;
  for (let i = fnRef.next, depth = 0; i < toks.length; i += 1) {
    if (isPunct(toks[i], '(')) { depth += 1; continue; }
    if (isPunct(toks[i], ')')) { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (isWord(toks[i], 'SECURITY') && isWord(toks[i + 1], 'DEFINER', 'INVOKER')) { securityMode = toks[i + 1].upper; i += 1; }
    else if (isWord(toks[i], 'SET') && isNameTok(toks[i + 1]) && toks[i + 1].value.toLowerCase() === 'search_path' && (isPunct(toks[i + 2], '=') || isWord(toks[i + 2], 'TO')) && toks[i + 3]) {
      hasExplicitSearchPath = true; i += 3;
    }
  }
  if (securityMode === 'DEFINER' && !hasExplicitSearchPath) {
    findings.push(buildFinding('sql-security-definer-no-search-path', file, stmt.startLine, stmt.endLine,
      `${toks[j].upper} "${fnRef.qualifiedName}" uses SECURITY DEFINER without an explicit SET search_path clause.`,
      'Add an explicit SET search_path = public, pg_temp (or empty search_path) to the SECURITY DEFINER definition.'));
  }
}

function checkPublicOrAnonGrantAll(stmt, file, findings) {
  const toks = stmt.tokens;
  let grantIdx = isWord(toks[0], 'GRANT') ? 0 : -1;
  if (grantIdx === -1 && isWord(toks[0], 'ALTER') && isWord(toks[1], 'DEFAULT') && isWord(toks[2], 'PRIVILEGES')) grantIdx = findTopLevelWord(toks, 3, 'GRANT');
  if (grantIdx === -1 || !isWord(toks[grantIdx + 1], 'ALL')) return;
  const onPos = grantIdx + (isWord(toks[grantIdx + 2], 'PRIVILEGES') ? 3 : 2);
  if (!isWord(toks[onPos], 'ON')) return;
  const toIdx = findTopLevelWord(toks, onPos + 1, 'TO');
  if (toIdx === -1) return;
  const matchedRoles = [];
  for (let i = toIdx + 1; i < toks.length; i += 1) {
    if (isWord(toks[i], 'WITH', 'GRANTED')) break;
    if (isPunct(toks[i], ',') || isWord(toks[i], 'GROUP')) continue;
    if (isNameTok(toks[i]) && RISKY_GRANTEES.has(toks[i].value.toLowerCase())) matchedRoles.push(toks[i].value);
  }
  if (matchedRoles.length === 0) return;
  findings.push(buildFinding('sql-public-or-anon-grant-all', file, stmt.startLine, stmt.endLine,
    `GRANT ALL privileges granted to overly broad role(s): ${matchedRoles.join(', ')}.`,
    'Grant only least-privilege operations (e.g., SELECT) to anon/PUBLIC, or restrict GRANT ALL to dedicated owner roles.'));
}

function checkCreateTableOrIndex(stmt, file, createdTables, findings) {
  const toks = stmt.tokens;
  if (!isWord(toks[0], 'CREATE')) return;
  let j = 1; let unique = false;
  while (isWord(toks[j]) && (TABLE_MODIFIERS.has(toks[j].upper) || toks[j].upper === 'UNIQUE')) { if (toks[j].upper === 'UNIQUE') unique = true; j += 1; }
  if (isWord(toks[j], 'TABLE')) {
    const tbl = readQualifiedName(toks, j + (isWord(toks[j + 1], 'IF') && isWord(toks[j + 2], 'NOT') && isWord(toks[j + 3], 'EXISTS') ? 4 : 1));
    if (tbl) createdTables.push(tbl);
    return;
  }
  if (!isWord(toks[j], 'INDEX') || isWord(toks[j + 1], 'CONCURRENTLY')) return;
  const onIdx = findTopLevelWord(toks, j + 1, 'ON');
  if (onIdx === -1) return;
  const tbl = readQualifiedName(toks, isWord(toks[onIdx + 1], 'ONLY') ? onIdx + 2 : onIdx + 1);
  if (!tbl || tableRefMatchesCreated(tbl, createdTables)) return;
  findings.push(buildFinding('sql-lock-unsafe-index', file, stmt.startLine, stmt.endLine,
    `CREATE ${unique ? 'UNIQUE ' : ''}INDEX on existing table "${tbl.qualifiedName}" without CONCURRENTLY blocks writes.`,
    `Use CREATE ${unique ? 'UNIQUE ' : ''}INDEX CONCURRENTLY to avoid taking a blocking table lock during migration.`));
}

function summarizeVerdict(findings) {
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  return { verdict: blocked > 0 ? 'BLOCKED' : advisory > 0 ? 'ADVISORY' : 'PASSED', blocked, advisory };
}

/** Scan SQL migration text for security and lock-safety defects. */
function scanSqlSource(source, filePath = '<inline.sql>') {
  const file = typeof filePath === 'string' && filePath.trim() ? filePath : '<inline.sql>';
  if (typeof source !== 'string') {
    return { verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false, reason: 'SQL source must be a string', file, statementCount: 0, findings: [], summary: { total: 0, blocked: 0, advisory: 0 } };
  }
  const statements = splitSqlStatements(source);
  const createdTables = []; const findings = [];
  for (const stmt of statements) {
    checkAlterTableRls(stmt, file, findings);
    checkCreatePolicy(stmt, file, findings);
    checkSecurityDefinerFunction(stmt, file, findings);
    checkPublicOrAnonGrantAll(stmt, file, findings);
    checkCreateTableOrIndex(stmt, file, createdTables, findings);
  }
  const { verdict, blocked, advisory } = summarizeVerdict(findings);
  return { verdict, status: verdict, ok: verdict === 'PASSED', file, statementCount: statements.length, findings, summary: { total: findings.length, blocked, advisory } };
}

const isPathInsideRoot = (candidateReal, rootReal) => {
  if (candidateReal === rootReal) return true;
  const rel = path.relative(rootReal, candidateReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function readSqlFileNoFollow(absPath, canonicalRoot, maxFileBytes) {
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    return { ok: false, reason: code === 'ELOOP' ? 'symlink rejected (O_NOFOLLOW)' : `open failed: ${code}` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'target is not a regular file' };
    if (stat.size > maxFileBytes) return { ok: false, reason: `exceeds ${maxFileBytes} byte limit (${stat.size} bytes)` };
    if (!isPathInsideRoot(fs.realpathSync(absPath), canonicalRoot)) return { ok: false, reason: 'path escapes scan root' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: `read failed: ${(err && err.code) || 'ERR_READ'}` };
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
}

const notCheckedDir = (reason, rootDir = null, notChecked = []) => ({
  verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false, reason, rootDir, scannedFiles: [], notChecked, findings: [],
  summary: { filesScanned: 0, filesSkipped: notChecked.length, total: 0, blocked: 0, advisory: 0 },
});

/** Recursively scan a directory of `.sql` migration files with WALK_EXCLUDES + O_NOFOLLOW containment. */
function scanSqlDirectory(rootDir, opts = {}) {
  const maxFileBytes = Number.isFinite(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxFiles = Number.isFinite(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : DEFAULT_MAX_FILES;
  if (typeof rootDir !== 'string' || !rootDir.trim()) return notCheckedDir('rootDir must be a non-empty string');
  let canonicalRoot;
  try { canonicalRoot = fs.realpathSync(rootDir); } catch (err) { return notCheckedDir(`Cannot resolve root directory: ${(err && err.code) || 'ERR_ROOT'}`); }
  const scannedFiles = []; const notChecked = []; const findings = []; const visitedDirs = new Set([canonicalRoot]);
  const walk = (dirPath, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch (err) {
      notChecked.push({ file: path.relative(canonicalRoot, dirPath).split(path.sep).join('/') || '.', reason: `readdir failed: ${(err && err.code) || 'ERR_READDIR'}` }); return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const relPath = path.relative(canonicalRoot, fullPath).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        const res = entry.name.toLowerCase().endsWith('.sql') ? readSqlFileNoFollow(fullPath, canonicalRoot, maxFileBytes) : null;
        notChecked.push({ file: relPath, reason: res && !res.ok ? res.reason : 'symlink rejected (O_NOFOLLOW)' }); continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        let dirReal;
        try { dirReal = fs.realpathSync(fullPath); } catch (err) { notChecked.push({ file: relPath, reason: `realpath failed: ${(err && err.code) || 'ERR_REALPATH'}` }); continue; }
        if (!isPathInsideRoot(dirReal, canonicalRoot)) { notChecked.push({ file: relPath, reason: 'directory escapes scan root' }); continue; }
        if (!visitedDirs.has(dirReal)) { visitedDirs.add(dirReal); walk(dirReal, [...ancestors, entry.name]); }
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.sql')) continue;
      if (scannedFiles.length >= maxFiles) { notChecked.push({ file: relPath, reason: `exceeds maxFiles limit (${maxFiles})` }); continue; }
      const readRes = readSqlFileNoFollow(fullPath, canonicalRoot, maxFileBytes);
      if (!readRes.ok) { notChecked.push({ file: relPath, reason: readRes.reason }); continue; }
      scannedFiles.push(relPath);
      findings.push(...scanSqlSource(readRes.content, relPath).findings);
    }
  };
  walk(canonicalRoot, []);
  if (scannedFiles.length === 0) {
    return notCheckedDir(notChecked.length > 0 ? 'No readable .sql files scanned (all candidates skipped or rejected)' : 'No .sql files found', canonicalRoot, notChecked);
  }
  const { verdict, blocked, advisory } = summarizeVerdict(findings);
  return { verdict, status: verdict, ok: verdict === 'PASSED', rootDir: canonicalRoot, scannedFiles, notChecked, findings, summary: { filesScanned: scannedFiles.length, filesSkipped: notChecked.length, total: findings.length, blocked, advisory } };
}

module.exports = { SQL_MIGRATION_RULES, splitSqlStatements, scanSqlSource, scanSqlDirectory };
