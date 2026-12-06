'use strict';

/**
 * Sovereign Offline GraphQL SDL Schema & Server-Config Security Posture Auditor.
 * Zero-dependency offline auditor for *.graphql/*.gql schemas and graphql-config.json:
 * SHA-256 digests, four-state honesty, SARIF 2.1.0 + Markdown, Ed25519 DSSE v1.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDirAt } = require('./walk-excludes');
const { isTestPath } = require('./test-paths');

const GRAPHQL_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/schemas/graphql-security-audit/v1';
const MAX_FILE_BYTES = 1024 * 1024, MAX_RECOMMENDED_DEPTH = 12, STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0, O_DIRECTORY = fs.constants.O_DIRECTORY || 0;
const GRAPHQL_EXTS = new Set(['.graphql', '.gql']), CONFIG_NAMES = new Set(['graphql-config.json', 'graphql.config.json']);
const RESTRICTED_AUTH_DIRECTIVES = new Set(['auth', 'requireauth', 'authorized', 'authenticated', 'hasrole']);
const AUTH_DIRECTIVES = new Set([...RESTRICTED_AUTH_DIRECTIVES, 'public']);
const COST_DIRECTIVES = new Set(['cost', 'complexity', 'ratelimit']), LIST_BOUND_DIRECTIVES = new Set(['cost', 'complexity', 'ratelimit', 'hasmany', 'manytomany', 'connection']), PAGINATION_ARGS = new Set(['first', 'limit', 'pagesize', 'after', 'take', 'skip', 'offset', 'cursor', 'last', 'before', 'page', 'perpage', 'per_page', 'maxresults', 'nexttoken', 'pagination', 'paging']);
const DEV_ENVIRONMENTS = new Set(['development', 'dev', 'local', 'test', 'testing']);
const SENSITIVE_FIELDS = new Set(['password', 'passwordhash', 'passwd', 'secretkey', 'apisecret', 'privatekey', 'ssn', 'taxid', 'refreshtoken', 'cvv']);
const HIDDEN_DIRECTIVES = new Set(['hidden', 'internal', 'private', 'secret', 'omit']);
const SENSITIVE_VALUE_TYPES = new Set(['string', 'id', 'int', 'float', 'json', 'bytes', 'secret', 'secretstring', 'password', 'encryptedstring']);
const NON_EXPOSURE_TYPE_RE = /(?:Filter|OrderBy|SortOrder|Ordering|Input|Where|State)$/i;
const TOKEN_RESPONSE_TYPE_RE = /(?:^Auth$|^Tokens?$|AuthPayload|AuthResponse|AuthDto|Sign(?:In|Up)?Response|LoginPayload|LoginResponse|TokenPayload|TokenResponse|Tokens?Dto|OAuthToken|SessionResponse)$/i;
const NON_PROD_SDL_DIR_RE = /^(?:commonTest|androidTest|integrationTest|test_data|snapshots?|__snapshots__|mocks?|testmodels)$/i;
const SKIP_SDL_NAME_RE = /^(?:datamodel|(?:testing|test|mock|fixture)[-_].*)\.(?:graphql|gql)$/i;

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'api-health:graphql-unauthenticated-mutation': defRule('api-health:graphql-unauthenticated-mutation', 'GraphqlUnauthenticatedMutation', 'BLOCKED', 'GraphQL Mutation field lacks an authorization directive', 'Annotate the Mutation field or parent Mutation type with @auth, @requireAuth, @authorized, @authenticated, @hasRole, or explicit @public.'),
  'api-health:graphql-sensitive-field-exposure': defRule('api-health:graphql-sensitive-field-exposure', 'GraphqlSensitiveFieldExposure', 'BLOCKED', 'GraphQL output type exposes sensitive credential or PII field', 'Remove credential/PII fields from output types or return redacted/tokenized projections.'),
  'api-health:graphql-unbounded-cyclic-list': defRule('api-health:graphql-unbounded-cyclic-list', 'GraphqlUnboundedCyclicList', 'BLOCKED', 'Cyclic GraphQL object list lacks pagination or complexity bounds', 'Add pagination arguments (first/limit/pageSize/after) or @cost/@complexity/@rateLimit directives to cyclic list fields.'),
  'api-health:graphql-prod-introspection-or-playground': defRule('api-health:graphql-prod-introspection-or-playground', 'GraphqlProdIntrospectionOrPlayground', 'BLOCKED', 'Production GraphQL server enables introspection or interactive playground', 'Disable introspection, playground, and graphiql in production GraphQL configurations.'),
  'api-health:graphql-missing-depth-or-complexity-limit': defRule('api-health:graphql-missing-depth-or-complexity-limit', 'GraphqlMissingDepthOrComplexityLimit', 'ADVISORY', 'GraphQL configuration or Query schema lacks bounded depth/complexity limits', 'Configure maxDepth (<= 12) and maxComplexity in graphql-config.json or annotate Query fields with @cost/@complexity.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const makeFinding = (ruleId, file, line, message) => ({ ruleId, severity: RULES[ruleId].severity, file, line, message, remediation: RULES[ruleId].remediation });
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const isIdentStart = (ch) => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
const isIdentChar = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9');
const lineAt = (text, offset) => text.slice(0, offset).split('\n').length;
const stripSdlTrivia = (src) => String(src || '').replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? (() => { const b = Buffer.from(b64, 'base64'); return b.toString('base64') === b64 ? b : null; })() : null);

function readTextSafe(filePath, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_FILE_BYTES;
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
    if (opts.rootReal) { const real = fs.realpathSync(filePath); if (real !== opts.rootReal && !real.startsWith(`${opts.rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes repository root' }; }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}
function writeTextAtomicNoFollow(destPath, text) {
  const resolved = path.resolve(String(destPath));
  let checkFd;
  try { checkFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW); if (!fs.fstatSync(checkFd).isFile()) { const e = new Error(`Refusing non-regular output path: ${resolved}`); e.code = 'EINVAL'; throw e; } } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) { const e = new Error(`Symlink refused (O_NOFOLLOW): ${resolved}`); e.code = 'ELOOP'; throw e; }
    if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (checkFd !== undefined) try { fs.closeSync(checkFd); } catch { /* error-ok: fd cleanup */ } }
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o755 });
  const tmp = path.join(fs.realpathSync(path.dirname(resolved)), `.gt-gql-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, Buffer.from(text, 'utf8')); fs.fsyncSync(fd); }
  catch (err) { try { fs.closeSync(fd); } catch { /* error-ok: cleanup */ } try { fs.unlinkSync(tmp); } catch { /* error-ok: cleanup */ } throw err; }
  fs.closeSync(fd); fs.renameSync(tmp, resolved);
  return resolved;
}
function findMatching(str, openIdx, openCh, closeCh) {
  for (let i = openIdx, depth = 0; i < str.length; i += 1) { if (str[i] === openCh) depth += 1; else if (str[i] === closeCh && --depth === 0) return i; }
  return -1;
}
function parseArgNames(s) {
  const args = [];
  for (let i = 0, d = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(' || ch === '{' || ch === '[') d += 1;
    else if (ch === ')' || ch === '}' || ch === ']') d = Math.max(0, d - 1);
    else if (d === 0 && isIdentStart(ch)) {
      const st = i; while (i < s.length && isIdentChar(s[i])) i += 1;
      let j = i; while (j < s.length && /\s/.test(s[j])) j += 1;
      if (s[j] === ':') args.push(s.slice(st, i));
      i -= 1;
    }
  }
  return args;
}

function parseFields(body, fullText, bodyOffset, relPath) {
  const fields = [], skipWs = (idx) => { while (idx < body.length && /[\s,]/.test(body[idx])) idx += 1; return idx; };
  for (let i = skipWs(0); i < body.length;) {
    if (!isIdentStart(body[i])) { i += 1; continue; }
    const nameStart = i;
    while (i < body.length && isIdentChar(body[i])) i += 1;
    const name = body.slice(nameStart, i), line = lineAt(fullText, bodyOffset + nameStart);
    let args = [];
    i = skipWs(i);
    if (body[i] === '(') { const c = findMatching(body, i, '(', ')'); if (c === -1) break; args = parseArgNames(body.slice(i + 1, c)); i = skipWs(c + 1); }
    if (body[i] !== ':') continue;
    i = skipWs(i + 1);
    const typeStart = i;
    if (body[i] === '[') { const c = findMatching(body, i, '[', ']'); if (c === -1) break; i = c + 1; while (i < body.length && (body[i] === '!' || body[i] === ' ')) i += 1; }
    else { while (i < body.length && (isIdentChar(body[i]) || body[i] === '!')) i += 1; }
    const returnType = body.slice(typeStart, i).trim(), baseMatch = returnType.match(/[A-Za-z_]\w*/), directives = [];
    i = skipWs(i);
    while (i < body.length && body[i] === '@') {
      const dStart = ++i;
      while (i < body.length && isIdentChar(body[i])) i += 1;
      if (i > dStart) directives.push(body.slice(dStart, i).toLowerCase());
      i = skipWs(i);
      if (body[i] === '(') { const c = findMatching(body, i, '(', ')'); if (c === -1) break; i = skipWs(c + 1); }
    }
    fields.push({ name, args, returnType, baseType: baseMatch ? baseMatch[0] : '', isList: returnType.startsWith('['), directives, line, file: relPath });
  }
  return fields;
}

function parseGraphqlSdl(content, relPath = 'schema.graphql') {
  const clean = stripSdlTrivia(content), types = [], headerRe = /\b(?:extend\s+)?(type|input|interface)\s+([A-Za-z_]\w*)\b/g;
  for (let m; (m = headerRe.exec(clean)) !== null;) {
    let idx = headerRe.lastIndex, openIdx = -1;
    for (let d = 0; idx < clean.length; idx += 1) {
      const ch = clean[idx];
      if (ch === '(') d += 1;
      else if (ch === ')' && d > 0) d -= 1;
      else if (d === 0 && ch === '{') { openIdx = idx; break; }
      else if (d === 0 && ch === '\n' && /^\s*(?:type|input|interface|enum|union|scalar|directive|schema|extend)\b/.test(clean.slice(idx + 1, idx + 32))) break;
    }
    if (openIdx === -1) continue;
    const closeIdx = findMatching(clean, openIdx, '{', '}');
    if (closeIdx === -1) break;
    const directives = [...clean.slice(headerRe.lastIndex, openIdx).matchAll(/@([A-Za-z_]\w*)/g)].map((d) => d[1].toLowerCase());
    types.push({ kind: m[1], name: m[2], directives, fields: parseFields(clean.slice(openIdx + 1, closeIdx), clean, openIdx + 1, relPath), line: lineAt(clean, m.index), file: relPath });
    headerRe.lastIndex = closeIdx + 1;
  }
  return types;
}

function evaluateTypes(types, hasValidConfigLimits) {
  const findings = [], objEdges = new Map(), objNames = new Set(), mutationDirs = new Set();
  for (const t of types) {
    if (t.kind !== 'type' || t.name.startsWith('__')) continue;
    objNames.add(t.name);
    if (!objEdges.has(t.name)) objEdges.set(t.name, new Set());
    for (const f of t.fields) if (f.baseType && !f.args.some((a) => PAGINATION_ARGS.has(a.toLowerCase())) && !f.directives.some((d) => LIST_BOUND_DIRECTIVES.has(d))) objEdges.get(t.name).add(f.baseType);
    if (t.name === 'Mutation') for (const d of t.directives) mutationDirs.add(d);
  }
  const mutationHasAuth = [...mutationDirs].some((d) => AUTH_DIRECTIVES.has(d));
  const canReach = (start, target) => {
    if (start === target) return true;
    const seen = new Set([start]), q = [start];
    while (q.length) for (const nxt of objEdges.get(q.shift()) || []) {
      if (nxt === target) return true;
      if (!seen.has(nxt) && objEdges.has(nxt)) { seen.add(nxt); q.push(nxt); }
    }
    return false;
  };
  let queryBlock = null, queryHasCost = false;
  for (const t of types) {
    if (t.kind !== 'type' || t.name.startsWith('__')) continue;
    if (t.name === 'Query') {
      if (!queryBlock) queryBlock = t;
      if (t.directives.some((d) => COST_DIRECTIVES.has(d)) || t.fields.some((f) => f.directives.some((d) => COST_DIRECTIVES.has(d)))) queryHasCost = true;
    }
    for (const f of t.fields) {
      if (t.name === 'Mutation' && !mutationHasAuth && !f.directives.some((d) => AUTH_DIRECTIVES.has(d))) findings.push(makeFinding('api-health:graphql-unauthenticated-mutation', f.file, f.line, `Mutation.${f.name} lacks an authorization directive`));
      const normField = f.name.toLowerCase().replace(/_/g, '');
      const isSensitiveType = !NON_EXPOSURE_TYPE_RE.test(t.name) && !(normField === 'refreshtoken' && TOKEN_RESPONSE_TYPE_RE.test(t.name)) && (!f.baseType || SENSITIVE_VALUE_TYPES.has(f.baseType.toLowerCase()));
      if (SENSITIVE_FIELDS.has(normField) && isSensitiveType && !f.directives.some((d) => HIDDEN_DIRECTIVES.has(d) || RESTRICTED_AUTH_DIRECTIVES.has(d))) findings.push(makeFinding('api-health:graphql-sensitive-field-exposure', f.file, f.line, `Output type ${t.name} exposes sensitive field "${f.name}"`));
      if (f.isList && objNames.has(f.baseType) && canReach(f.baseType, t.name) && !f.args.some((a) => PAGINATION_ARGS.has(a.toLowerCase())) && !f.directives.some((d) => LIST_BOUND_DIRECTIVES.has(d))) findings.push(makeFinding('api-health:graphql-unbounded-cyclic-list', f.file, f.line, `Cyclic list ${t.name}.${f.name}: ${f.returnType} lacks pagination arguments or cost directives`));
    }
  }
  if (queryBlock && !queryHasCost && !hasValidConfigLimits) findings.push(makeFinding('api-health:graphql-missing-depth-or-complexity-limit', queryBlock.file, queryBlock.line, 'Query schema has no @cost/@complexity directives and no bounded graphql-config.json limits'));
  return findings;
}

function auditGraphqlConfig(config, relPath) {
  const findings = [], src = config && typeof config.server === 'object' && config.server ? { ...config, ...config.server } : (config || {});
  const envRaw = typeof src.environment === 'string' ? src.environment.trim().toLowerCase() : 'production';
  const exposed = ['introspection', 'playground', 'graphiql'].filter((k) => src[k] === true);
  if (!DEV_ENVIRONMENTS.has(envRaw) && exposed.length) findings.push(makeFinding('api-health:graphql-prod-introspection-or-playground', relPath, 1, `Non-dev GraphQL config (${envRaw || 'production'}) enables ${exposed.join(', ')}`));
  const hasDepth = typeof src.maxDepth === 'number' && Number.isFinite(src.maxDepth) && src.maxDepth > 0 && src.maxDepth <= MAX_RECOMMENDED_DEPTH;
  const hasComplexity = typeof src.maxComplexity === 'number' && Number.isFinite(src.maxComplexity) && src.maxComplexity > 0;
  if (!hasDepth || !hasComplexity) findings.push(makeFinding('api-health:graphql-missing-depth-or-complexity-limit', relPath, 1, `GraphQL config ${typeof src.maxDepth === 'number' && src.maxDepth > MAX_RECOMMENDED_DEPTH ? `maxDepth (${src.maxDepth}) exceeds recommended ceiling (${MAX_RECOMMENDED_DEPTH})` : 'missing bounded maxDepth (<= 12) or maxComplexity'}`));
  return { findings, hasValidLimits: hasDepth && hasComplexity };
}

function discoverGraphqlTargets(rootDir) {
  let fd;
  try { fd = fs.openSync(rootDir, fs.constants.O_RDONLY | O_NOFOLLOW | O_DIRECTORY); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, rootReal: null, entries: [], notChecked: [{ path: rootDir, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'MISSING_ROOT', reason: sym ? 'Symlinked root rejected (O_NOFOLLOW)' : 'Target directory missing or unreadable' }] };
  }
  fs.closeSync(fd);
  const rootReal = fs.realpathSync(rootDir), entries = [], classify = (n) => (GRAPHQL_EXTS.has(path.extname(n).toLowerCase()) ? 'sdl' : (CONFIG_NAMES.has(n.toLowerCase()) ? 'config' : null));
  (function walk(absDir, ancestors) {
    let items;
    try { items = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; /* error-ok: unreadable subdir */ }
    for (const ent of items) {
      const abs = path.join(absDir, ent.name), rel = [...ancestors, ent.name].join('/'), kind = classify(ent.name);
      if (ent.isSymbolicLink()) { if (kind) entries.push({ absPath: abs, relPath: rel, kind }); }
      else if (ent.isDirectory()) { if (!isExcludedDirAt(ancestors, ent.name) && !isTestPath(rel) && !NON_PROD_SDL_DIR_RE.test(ent.name)) walk(abs, [...ancestors, ent.name]); }
      else if (ent.isFile() && kind && !SKIP_SDL_NAME_RE.test(ent.name)) entries.push({ absPath: abs, relPath: rel, kind });
    }
  }(rootReal, []));
  return { ok: true, rootReal, entries, notChecked: [] };
}

function auditGraphqlSecurity(opts = {}) {
  const files = [], findings = [], notChecked = [], targets = [], allTypes = [];
  let rootReal = null, hasValidConfigLimits = false;
  if (opts.dir) { const disc = discoverGraphqlTargets(opts.dir); notChecked.push(...disc.notChecked); if (disc.ok) { rootReal = disc.rootReal; targets.push(...disc.entries); } }
  for (const f of Array.isArray(opts.files) ? opts.files : []) {
    const absPath = path.resolve(f), base = path.basename(absPath).toLowerCase();
    targets.push({ absPath, relPath: rootReal ? path.relative(rootReal, absPath).replace(/\\/g, '/') : path.basename(absPath), kind: GRAPHQL_EXTS.has(path.extname(base)) ? 'sdl' : (base.endsWith('.json') ? 'config' : 'sdl') });
  }
  for (const item of targets) {
    const read = readTextSafe(item.absPath, { rootReal });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    if (item.kind === 'config') {
      let parsed;
      try { parsed = JSON.parse(read.content); } catch (err) { notChecked.push({ path: item.relPath, code: 'INVALID_JSON', reason: `Malformed JSON: ${err.message}` }); continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { notChecked.push({ path: item.relPath, code: 'INVALID_CONFIG', reason: 'Config root must be a JSON object' }); continue; }
      const cfgRes = auditGraphqlConfig(parsed, item.relPath);
      if (cfgRes.hasValidLimits) hasValidConfigLimits = true;
      findings.push(...cfgRes.findings);
    } else allTypes.push(...parseGraphqlSdl(read.content, item.relPath));
    files.push({ path: item.relPath, kind: item.kind, sha256: read.sha256, bytes: read.bytes });
  }
  if (allTypes.length) findings.push(...evaluateTypes(allTypes, hasValidConfigLimits));
  files.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId) || a.message.localeCompare(b.message));
  const blockingCount = findings.filter((f) => f.severity === 'BLOCKED').length, advisoryCount = findings.filter((f) => f.severity === 'ADVISORY').length;
  let verdict = 'PASSED', reason = `Audited ${files.length} GraphQL artifact(s) with 0 blocking and 0 advisory findings`;
  if (files.length === 0 || (notChecked.length > 0 && blockingCount === 0)) { verdict = 'NOT CHECKED'; reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable, invalid, or symlink-rejected` : 'No GraphQL SDL schemas or config manifests discovered'; }
  else if (blockingCount > 0) { verdict = 'BLOCKED'; reason = `Detected ${blockingCount} blocking GraphQL security finding(s)`; }
  else if (advisoryCount > 0) { verdict = 'ADVISORY'; reason = `Detected ${advisoryCount} advisory GraphQL posture finding(s)`; }
  return {
    schemaVersion: '1.0.0', predicateType: GRAPHQL_AUDIT_PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: opts.dir ? path.basename(path.resolve(opts.dir)) : (targets[0] ? targets[0].relPath : 'graphql-security'),
    verdict, reason, digest: sha256Hex(canonicalJson({ files, findings, notChecked, verdict })), files, findings, notChecked,
    summary: { filesAudited: files.length, filesSkipped: notChecked.length, blockingCount, advisoryCount, findingCount: findings.length },
  };
}

const toSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest GraphQL Security Posture Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function renderMarkdown(report) {
  const lines = ['# GateTest GraphQL Security Posture Report', '', `- **Verdict:** \`${report.verdict}\``, `- **Reason:** ${report.reason}`, `- **Digest (SHA-256):** \`${report.digest}\``, `- **Artifacts Audited:** ${report.summary.filesAudited} (Skipped: ${report.summary.filesSkipped})`, `- **Findings:** ${report.summary.blockingCount} blocking, ${report.summary.advisoryCount} advisory`, ''];
  if ((report.files || []).length) lines.push('## Audited Artifacts', '', '| File | Kind | SHA-256 |', '| --- | --- | --- |', ...report.files.map((f) => `| \`${f.path}\` | ${f.kind} | \`${f.sha256.slice(0, 16)}\` |`), '');
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

function signGraphqlAuditReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object' || !privateKeyPem) throw new TypeError('report object and Ed25519 private key PEM are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'graphql-security', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: GRAPHQL_AUDIT_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyGraphqlAuditEnvelope(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Malformed DSSE payload or missing signatures');
  let pubKey, statement;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => { const sigBuf = e && decodeStrictBase64(e.sig); if (!sigBuf || sigBuf.length !== 64) return false; try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: signature rejected */ } });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== GRAPHQL_AUDIT_PREDICATE_TYPE || !statement.predicate || typeof statement.predicate.verdict !== 'string') return fail('Statement schema or verdict mismatch');
  return { ok: true, status: 'verified', verdict: statement.predicate.verdict, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report: statement.predicate };
}

module.exports = { GRAPHQL_AUDIT_PREDICATE_TYPE, RULES, readTextSafe, writeTextAtomicNoFollow, parseGraphqlSdl, auditGraphqlConfig, auditGraphqlSecurity, toSarif, renderMarkdown, signGraphqlAuditReport, verifyGraphqlAuditEnvelope };
