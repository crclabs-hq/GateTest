'use strict';

/**
 * Core Deterministic AI-App Security Provers (`src/core/ai-app-invariants.js`).
 *
 * AST & SQL-token deterministic provers for the 5 high-frequency AI-generated
 * full-stack app vulnerability classes (Next.js / Express / Supabase / Firebase / Prisma):
 *   1. `ai-app:missing-api-auth`          (CWE-306)
 *   2. `ai-app:permissive-rls-migration`  (CWE-284)
 *   3. `ai-app:exposed-service-role-key`  (CWE-798)
 *   4. `ai-app:client-trusted-user-id`    (CWE-639)
 *   5. `ai-app:unprepared-sql-raw`        (CWE-89)
 */

const fs = require('fs');
const path = require('path');
const { tokenizeSqlDdl, splitSqlStatements } = require('./ast-sql-ddl');
const { isExcludedDirAt } = require('./walk-excludes');
const {
  JS_TS_EXTS, PRISMA_WRITES, SUPABASE_WRITES, FIRESTORE_WRITE_FNS, FIRESTORE_METHODS,
  DB_RECEIVER_RE, HTTP_REQ_RE, lineOf, unwrap, memberChain, walkAst,
  parseFileToEstree, exprHasAuthGuard, collectRouteHandlers, findDbWriteCall,
} = require('./ai-app-ast');

const IDENTITY_KEYS = new Set(['userId', 'user_id', 'ownerId', 'owner_id', 'accountId', 'account_id', 'orgId', 'org_id', 'organizationId', 'organization_id', 'tenantId', 'tenant_id', 'authorId', 'author_id']);
const CLIENT_ENV_PREFIX_RE = /^(?:NEXT_PUBLIC_|VITE_|REACT_APP_)/;
const PRIV_ENV_RE = /(?:SERVICE_ROLE|FIREBASE_ADMIN|FIREBASE_PRIVATE_KEY|SERVICE_ACCOUNT)/i;
const SQL_KW_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|WITH|MERGE|REPLACE)\b/i;

const RULE_IDS = Object.freeze([
  'ai-app:missing-api-auth',
  'ai-app:permissive-rls-migration',
  'ai-app:exposed-service-role-key',
  'ai-app:client-trusted-user-id',
  'ai-app:unprepared-sql-raw',
]);

function normalizePath(p) { return String(p || '').replace(/\\/g, '/'); }
function makeFinding({ ruleId, file, line, message, remediationDiff, cwe }) {
  return { ruleId, severity: 'error', verdict: 'BLOCKED', file, line: line || 1, message, remediationDiff, cwe };
}

function checkMissingApiAuth(relPath, handlers, findings) {
  for (const h of handlers) {
    if (!h.mutating || h.wrapperAuth) continue;
    const dbWrite = findDbWriteCall(h.fn);
    if (!dbWrite || exprHasAuthGuard(h.fn.body)) continue;
    findings.push(makeFinding({
      ruleId: 'ai-app:missing-api-auth', file: relPath, line: h.line, cwe: 'CWE-306',
      message: `Unauthenticated mutating route handler (${h.method}) performs database write "${dbWrite.chain}()" without an auth/session check.`,
      remediationDiff: '@@ handler @@\n+const session = await getServerSession();\n+if (!session?.user) return Response.json({ error: "Unauthorized" }, { status: 401 });',
    }));
  }
}

