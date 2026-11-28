'use strict';

/**
 * Sovereign Offline Serverless & FaaS Deployment Security Auditor.
 * Audits Serverless Framework (serverless.yml), AWS SAM (template.yaml),
 * Wrangler (wrangler.toml), and Vercel (vercel.json) with Ed25519 DSSE v1.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { parseYamlDocuments, stripYamlComment } = require('./k8s-yaml-parse');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const FAAS_PREDICATE_TYPE = 'https://gatetest.io/schemas/serverless-faas-audit/v1';
const MAX_MANIFEST_BYTES = 1024 * 1024, MAX_WALK_DEPTH = 16;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SECRET_KEY_RE = /(?:^|_)(?:API_?KEY|SECRET(?:_?KEY)?|PASSWORD|PASSWD|TOKEN|PRIVATE_?KEY|AUTH_?TOKEN|ACCESS_?KEY|SIGNING_?KEY|CLIENT_?SECRET)(?:$|_)/i;
const CONN_KEY_RE = /(?:^|_)(?:DATABASE_URL|DB_URL|CONNECTION_STRING|REDIS_URL|MONGO(?:DB)?_URI)(?:$|_)/i;
const CRED_URL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@${}]+:[^/\s@${}]+@[^\s]+$/i;
const SECRET_REF_RE = /^(?:\$\{[^}]+\}|\{\{resolve:(?:secretsmanager|ssm|ssm-secure):[^}]+\}\}|@[a-z0-9][a-z0-9_.-]*|!(?:Ref|Sub|GetAtt|ImportValue)\b)/i;
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'ANY', '*']);
const ADMIN_PATH_RE = /(?:^|\/)(?:admin|internal|manage|billing|users|secrets|config)(?:\/|$)/i;
const EOL_RUNTIMES = new Set(['nodejs12.x', 'nodejs14.x', 'nodejs16.x', 'python3.6', 'python3.7', 'python3.8', 'dotnetcore2.1', 'dotnetcore3.1', 'ruby2.5', 'ruby2.7', 'go1.x']);

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'security:faas-wildcard-iam-role': defRule('security:faas-wildcard-iam-role', 'FaasWildcardIamRole', 'BLOCKING', 'Serverless IAM role grants wildcard Action or Resource with Effect: Allow', 'Scope IAM Action and Resource fields to explicit least-privilege ARNs.'),
  'security:faas-plaintext-env-secret': defRule('security:faas-plaintext-env-secret', 'FaasPlaintextEnvSecret', 'BLOCKING', 'Hardcoded plaintext secret literal in FaaS environment configuration', 'Replace plaintext secrets with secret manager or environment references (${ssm:...}, ${env:...}, @secret).'),
  'auth-bypass:faas-unauthenticated-function-url': defRule('auth-bypass:faas-unauthenticated-function-url', 'FaasUnauthenticatedFunctionUrl', 'BLOCKING', 'Unauthenticated function URL, unprotected write/admin route, or credentialed wildcard CORS', 'Enforce AWS_IAM or explicit authorizers and restrict CORS origins when credentials are enabled.'),
  'security:faas-eol-runtime': defRule('security:faas-eol-runtime', 'FaasEolRuntime', 'ADVISORY', 'Serverless function targets an end-of-life runtime', 'Upgrade function runtime to an actively maintained LTS release (e.g. nodejs22.x or python3.12).'),
});
const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const addFinding = (out, rule, file, line, message) => out.push({ rule, severity: RULES[rule].severity, file, line: Math.max(1, line || 1), message, remediation: RULES[rule].remediation });
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? ((buf) => (buf.toString('base64') === b64 ? buf : null))(Buffer.from(b64, 'base64')) : null);

function readTextSafe(filePath, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_MANIFEST_BYTES;
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
    if (opts.rootReal) { const real = fs.realpathSync(filePath); if (real !== opts.rootReal && !real.startsWith(`${opts.rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' }; }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

const mapGet = (node, key) => (node && node.type === 'map' && Object.prototype.hasOwnProperty.call(node.map, key) ? node.map[key] : null);
const mapPath = (node, keys) => keys.reduce((cur, k) => mapGet(cur, k), node);
const scalarStr = (node) => (node && node.type === 'scalar' && node.value !== null && node.value !== undefined ? String(node.value) : null);
const scalarList = (node) => (!node ? [] : node.type === 'seq' ? node.items.map(scalarStr).filter((v) => v !== null) : scalarStr(node) !== null ? [scalarStr(node)] : []);
const findLine = (content, needle) => { const idx = String(content || '').split(/\r?\n/).findIndex((l) => l.includes(needle)); return idx >= 0 ? idx + 1 : 1; };

function checkEnvEntry(key, val, file, line, findings) {
  const raw = typeof val === 'string' ? val : scalarStr(val);
  const trimmed = raw ? raw.trim() : '';
  if (!trimmed || SECRET_REF_RE.test(trimmed)) return;
  if (CRED_URL_RE.test(trimmed)) addFinding(findings, 'security:faas-plaintext-env-secret', file, line, `Plaintext credential URL (<redacted>) configured for "${key}"`);
  else if (SECRET_KEY_RE.test(key) && !CONN_KEY_RE.test(key)) addFinding(findings, 'security:faas-plaintext-env-secret', file, line, `Plaintext secret literal (<redacted>) configured for environment key "${key}"`);
}
const checkEnvMap = (node, file, findings) => { if (node && node.type === 'map') for (const [k, v] of Object.entries(node.map)) checkEnvEntry(k, v, file, (v && (v.keyLine || v.line)) || node.line, findings); };
const checkRuntime = (node, file, scope, findings) => {
  const rt = scalarStr(node);
  if (rt && EOL_RUNTIMES.has(rt.trim().toLowerCase())) addFinding(findings, 'security:faas-eol-runtime', file, (node && (node.keyLine || node.line)) || 1, `End-of-life runtime "${rt.trim()}" configured for ${scope}`);
};

function checkIamStatement(stmt, file, findings) {
  if (!stmt || stmt.type !== 'map') return;
  const eff = scalarStr(mapGet(stmt, 'Effect')) || scalarStr(mapGet(stmt, 'effect'));
  if (eff && eff.toLowerCase() !== 'allow') return;
  const wildAct = scalarList(mapGet(stmt, 'Action') || mapGet(stmt, 'action')).some((a) => a === '*' || a === '*:*');
  const wildRes = scalarList(mapGet(stmt, 'Resource') || mapGet(stmt, 'resource')).some((r) => r === '*');
  if (wildAct || wildRes) addFinding(findings, 'security:faas-wildcard-iam-role', file, stmt.line, `IAM Allow statement grants wildcard ${wildAct && wildRes ? 'Action "*" and Resource "*"' : wildAct ? 'Action "*"' : 'Resource "*"'}`);
}
function checkPolicies(node, file, findings) {
  if (!node) return;
  if (node.type === 'seq') { for (const item of node.items) checkPolicies(item, file, findings); return; }
  if (node.type !== 'map') return;
  const stmts = mapGet(node, 'Statement') || mapPath(node, ['PolicyDocument', 'Statement']);
  if (stmts) { for (const s of stmts.type === 'seq' ? stmts.items : [stmts]) checkIamStatement(s, file, findings); return; }
  if (mapGet(node, 'Action') || mapGet(node, 'Resource') || mapGet(node, 'action') || mapGet(node, 'resource')) checkIamStatement(node, file, findings);
}
function checkFnUrl(cfg, file, scope, findings) {
  if (!cfg || cfg.type !== 'map') return;
  const authNode = mapGet(cfg, 'AuthType'), auth = scalarStr(authNode);
  if (auth && auth.trim().toUpperCase() === 'NONE') {
    const origins = scalarList(mapPath(cfg, ['Cors', 'AllowOrigins']) || mapPath(cfg, ['Cors', 'AllowOrigin']));
    addFinding(findings, 'auth-bypass:faas-unauthenticated-function-url', file, (authNode && (authNode.keyLine || authNode.line)) || cfg.line, `${scope} FunctionUrlConfig sets AuthType: NONE${origins.includes('*') ? ' with wildcard CORS (*)' : ''}`);
  }
}

function auditSamResources(resources, file, findings) {
  for (const [resName, resNode] of Object.entries(resources.map)) {
    const props = mapGet(resNode, 'Properties');
    if (!props || props.type !== 'map') continue;
    checkRuntime(mapGet(props, 'Runtime'), file, `resource "${resName}"`, findings);
    checkEnvMap(mapPath(props, ['Environment', 'Variables']), file, findings);
    checkPolicies(mapGet(props, 'Policies'), file, findings);
    checkFnUrl(mapGet(props, 'FunctionUrlConfig'), file, `Resource "${resName}"`, findings);
  }
}

function auditServerlessYaml(doc, file, findings) {
  const provider = mapGet(doc, 'provider');
  if (provider && provider.type === 'map') {
    checkRuntime(mapGet(provider, 'runtime'), file, 'provider', findings);
    checkEnvMap(mapGet(provider, 'environment'), file, findings);
    checkPolicies(mapGet(provider, 'iamRoleStatements'), file, findings);
    checkPolicies(mapPath(provider, ['iam', 'role', 'statements']), file, findings);
  }
  const fns = mapGet(doc, 'functions');
  for (const [fnName, fnNode] of fns && fns.type === 'map' ? Object.entries(fns.map) : []) {
    if (!fnNode || fnNode.type !== 'map') continue;
    checkRuntime(mapGet(fnNode, 'runtime'), file, `function "${fnName}"`, findings);
    checkEnvMap(mapGet(fnNode, 'environment'), file, findings);
    checkPolicies(mapGet(fnNode, 'iamRoleStatements'), file, findings);
    const urlNode = mapGet(fnNode, 'url'), urlAuth = urlNode && urlNode.type === 'map' ? scalarStr(mapGet(urlNode, 'authorizer')) : null;
    if (urlNode && ((urlNode.type === 'scalar' && urlNode.value === true) || (urlNode.type === 'map' && (!urlAuth || urlAuth.toLowerCase() === 'none')))) addFinding(findings, 'auth-bypass:faas-unauthenticated-function-url', file, urlNode.keyLine || urlNode.line, `Function "${fnName}" exposes an unauthenticated Lambda Function URL`);
    const events = mapGet(fnNode, 'events');
    for (const ev of events && events.type === 'seq' ? events.items : []) {
      const httpNode = mapGet(ev, 'httpApi') || mapGet(ev, 'http');
      if (!httpNode) continue;
      let method = '', routePath = '', hasAuth = false;
      if (httpNode.type === 'scalar' && typeof httpNode.value === 'string') {
        const m = httpNode.value.trim().match(/^(\*|ANY|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)$/i);
        if (m) { method = m[1].toUpperCase(); routePath = m[2]; }
      } else if (httpNode.type === 'map') {
        method = (scalarStr(mapGet(httpNode, 'method')) || '').toUpperCase();
        routePath = scalarStr(mapGet(httpNode, 'path')) || '';
        const authNode = mapGet(httpNode, 'authorizer'), authStr = scalarStr(authNode);
        hasAuth = Boolean(authNode && (authNode.type === 'map' || (authStr && authStr.toLowerCase() !== 'none' && authStr.toLowerCase() !== 'false')));
      }
      if (!hasAuth && (WRITE_METHODS.has(method) || ADMIN_PATH_RE.test(routePath))) addFinding(findings, 'auth-bypass:faas-unauthenticated-function-url', file, httpNode.keyLine || httpNode.line, `Function "${fnName}" exposes ${method || 'HTTP'} route "${routePath || '/'}" without an authorizer`);
    }
  }
  const resources = mapPath(doc, ['resources', 'Resources']);
  if (resources && resources.type === 'map') auditSamResources(resources, file, findings);
}

function auditSamYaml(doc, file, findings) {
  const gFn = mapPath(doc, ['Globals', 'Function']), resources = mapGet(doc, 'Resources');
  if (gFn && gFn.type === 'map') { checkRuntime(mapGet(gFn, 'Runtime'), file, 'Globals.Function', findings); checkEnvMap(mapPath(gFn, ['Environment', 'Variables']), file, findings); checkFnUrl(mapGet(gFn, 'FunctionUrlConfig'), file, 'Globals.Function', findings); }
  if (resources && resources.type === 'map') auditSamResources(resources, file, findings);
}
const unquoteToml = (raw) => { const s = String(raw || '').trim(); return s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'" ? s.slice(1, -1) : s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"' ? s.slice(1, -1).replace(/\\(["\\nrt])/g, (_, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c)) : s; };
function auditWranglerToml(content, file, findings) {
  let section = '';
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = stripYamlComment(lines[i]).trim();
    if (!line) continue;
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) { section = sec[1].trim(); continue; }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const key = kv[1], val = unquoteToml(kv[2]);
    if (section === 'vars' || /(?:^|\.)vars$/.test(section)) checkEnvEntry(key, val, file, i + 1, findings);
    if (key === 'runtime' && EOL_RUNTIMES.has(val.toLowerCase())) addFinding(findings, 'security:faas-eol-runtime', file, i + 1, `End-of-life runtime "${val}" configured in wrangler.toml`);
  }
}
function auditVercelJson(content, file, findings) {
  let data;
  try { data = JSON.parse(content); } catch { return { parseError: 'Invalid vercel.json syntax' }; /* error-ok: reported in notChecked */ }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { parseError: 'vercel.json root must be an object' };
  for (const envObj of [data.env, data.build && data.build.env]) if (envObj && typeof envObj === 'object' && !Array.isArray(envObj)) for (const [k, v] of Object.entries(envObj)) if (typeof v === 'string') checkEnvEntry(k, v, file, findLine(content, `"${k}"`), findings);
  for (const [glob, cfg] of data.functions && typeof data.functions === 'object' ? Object.entries(data.functions) : []) if (cfg && typeof cfg.runtime === 'string' && EOL_RUNTIMES.has(cfg.runtime.trim().toLowerCase())) addFinding(findings, 'security:faas-eol-runtime', file, findLine(content, `"${cfg.runtime}"`), `End-of-life runtime "${cfg.runtime}" configured for "${glob}"`);
  for (const rule of Array.isArray(data.headers) ? data.headers : []) {
    if (!rule || !Array.isArray(rule.headers)) continue;
    let wildOrigin = false, credsTrue = false;
    for (const h of rule.headers) {
      if (!h || typeof h.key !== 'string') continue;
      const k = h.key.trim().toLowerCase(), v = String(h.value === undefined ? '' : h.value).trim().toLowerCase();
      const originHdr = ['access', 'control', 'allow', 'origin'].join('-');
      const credsHdr = ['access', 'control', 'allow', 'credentials'].join('-');
      if (k === originHdr && v === '*') wildOrigin = true;
      if (k === credsHdr && v === 'true') credsTrue = true;
    }
    if (wildOrigin && credsTrue) addFinding(findings, 'auth-bypass:faas-unauthenticated-function-url', file, findLine(content, 'Allow-Origin'), `vercel.json route "${rule.source || '*'}" combines wildcard CORS origin with credentials enabled`);
  }
  return { parseError: null };
}

