'use strict';

/**
 * CWE-321 prover for Python: a literal key reaching
 *   AES.new(key, ...)            hmac.new(key, ...)
 *   jwt.encode(payload, key)     jwt.decode(token, key)
 *   Fernet(key)
 * Token-based over the shared lexer (src/core/ast-python-lexer.js), scoped per
 * `def` / `class`: a parameter or any non-literal assignment shadows an outer
 * literal binding. A key from os.environ, getenv, secrets.token_bytes, a file
 * read or a call is not a literal, so it stays quiet.
 */

const { tokenizePython, splitLogicalLines } = require('./ast-python-lexer');

const CANDIDATE_RE = /AES\s*\.\s*new|hmac\s*\.\s*new|jwt\s*\.\s*(?:encode|decode)|Fernet/;
// Callables that turn a literal into key bytes without adding entropy.
const DECODERS = new Set(['fromhex', 'b64decode', 'urlsafe_b64decode', 'unhexlify', 'a2b_hex', 'a2b_base64', 'bytes', 'bytearray']);
const TEXT_METHODS = new Set(['encode', 'decode', 'strip']);

// Public verification material (PEM public key or certificate, OpenSSH public key) is not a secret.
const PUBLIC_MATERIAL_RE = /^\s*(?:-----BEGIN (?:RSA |EC )?(?:PUBLIC KEY|CERTIFICATE)-----|(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d+)\s)/;
// Documented HMAC-Extract KDF domain-separation salt (e.g. Telegram Bot API WebAppData).
const PUBLIC_HMAC_SALT_RE = /^WebAppData$/;
const isP = (t, v) => t && t.type !== 'string' && t.value === v;
const isStr = (t) => t && t.type === 'string' && !String(t.prefix || '').includes('f') && t.value.length > 0;

function matching(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (tokens[i].type === 'string') continue;
    if (['(', '[', '{'].includes(tokens[i].value)) depth += 1;
    else if ([')', ']', '}'].includes(tokens[i].value) && (depth -= 1) === 0) return i;
  }
  return -1;
}

function splitArgs(tokens, from, to) {
  const out = [];
  let cur = [];
  let depth = 0;
  for (let i = from; i < to; i += 1) {
    const t = tokens[i];
    if (t.type !== 'string') {
      if (['(', '[', '{'].includes(t.value)) depth += 1;
      else if ([')', ']', '}'].includes(t.value)) depth -= 1;
      else if (t.value === ',' && depth === 0) { out.push(cur); cur = []; continue; }
    }
    cur.push(t);
  }
  if (cur.length) out.push(cur);
  return out;
}

function argAt(args, index, kw) {
  const named = args.find((a) => a.length >= 3 && a[0].type === 'ident' && a[0].value === kw && isP(a[1], '='));
  if (named) return named.slice(2);
  return args.filter((a) => !(a.length >= 3 && a[0].type === 'ident' && isP(a[1], '=')))[index] || [];
}

function lookup(scopes, name) {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const s = scopes[i];
    if (s.kind === 'class' && i !== scopes.length - 1) continue; // a class body is not visible from its methods
    if (s.vars.has(name)) return s.vars.get(name);
  }
  return undefined;
}

/** Is this token run a literal key: string/bytes literal(s), a decoder around one, or a name bound to one? */
function isLiteral(tokens, scopes) {
  if (tokens.length === 0) return false;
  if (tokens.every(isStr)) return true; // adjacent literals concatenate
  if (tokens.length === 1) return tokens[0].type === 'ident' && ['lit', 'pub'].includes(lookup(scopes, tokens[0].value));
  if (isStr(tokens[0]) && isP(tokens[1], '.') && tokens[2] && TEXT_METHODS.has(tokens[2].value) && isP(tokens[3], '(')) {
    return matching(tokens, 3) === tokens.length - 1;
  }
  const open = tokens.findIndex((t) => isP(t, '('));
  if (open > 0 && matching(tokens, open) === tokens.length - 1 && tokens[open - 1].type === 'ident' && DECODERS.has(tokens[open - 1].value)
    && tokens.slice(0, open).every((t, i) => (i % 2 === 0 ? t.type === 'ident' : isP(t, '.')))) {
    const first = splitArgs(tokens, open + 1, tokens.length - 1)[0] || [];
    return isLiteral(first, scopes);
  }
  return false;
}

/** Is this token run public verification material, resolved through a binding? */
function isPublic(tokens, scopes) {
  if (tokens.length === 0) return false;
  if (tokens.length === 1 && tokens[0].type === 'ident') return lookup(scopes, tokens[0].value) === 'pub';
  return isStr(tokens[0]) && PUBLIC_MATERIAL_RE.test(tokens[0].value);
}

/** Is this token run a documented public HMAC-Extract KDF salt literal (e.g. Telegram WebAppData)? */
function isPublicHmacSalt(tokens) {
  if (tokens.length === 0) return false;
  if (tokens.every(isStr)) return PUBLIC_HMAC_SALT_RE.test(tokens.map((t) => t.value).join(''));
  if (isStr(tokens[0]) && isP(tokens[1], '.') && tokens[2] && TEXT_METHODS.has(tokens[2].value)
    && isP(tokens[3], '(') && matching(tokens, 3) === tokens.length - 1) {
    return PUBLIC_HMAC_SALT_RE.test(tokens[0].value);
  }
  return false;
}