function checkExposedServiceRoleKey(ast, relPath, findings) {
  let hasUseClient = false;
  let hasUseServer = false;
  for (const stmt of (ast.body || []).slice(0, 3)) {
    if (stmt.type === 'ExpressionStatement' && stmt.expression && stmt.expression.type === 'Literal') {
      if (stmt.expression.value === 'use client') hasUseClient = true;
      if (stmt.expression.value === 'use server') hasUseServer = true;
    }
  }
  const isClient = hasUseClient || (!hasUseServer && !/\.server\./i.test(relPath) && /(?:^|\/)(?:src\/)?(?:app\/)?components?\//i.test(relPath));
  const seenLines = new Set();

  walkAst(ast, (node) => {
    const line = lineOf(node);
    if (node.type === 'ImportDeclaration' && isClient && node.source && node.source.value === 'firebase-admin') {
      if (!seenLines.has(line)) {
        seenLines.add(line);
        findings.push(makeFinding({
          ruleId: 'ai-app:exposed-service-role-key', file: relPath, line, cwe: 'CWE-798',
          message: 'Client module imports "firebase-admin", exposing admin credentials to the browser bundle.',
          remediationDiff: '@@ import @@\n-import admin from "firebase-admin";\n+// Move admin SDK calls to a server-only Route Handler or Server Action.',
        }));
      }
      return;
    }
    if (node.type === 'MemberExpression') {
      const obj = memberChain(node.object);
      if (obj === 'process.env' || obj === 'import.meta.env') {
        const key = node.computed
          ? (node.property && node.property.type === 'Literal' ? String(node.property.value) : '')
          : (node.property && node.property.type === 'Identifier' ? node.property.name : '');
        if (!key || !PRIV_ENV_RE.test(key)) return;
        const publicPrefixed = CLIENT_ENV_PREFIX_RE.test(key);
        if ((publicPrefixed || isClient) && !seenLines.has(line)) {
          seenLines.add(line);
          findings.push(makeFinding({
            ruleId: 'ai-app:exposed-service-role-key', file: relPath, line, cwe: 'CWE-798',
            message: publicPrefixed
              ? `Privileged key "${key}" uses a public browser-inlined prefix and will leak to client bundles.`
              : `Client component accesses privileged server key "${key}".`,
            remediationDiff: '@@ client-key @@\n-// Never expose service-role/admin credentials in client bundles or public env prefixes\n+const client = createBrowserClient(publicUrl, publicAnonKey);',
          }));
        }
      }
    }
    if (isClient && node.type === 'Identifier' && /^(?:FIREBASE_ADMIN|serviceAccount(?:Key)?)$/.test(node.name) && !seenLines.has(line)) {
      seenLines.add(line);
      findings.push(makeFinding({
        ruleId: 'ai-app:exposed-service-role-key', file: relPath, line, cwe: 'CWE-798',
        message: `Client component references privileged admin credential identifier "${node.name}".`,
        remediationDiff: '@@ client-admin @@\n-// Move serviceAccount / admin SDK usage to server-only API routes',
      }));
    }
  });
}

function isClientInputSource(node, containers, searchParams) {
  const n = unwrap(node);
  if (!n) return false;
  if (n.type === 'CallExpression') {
    const c = memberChain(n.callee);
    if (/^(?:req|request)\.(?:json|formData|text)$/.test(c)) return true;
    if (n.callee && n.callee.type === 'MemberExpression' && !n.callee.computed && n.callee.property.name === 'get') {
      const recv = memberChain(n.callee.object);
      if (searchParams.has(recv) || recv.endsWith('.searchParams')) return true;
    }
  }
  const p = memberChain(n);
  if (/^(?:req|request)\.(?:body|query|params)(?:\.|$)/.test(p)) return true;
  if (n.type === 'Identifier' && containers.has(n.name)) return true;
  return n.type === 'MemberExpression' && containers.has(p.split('.')[0]);
}

function checkClientTrustedUserId(relPath, handlers, findings) {
  for (const h of handlers) {
    const containers = new Set();
    const searchParams = new Set();
    const taintedVars = new Set();

    walkAst(h.fn.body, (node) => {
      if (node.type !== 'VariableDeclarator' || !node.init) return;
      const init = unwrap(node.init);
      const initChain = memberChain(init);
      if (node.id.type === 'Identifier') {
        if (init && init.type === 'NewExpression' && memberChain(init.callee) === 'URL') return;
        if (initChain.endsWith('.searchParams') || (init && init.type === 'NewExpression' && memberChain(init.callee) === 'URLSearchParams')) {
          searchParams.add(node.id.name);
        } else if ((init && init.type === 'CallExpression' && /^(?:req|request)\.(?:json|formData)$/.test(memberChain(init.callee)))
          || /^(?:req|request)\.(?:body|query|params)$/.test(initChain)) {
          containers.add(node.id.name);
        } else if (isClientInputSource(init, containers, searchParams)) {
          taintedVars.add(node.id.name);
        }
      } else if (node.id.type === 'ObjectPattern') {
        if (init && init.type === 'NewExpression' && memberChain(init.callee) === 'URL') {
          for (const p of node.id.properties || []) {
            if (p.type === 'Property' && p.key.name === 'searchParams' && p.value.type === 'Identifier') searchParams.add(p.value.name);
          }
        } else if (isClientInputSource(init, containers, searchParams)) {
          for (const p of node.id.properties || []) {
            if (p.type === 'Property' && p.value && p.value.type === 'Identifier') taintedVars.add(p.value.name);
          }
        }
      }
    });

    const isTainted = (expr) => {
      const e = unwrap(expr);
      return Boolean(e && (e.type === 'Identifier' ? taintedVars.has(e.name) : isClientInputSource(e, containers, searchParams)));
    };
    const reported = new Set();
    walkAst(h.fn.body, (node) => {
      if (node.type !== 'CallExpression') return;
      const chain = memberChain(node.callee);
      const method = chain.split('.').pop();
      const args = node.arguments || [];
      if ((method === 'eq' || method === 'where') && args.length >= 2 && args[0].type === 'Literal' && IDENTITY_KEYS.has(String(args[0].value))) {
        const valArg = method === 'where' && args.length >= 3 ? args[2] : args[1];
        const line = lineOf(node);
        if (isTainted(valArg) && !reported.has(line)) {
          reported.add(line);
          findings.push(makeFinding({
            ruleId: 'ai-app:client-trusted-user-id', file: relPath, line, cwe: 'CWE-639',
            message: `Database filter "${chain}('${args[0].value}', ...)" trusts client-supplied identity instead of verified session user.`,
            remediationDiff: `@@ idor @@\n-.${method}('${args[0].value}', clientInput)\n+.${method}('${args[0].value}', session.user.id)`,
          }));
        }
        return;
      }
      const isDbMut = (chain.startsWith('prisma.') && PRISMA_WRITES.has(method))
        || SUPABASE_WRITES.has(method) || FIRESTORE_WRITE_FNS.has(method) || FIRESTORE_METHODS.has(method) || method === 'match';
      if (!isDbMut) return;
      for (const arg of args) {
        walkAst(arg, (sub) => {
          if (sub.type !== 'Property' || !sub.key) return;
          const k = sub.key.type === 'Identifier' ? sub.key.name : (sub.key.type === 'Literal' ? String(sub.key.value) : '');
          const line = lineOf(sub);
          if (IDENTITY_KEYS.has(k) && isTainted(sub.value) && !reported.has(line)) {
            reported.add(line);
            findings.push(makeFinding({
              ruleId: 'ai-app:client-trusted-user-id', file: relPath, line, cwe: 'CWE-639',
              message: `Database write "${chain}()" binds "${k}" directly from untrusted request input instead of the verified session.`,
              remediationDiff: `@@ idor @@\n-  ${k}: body.${k},\n+  ${k}: session.user.id,`,
            }));
          }
        });
      }
    });
  }
}

function isDynamicSqlExpr(node, dynamicVars) {
  if (!node) return false;
  if (node.type === 'TemplateLiteral') return (node.expressions || []).length > 0;
  if (node.type === 'BinaryExpression' && node.operator === '+') return !(node.left.type === 'Literal' && node.right.type === 'Literal');
  return node.type === 'Identifier' && dynamicVars.has(node.name);
}

function extractStaticSqlText(node) {
  if (!node) return '';
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return (node.quasis || []).map((q) => (q.value && q.value.raw) || '').join(' ');
  if (node.type === 'BinaryExpression' && node.operator === '+') return `${extractStaticSqlText(node.left)} ${extractStaticSqlText(node.right)}`;
  return '';
}

function checkUnpreparedSqlRaw(ast, relPath, findings) {
  const dynamicSqlVars = new Set();
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init
      && isDynamicSqlExpr(node.init, dynamicSqlVars) && SQL_KW_RE.test(extractStaticSqlText(node.init))) {
      dynamicSqlVars.add(node.id.name);
    }
  });
  walkAst(ast, (node) => {
    if (node.type !== 'CallExpression') return;
    const chain = memberChain(node.callee);
    const arg0 = node.arguments && node.arguments[0];
    if (!chain || !arg0 || !isDynamicSqlExpr(arg0, dynamicSqlVars)) return;
    const parts = chain.split('.');
    const method = parts[parts.length - 1];
    const recv = parts.slice(0, -1).join('.');
    const isPrismaUnsafe = method === '$queryRawUnsafe' || method === '$executeRawUnsafe';
    const isRawHelper = method === 'raw' && /^(?:sql|knex|Prisma|drizzle|db)$/.test(recv.split('.').pop() || '');
    const isDbQuery = (method === 'query' || method === 'execute') && parts.length >= 2 && !HTTP_REQ_RE.test(recv) && DB_RECEIVER_RE.test(recv)
      && (dynamicSqlVars.has(arg0.name) || SQL_KW_RE.test(extractStaticSqlText(arg0)));
    if (!isPrismaUnsafe && !isRawHelper && !isDbQuery) return;
    findings.push(makeFinding({
      ruleId: 'ai-app:unprepared-sql-raw', file: relPath, line: lineOf(node), cwe: 'CWE-89',
      message: `Unprepared raw SQL call "${chain}()" interpolates dynamic expressions directly into SQL text.`,
      remediationDiff: isPrismaUnsafe
        ? '@@ sql-raw @@\n-await prisma.$queryRawUnsafe(`SELECT ... ${id}`);\n+await prisma.$queryRaw`SELECT ... ${id}`;'
        : '@@ sql-raw @@\n-await pool.query(`SELECT ... WHERE id = ${id}`);\n+await pool.query("SELECT ... WHERE id = $1", [id]);',
    }));
  });
}

