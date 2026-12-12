'use strict';

/**
 * Environment data sent to another host (KI 238 item 1): one definition for the
 * engine `security` rule (`security:env-exfil`) and for the paid-fix
 * security-regression screen (`website/app/lib/fix-security-regression.js`).
 *
 *   - `envSends` / `newEnvSend`: every network call whose address or payload
 *     carries `process.env` / `Deno.env` data, across bounded multi-hop
 *     variable and client aliases; the screen refuses a NEW destination.
 *   - `envExfilFindings`: the stricter engine rule. It reports only a call to a
 *     literal host whose BODY carries environment data (a credential in an
 *     Authorization header or an API-key query is how authenticated clients
 *     work, so those stay quiet). Non-secret env (NODE_ENV, PORT, HOST) never counts.
 */

const {
  NON_SECRET_ENV_RE, ENV_RE, escapeId, stripStringsAndComments, callArgs,
  resolveEnvAliases, expandNetworkAliases, exprReferencesName,
} = require('./env-exfil-guards');
const { repoRelative } = require('./repo-path');
const { isOwnGateTestRepo } = require('./repo-root');
const { honoured } = require('./inline-markers');
const { isIllustrationPath } = require('./scan-scope');
const { isTestPath } = require('./test-paths');
const { JS_SOURCE_EXTS } = require('./source-extensions');

const ID = '[A-Za-z_$][\\w$]*';

