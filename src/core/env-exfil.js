'use strict';

/**
 * Environment data sent to another host (KI 238 item 1): one definition for the
 * engine `security` rule (`security:env-exfil`) and the paid-fix security-regression
 * screen (`website/app/lib/fix-security-regression.js`). It reads the ESTree from
 * `env-exfil-parse.js` and walks it with the shared `ast-walk.js`: no pattern scan.
 *
 *   - `envSends` / `newEnvSend`: every network call whose address or payload
 *     carries `process.env` / `Deno.env` data, across variable, destructuring,
 *     object-building and client aliases; the screen refuses a NEW destination.
 *   - `envExfilFindings`: the stricter engine rule. It reports only a call to a
 *     literal host whose BODY carries environment data (a credential in an
 *     Authorization header or an API-key query is how authenticated clients
 *     work, so those stay quiet). Non-secret env (NODE_ENV, PORT, HOST) never counts.
 */

const { walkAst, FN_TYPES } = require('./ast-walk');
const { parseEnvSource, BUDGET_REASONS } = require('./env-exfil-parse');
const { textEnvSends, TextBudgetError } = require('./env-exfil-text');
const { stripShellLiterals, literalKindAt } = require('./source-strip');

const NON_SECRET = new Set(['NODE_ENV', 'PORT', 'HOST', 'HOSTNAME']);
const NET_MODS = new Set(['undici', 'node-fetch', 'cross-fetch', 'axios', 'got', 'ky', 'superagent', 'http', 'https']);
const GLOBALS = new Set(['globalThis', 'window', 'self', 'global']);
const SEED_NET = new Set(['fetch', 'axios', 'got']);
const COMPARES = new Set(['==', '===', '!=', '!==', '<', '>', '<=', '>=', 'in', 'instanceof']);
const MUTATORS = new Set(['push', 'unshift', 'set', 'append', 'add', 'assign']);
const FACTORIES = new Set(['create', 'extend']);
const URL_PARTS = new Set(['search', 'pathname', 'href']);
const HOST_STOP = new Set(['/', '?', '#', ':', '$', ' ', '\t', '\n', '"', "'", '`']);

const nameOf = (n) => {
  if (!n) return null;
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  return null;
};
const propName = (m) => (m.computed ? nameOf(m.property) : (m.property && m.property.name) || null);
const secretName = (k) => !(NON_SECRET.has(k) || (typeof k === 'string' && k.startsWith('NEXT_PUBLIC_')));
const hostEnds = (s) => s.includes('/') || s.includes('?') || s.includes('#');
const unwrap = (e) => (e && (e.type === 'AwaitExpression' || e.type === 'ChainExpression') ? unwrap(e.argument || e.expression) : e);

function hostFromText(s) {
  const at = s.startsWith('https://') ? 8 : (s.startsWith('http://') ? 7 : -1);
  if (at < 0) return null;
  let end = at;
  while (end < s.length && !HOST_STOP.has(s[end])) end += 1;
  return end > at ? s.slice(at, end) : null;
}

function isEnvObject(n) {
  if (!n || n.type !== 'MemberExpression' || propName(n) !== 'env') return false;
  const o = n.object;
  if (o.type === 'Identifier') return o.name === 'process' || o.name === 'Deno';
  return o.type === 'MemberExpression' && o.object.type === 'Identifier' && GLOBALS.has(o.object.name) && propName(o) === 'process';
}

function patternNames(p, out = [], key = null) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push([p.name, key]);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out, key);
  else if (p.type === 'RestElement') patternNames(p.argument, out, null);
  else if (p.type === 'ArrayPattern') p.elements.forEach((e) => patternNames(e, out, null));
  else if (p.type === 'ObjectPattern') {
    p.properties.forEach((pr) => (pr.type === 'RestElement' ? patternNames(pr.argument, out, null) : patternNames(pr.value, out, pr.computed ? null : nameOf(pr.key))));
  }
  return out;
}

