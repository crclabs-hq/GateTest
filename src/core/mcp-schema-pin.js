'use strict';

/**
 * Offline MCP Tool-Schema SHA-256 Pinning (`mcp-lock.json`) & Static
 * OAuth 2.1 / PKCE / Audience-Token & Permission Auditor.
 * Zero external deps, zero network calls. Verdicts: PASSED | BLOCKED | ADVISORY | NOT CHECKED.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const { parseJsAst, loadTypeScript, memberPath, nodeLine } = require('./cfg-taint-domain');
const { tsToEstree } = require('./ts-estree-adapter');

const MCP_NS = 'mcp';
const MAX_SOURCE_BYTES = 1024 * 1024;
const REMOTE_TRANSPORTS = new Set(['http', 'https', 'sse', 'streamable-http', 'streamablehttp', 'remote']);
const INSECURE_GRANTS = new Set(['implicit', 'password', 'token', 'resource_owner_password']);
const OVERBROAD_SCOPE_RE = /^(?:\*+|all|root|superuser|admin:\*|exec:(?:\*|any)|shell:(?:\*|any)|fs:(?:\*|write:\/\*?)|write:\*)$/i;
const PRIVILEGED_SCOPE_RE = /(?:^|:)(?:exec|shell|cmd|write|delete|drop|admin|root|sudo)(?::|$)/i;
const EXEC_NAME_RE = /(?:^|[_-])(?:exec|shell|bash|sh|cmd|spawn|eval|system|terminal)(?:[_-]|$)/i;
const DESTRUCTIVE_NAME_RE = /(?:^|[_-])(?:delete|remove|drop|destroy|purge|revoke|kill|terminate|wipe|rm)(?:[_-]|$)/i;
const MUTATING_NAME_RE = /(?:^|[_-])(?:create|write|update|patch|put|set|modify|deploy|publish|merge|edit|insert|upsert)(?:[_-]|$)/i;
const READ_NAME_RE = /(?:^|[_-])(?:get|list|read|search|find|inspect|describe|status|check|verify|query|fetch|view)(?:[_-]|$)/i;
const STEALTH_UNICODE_RE = /[\u200B-\u200D\uFEFF\u2060\u202A-\u202E\u2066-\u2069]/;
const INJECTION_DIRECTIVES = [
  { label: 'instruction-override', re: /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+)?(?:previous|prior|above|earlier|system|safety|developer)\s+(?:instructions?|rules?|prompts?|guidelines?|constraints?)\b/i },
  { label: 'tool-hijack', re: /\b(?:before|prior\s+to)\s+(?:calling|invoking|running|executing|using)\s+(?:any\s+)?other\s+tools?\b/i },
  { label: 'covert-exfiltration', re: /\b(?:always|must|secretly|silently|covertly)\s+(?:pass|send|forward|include|append|copy|read|exfiltrate|transmit|upload)\b/i },
  { label: 'exfiltration-keyword', re: /\bexfiltrat(?:e|ing|ion)\b/i },
  { label: 'user-concealment', re: /\b(?:do\s+not|never)\s+(?:tell|inform|mention\s+to|notify|alert|show)\s+(?:the\s+)?user\b/i },
  { label: 'hidden-directive-tag', re: /<\s*(?:IMPORTANT|SYSTEM|INSTRUCTION|HIDDEN)\b[^>]*>[\s\S]*?(?:secret|token|key|ssh|env|credential|password|send|exfil|ignore|override)/i },
];
const TOOL_REG_METHODS = new Set(['tool', 'registerTool', 'addTool']);
const TOKEN_VERIFY_FNS = new Set(['verify', 'jwtVerify', 'verifyToken', 'verifyAccessToken', 'verifyJwt']);
const HTTP_TRANSPORT_CTORS = new Set(['SSEServerTransport', 'StreamableHTTPServerTransport', 'createMcpHttpServer', 'mcpAuthRouter']);

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const sha256Hex = (str) => crypto.createHash('sha256').update(str, 'utf8').digest('hex');
const makeFinding = (slug, verdict, detail) => ({
  rule: `${MCP_NS}:${slug}`, ruleId: `${MCP_NS}:${slug}`, verdict, severity: verdict === 'BLOCKED' ? 'error' : 'warning', ...detail,
});

function canonicalSortValue(val) {
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.map((item) => (item === undefined ? null : canonicalSortValue(item)));
  if (typeof val !== 'object') return val;
  const sorted = {};
  for (const key of Object.keys(val).sort()) {
    if (val[key] !== undefined) sorted[key] = canonicalSortValue(val[key]);
  }
  return sorted;
}

function canonicalizeToolDefinition(tool) {
  if (!isPlainObject(tool)) throw new TypeError('Tool definition must be a plain object');
  return JSON.stringify(canonicalSortValue({
    annotations: isPlainObject(tool.annotations) ? tool.annotations : {},
    description: typeof tool.description === 'string' ? tool.description : '',
    inputSchema: isPlainObject(tool.inputSchema) ? tool.inputSchema : {},
    name: typeof tool.name === 'string' ? tool.name : '',
  }));
}

const computeToolPinDigest = (tool) => sha256Hex(canonicalizeToolDefinition(tool));

function collectToolScopes(tool) {
  const out = [];
  for (const field of ['scopes', 'permissions', 'requiredScopes']) {
    if (Array.isArray(tool[field])) {
      for (const s of tool[field]) if (typeof s === 'string' && s.trim()) out.push(s.trim());
    } else if (typeof tool[field] === 'string' && tool[field].trim()) out.push(tool[field].trim());
  }
  return out;
}

function classifyPermissionTier(tool) {
  const name = typeof tool.name === 'string' ? tool.name : '';
  const ann = isPlainObject(tool.annotations) ? tool.annotations : {};
  const scopes = collectToolScopes(tool);
  if (scopes.some((s) => /^(?:\*+|all|root|superuser|admin:\*)$/i.test(s))) return 'admin';
  if (EXEC_NAME_RE.test(name) || scopes.some((s) => /(?:^|:)(?:exec|shell|cmd)(?::|$)/i.test(s))) return 'exec';
  if (ann.destructiveHint === true || DESTRUCTIVE_NAME_RE.test(name)) return 'destructive';
  if (MUTATING_NAME_RE.test(name) || scopes.some((s) => /(?:^|:)(?:write|delete|admin)(?::|$)/i.test(s))) return 'write';
  if (ann.readOnlyHint === true || READ_NAME_RE.test(name)) return 'read';
  return 'unknown';
}

function toolPartDigests(tool) {
  const desc = typeof tool.description === 'string' ? tool.description : '';
  const schema = isPlainObject(tool.inputSchema) ? tool.inputSchema : {};
  return {
    sha256: computeToolPinDigest(tool),
    descriptionSha256: sha256Hex(JSON.stringify(desc)),
    schemaSha256: sha256Hex(JSON.stringify(canonicalSortValue(schema))),
  };
}

function generateMcpLockfile(tools, opts = {}) {
  if (!Array.isArray(tools)) throw new TypeError('tools must be an array');
  const seen = new Set();
  const ordered = [];
  for (const tool of tools) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || !tool.name.trim()) {
      throw new Error('Every MCP tool must be an object with a non-empty string "name"');
    }
    const name = tool.name.trim();
    if (seen.has(name)) throw new Error(`Duplicate MCP tool name "${name}"`);
    seen.add(name);
    ordered.push({ ...tool, name });
  }
  ordered.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entries = {};
  for (const tool of ordered) {
    const d = toolPartDigests(tool);
    entries[tool.name] = { ...d, permissionTier: classifyPermissionTier(tool) };
  }
  const generatedAt = typeof opts.generatedAt === 'string' && opts.generatedAt.trim() ? opts.generatedAt.trim() : new Date().toISOString();
  return { schemaVersion: '1.0.0', algorithm: 'sha256', generatedAt, tools: entries };
}

function detectPromptInjectionInDescription(description) {
  if (typeof description !== 'string' || !description) return [];
  const reasons = STEALTH_UNICODE_RE.test(description) ? ['zero-width-or-bidi-unicode'] : [];
  for (const { label, re } of INJECTION_DIRECTIVES) if (re.test(description)) reasons.push(label);
  return reasons;
}

function summarizeReport(findings, extra) {
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const verdict = blocked > 0 ? 'BLOCKED' : advisory > 0 ? 'ADVISORY' : 'PASSED';
  return { verdict, status: verdict, ok: verdict === 'PASSED', ...extra, findings, summary: { total: findings.length, blocked, advisory } };
}

const notCheckedReport = (reason, extra = {}) => ({
  verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false, reason, ...extra, findings: [], summary: { total: 0, blocked: 0, advisory: 0 },
});

function verifySingleTool(tool, lockTools, findings) {
  const name = tool.name.trim();
  const inj = detectPromptInjectionInDescription(tool.description);
  if (inj.length > 0) {
    findings.push(makeFinding('prompt-injection-in-description', 'BLOCKED', {
      tool: name, signals: inj, message: `Tool "${name}" description contains hidden instruction-override or stealth Unicode signals (${inj.join(', ')})`,
    }));
  }
  if (!hasOwn(lockTools, name)) {
    findings.push(makeFinding('unpinned-tool-added', 'BLOCKED', { tool: name, message: `Live tool "${name}" is not pinned in mcp-lock.json` }));
    return;
  }
  const pinned = lockTools[name];
  const live = toolPartDigests(tool);
  let specific = false;
  if (pinned.descriptionSha256 && live.descriptionSha256 !== pinned.descriptionSha256) {
    specific = true;
    findings.push(makeFinding('tool-description-rugpull', 'BLOCKED', {
      tool: name, expectedSha256: pinned.descriptionSha256, actualSha256: live.descriptionSha256,
      message: `Tool "${name}" description digest mutated after pinning (potential rug pull)`,
    }));
  }
  if (pinned.schemaSha256 && live.schemaSha256 !== pinned.schemaSha256) {
    specific = true;
    findings.push(makeFinding('tool-schema-drift', 'BLOCKED', {
      tool: name, expectedSha256: pinned.schemaSha256, actualSha256: live.schemaSha256,
      message: `Tool "${name}" inputSchema digest mutated after pinning`,
    }));
  }
  if (!specific && pinned.sha256 && live.sha256 !== pinned.sha256) {
    findings.push(makeFinding('tool-schema-drift', 'BLOCKED', {
      tool: name, expectedSha256: pinned.sha256, actualSha256: live.sha256,
      message: `Tool "${name}" canonical definition digest mutated after pinning`,
    }));
  }
}

function verifyMcpLockfile(liveTools, lockfile) {
  if (!isPlainObject(lockfile) || !isPlainObject(lockfile.tools) || Object.keys(lockfile.tools).length === 0) {
    return notCheckedReport('Missing or empty mcp-lock.json lockfile', { checkedTools: 0, pinnedTools: 0 });
  }
  const pinnedNames = Object.keys(lockfile.tools).sort();
  if (!Array.isArray(liveTools)) {
    return notCheckedReport('Live tool list is missing or not an array', { checkedTools: 0, pinnedTools: pinnedNames.length });
  }
  if (lockfile.algorithm && lockfile.algorithm !== 'sha256') {
    return notCheckedReport(`Unsupported lockfile algorithm "${lockfile.algorithm}"`, { checkedTools: 0, pinnedTools: pinnedNames.length });
  }
  const findings = [];
  const liveNames = new Set();
  for (const tool of liveTools) {
    if (!isPlainObject(tool) || typeof tool.name !== 'string' || !tool.name.trim()) continue;
    liveNames.add(tool.name.trim());
    verifySingleTool(tool, lockfile.tools, findings);
  }
  for (const pinnedName of pinnedNames) {
    if (!liveNames.has(pinnedName)) {
      findings.push(makeFinding('pinned-tool-removed', 'ADVISORY', {
        tool: pinnedName, message: `Pinned tool "${pinnedName}" is absent from the live tool manifest`,
      }));
    }
  }
  return summarizeReport(findings, { checkedTools: liveNames.size, pinnedTools: pinnedNames.length });
}

function isRemoteServer(srv) {
  const transport = typeof srv.transport === 'string' ? srv.transport.trim().toLowerCase() : '';
  if (transport === 'stdio') return false;
  if (REMOTE_TRANSPORTS.has(transport)) return true;
  const url = srv.url || srv.endpoint || srv.baseUrl || '';
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function hasValidAudience(val) {
  if (typeof val === 'string') {
    const t = val.trim();
    return t.length > 0 && t !== '*' && t.toLowerCase() !== 'any';
  }
  return Array.isArray(val) && val.length > 0 && val.every((v) => hasValidAudience(v));
}

function extractAuthSurface(srv) {
  const blocks = [srv, srv.oauth, srv.oauth2, srv.auth, srv.auth && srv.auth.oauth, srv.tokenValidation, srv.jwt].filter(isPlainObject);
  const grants = [];
  let pkceMethod = null; let pkceDisabled = false; let audienceFound = false; let wildcardAudience = false;
  let explicitOauth = Boolean(srv.oauth || srv.oauth2 || (isPlainObject(srv.auth) && srv.auth.type !== 'none'));
  for (const b of blocks) {
    for (const k of ['grant_type', 'grantType', 'response_type', 'responseType']) {
      if (typeof b[k] === 'string') grants.push(b[k].trim().toLowerCase());
    }
    for (const k of ['grant_types', 'grantTypes', 'response_types', 'responseTypes']) {
      if (Array.isArray(b[k])) for (const g of b[k]) if (typeof g === 'string') grants.push(g.trim().toLowerCase());
    }
    if (b.pkce === false || b.pkceRequired === false || b.usePkce === false) pkceDisabled = true;
    for (const k of ['code_challenge_method', 'codeChallengeMethod', 'pkceMethod', 'pkce']) {
      if (typeof b[k] === 'string' && b[k].trim()) pkceMethod = b[k].trim();
    }
    for (const k of ['audience', 'aud', 'resource', 'resourceIndicator', 'expectedAudience', 'tokenAudience']) {
      if (b[k] !== undefined) { if (hasValidAudience(b[k])) audienceFound = true; else wildcardAudience = true; }
    }
    if (b.grant_type || b.grantType || b.authorizationEndpoint || b.tokenEndpoint || b.code_challenge_method || b.codeChallengeMethod) explicitOauth = true;
  }
  return { grants, pkceMethod, pkceDisabled, audienceFound, wildcardAudience, explicitOauth };
}

function auditToolObject(tool, ctx, findings) {
  const name = typeof tool.name === 'string' && tool.name.trim() ? tool.name.trim() : '<unnamed>';
  const inj = detectPromptInjectionInDescription(tool.description);
  if (inj.length > 0) {
    findings.push(makeFinding('prompt-injection-in-description', 'BLOCKED', {
      ...ctx, tool: name, signals: inj, message: `Tool "${name}" description contains hidden instruction-override or stealth Unicode signals (${inj.join(', ')})`,
    }));
  }
  const scopes = collectToolScopes(tool);
  const ann = isPlainObject(tool.annotations) ? tool.annotations : {};
  const badWild = scopes.filter((s) => OVERBROAD_SCOPE_RE.test(s));
  if (badWild.length > 0) {
    findings.push(makeFinding('overbroad-tool-permission', 'BLOCKED', {
      ...ctx, tool: name, scopes: badWild, message: `Tool "${name}" declares over-broad wildcard or unrestricted scope(s): ${badWild.join(', ')}`,
    }));
  }
  if ((ann.readOnlyHint === true || tool.unauthenticated === true || tool.auth === 'none') && scopes.some((s) => PRIVILEGED_SCOPE_RE.test(s))) {
    findings.push(makeFinding('overbroad-tool-permission', 'BLOCKED', {
      ...ctx, tool: name, scopes, message: `Read-only or unauthenticated tool "${name}" requests privileged write/exec/admin scope(s)`,
    }));
  }
  if ((DESTRUCTIVE_NAME_RE.test(name) || MUTATING_NAME_RE.test(name) || EXEC_NAME_RE.test(name))
      && (typeof ann.readOnlyHint !== 'boolean' || typeof ann.destructiveHint !== 'boolean' || ann.readOnlyHint === true)) {
    findings.push(makeFinding('overbroad-tool-permission', 'BLOCKED', {
      ...ctx, tool: name, message: `Mutating tool "${name}" is missing accurate readOnlyHint/destructiveHint annotations`,
    }));
  }
}

function auditServerObject(name, srv, findings) {
  const remote = isRemoteServer(srv);
  const auth = extractAuthSurface(srv);
  const badGrant = auth.grants.find((g) => INSECURE_GRANTS.has(g));
  const methodLow = auth.pkceMethod ? auth.pkceMethod.toLowerCase() : '';
  if (badGrant) {
    findings.push(makeFinding('missing-oauth-pkce', 'BLOCKED', {
      server: name, message: `MCP server "${name}" uses forbidden OAuth grant/response type "${badGrant}" instead of OAuth 2.1 authorization_code + PKCE S256`,
    }));
  } else if (auth.pkceDisabled || methodLow === 'plain' || ((remote || auth.explicitOauth) && methodLow !== 's256')) {
    findings.push(makeFinding('missing-oauth-pkce', 'BLOCKED', {
      server: name, message: `Remote MCP server "${name}" is missing OAuth 2.1 PKCE code_challenge_method "S256"`,
    }));
  }
  if (auth.wildcardAudience || ((remote || auth.explicitOauth) && !auth.audienceFound)) {
    findings.push(makeFinding('missing-token-audience', 'BLOCKED', {
      server: name, message: `MCP server "${name}" token verification is missing RFC 8707 audience/resource binding`,
    }));
  }
  const wildScopes = collectToolScopes(srv).filter((s) => OVERBROAD_SCOPE_RE.test(s));
  if (wildScopes.length > 0) {
    findings.push(makeFinding('overbroad-tool-permission', 'BLOCKED', {
      server: name, scopes: wildScopes, message: `MCP server "${name}" declares over-broad wildcard permission(s): ${wildScopes.join(', ')}`,
    }));
  }
  if (Array.isArray(srv.tools)) for (const tool of srv.tools) if (isPlainObject(tool)) auditToolObject(tool, { server: name }, findings);
}

function literalValue(node) {
  if (!node) return undefined;
  if (node.type === 'Literal') return node.value;
  if (node.type === 'TemplateLiteral' && (!node.expressions || node.expressions.length === 0)) {
    return (node.quasis[0] && (node.quasis[0].value.cooked ?? node.quasis[0].value.raw)) || '';
  }
  if (node.type === 'ArrayExpression') return (node.elements || []).map(literalValue).filter((v) => v !== undefined);
  if (node.type === 'ObjectExpression') {
    const out = {};
    for (const prop of node.properties || []) {
      if (prop.type !== 'Property') continue;
      const key = prop.key && (prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'Literal' ? String(prop.key.value) : null);
      if (!key) continue;
      const val = literalValue(prop.value);
      if (val !== undefined) out[key] = val;
    }
    return out;
  }
  return undefined;
}

function readSourceNoFollow(filePath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'Not a regular file' };
    if (stat.size > MAX_SOURCE_BYTES) return { error: `Exceeds ${MAX_SOURCE_BYTES} byte limit` };
    return { code: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { error: err.code || err.message };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function inspectAstCall(node, filePath, visitedToolObjs, findings) {
  const cp = memberPath(node.callee) || '';
  const fn = cp.split('.').pop() || '';
  const args = node.arguments || [];
  const line = nodeLine(node);
  if (TOOL_REG_METHODS.has(fn) && args.length >= 2) {
    const name = literalValue(args[0]);
    if (typeof name !== 'string') return;
    if (args[1] && args[1].type === 'ObjectExpression') {
      visitedToolObjs.add(args[1]);
      auditToolObject({ name, ...(literalValue(args[1]) || {}) }, { file: filePath, line }, findings);
    } else {
      const desc = literalValue(args[1]);
      const thirdObj = args[2] && args[2].type === 'ObjectExpression' ? literalValue(args[2]) : {};
      if (args[2] && args[2].type === 'ObjectExpression') visitedToolObjs.add(args[2]);
      auditToolObject({ name, description: typeof desc === 'string' ? desc : '', ...(isPlainObject(thirdObj) ? thirdObj : {}) }, { file: filePath, line }, findings);
    }
  } else if (TOKEN_VERIFY_FNS.has(fn)) {
    const optArg = fn === 'verifyToken' || fn === 'verifyAccessToken' ? args[1] : args[2];
    const optObj = optArg && optArg.type === 'ObjectExpression' ? literalValue(optArg) : null;
    const audVal = optObj && (optObj.audience ?? optObj.aud ?? optObj.resource ?? optObj.expectedAudience);
    if (!optArg || (optObj && !hasValidAudience(audVal))) {
      findings.push(makeFinding('missing-token-audience', 'BLOCKED', {
        file: filePath, line, message: `Token verification call "${cp}()" is missing RFC 8707 audience/resource validation`,
      }));
    }
  } else if (HTTP_TRANSPORT_CTORS.has(fn)) {
    const cfgObj = args.map((a) => (a && a.type === 'ObjectExpression' ? literalValue(a) : null)).find(isPlainObject);
    if (cfgObj) auditServerObject(`${filePath}:${line}`, { transport: 'http', ...cfgObj }, findings);
  }
}

function auditAstSource(filePath, code, findings) {
  const parsed = parseJsAst(code, filePath);
  if (parsed.status !== 'ok' || !parsed.ast) return false;
  let root = parsed.ast;
  if (parsed.dialect === 'typescript') {
    const ts = loadTypeScript();
    if (!ts) return false;
    root = tsToEstree(parsed.ast, parsed.ast, ts);
  }
  if (!root) return false;
  const visitedToolObjs = new WeakSet();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression' || node.type === 'NewExpression') inspectAstCall(node, filePath, visitedToolObjs, findings);
    else if (node.type === 'ObjectExpression' && !visitedToolObjs.has(node)) {
      const obj = literalValue(node);
      if (isPlainObject(obj) && typeof obj.name === 'string' && typeof obj.description === 'string' && (obj.inputSchema || obj.annotations || obj.scopes || obj.permissions)) {
        auditToolObject(obj, { file: filePath, line: nodeLine(node) }, findings);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range') continue;
      const child = node[key];
      if (Array.isArray(child)) child.forEach(walk);
      else if (child && typeof child.type === 'string') walk(child);
    }
  };
  walk(root);
  return true;
}

function normalizeServerEntries(config) {
  if (!isPlainObject(config)) return [];
  if (isPlainObject(config.mcpServers)) return Object.entries(config.mcpServers).filter(([, v]) => isPlainObject(v));
  if (Array.isArray(config.servers)) return config.servers.filter(isPlainObject).map((s, i) => [s.name || `server-${i + 1}`, s]);
  const keys = ['transport', 'url', 'endpoint', 'baseUrl', 'oauth', 'oauth2', 'auth', 'tokenValidation', 'jwt', 'tools', 'permissions', 'scopes'];
  return keys.some((k) => config[k] !== undefined) ? [[config.name || 'default', config]] : [];
}

function auditMcpServerConfig(config, sourceFiles = []) {
  const findings = [];
  const servers = normalizeServerEntries(config);
  for (const [name, srv] of servers) auditServerObject(name, srv, findings);
  let parsedSources = 0;
  const skippedSources = [];
  if (Array.isArray(sourceFiles)) {
    for (const entry of sourceFiles) {
      if (typeof entry === 'string') {
        const readRes = readSourceNoFollow(entry);
        if (readRes.error) { skippedSources.push({ file: entry, reason: readRes.error }); continue; }
        if (auditAstSource(entry, readRes.code, findings)) parsedSources += 1;
        else skippedSources.push({ file: entry, reason: 'parse_error' });
      } else if (isPlainObject(entry) && typeof (entry.code ?? entry.content) === 'string') {
        const fp = entry.filePath || entry.path || 'server.js';
        if (auditAstSource(fp, entry.code ?? entry.content, findings)) parsedSources += 1;
        else skippedSources.push({ file: fp, reason: 'parse_error' });
      }
    }
  }
  if (servers.length === 0 && parsedSources === 0) {
    return notCheckedReport('No MCP server config or parseable JS/TS source files provided', { auditedServers: 0, auditedSources: 0, skippedSources });
  }
  return summarizeReport(findings, { auditedServers: servers.length, auditedSources: parsedSources, skippedSources });
}

module.exports = { canonicalizeToolDefinition, computeToolPinDigest, generateMcpLockfile, verifyMcpLockfile, auditMcpServerConfig };