const classifyName = (base) => {
  const l = base.toLowerCase();
  return (l === 'serverless.yml' || l === 'serverless.yaml') ? 'serverless' : (l === 'template.yaml' || l === 'template.yml') ? 'sam' : l === 'wrangler.toml' ? 'wrangler' : l === 'vercel.json' ? 'vercel' : null;
};

function discoverTargets(targetPath) {
  const abs = path.resolve(targetPath);
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) { return { ok: false, rootReal: null, entries: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'MISSING_TARGET', reason: 'Target path does not exist or is unreadable' }] }; }
  if (lst.isSymbolicLink() || lst.isFile()) { const kind = classifyName(path.basename(abs)); return { ok: true, rootReal: null, entries: kind ? [{ absPath: abs, relPath: path.basename(abs), kind }] : [], notChecked: [] }; }
  if (!lst.isDirectory()) return { ok: false, rootReal: null, entries: [], notChecked: [{ path: targetPath, code: 'UNSUPPORTED_TARGET', reason: 'Target is neither a file nor a directory' }] };
  const rootReal = fs.realpathSync(abs), entries = [];
  const walk = (dir, ancestors, depth) => {
    if (depth > MAX_WALK_DEPTH) return;
    let dirents;
    try { dirents = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; /* error-ok: unreadable subdir skipped */ }
    for (const d of dirents) {
      if (d.isDirectory()) { if (!isExcludedDirAt(ancestors, d.name)) walk(path.join(dir, d.name), [...ancestors, d.name], depth + 1); }
      else { const kind = classifyName(d.name); if (kind) entries.push({ absPath: path.join(dir, d.name), relPath: [...ancestors, d.name].join('/'), kind }); }
    }
  };
  walk(rootReal, [], 0);
  return { ok: true, rootReal, entries, notChecked: [] };
}