/** Sites `{ host, line }` where environment data reaches a network call of `program`. */
function analyzeOnce(program, skipHeaders, wide, seed) {
  const scopes = [seed || new Map()];
  const sites = [];
  const find = (name) => { for (let i = scopes.length - 1; i >= 0; i -= 1) { const r = scopes[i].get(name); if (r) return r; } return null; };
  const declare = (name, r) => scopes[scopes.length - 1].set(name, r);
  const rebind = (name, r) => {
    for (let i = scopes.length - 1; i >= 0; i -= 1) if (scopes[i].has(name)) { scopes[i].set(name, r); return; }
    scopes[0].set(name, r);
  };

  function taint(e) {
    if (!e) return false;
    switch (e.type) {
      case 'Identifier': { const r = find(e.name); return Boolean(r && r.t); }
      case 'MemberExpression':
        if (isEnvObject(e)) return true;
        if (isEnvObject(e.object)) return e.computed && !nameOf(e.property) ? true : secretName(propName(e));
        return taint(e.object) && secretName(propName(e));
      case 'TemplateLiteral': return e.expressions.some(taint);
      case 'BinaryExpression': return !COMPARES.has(e.operator) && (taint(e.left) || taint(e.right));
      case 'LogicalExpression': return taint(e.left) || taint(e.right);
      case 'UnaryExpression': return !['typeof', '!', 'void', 'delete'].includes(e.operator) && taint(e.argument);
      case 'ConditionalExpression': return taint(e.consequent) || taint(e.alternate);
      case 'SequenceExpression': return taint(e.expressions[e.expressions.length - 1]);
      case 'AwaitExpression': case 'SpreadElement': case 'YieldExpression': return taint(e.argument);
      case 'ChainExpression': return taint(e.expression);
      case 'AssignmentExpression': return taint(e.right);
      case 'ObjectExpression':
        return e.properties.some((p) => (p.type === 'SpreadElement' ? taint(p.argument) : !(skipHeaders && nameOf(p.key) === 'headers' && !p.computed) && taint(p.value)));
      case 'ArrayExpression': return e.elements.some(taint);
      case 'TaggedTemplateExpression': return taint(e.quasi);
      case 'CallExpression': case 'NewExpression': return callTaint(e);
      default: return false;
    }
  }

  function callTaint(e) {
    const c = e.callee;
    if (c.type === 'MemberExpression' && isEnvObject(c.object) && propName(c) === 'get') {
      return e.type === 'CallExpression' && secretName(nameOf(e.arguments[0]));
    }
    if (e.type === 'CallExpression' && isNet(c)) return false;
    if (wide && e.type === 'CallExpression' && c.type === 'Identifier') { const r = find(c.name); if (r && r.ret) return true; }
    return (c.type === 'MemberExpression' && taint(c.object)) || e.arguments.some(taint);
  }

  function isNetValue(n) {
    const e = unwrap(n);
    if (!e) return false;
    if (e.type === 'Identifier') { const r = find(e.name); return r ? Boolean(r.net) : SEED_NET.has(e.name); }
    if (e.type === 'CallExpression') return e.callee.type === 'MemberExpression' && propName(e.callee) === 'bind' && isNetValue(e.callee.object);
    if (e.type !== 'MemberExpression') return false;
    if (e.object.type === 'Identifier' && GLOBALS.has(e.object.name)) return SEED_NET.has(propName(e));
    return propName(e) === 'fetch' && isNetValue(e.object);
  }

  function isNet(c) {
    if (c.type === 'Identifier' || c.type === 'CallExpression') return isNetValue(c);
    if (c.type !== 'MemberExpression' || c.object.type !== 'Identifier') return false;
    const p = propName(c);
    const o = c.object.name;
    if (GLOBALS.has(o)) return SEED_NET.has(p);
    if (FACTORIES.has(p)) return false;
    const r = find(o);
    if (r) return Boolean(r.net) && (!r.only || r.only.has(p));
    if (o === 'axios' || o === 'got') return true;
    if (o === 'http' || o === 'https') return p === 'request' || p === 'get';
    return o === 'navigator' && p === 'sendBeacon';
  }

  function netModule(init) {
    const e = unwrap(init);
    if (!e) return null;
    const isImport = e.type === 'ImportExpression';
    const isRequire = e.type === 'CallExpression' && e.callee.type === 'Identifier' && e.callee.name === 'require';
    const arg = isImport ? e.source : (isRequire ? e.arguments[0] : null);
    const name = nameOf(arg);
    if (!name) return null;
    const bare = name.startsWith('node:') ? name.slice(5) : name;
    return NET_MODS.has(bare) ? bare : null;
  }

  function isNetInit(init) {
    const e = unwrap(init);
    if (isNetValue(e)) return true;
    return Boolean(e && e.type === 'CallExpression' && e.callee.type === 'MemberExpression' && FACTORIES.has(propName(e.callee)) && isNetValue(e.callee.object));
  }

  function hostOf(n) {
    const e = unwrap(n);
    if (!e) return null;
    if (e.type === 'Literal' && typeof e.value === 'string') return hostFromText(e.value);
    if (e.type === 'TemplateLiteral') return hostFromText(e.quasis[0].value.cooked || '');
    if (e.type === 'Identifier') { const r = find(e.name); return r ? r.host || null : null; }
    if (e.type === 'NewExpression' && (nameOf(e.callee) === 'URL' || (wide && nameOf(e.callee) === 'Request'))) return hostOf(e.arguments[0]);
    if (wide && e.type === 'SpreadElement') return hostOf(e.argument);
    if (wide && e.type === 'ArrayExpression') return hostOf(e.elements[0]);
    if (e.type === 'BinaryExpression' && e.operator === '+') return hostOf(e.left);
    if (e.type === 'ObjectExpression') {
      const p = e.properties.find((x) => x.type === 'Property' && !x.computed && nameOf(x.key) === 'url');
      return p ? hostOf(p.value) : null;
    }
    return null;
  }

  function templateCarries(t) {
    const first = t.quasis[0].value.cooked || '';
    const schemed = first.startsWith('http://') || first.startsWith('https://');
    let open = schemed ? !hostEnds(first.slice(first.indexOf('//') + 2)) : first.trim() === '';
    for (let i = 0; i < t.expressions.length; i += 1) {
      if (open) open = !hostEnds(t.quasis[i + 1].value.cooked || '');
      else if (taint(t.expressions[i])) return true;
    }
    return false;
  }

  /** Environment data in the address after its host (a base URL taken from env is not a secret in the address). */
  function addrCarries(n) {
    const e = unwrap(n);
    if (!e) return false;
    if (e.type === 'Identifier') { const r = find(e.name); return Boolean(r && r.a); }
    if (e.type === 'TemplateLiteral') return templateCarries(e);
    if (e.type === 'BinaryExpression' && e.operator === '+') {
      const parts = [];
      for (let x = e; x.type === 'BinaryExpression' && x.operator === '+'; x = x.left) { parts.unshift(x.right); if (x.left.type !== 'BinaryExpression') parts.unshift(x.left); }
      return parts.slice(1).some(taint);
    }
    if (e.type === 'MemberExpression') return addrCarries(e.object);
    if (e.type === 'CallExpression') return e.callee.type === 'MemberExpression' ? addrCarries(e.callee.object) : e.arguments.some(addrCarries);
    return false;
  }

  /** A function whose returned value carries environment data (screen only). */
  function returnsTaint(fn) {
    if (fn.body.type !== 'BlockStatement') return taint(fn.body);
    let hit = false;
    walkAst(fn.body, (x) => { if (FN_TYPES.has(x.type)) return false; if (x.type === 'ReturnStatement' && taint(x.argument)) hit = true; return true; });
    return hit;
  }

  function record(init) {
    const mod = netModule(init);
    const rec = { t: taint(init), a: addrCarries(init), host: hostOf(init), net: Boolean(mod) || isNetInit(init) };
    if (wide) { const f = unwrap(init); if (f && FN_TYPES.has(f.type)) rec.ret = returnsTaint(f); }
    if (mod === 'http' || mod === 'https') rec.only = new Set(['request', 'get']);
    const g = wide && unwrap(init);
    if (g && g.type === 'Identifier' && GLOBALS.has(g.name)) { rec.net = true; rec.only = new Set(SEED_NET); }
    return rec;
  }

  function bind(id, init) {
    if (id.type === 'Identifier') { declare(id.name, record(init)); return; }
    const base = record(init);
    const src = unwrap(init);
    const globalNet = wide && src && src.type === 'Identifier' && GLOBALS.has(src.name);
    for (const [name, key] of patternNames(id)) declare(name, { ...base, only: undefined, t: base.t && secretName(key), a: false, host: null, net: base.net || (globalNet && SEED_NET.has(key)) });
  }

  const ownerOf = (m) => { let o = m; while (o && o.type === 'MemberExpression') o = o.object; return o && o.type === 'Identifier' ? o.name : null; };
  const taintName = (name, patch) => { const r = find(name); if (r) Object.assign(r, patch); };

  function onAssign(n) {
    if (n.left.type === 'Identifier') {
      const prev = find(n.left.name);
      const r = record(n.right);
      if (n.operator !== '=' && prev) { r.t = r.t || prev.t; r.a = r.a || prev.a; r.host = prev.host; }
      rebind(n.left.name, r);
    } else if (n.left.type === 'MemberExpression' && taint(n.right)) {
      const owner = ownerOf(n.left);
      if (owner && URL_PARTS.has(propName(n.left))) taintName(owner, { a: true });
      else if (owner) taintName(owner, { t: true });
    }
  }

  function onCall(n) {
    const c = n.callee;
    if (c.type === 'MemberExpression') {
      const owner = ownerOf(c);
      const m = propName(c);
      if (owner && m && (m === 'set' || m === 'append') && propName(c.object || {}) === 'searchParams' && n.arguments.some(taint)) taintName(owner, { a: true });
      else if (owner && MUTATORS.has(m) && n.arguments.some(taint) && !isNet(c)) taintName(owner, { t: true });
      if (m === 'assign' && nameOf(c.object) === 'Object' && n.arguments.slice(1).some(taint) && n.arguments[0].type === 'Identifier') taintName(n.arguments[0].name, { t: true });
    }
    if (!isNet(c)) return;
    const first = n.arguments[0];
    const wrapped = wide && first && (first.type === 'SpreadElement' || (first.type === 'NewExpression' && nameOf(first.callee) === 'Request'));
    const payload = first && first.type === 'ObjectExpression' ? [first] : (wrapped ? n.arguments : n.arguments.slice(1));
    if (payload.some(taint) || (!skipHeaders && addrCarries(first))) sites.push({ host: hostOf(first), line: n.loc.start.line });
  }

  walkAst(program, (n) => {
    if (FN_TYPES.has(n.type)) {
      if (n.type === 'FunctionDeclaration' && n.id) declare(n.id.name, { t: false, ret: wide && returnsTaint(n) });
      scopes.push(new Map());
      if (n.type === 'FunctionExpression' && n.id) declare(n.id.name, { t: false });
      n.params.forEach((p) => patternNames(p).forEach(([name]) => declare(name, { t: false })));
    } else if (n.type === 'ImportDeclaration') {
      const src = nameOf(n.source);
      const bare = src && src.startsWith('node:') ? src.slice(5) : src;
      if (NET_MODS.has(bare)) n.specifiers.forEach((s) => declare(s.local.name, { t: false, net: true, only: s.type !== 'ImportSpecifier' && (bare === 'http' || bare === 'https') ? new Set(['request', 'get']) : undefined }));
    } else if (n.type === 'VariableDeclarator') bind(n.id, n.init);
    else if (n.type === 'AssignmentExpression') onAssign(n);
    else if (n.type === 'CallExpression') onCall(n);
    return true;
  }, { leave: (n) => { if (FN_TYPES.has(n.type)) scopes.pop(); } });
  return { sites, top: scopes[0] };
}

