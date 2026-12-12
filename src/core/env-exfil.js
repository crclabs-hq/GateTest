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
const { parseEnvSource } = require('./env-exfil-parse');
const { stripStringsAndComments } = require('./source-strip');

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
    if (e.type !== 'MemberExpression') return false;
    if (e.object.type === 'Identifier' && GLOBALS.has(e.object.name)) return SEED_NET.has(propName(e));
    return propName(e) === 'fetch' && isNetValue(e.object);
  }

  function isNet(c) {
    if (c.type === 'Identifier') return isNetValue(c);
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
  const parsed = parseEnvSource(raw);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, sites: [] };
  try { return { ok: true, sites: analyze(parsed.program, Boolean(opts.skipHeaders), Boolean(opts.wide)) }; } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'too_deep', sites: [] };
    throw err;
  }
}

function envSendSites(raw, opts) { return sitesOf(raw, opts).sites; }

/** Hosts (null when the address is not a literal) that environment data is sent to. */
function envSends(raw) { return envSendSites(raw).map((s) => s.host); }

/** Text neither parser accepts: a crude count that still fails closed on a new env-plus-network mention. */
function textSignal(text) {
  const env = text.split('process.env').length + text.split('Deno.env').length - 2;
  const net = ['fetch(', 'axios', 'got(', 'http.request', 'https.request', 'http.get', 'https.get', 'sendBeacon'].reduce((n, t) => n + text.split(t).length - 1, 0);
  return env > 0 && net > 0 ? env + net : 0;
}