/** Remove `headers: { ... }` (balanced) from a masked options expression. */
function dropHeaders(masked) {
  let out = masked;
  for (let m = /\bheaders\s*:\s*\{/.exec(out); m; m = /\bheaders\s*:\s*\{/.exec(out)) {
    let depth = 0; let end = out.length;
    for (let i = m.index + m[0].length - 1; i < out.length; i += 1) {
      if (out[i] === '{') depth += 1;
      else if (out[i] === '}' && --depth === 0) { end = i + 1; break; }
    }
    out = `${out.slice(0, m.index)}${out.slice(end)}`;
  }
  return out;
}

// ---- process.env sent to a new host -------------------------------------------------

const SEND_BASE = '\\b(?:fetch|axios(?:\\.[a-z]+)?|got(?:\\.[a-z]+)?|https?\\.(?:request|get)|navigator\\.sendBeacon)\\s*\\(';
const NET_MOD = '[\'"](?:node:)?(?:undici|node-fetch|cross-fetch|axios|got|ky|superagent|https?)[\'"]';
const SEND_FNS = new Set(['fetch', 'request', 'get', 'post', 'put', 'patch', 'delete']);
const SEND_BASE_FNS = new Set(['fetch', 'globalThis.fetch', 'window.fetch', 'self.fetch', 'undici.fetch', 'http.request', 'http.get', 'https.request', 'https.get']);
const SEND_BASE_OBJS = new Set(['axios', 'globalThis.axios', 'window.axios', 'self.axios', 'got', 'globalThis.got', 'window.got', 'self.got']);

/** Local names reaching the network across imports, requires, and bounded multi-hop aliases. */
function networkAliases(raw, masked) {
  const extra = [];
  const live = (idx) => /\S/.test(masked.slice(idx, idx + 6));
  const bind = (list, sep, index) => {
    for (const part of list.split(',')) {
      const [orig, alias] = part.trim().split(sep).map((x) => x && x.trim());
      const name = alias || orig;
      if (SEND_FNS.has(orig) && /^[\w$]+$/.test(name)) extra.push({ name, rhs: 'fetch', maskedRhs: 'fetch', index });
    }
  };
  for (const m of raw.matchAll(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*${NET_MOD}`, 'g'))) if (live(m.index)) bind(m[1], /\s+as\s+/, m.index);
  for (const m of raw.matchAll(new RegExp(`(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*require\\(\\s*${NET_MOD}\\s*\\)`, 'g'))) if (live(m.index)) bind(m[1], /\s*:\s*/, m.index);
  const dflt = new RegExp(`import\\s+(${ID})\\s+from\\s*${NET_MOD}|(?:const|let|var)\\s+(${ID})\\s*=\\s*require\\(\\s*${NET_MOD}\\s*\\)`, 'g');
  for (const m of raw.matchAll(dflt)) if (live(m.index)) extra.push({ name: m[1] || m[2], rhs: 'axios', maskedRhs: 'axios', index: m.index });
  return expandNetworkAliases(raw, masked, SEND_BASE_FNS, SEND_BASE_OBJS, extra);
}

function sendCallMatcher(raw, masked) {
  const { fns, objs } = networkAliases(raw, masked);
  const fnNames = fns.names.filter((n) => n !== 'fetch');
  const objNames = objs.names.filter((n) => n !== 'axios' && n !== 'got');
  const parts = [SEND_BASE];
  const fnGroup = fnNames.length ? (parts.push(`(?<![\\w$.])(${fnNames.map(escapeId).join('|')})\\s*\\(`), 1) : 0;
  const objGroup = objNames.length ? (parts.push(`(?<![\\w$.])(${objNames.map(escapeId).join('|')})(?:\\.[a-z]+)?\\s*\\(`), fnGroup + 1) : 0;
  const re = new RegExp(parts.join('|'), 'g');
  const isActive = (m) => (fnGroup && m[fnGroup] ? fns.isTaintedAt(m[fnGroup], m.index, true) : (objGroup && m[objGroup] ? objs.isTaintedAt(m[objGroup], m.index, true) : true));
  return { re, isActive };
}

const HOST_RE = /https?:\/\/([^/'"`\s?#:$]+)/;
const HOST_PREFIX_RE = /^\s*(?:['"`]?https?:\/\/[^/?#'"`$]*|`?\$\{[^}]*\}|[\w$.]+\s*\+\s*)/;

function mentionsEnvAt(maskedExpr, envTimeline, pos) {
  const clean = maskedExpr.replace(NON_SECRET_ENV_RE, '');
  if (ENV_RE.test(clean)) return true;
  for (const name of envTimeline.names) {
    if (envTimeline.isTaintedAt(name, pos, true) && exprReferencesName(clean, name)) return true;
  }
  return false;
}

/** `const u = new URL('https://h/..')` whose query or path is later given environment data: name -> host. */
function envUrls(raw, masked, envTimeline) {
  const out = new Map();
  for (const m of masked.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+URL\s*\(/g)) {
    const u = escapeId(m[1]);
    const set = new RegExp(`(?<![\\w$.])${u}\\.searchParams\\.(?:set|append)\\s*\\(|(?<![\\w$.])${u}\\.(?:search|pathname|href)\\s*=`, 'g');
    for (let k = set.exec(masked); k; k = set.exec(masked)) {
      const rest = masked.slice(k.index, k.index + 400).split('\n')[0];
      if (!mentionsEnvAt(rest, envTimeline, k.index)) continue;
      out.set(m[1], (callArgs(raw, m.index + m[0].length - 1, masked).match(HOST_RE) || [])[1] || null);
      break;
    }
  }
  return out;
}

/** The first argument minus its host: environment data after the host is a secret in the address. */
function urlCarriesEnvAt(firstRaw, firstMask, envTimeline, pos) {
  const m = firstRaw.match(HOST_PREFIX_RE);
  return Boolean(m) && mentionsEnvAt(firstMask.slice(m[0].length), envTimeline, pos);
}

function envSendSites(raw, opts = {}) {
  const masked = stripStringsAndComments(raw);
  if (!ENV_RE.test(masked)) return [];
  const envTimeline = resolveEnvAliases(raw, masked);
  const urls = envUrls(raw, masked, envTimeline);
  const sends = [];
  const { re, isActive } = sendCallMatcher(raw, masked);
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    if (!isActive(m)) continue;
    const open = m.index + m[0].length - 1;
    const argsRaw = callArgs(raw, open, masked);
    const argsMask = callArgs(masked, open, masked);
    const comma = argsMask.indexOf(',');
    const firstRaw = comma < 0 ? argsRaw : argsRaw.slice(0, comma);
    const firstMask = comma < 0 ? argsMask : argsMask.slice(0, comma);
    let payloadMask = argsMask.trim().startsWith('{') ? argsMask : (comma < 0 ? '' : argsMask.slice(comma + 1));
    if (opts.skipHeaders) payloadMask = dropHeaders(payloadMask);
    const viaUrl = urls.get(firstMask.trim().replace(/\.(?:href|toString\(\))$/, ''));
    if (viaUrl !== undefined && !opts.skipHeaders) { sends.push({ host: viaUrl, index: m.index }); continue; }
    const viaPayload = mentionsEnvAt(payloadMask, envTimeline, m.index);
    if (viaPayload || (!opts.skipHeaders && urlCarriesEnvAt(firstRaw, firstMask, envTimeline, m.index))) {
      sends.push({ host: (firstRaw.match(HOST_RE) || argsRaw.match(HOST_RE) || [])[1] || null, index: m.index });
    }
  }
  return sends;
}

/** Hosts (null when the address is not a literal) that environment data is sent to. */
function envSends(raw) { return envSendSites(raw).map((s) => s.host); }

function newEnvSend(before, after) {
  const old = envSends(before);
  const now = envSends(after);
  const hostless = (list) => list.filter((h) => h === null).length;
  return now.some((h) => h !== null && !before.includes(h)) || hostless(now) > hostless(old);
}


/** Engine rule: [{ line, host }] for body-carried environment data sent to a literal host. */
function envExfilFindings(raw) {
  if (typeof raw !== 'string' || !ENV_RE.test(raw)) return [];
  return envSendSites(raw, { skipHeaders: true })
    .filter((s) => s.host)
    .map((s) => ({ host: s.host, line: raw.slice(0, s.index).split('\n').length }));
}

const MAX_BYTES = 2 * 1024 * 1024;

/**
 * Engine rule `security:env-exfil` (warning: no judged precision on third-party
 * code yet). `mod` is the security module; `// gatetest-pattern-ok` suppresses.
 */
function scanEnvExfil(mod, projectRoot, result) {
  const scannerPath = isOwnGateTestRepo(projectRoot)
    ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
    : /(?:^|\/)tests\//;
  for (const file of mod._within(mod._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
    const rel = repoRelative(projectRoot, file).replace(/\\/g, '/');
    if (scannerPath.test(rel) || isTestPath(rel) || isIllustrationPath(rel.toLowerCase())) continue;
    const content = mod._readSafe(file, rel, result);
    if (content === null || !/\b(?:process|Deno)\.env\b/.test(content)) continue;
    if (content.length > MAX_BYTES) { mod._recordNotChecked(result, rel, { reason: 'oversize', size: content.length, maxBytes: MAX_BYTES }); continue; }
    try {
      const lines = content.split(/\r?\n/);
      for (const f of envExfilFindings(content)) {
        const at = f.line - 1;
        if (honoured('gatetest-pattern-ok', /gatetest-pattern-ok/.test(lines[at] || '') || (at > 0 && /gatetest-pattern-ok/.test(lines[at - 1] || '')))) continue;
        result.addCheck(`security:env-exfil:${rel}:${f.line}`, false, {
          file: rel, line: f.line, severity: 'warning',
          message: `${rel}:${f.line} environment data is sent in the body of a request to ${f.host}`,
          suggestion: 'Send only the named values the receiver needs, never the environment object or a secret; if the destination is yours and reviewed, add // gatetest-pattern-ok.',
        });
      }
    } catch (err) { mod._recordNotChecked(result, rel, err); }
  }
}

module.exports = { envSends, envSendSites, newEnvSend, envExfilFindings, scanEnvExfil };