function readSqlIdent(tokens, idx) {
  const parts = []; let j = idx;
  while (j < tokens.length && (tokens[j].type === 'word' || tokens[j].type === 'ident')) {
    parts.push(tokens[j].value.toLowerCase());
    j += 1;
    if (tokens[j] && tokens[j].type === 'punct' && tokens[j].value === '.') j += 1;
    else break;
  }
  return parts.length ? { schema: parts.length > 1 ? parts[0] : null, table: parts[parts.length - 1], qualified: parts.join('.'), next: j } : null;
}

function isTriviallyTrueClause(tokens) {
  let start = 0; let end = tokens.length;
  while (start < end && tokens[start].type === 'punct' && tokens[start].value === '('
    && tokens[end - 1].type === 'punct' && tokens[end - 1].value === ')') { start += 1; end -= 1; }
  const inner = tokens.slice(start, end);
  if (inner.length === 1 && inner[0].type === 'word' && inner[0].upper === 'TRUE') return true;
  return inner.length === 3 && inner[0].type === 'number' && inner[1].type === 'punct' && inner[1].value === '='
    && inner[2].type === 'number' && inner[0].value === inner[2].value;
}

function extractParenGroup(tokens, openIdx) {
  if (!tokens[openIdx] || tokens[openIdx].type !== 'punct' || tokens[openIdx].value !== '(') return null;
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].type === 'punct' && tokens[i].value === '(') depth += 1;
    else if (tokens[i].type === 'punct' && tokens[i].value === ')') {
      depth -= 1;
      if (depth === 0) return { group: tokens.slice(openIdx, i + 1), next: i + 1 };
    }
  }
  return null;
}

