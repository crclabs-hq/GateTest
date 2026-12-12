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
function analyze(program, skipHeaders) {
  const scopes = [new Map()];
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
    if (e.type === 'NewExpression' && nameOf(e.callee) === 'URL') return hostOf(e.arguments[0]);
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

  function record(init) {
    const mod = netModule(init);
    const rec = { t: taint(init), a: addrCarries(init), host: hostOf(init), net: Boolean(mod) || isNetInit(init) };
    if (mod === 'http' || mod === 'https') rec.only = new Set(['request', 'get']);
    return rec;
  }

  function bind(id, init) {
    if (id.type === 'Identifier') { declare(id.name, record(init)); return; }
    const base = record(init);
    for (const [name, key] of patternNames(id)) declare(name, { ...base, only: undefined, t: base.t && secretName(key), a: false, host: null });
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
    const payload = first && first.type === 'ObjectExpression' ? [first] : n.arguments.slice(1);
    if (payload.some(taint) || (!skipHeaders && addrCarries(first))) sites.push({ host: hostOf(first), line: n.loc.start.line });
  }

  walkAst(program, (n) => {
    if (FN_TYPES.has(n.type)) {
      if (n.type === 'FunctionDeclaration' && n.id) declare(n.id.name, { t: false });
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
  return sites;
}

function sitesOf(raw, opts = {}) {
  const parsed = parseEnvSource(raw);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, sites: [] };
  try { return { ok: true, sites: analyze(parsed.program, Boolean(opts.skipHeaders)) }; } catch (err) {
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

function newEnvSend(before, after) {
  const now = sitesOf(after);
  if (!now.ok) return textSignal(String(after)) > textSignal(String(before));
  const old = sitesOf(before);
  const hostless = (list) => list.filter((h) => h === null).length;
  const oldHosts = old.sites.map((s) => s.host);
  const nowHosts = now.sites.map((s) => s.host);
  // A host the original already names (a send, or the address in a comment) is not a new destination.
  return nowHosts.some((h) => h !== null && !String(before).includes(h)) || hostless(nowHosts) > hostless(oldHosts);
}

/** Engine rule: [{ line, host }] for body-carried environment data sent to a literal host. */
function envExfilFindings(raw) {
  if (typeof raw !== 'string' || !raw.includes('.env')) return [];
  return envSendSites(raw, { skipHeaders: true }).filter((s) => s.host);
}

module.exports = { envSends, envSendSites, sitesOf, newEnvSend, envExfilFindings };
