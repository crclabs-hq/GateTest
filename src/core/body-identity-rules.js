'use strict';

/**
 * Body-identity lookup (CWE-639, insecure direct object reference): a route
 * handler reads an identity (`email`, `userId`, `customerId`, `accountId`)
 * from the REQUEST BODY or query and uses that value, unchecked, to find a
 * customer or user record —
 *
 *     const { email } = await req.json();
 *     const found = await stripe.customers.list({ email, limit: 1 });
 *     const session = await stripe.checkout.sessions.create({ customer: found.data[0].id, … });
 *
 * — so any caller who types a victim's address acts as that customer (Nyilo's
 * checkout reused the Stripe customer of whatever email the body named;
 * product input from that platform, fixed there in #10151).
 *
 * Quiet when the identity is the session's (`session.user.email`, `auth()`),
 * when the handler compares the record or the body value to the session
 * (`customer.email !== session.user.email`), when the session value is part
 * of the lookup itself, and in the routes where a typed identity IS the
 * input, decided by what the handler DOES (never its route's name): a body
 * password verified against the record (login), a handler that creates the
 * record (sign-up), or one that only sends mail (password-reset request). A reviewed
 * exception carries `// idor-ok`.
 *
 * Warning, not error: the lookup is a shape, the proof is whether the record
 * is then acted on as the caller, and a new rule earns blocking by measured
 * precision (docs/DOCTRINE.md 16). Pure: (relPath, content) → findings.
 * Request-handler grammar is route-grammar.js's; function spans are
 * js-functions.js's.
 */

const { maskSource } = require('./source-strip');
const { hasRouteHandler } = require('./route-grammar');
const { findFunctions, matchForward } = require('./js-functions');
const { honoured } = require('./inline-markers');

const KEY = '(?:email|userEmail|user_email|userId|user_id|customerId|customer_id|stripeCustomerId|stripe_customer_id|accountId|account_id)';
const KEY_RE = new RegExp(`^${KEY}$`);
// Where a request's body / query is read.
const BODY_ROOT = String.raw`(?:(?:req|request)\s*\.\s*(?:body|query)|c\.req\.query\s*\(\s*\)|ctx\.request\.body)`;
const BODY_CALL = String.raw`(?:(?:req|request|c\.req)\s*\.\s*(?:json|formData)\s*\(\s*\))`;
const BODY_SRC = String.raw`(?:await\s+)?(?:\(\s*await\s+)?(?:${BODY_CALL}|${BODY_ROOT})`;