function checkPermissiveRlsMigrations(sqlFiles, findings) {
  const createdPublicTables = [];
  const enabledRlsTables = new Set();

  for (const { relPath, content } of sqlFiles) {
    const stmts = splitSqlStatements(tokenizeSqlDdl(content));
    const isMigPath = /(?:^|\/)(?:supabase|migrations?)\//i.test(relPath);
    for (const stmt of stmts) {
      const t = stmt.tokens;
      const w = (i, u) => Boolean(t[i] && t[i].type === 'word' && t[i].upper === u);
      if (w(0, 'ALTER') && w(1, 'TABLE')) {
        let j = 2;
        if (w(j, 'IF') && w(j + 1, 'EXISTS')) j += 2;
        if (w(j, 'ONLY')) j += 1;
        const tbl = readSqlIdent(t, j);
        if (!tbl) continue;
        const rest = t.slice(tbl.next);
        const hasSeq = (a, b, c, d) => rest.some((_, k) => rest[k].upper === a && rest[k + 1] && rest[k + 1].upper === b && rest[k + 2] && rest[k + 2].upper === c && rest[k + 3] && rest[k + 3].upper === d);
        if (hasSeq('ENABLE', 'ROW', 'LEVEL', 'SECURITY')) {
          enabledRlsTables.add(tbl.table);
          enabledRlsTables.add(`public.${tbl.table}`);
        }
        if (hasSeq('DISABLE', 'ROW', 'LEVEL', 'SECURITY')) {
          findings.push(makeFinding({
            ruleId: 'ai-app:permissive-rls-migration', file: relPath, line: stmt.startLine, cwe: 'CWE-284',
            message: `Migration disables Row Level Security on table "${tbl.qualified}".`,
            remediationDiff: `@@ rls @@\n-ALTER TABLE ${tbl.qualified} DISABLE ROW LEVEL SECURITY;\n+ALTER TABLE ${tbl.qualified} ENABLE ROW LEVEL SECURITY;`,
          }));
        }
      } else if (w(0, 'CREATE') && w(1, 'POLICY')) {
        let cmd = 'ALL';
        let permissiveClause = null;
        for (let k = 2; k < t.length; k += 1) {
          if (w(k, 'FOR') && t[k + 1] && t[k + 1].type === 'word') cmd = t[k + 1].upper;
          if (w(k, 'USING') && t[k + 1] && t[k + 1].value === '(') {
            const grp = extractParenGroup(t, k + 1);
            if (grp && isTriviallyTrueClause(grp.group)) permissiveClause = 'USING (true)';
          }
          if (w(k, 'WITH') && w(k + 1, 'CHECK') && t[k + 2] && t[k + 2].value === '(') {
            const grp = extractParenGroup(t, k + 2);
            if (grp && isTriviallyTrueClause(grp.group)) permissiveClause = 'WITH CHECK (true)';
          }
        }
        if (permissiveClause && cmd !== 'SELECT') {
          findings.push(makeFinding({
            ruleId: 'ai-app:permissive-rls-migration', file: relPath, line: stmt.startLine, cwe: 'CWE-284',
            message: `Permissive RLS policy (${cmd}) uses "${permissiveClause}", allowing unrestricted row access.`,
            remediationDiff: '@@ rls-policy @@\n-USING (true)\n+USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id)',
          }));
        }
      } else if (w(0, 'CREATE')) {
        let j = 1;
        while (t[j] && t[j].type === 'word' && /^(?:OR|REPLACE|TEMP|TEMPORARY|UNLOGGED)$/.test(t[j].upper)) j += 1;
        if (w(j, 'TABLE')) {
          j += 1;
          if (w(j, 'IF') && w(j + 1, 'NOT') && w(j + 2, 'EXISTS')) j += 3;
          const tbl = readSqlIdent(t, j);
          if (tbl && tbl.schema === 'public' && isMigPath) {
            createdPublicTables.push({ relPath, line: stmt.startLine, table: tbl.table, qualified: tbl.qualified });
          }
        }
      }
    }
  }
  for (const tbl of createdPublicTables) {
    if (!enabledRlsTables.has(tbl.table) && !enabledRlsTables.has(tbl.qualified)) {
      findings.push(makeFinding({
        ruleId: 'ai-app:permissive-rls-migration', file: tbl.relPath, line: tbl.line, cwe: 'CWE-284',
        message: `Table "${tbl.qualified}" is created in public schema migration without ENABLE ROW LEVEL SECURITY.`,
        remediationDiff: `@@ rls-enable @@\n+ALTER TABLE ${tbl.qualified} ENABLE ROW LEVEL SECURITY;`,
      }));
    }
  }
}