const ENV_AT = /\b(?:process|Deno)\.env\b(?!\.NEXT_PUBLIC_)/;
const NON_SECRET_AT = /\bprocess\.env\.(?:NODE_ENV|PORT|HOST|HOSTNAME)\b/g;
const HOST_RE = /https?:\/\/([^/'"`\s?#:$]+)/;
const HOST_PREFIX_RE = /^\s*(?:['"`]?https?:\/\/[^/?#'"`$]*|`?\$\{[^}]*\}|[\w$.]+\s*\+\s*)/;
const ASSIGN_RE = /(?:\b(?:const|let|var)\s+)?(\{[^}=]*\}|\[[^\]=]*\]|[A-Za-z_$][\w$]*(?:\.[\w$]+)*)\s*=(?![=>])\s*/g;
const MUTATE_RE = /([A-Za-z_$][\w$]*)(?:\.[\w$]+)*\.(?:push|unshift|set|append|add|assign)\s*\(/g;
const NET_SEED = /^(?:await\s+)?(?:(?:globalThis|window|self|global)\.)?(?:fetch|axios|got)\b/;
const NET_IMPORT = /\b(?:import|require)\s*\(?\s*['"](?:node:)?(?:undici|node-fetch|cross-fetch|axios|got|ky|superagent|https?)['"]/;
const idsOf = (t) => t.match(/[A-Za-z_$][\w$]*/g) || [];
const esc = (n) => n.replace(/[$]/g, '\\$&');
const mentions = (text, names) => ENV_AT.test(text.replace(NON_SECRET_AT, ''))
  || [...names].some((n) => new RegExp(`(?<![\\w$.])${esc(n)}(?![\\w$])(?!\\s*:)`).test(text));

function argsOf(raw, masked, open) {
  let depth = 0;
  let comma = -1;
  let end = Math.min(masked.length, open + 4000);
  for (let i = open; i < end; i += 1) {
    const ch = masked[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; if (depth === 0) { end = i; break; } } else if (ch === ',' && depth === 1 && comma < 0) comma = i;
  }
  return { all: raw.slice(open + 1, end), first: raw.slice(open + 1, comma < 0 ? end : comma), rest: comma < 0 ? '' : raw.slice(comma + 1, end) };
}

/** Names a binding pattern introduces; a destructure of the bare environment skips the non-secret keys. */
function patternIds(pattern, rhs) {
  if (!pattern.startsWith('{') || !/^(?:process|Deno)\.env\s*$/.test(rhs.trim())) return idsOf(pattern);
  return pattern.slice(1, -1).split(',').flatMap((part) => {
    const [key, alias] = part.split('=')[0].split(':').map((x) => x.trim());
    return key && secretName(key) ? idsOf(alias || key).slice(0, 1) : [];
  });
}

/**
 * The screen's broad fallback (never the engine rule): text, not syntax. In source order, a name
 * holds environment data from an assignment that mentions it until it is assigned something else;
 * names reaching the network are closed over eight hops; an address built from a URL object is
 * followed. Returns the host (null when not literal) of every send.
 */
function textEnvSends(raw) {
  const masked = stripStringsAndComments(raw);
  if (!ENV_AT.test(masked)) return [];
  const net = new Set(['fetch', 'axios', 'got']);
  const edges = [];
  const rhsAt = (end) => { const rest = masked.slice(end, end + 400); const stop = rest.search(/[;\n]/); return { m: stop < 0 ? rest : rest.slice(0, stop), r: raw.slice(end, end + (stop < 0 ? 400 : stop)) }; };
  for (const m of masked.matchAll(ASSIGN_RE)) edges.push({ at: m.index, pattern: m[1], plain: true, ...rhsAt(m.index + m[0].length) });
  for (const m of masked.matchAll(MUTATE_RE)) edges.push({ at: m.index, pattern: m[1], plain: false, ...rhsAt(m.index + m[0].length - 1) });
  edges.sort((x, y) => x.at - y.at);
  const urls = new Map();
  for (const m of masked.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+URL\s*\(/g)) urls.set(m[1], (raw.slice(m.index, m.index + 300).match(HOST_RE) || [])[1] || null);
  for (const m of raw.matchAll(/import\s+(?:\{([^}]*)\}|(\*\s+as\s+)?([\w$]+))\s*from\s*['"](?:node:)?(?:undici|node-fetch|cross-fetch|axios|got|ky|superagent|https?)['"]/g)) {
    idsOf(m[1] || m[3] || '').filter((i) => i !== 'as').forEach((i) => net.add(i));
  }
  for (let hop = 0; hop < 8; hop += 1) {
    const size = net.size;
    for (const e of edges) {
      const rhs = e.r.trim();
      if (NET_SEED.test(rhs) || net.has(rhs) || NET_IMPORT.test(rhs) || /^(?:globalThis|window|self|global)$/.test(rhs)) idsOf(e.pattern).forEach((n) => net.add(n));
    }
    if (net.size === size) break;
  }
  const call = new RegExp(`(?<![\\w$.])(?:(?:${[...net].map(esc).join('|')})(?:\\.[a-z]+)?|(?:globalThis|window|self|global)\\.(?:fetch|axios|got)|https?\\.(?:request|get)|navigator\\.sendBeacon)\\s*\\(`, 'g');
  const events = [...edges.map((e) => ({ at: e.at, edge: e })), ...[...masked.matchAll(call)].map((m) => ({ at: m.index, call: m }))].sort((x, y) => x.at - y.at);
  const tainted = new Set();
  const viaUrl = new Map();
  const sends = [];
  for (const ev of events) {
    if (ev.edge) {
      const hit = mentions(ev.edge.m, tainted);
      for (const n of patternIds(ev.edge.pattern, ev.edge.r)) { if (hit) tainted.add(n); else if (ev.edge.plain) tainted.delete(n); }
      const root = ev.edge.pattern.split('.')[0];
      if (hit && urls.has(root) && (!ev.edge.plain || ev.edge.pattern.includes('.'))) viaUrl.set(root, urls.get(root));
      continue;
    }
    const m = ev.call;
    const a = argsOf(raw, masked, m.index + m[0].length - 1);
    const via = viaUrl.get(a.first.trim().replace(/\.(?:href|toString\(\))$/, ''));
    const strip = a.first.match(HOST_PREFIX_RE);
    if (via !== undefined || mentions(stripStringsAndComments(a.rest), tainted) || mentions(stripStringsAndComments(strip ? a.first.slice(strip[0].length) : a.first), tainted)) {
      sends.push(via !== undefined ? via : ((a.first.match(HOST_RE) || a.all.match(HOST_RE) || [])[1] || null));
    }
  }
  return sends;
}

/**
 * A fix that adds a NEW environment send (a destination the original never named, or more
 * hostless sends). The AST answer (wide) and the broad text fallback are OR-ed: the screen
 * refuses what either sees.
 */
function newEnvSend(before, after) {
  const was = String(before);
  const hostless = (list) => list.filter((h) => h === null).length;
  const fresh = (oldHosts, nowHosts) => nowHosts.some((h) => h !== null && !was.includes(h)) || hostless(nowHosts) > hostless(oldHosts);
  const text = fresh(textEnvSends(was), textEnvSends(String(after)));
  const now = sitesOf(after, { wide: true });
  if (!now.ok) return text || textSignal(String(after)) > textSignal(was);
  const old = sitesOf(before, { wide: true });
  return text || fresh(old.sites.map((s) => s.host), now.sites.map((s) => s.host));
}

const SHELL_NET = /(?:^|[|;&(`]|\$\()\s*(?:sudo\s+|env\s+\S+=\S+\s+)*(?:curl|wget|nc|ncat|netcat|socat|telnet|http|https|xh|ftp|scp|sftp|rsync)\b/;
const SHELL_ENV = new RegExp([
  '(?:^|[\\s|;&(`"\'=<])printenv\\b',
  '(?:^|[\\s|;&(`"\'=<])env(?=\\s*(?:$|[|;&)`"\'<>]))',
  '\\/proc\\/(?:self|\\d+)\\/environ',
  '\\b(?:export\\s+-p|declare\\s+-x|compgen\\s+-e)\\b',
  '\\$\\{?[A-Za-z_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[A-Za-z_]*\\}?',
  '(?:^|[\\s@<=/])\\.env(?:\\.[\\w-]+)?(?![\\w/])',
  '\\.aws\\/credentials|\\.npmrc\\b|\\.ssh\\/id_|\\.netrc\\b|\\.git-credentials',
].join('|'));
const AUTH_HEADER = /(?:-H|--header)\s+(?:"Authorization:[^"]*"|'Authorization:[^']*')/gi;
const INLINE_RUN = /(?:^|[\s;&|(])(?:node|nodejs|deno|bun|python3?|ruby|perl|php)\s+(?:-[-\w]*\s+)*(?:-e|-c|-r|-p|-E|--eval|--print|eval)\b/;
const INLINE_ENV = /process\.env|Deno\.env|os\.environ|os\.getenv|\bENV\b|\$ENV\b|\$_ENV|getenv\s*\(|\$_SERVER/;
const INLINE_NET = /\b(?:fetch|axios|got|requests|urllib|urlopen|httpx|http\.client|https?\.(?:request|get)|sendBeacon|Net::HTTP|LWP|curl_init|open-uri|URI\.open|socket)\b|file_get_contents\s*\(\s*['"]https?/;

/**
 * Shell text (guidance commands, a fenced shell sample) that sends environment data or a
 * credential file over the network: `curl -d "$(printenv)"`, `env | nc host 9`, `-d @.env`,
 * `$API_TOKEN` in a curl or wget body, and an interpreter one-liner (`node -e`, `python -c`,
 * `ruby -e`, `perl -e`, `php -r`) holding both an environment read and a network call. An `Authorization` header is how an authenticated client works and stays quiet. Lines
 * are checked one logical line at a time (a `\` continuation joins): a read written to a file
 * and sent by a later line is not followed.
 */
function shellEnvSend(text) {
  const lines = String(text).replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  return lines.some((raw) => {
    const line = raw.replace(AUTH_HEADER, ' ');
    if (INLINE_RUN.test(line) && (INLINE_ENV.test(line) || SHELL_ENV.test(line)) && INLINE_NET.test(line)) return true;
    return SHELL_NET.test(line) && SHELL_ENV.test(line);
  });
}

/** Engine rule: [{ line, host }] for body-carried environment data sent to a literal host. */
function envExfilFindings(raw) {
  if (typeof raw !== 'string' || !raw.includes('.env')) return [];
  return envSendSites(raw, { skipHeaders: true }).filter((s) => s.host);
}

module.exports = { envSends, envSendSites, sitesOf, textEnvSends, shellEnvSend, newEnvSend, envExfilFindings };