function sinkAt(tokens, i) {
  const t = tokens[i];
  if (t.type !== 'ident') return null;
  const prev = tokens[i - 1];
  if (prev && prev.type === 'ident' && (prev.value === 'def' || prev.value === 'class')) return null;
  const call = (k) => (isP(tokens[i + k], '(') ? i + k : -1);
  if (t.value === 'Fernet' && call(1) > 0) return { label: 'Fernet', open: i + 1, index: 0, kw: 'key' };
  if (!isP(tokens[i + 1], '.') || !tokens[i + 2] || call(3) < 0) return null;
  const m = tokens[i + 2].value;
  if (t.value === 'AES' && m === 'new') return { label: 'AES.new', open: i + 3, index: 0, kw: 'key' };
  if (t.value === 'hmac' && m === 'new') return { label: 'hmac.new', open: i + 3, index: 0, kw: 'key' };
  if (t.value === 'jwt' && (m === 'encode' || m === 'decode')) return { label: `jwt.${m}`, open: i + 3, index: 1, kw: 'key', jwt: true, verify: m === 'decode' };
  return null;
}

function bind(stmt, scopes) {
  const t = stmt;
  const scope = scopes[scopes.length - 1];
  const eq = t.findIndex((x) => isP(x, '='));
  if (t[0].type === 'ident' && eq > 0 && t.slice(0, eq).every((x) => x.type === 'ident' || isP(x, ':') || isP(x, ',') || isP(x, '.'))
    && !t.slice(0, eq).some((x) => isP(x, '.'))) {
    const names = t.slice(0, eq).filter((x) => x.type === 'ident').map((x) => x.value);
    const single = names.length === 1 || (isP(t[1], ':') && t[0].type === 'ident');
    const lit = single && !t.slice(0, eq).some((x) => isP(x, ',')) && isLiteral(t.slice(eq + 1), scopes);
    scope.vars.set(t[0].value, lit ? (isPublic(t.slice(eq + 1), scopes) ? 'pub' : 'lit') : 'other');
    if (!single) for (const n of names) scope.vars.set(n, 'other');
    return;
  }
  if (t[0].type === 'ident' && ['for', 'with', 'except', 'import', 'from'].includes(t[0].value)) {
    t.forEach((x, k) => { if (x.type === 'ident' && (isP(t[k - 1], ',') || ['for', 'as', 'import'].includes(t[k - 1] && t[k - 1].value))) scope.vars.set(x.value, 'other'); });
  } else if (t[0].type === 'ident' && t.length > 1 && /^(?:\+|-|\*|\/|%|\||&|\^)=$/.test(t[1].value)) {
    scope.vars.set(t[0].value, 'other');
  }
}

function enter(stmt, scopes, indent) {
  const head = stmt[0].value === 'async' ? 1 : 0;
  const kind = stmt[head] && stmt[head].value;
  if (kind !== 'def' && kind !== 'class') return false;
  const s = { kind: kind === 'def' ? 'def' : 'class', defIndent: indent, vars: new Map() };
  const open = stmt.findIndex((x) => isP(x, '('));
  if (kind === 'def' && open > 0) {
    const close = matching(stmt, open);
    for (const a of splitArgs(stmt, open + 1, close > 0 ? close : stmt.length)) {
      const id = a.find((x) => x.type === 'ident');
      if (id) s.vars.set(id.value, 'other');
    }
  }
  scopes.push(s);
  return true;
}

/**
 * @param {string} source
 * @returns {{ ok: boolean, findings: Array<{ id: string, sink: string, jwt: boolean, line: number }> }}
 */
function analyzePythonCryptoKeys(source) {
  if (!CANDIDATE_RE.test(source)) return { ok: true, findings: [] };
  const lines = splitLogicalLines(tokenizePython(source));
  const scopes = [{ kind: 'module', defIndent: -1, vars: new Map() }];
  const findings = [];
  for (const stmt of lines) {
    const tk = stmt.tokens;
    if (tk.length === 0) continue;
    while (scopes.length > 1 && stmt.indent <= scopes[scopes.length - 1].defIndent) scopes.pop();
    if (!enter(tk, scopes, stmt.indent)) bind(tk, scopes);
    for (let i = 0; i < tk.length; i += 1) {
      const sink = sinkAt(tk, i);
      if (!sink) continue;
      const close = matching(tk, sink.open);
      const key = argAt(splitArgs(tk, sink.open + 1, close > 0 ? close : tk.length), sink.index, sink.kw);
      if (isLiteral(key, scopes)
        && !(sink.verify && isPublic(key, scopes))
        && !(sink.label === 'hmac.new' && isPublicHmacSalt(key))) {
        findings.push({ id: 'hardcoded-crypto-key', sink: sink.label, jwt: Boolean(sink.jwt), line: tk[i].line });
      }
    }
  }
  return { ok: true, findings };
}

module.exports = { analyzePythonCryptoKeys };