function analyzeAiAppFiles(files, opts = {}) {
  const findings = [];
  const notChecked = [];
  const sqlFiles = [];
  let jsTsFilesScanned = 0;

  for (const entry of files || []) {
    if (!entry || typeof entry.relPath !== 'string' || typeof entry.content !== 'string') continue;
    const relPath = normalizePath(entry.relPath);
    const ext = path.extname(relPath).toLowerCase();
    if (ext === '.sql') { sqlFiles.push({ relPath, content: entry.content }); continue; }
    if (!JS_TS_EXTS.has(ext)) continue;

    const parsed = parseFileToEstree(relPath, entry.content, opts.parseIndex);
    if (!parsed.ok || !parsed.ast) {
      notChecked.push({ file: relPath, reason: parsed.reason || 'parse_failed' });
      continue;
    }
    jsTsFilesScanned += 1;
    const handlers = collectRouteHandlers(parsed.ast, relPath);
    checkMissingApiAuth(relPath, handlers, findings);
    checkExposedServiceRoleKey(parsed.ast, relPath, findings);
    checkClientTrustedUserId(relPath, handlers, findings);
    checkUnpreparedSqlRaw(parsed.ast, relPath, findings);
  }
  if (sqlFiles.length > 0) checkPermissiveRlsMigrations(sqlFiles, findings);

  const byRule = Object.fromEntries(RULE_IDS.map((id) => [id, 0]));
  for (const f of findings) byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1;
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.length - blocked;
  const verdict = blocked > 0 ? 'BLOCKED' : (notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED');
  return {
    findings, notChecked,
    summary: { filesScanned: jsTsFilesScanned + sqlFiles.length, jsTsFilesScanned, sqlFilesScanned: sqlFiles.length, totalFindings: findings.length, blocked, advisory, notChecked: notChecked.length, byRule, verdict },
  };
}

function analyzeAiAppDirectory(targetDir, opts = {}) {
  const maxFiles = opts.maxFiles || 2000;
  const files = [];
  const notChecked = [];
  const queue = [{ dir: targetDir, ancestors: [] }];
  while (queue.length > 0 && files.length < maxFiles) {
    const { dir, ancestors } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
      notChecked.push({ file: normalizePath(path.relative(targetDir, dir) || '.'), reason: `readdir failed: ${err.code || err.message}` });
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!isExcludedDirAt(ancestors, ent.name)) queue.push({ dir: full, ancestors: [...ancestors, ent.name] });
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!JS_TS_EXTS.has(ext) && ext !== '.sql') continue;
        const relPath = normalizePath(path.relative(targetDir, full));
        try { files.push({ relPath, content: fs.readFileSync(full, 'utf8') }); } catch (err) {
          notChecked.push({ file: relPath, reason: `read failed: ${err.code || err.message}` });
        }
      }
    }
  }
  const res = analyzeAiAppFiles(files, opts);
  if (notChecked.length > 0) {
    res.notChecked.push(...notChecked);
    res.summary.notChecked = res.notChecked.length;
    if (res.summary.verdict === 'PASSED') res.summary.verdict = 'NOT CHECKED';
  }
  return res;
}

module.exports = { RULE_IDS, analyzeAiAppFiles, analyzeAiAppDirectory };