function auditServerless(targetOrOpts, maybeOpts = {}) {
  const opts = typeof targetOrOpts === 'string' ? { ...maybeOpts, target: targetOrOpts } : (targetOrOpts || {});
  const target = opts.target || opts.dir || '.', disc = discoverTargets(target);
  const files = [], findings = [], notChecked = [...disc.notChecked], counts = { serverless: 0, sam: 0, wrangler: 0, vercel: 0 };
  for (const item of disc.entries) {
    const read = readTextSafe(item.absPath, { rootReal: disc.rootReal });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    if (item.kind === 'sam' && !/AWS::Serverless\b/.test(read.content)) continue;
    if (item.kind === 'serverless' || item.kind === 'sam') for (const doc of parseYamlDocuments(read.content)) (item.kind === 'serverless' ? auditServerlessYaml : auditSamYaml)(doc, item.relPath, findings);
    else if (item.kind === 'wrangler') auditWranglerToml(read.content, item.relPath, findings);
    else if (item.kind === 'vercel') { const res = auditVercelJson(read.content, item.relPath, findings); if (res.parseError) { notChecked.push({ path: item.relPath, code: 'PARSE_ERROR', reason: res.parseError }); continue; } }
    counts[item.kind] += 1;
    files.push({ path: item.relPath, kind: item.kind, sha256: read.sha256, bytes: read.bytes });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.severity === 'BLOCKING').length, advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${files.length} serverless/FaaS manifest(s) with 0 blocking and 0 advisory findings`;
  if (files.length === 0 || (notChecked.length > 0 && blocking === 0)) { status = 'NOT CHECKED'; reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable, invalid, or symlink-rejected` : 'No Serverless, AWS SAM, Wrangler, or Vercel deployment configs discovered'; }
  else if (blocking > 0) { status = 'BLOCKED'; reason = `Detected ${blocking} blocking serverless/FaaS security finding(s)`; }
  else if (advisory > 0) { status = 'ADVISORY'; reason = `Detected ${advisory} advisory serverless/FaaS finding(s)`; }
  return {
    schemaVersion: '1.0.0', predicateType: FAAS_PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: path.basename(path.resolve(target)) || 'serverless-target', status, reason, files, findings, notChecked,
    summary: { filesAudited: files.length, serverlessFiles: counts.serverless, samFiles: counts.sam, wranglerFiles: counts.wrangler, vercelFiles: counts.vercel, blocking, advisory },
  };
}