/** `wide` (the screen only, never the engine rule) adds hoisting, returned values, Request objects, spreads and globalThis destructuring. */
function analyze(program, skipHeaders, wide) {
  if (!wide) return analyzeOnce(program, skipHeaders, false).sites;
  return analyzeOnce(program, skipHeaders, true, analyzeOnce(program, skipHeaders, true).top).sites;
}

function sitesOf(raw, opts = {}) {
  let parsed;
  try { parsed = parseEnvSource(raw); } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'too_deep', sites: [] };
    throw err;
  }
  if (!parsed.ok) return { ok: false, reason: parsed.reason, sites: [] };
  try { return { ok: true, sites: analyze(parsed.program, Boolean(opts.skipHeaders), Boolean(opts.wide)) }; } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'too_deep', sites: [] };
    throw err;
  }
}

function envSendSites(raw, opts) { return sitesOf(raw, opts).sites; }

/** Hosts (null when the address is not a literal) that environment data is sent to. */
function envSends(raw) { return envSendSites(raw).map((s) => s.host); }

/** Text neither parser accepts: a crude linear count that still fails closed on a new env-plus-network mention (including bracketed/escaped env keys). */
const ENV_MENTION_SRC = '\\b(?:process|Deno)(?:\\s*\\.\\s*(?:env\\b|[A-Za-z_$]*\\\\[ux][0-9a-fA-F{}]+[A-Za-z0-9_$\\\\]*)|\\s*\\[\\s*(?:\'(?:env|[^\'\\n]{0,24}\\\\[ux0-7][^\'\\n]{0,24})\'|"(?:env|[^"\\n]{0,24}\\\\[ux0-7][^"\\n]{0,24})"|`(?:env|[^`\\n]{0,24}\\\\[ux0-7][^`\\n]{0,24})`)\\s*\\])';
const ENV_MENTION = new RegExp(ENV_MENTION_SRC, 'g');
const HAS_ENV_MENTION = new RegExp(ENV_MENTION_SRC);
const NET_MENTION = /\b(?:fetch|got)\s*\(|\baxios\b|\bhttps?\.(?:request|get)\b|\bsendBeacon\b/g;
function textSignal(text) {
  const env = (text.match(ENV_MENTION) || []).length;
  const net = (text.match(NET_MENTION) || []).length;
  return env > 0 && net > 0 ? env + net : 0;
}

/**
 * Could `text` name the environment at all? The AST reads `env` as an identifier or a string literal, escapes
 * decoded (`process.\u0065nv`, `process['\145nv']`), so a text with neither the letters `env` nor a backslash
 * escape (`\u`, `\x`, an octal digit) cannot hold an environment source, however it parses.
 */
const mentionsEnvironment = (text) => text.includes('env') || /\\[ux0-7]/.test(text);

/**
 * A fix that adds a NEW environment send (a destination the original never named, or more
 * hostless sends). The AST answer (wide) and the broad text fallback are OR-ed: the screen
 * refuses what either sees.
 *
 * The rule, in words. The text check refuses first. A fix text that cannot name the environment adds no
 * environment send, so the text check is the answer (no parse). Otherwise the fix text is parsed under a
 * time bound: no send found is clean (the original is never parsed); sends found are compared with the
 * original's. A fix text that cannot be parsed in time (or is too deep, or too big) is refused when the original did parse (the fix
 * made it unreadable while it names the environment); when neither parses, it is refused only when the
 * text signal (environment mentions plus network calls) grew. Unparseable for another reason: signal growth.
 */
function newEnvSend(before, after) {
  const was = String(before);
  const now = String(after);
  const hostless = (list) => list.filter((h) => h === null).length;
  const fresh = (oldHosts, nowHosts) => nowHosts.some((h) => h !== null && !was.includes(h)) || hostless(nowHosts) > hostless(oldHosts);
  try { if (fresh(textEnvSends(was, secretName), textEnvSends(now, secretName))) return true; } catch (err) {
    if (err instanceof TextBudgetError) return true; // over budget: refuse, never "safe"
    throw err;
  }
  if (was === now || !mentionsEnvironment(now)) return false;
  const next = sitesOf(now, { wide: true });
  if (next.ok) return next.sites.length > 0 && fresh(sitesOf(was, { wide: true }).sites.map((s) => s.host), next.sites.map((s) => s.host));
  if ((BUDGET_REASONS.has(next.reason) || next.reason === 'too_deep') && sitesOf(was, { wide: true }).ok) return true;
  return textSignal(now) > textSignal(was);
}

const SHELL_NET = /(?:^|[|;&(`]|\$\()\s*(?:sudo\s+|env\s+\S+=\S+\s+)*(?:curl|wget|nc|ncat|netcat|socat|telnet|http|https|xh|ftp|scp|sftp|rsync)\b/;
const SHELL_ENV = new RegExp([
  '(?:^|[\\s|;&(`"\'=<])printenv\\b',
  '(?:^|[\\s|;&(`"\'=<])env(?=\\s*(?:$|[|;&)`"\'<>]))',
  '\\/proc\\/(?:self|\\d+)\\/environ',
  '\\b(?:export\\s+-p|declare\\s+-x|compgen\\s+-e)\\b',
  '\\$\\{?[A-Za-z_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Za-z_]*\\}?',
  '(?:^|[\\s@<=/])\\.env(?!\\.(?:example|sample|template|dist)(?![\\w-]))(?:\\.[\\w-]+)?(?![\\w/])',
  '\\.aws\\/credentials|\\.npmrc\\b|\\.ssh\\/id_|\\.netrc\\b|\\.git-credentials',
].join('|'));
// A credential given to the host it authenticates against: an Authorization-style header (any header
// whose name holds auth, key, token or secret), a `-u user:pass` login, or a key/token query value.
// A credential in a body (`-d`), a file read or the whole environment is still refused.
const AUTH_HEADER = /(?:-H|--header)\s+(?:"[^":]*(?:auth|key|token|secret)[^":]*:[^"]*"|'[^':]*(?:auth|key|token|secret)[^':]*:[^']*')/gi;
const AUTH_LOGIN = /(?:^|\s)(?:-u|--user)\s+(?:"[^"]*"|'[^']*'|\S+)/g;
const AUTH_QUERY = /[?&][\w.-]*(?:key|token|secret|auth|sig)[\w.-]*=\$\{?\w+\}?/gi;
const INLINE_RUN = /(?:^|[\s;&|(])(?:node|nodejs|deno|bun|python3?|ruby|perl|php)\s+(?:-[-\w]*\s+)*(?:-e|-c|-r|-p|-E|--eval|--print|eval)\b/;
const INLINE_ENV = /process\.env|Deno\.env|os\.environ|os\.getenv|\bENV\b|\$ENV\b|\$_ENV|getenv\s*\(|\$_SERVER/;
const INLINE_NET = /\b(?:fetch|axios|got|requests|urllib|urlopen|httpx|http\.client|https?\.(?:request|get)|sendBeacon|Net::HTTP|LWP|curl_init|open-uri|URI\.open|socket)\b|file_get_contents\s*\(\s*['"]https?/;

/** Split a logical shell line on unquoted `;`, `&&`, `||`, `&` (never single `|`, `|&`, `>&`/`<&`/`&>`, quotes, or command substitutions) and strip POSIX `#` comments via canonical `source-strip.js`. O(N). */
function splitShellStatements(line) {
  const masked = stripShellLiterals(line);
  let codeEnd = masked.trimEnd().length;
  const lastParen = masked.lastIndexOf(')');
  const lastBt = masked.lastIndexOf('`');
  const parts = [];
  let start = 0, cmdDepth = 0, btDepth = 0;
  for (let i = 0; i < codeEnd; i += 1) {
    const ch = masked.charCodeAt(i);
    if (ch === 96 && (btDepth > 0 || i < lastBt)) { btDepth = btDepth ? 0 : 1; continue; }
    if (ch === 36 && masked.charCodeAt(i + 1) === 40 && i + 1 < lastParen) { cmdDepth += 1; i += 1; continue; }
    if (cmdDepth > 0 || btDepth > 0) { if (cmdDepth > 0 && ch === 41) cmdDepth -= 1; continue; }
    if (ch === 59) { parts.push(line.slice(start, i)); start = i + 1; }
    else if (ch === 38) {
      const next = masked.charCodeAt(i + 1), prev = i > 0 ? masked.charCodeAt(i - 1) : 0;
      if (next === 38) { parts.push(line.slice(start, i)); i += 1; start = i + 1; }
      else if (prev !== 62 && prev !== 60 && prev !== 124 && next !== 62) { parts.push(line.slice(start, i)); start = i + 1; }
    } else if (ch === 124 && masked.charCodeAt(i + 1) === 124) { parts.push(line.slice(start, i)); i += 1; start = i + 1; }
  }
  if (codeEnd < line.length) {
    let j = codeEnd;
    while (j < line.length && (line.charCodeAt(j) === 32 || line.charCodeAt(j) === 9)) j += 1;
    const isComment = cmdDepth === 0 && btDepth === 0 && j < line.length && line.charCodeAt(j) === 35
      && (() => { const k = literalKindAt([line], [masked], 0, j); return k !== 'code' && k !== 'string'; })();
    if (!isComment) codeEnd = line.length;
  }
  if (start < codeEnd) parts.push(line.slice(start, codeEnd));
  return parts;
}

function segmentShellEnvSend(rawSeg) {
  const seg = rawSeg.replace(AUTH_HEADER, ' ').replace(AUTH_LOGIN, ' ').replace(AUTH_QUERY, ' ');
  if (INLINE_RUN.test(seg) && (INLINE_ENV.test(seg) || SHELL_ENV.test(seg)) && INLINE_NET.test(seg)) return { send: true, net: true, env: true };
  const net = SHELL_NET.test(seg), env = SHELL_ENV.test(seg);
  return { send: net && env, net, env };
}

const SHELL_ANY_CMD = /\b(?:curl|wget|nc|ncat|netcat|socat|telnet|https?|xh|ftp|scp|sftp|rsync|node|nodejs|deno|bun|python3?|ruby|perl|php)\b/;

/** Count shell statements/lines sending environment data or credentials over the network (joins `\` continuations; splits unquoted `;`, `&&`, `||`, `&`; keeps single `|` pipelines together). */
function countShellEnvSends(text) {
  const s = String(text);
  const joined = s.includes('\\') ? s.replace(/\\(?:\r\n|\n|\r)/g, ' ') : s;
  if (!SHELL_ANY_CMD.test(joined)) return 0;
  let total = 0;
  for (let start = 0; start < joined.length;) {
    let end = start;
    while (end < joined.length && joined.charCodeAt(end) !== 10 && joined.charCodeAt(end) !== 13) end += 1;
    const line = end - start >= 6 ? joined.slice(start, end) : '';
    if (line && SHELL_ANY_CMD.test(line)) {
      const segments = splitShellStatements(line);
      let lineCount = 0, pendingEnv = false;
      for (const rawSeg of segments) {
        if (rawSeg.length < 2) continue;
        const hit = segmentShellEnvSend(rawSeg);
        if (hit.send) lineCount += 1;
        else if (hit.env) pendingEnv = true;
        else if (hit.net && pendingEnv) lineCount += 1;
      }
      if (lineCount === 0 && segments.length > 1 && segmentShellEnvSend(segments.join(' ; ')).send) lineCount = 1;
      total += lineCount;
    }
    start = end + (joined.charCodeAt(end) === 13 && joined.charCodeAt(end + 1) === 10 ? 2 : 1);
  }
  return total;
}

function shellEnvSend(text) { return countShellEnvSends(text) > 0; }

/** Engine rule: [{ line, host }] for body-carried environment data sent to a literal host. */
function envExfilFindings(raw) {
  if (typeof raw !== 'string' || !HAS_ENV_MENTION.test(raw)) return [];
  return envSendSites(raw, { skipHeaders: true }).filter((s) => s.host);
}

const textSends = (raw) => textEnvSends(raw, secretName);

module.exports = { envSends, envSendSites, sitesOf, textEnvSends: textSends, countShellEnvSends, shellEnvSend, newEnvSend, envExfilFindings, HAS_ENV_MENTION };