const LOOKUP_RECEIVER_RE = /\b(?:customers?|users?|accounts?|members?|profiles?|clients?|tenants?)\s*\.\s*(?:list|search|retrieve)\s*\(/g;
const LOOKUP_NAMED_RE = /\.\s*(?:find[A-Z]\w*|get(?:User|Customer|Account|Member|Profile)\w*|lookup\w*|load(?:User|Customer|Account)\w*)\s*\(/g;
const DRIZZLE_WHERE_RE = /\.\s*where\s*\(/g;
const SUPABASE_EQ_RE = /\.\s*eq\s*\(/g;

// Sessions: what the authenticated caller's identity is read from.
const SESSION_CALL = String.raw`(?:await\s+)?(?:\w+\.)*(?:getServerSession|getSession|auth|currentUser|getUser|getAuth|useSession|requireUser|requireAuth|requireSession|verifyToken|getToken)\s*\(`;
const SESSION_EXPR_RE = /\b(?:session|req\.user|request\.user|ctx\.(?:user|session|state\.user)|locals\.(?:user|session)|currentUser|claims)\b/;
const CMP_RE = /[!=]==?|\.includes\s*\(|\.has\s*\(|\bassert\w*\s*\(|\bforbid\w*\s*\(/;

// What the handler DOES decides, never what its route is called: an invite or
// subscribe route that acts as the looked-up customer is the Nyilo shape.
// A login is a body password verified against the record.
const PASSWORD_VERIFY_RE = /\b(?:compare|verify\w*|check\w*|signIn\w*|authenticate\w*|validate\w*)\s*\([^)]*\b(?:password|passwd|pwd)\b[^)]*\)/;
const BODY_PASSWORD_RE = /\{[^}]*\b(?:password|passwd|pwd)\b[^}]*\}\s*(?::[^=;]+)?=\s*(?:await\s+)?(?:\(\s*await\s+)?(?:req|request|c\.req|body)\b|\b(?:body|req\s*\.\s*body|request\s*\.\s*body)\s*\??\.\s*(?:password|passwd|pwd)\b/;
const CREATES_RE = /\.\s*(?:create|insert|upsert)\w*\s*\(|\b(?:createUser|signUp|register\w*)\s*\(/;
const MAIL_SEND_RE = /\bsend(?:Mail|Email|Reset|Magic)\w*\s*\(|\.sendMail\s*\(/;
const ACTS_AS_RE = /\b(?:checkout|billingPortal|setCookie|cookies\s*\(|createSession|jwt\s*\.\s*sign|signToken)\b/i;

function lineAt(text, idx) {
  let n = 1;
  for (let i = 0; i < idx; i += 1) if (text.charCodeAt(i) === 10) n += 1;
  return n;
}

const tokenRe = (name) => new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`);

/** Names bound, straight from the body or query, to an identity key. */
function bodyBindings(m, raw) {
  const out = []; // { name, at }
  const bodyVars = [];
  const aliasRe = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*(${BODY_SRC})\s*\)?\s*(?:as\s+[\w<>{}\s,:;?|[\]]+)?(?:;|$)`, 'gm');
  let r;
  while ((r = aliasRe.exec(m)) !== null) bodyVars.push(r[1]);
  const roots = [BODY_SRC, ...bodyVars.map((v) => String.raw`${v.replace(/\$/g, '\\$')}`)];
  const destructure = new RegExp(String.raw`\b(?:const|let|var)\s*\{([^}]*)\}\s*(?::[^=;]+)?=\s*(?:${roots.join('|')})\s*\)?\s*(?:as\s+[^;\n]+)?(?:;|\n|$)`, 'g');
  while ((r = destructure.exec(m)) !== null) {
    for (const part of r[1].split(',')) {
      const p = /^\s*([A-Za-z_$][\w$]*)\s*(?::\s*([A-Za-z_$][\w$]*))?\s*(?:=[\s\S]*)?$/.exec(part);
      if (p && KEY_RE.test(p[1])) out.push({ name: p[2] || p[1], at: r.index });
    }
  }
  const direct = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*([^;\n]*?(?:${roots.join('|')})\s*\??\.\s*${KEY}\b[^;\n]*)`, 'g');
  while ((r = direct.exec(m)) !== null) {
    // Only a plain read, optionally normalised: a `?? session…` fallback is not body-only.
    if (/\?\?|\|\||\?[^.]|session|auth/i.test(r[2])) continue;
    out.push({ name: r[1], at: r.index });
  }
  const rawBind = new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*(?:await\s+)?[^;\n]*?(?:searchParams\s*\.\s*get\s*\(\s*['"]${KEY}['"]\s*\)|(?:${roots.join('|')})\s*\[\s*['"]${KEY}['"]\s*\])`, 'g');
  while ((r = rawBind.exec(raw)) !== null) {
    if (/\?\?|\|\||session|auth/i.test(r[0].slice(r[0].indexOf('=')))) continue;
    out.push({ name: r[1], at: r.index });
  }
  return { bindings: out, roots };
}

function sessionNames(body) {
  const names = new Set(['session']);
  const assign = new RegExp(String.raw`\b(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\})\s*=\s*${SESSION_CALL}`, 'g');
  let r;
  while ((r = assign.exec(body)) !== null) {
    if (r[1]) names.add(r[1]);
    for (const part of (r[2] || '').split(',')) {
      const n = /([A-Za-z_$][\w$]*)\s*(?:=.*)?$/.exec(part);
      if (n) names.add(n[1]);
    }
  }
  return names;
}

/** Does the handler compare to, or fold in, the authenticated identity? */
function boundToSession(masked, args, subjects) {
  const names = sessionNames(masked);
  const mentionsSession = (text) => SESSION_EXPR_RE.test(text) || [...names].some((n) => tokenRe(n).test(text));
  if (mentionsSession(args)) return true;
  // A comparison counts only when it involves the lookup's own subject: the
  // record, or the body value (an unrelated `session.user.id === x` is not it).
  const about = (ln) => subjects.some((n) => tokenRe(n).test(ln)) || new RegExp(`\\b${KEY}\\b`).test(ln);
  return masked.split('\n').some((ln) => CMP_RE.test(ln) && mentionsSession(ln) && about(ln));
}

function lookupSinks(m) {
  const sinks = [];
  const push = (re, kind) => {
    let r;
    re.lastIndex = 0;
    while ((r = re.exec(m)) !== null) {
      const open = r.index + r[0].length - 1;
      const close = matchForward(m, open);
      if (close > open) sinks.push({ at: r.index, open, close, kind });
    }
  };
  push(LOOKUP_RECEIVER_RE, 'call');
  push(LOOKUP_NAMED_RE, 'call');
  push(DRIZZLE_WHERE_RE, 'where');
  push(SUPABASE_EQ_RE, 'eq');
  return sinks;
}

/** Is the body value an argument of this lookup, keyed on an identity? */
function usesBodyValue(sink, m, raw, bindings, roots) {
  const args = m.slice(sink.open + 1, sink.close);
  const direct = new RegExp(`(?:${roots.join('|')})\\s*\\??\\.\\s*${KEY}\\b`).test(args);
  const hit = direct || bindings.find((b) => tokenRe(b.name).test(args));
  if (!hit) return false;
  if (sink.kind === 'where') return new RegExp(`\\beq\\s*\\([^,)]*\\b${KEY}\\b`).test(args);
  if (sink.kind === 'eq') return new RegExp(`^\\s*['"\`]${KEY}['"\`]\\s*,`).test(raw.slice(sink.open + 1, sink.close));
  return true;
}

function recordVar(m, sink) {
  const before = m.slice(Math.max(0, sink.at - 120), sink.at);
  const b = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:\(\s*)?[\w$.\s]*$/.exec(before);
  return b ? b[1] : null;
}

/** Is the looked-up record acted on afterwards (bound and used, or returned)? */
function actedOn(m, sink, fnEnd) {
  const before = m.slice(Math.max(0, sink.at - 120), sink.at);
  if (/\breturn\s+(?:await\s+)?[\w$.]*$/.test(before)) return true;
  const bound = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:\(\s*)?[\w$.\s]*$/.exec(before);
  if (!bound) return /^\s*\)?\s*(?:\.|\[)/.test(m.slice(sink.close + 1, sink.close + 8)) || /\b(?:customer|user|account)\s*:\s*$/.test(before);
  const after = m.slice(sink.close + 1, fnEnd).split('\n')
    .filter((ln) => !new RegExp(`^\\s*(?:if\\s*\\(\\s*!?\\s*${bound[1]}\\s*\\)|(?:const|let|var)\\s+${bound[1]}\\b)`).test(ln));
  return tokenRe(bound[1]).test(after.join('\n'));
}

function scanBodyIdentity(relPath, content) {
  const raw = String(content);
  if (!hasRouteHandler(raw) || !/\b(?:email|[uU]serId|user_id|[cC]ustomerId|customer_id|[aA]ccountId|account_id)\b/.test(raw)) return [];
  const m = maskSource(raw, relPath);
  const { bindings, roots } = bodyBindings(m, raw);
  const sources = [...bindings.map((b) => b.at), ...[...m.matchAll(new RegExp(`(?:${roots.join('|')})\\s*\\??\\.\\s*${KEY}\\b`, 'g'))].map((x) => x.index)];
  if (sources.length === 0) return [];
  const fns = findFunctions(m);
  const rawLines = raw.split(/\r?\n/);
  const findings = [];
  const seen = new Set();
  for (const sink of lookupSinks(m)) {
    if (!usesBodyValue(sink, m, raw, bindings, roots)) continue;
    const owners = fns.filter((f) => f.bodyStart <= sink.at && sink.at <= f.bodyEnd && sources.some((s) => s >= f.bodyStart && s <= f.bodyEnd))
      .sort((a, b) => (a.bodyEnd - a.bodyStart) - (b.bodyEnd - b.bodyStart));
    const fn = owners[0];
    if (!fn) continue;
    const body = m.slice(fn.bodyStart, fn.bodyEnd + 1);
    const actsAs = ACTS_AS_RE.test(body);
    if (PASSWORD_VERIFY_RE.test(body) && BODY_PASSWORD_RE.test(body)) continue;
    if (!actsAs && (MAIL_SEND_RE.test(body) || CREATES_RE.test(body))) continue;
    const subjects = [...bindings.map((b) => b.name), recordVar(m, sink)].filter(Boolean);
    if (boundToSession(body, m.slice(sink.open + 1, sink.close), subjects)) continue;
    if (!actedOn(m, sink, fn.bodyEnd)) continue;
    const line = lineAt(raw, sink.at);
    if (honoured('idor-ok', /\bidor-ok\b/.test(rawLines[line - 1] || '') || /\bidor-ok\b/.test(rawLines[line - 2] || ''))) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    findings.push({
      rule: 'body-identity-lookup',
      line,
      severity: 'warning',
      message: `${relPath}:${line} looks up a customer or user record by an identity the REQUEST supplied (email / id from the body or query) and acts on the record without tying it to the signed-in caller — anyone who types a victim's identity acts as that account (CWE-639)`,
      suggestion: 'Take the identity from the authenticated session (session.user.email, auth().userId), or after the lookup refuse unless the record belongs to the session user (403). Mark a reviewed exception with `// idor-ok`.',
    });
  }
  return findings;
}

module.exports = { scanBodyIdentity };