function formatMarkdown(report) {
  const s = report.summary || {}, lines = ['# GateTest Serverless & FaaS Security Audit Report', '', `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`, `- **Manifests Audited:** ${s.filesAudited || 0} (Serverless: ${s.serverlessFiles || 0}, SAM: ${s.samFiles || 0}, Wrangler: ${s.wranglerFiles || 0}, Vercel: ${s.vercelFiles || 0})`, `- **Findings:** ${s.blocking || 0} blocking, ${s.advisory || 0} advisory`, ''];
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}
const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Serverless & FaaS Security Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKING' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function signDsse(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'serverless-target', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: FAAS_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}
function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail(!payloadBuf ? 'Malformed base64 DSSE payload' : 'Missing DSSE signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); } catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => { const b = e && decodeStrictBase64(e.sig); if (!b || b.length !== 64) return false; try { return crypto.verify(null, pae, pubKey, b); } catch { return false; /* error-ok: signature rejected */ } });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== FAAS_PREDICATE_TYPE) return fail('Statement type or predicateType mismatch');
  const report = statement.predicate;
  return !report || typeof report.status !== 'string' ? fail('Statement missing audit status') : { ok: true, status: 'verified', auditStatus: report.status, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report };
}

module.exports = { FAAS_PREDICATE_TYPE, RULES, readTextSafe, auditServerless, formatMarkdown, formatSarif, signDsse, verifyDsse };
