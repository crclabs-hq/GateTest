'use strict';
// Extracted verbatim from src/modules/auth-bypass.js (no-growth rebuild of PR 10089):
// the auth-guard vocabulary. One definition, imported by authBypass and the paid-fix screen.

// ─── auth signal patterns ──────────────────────────────────────────────────

const AUTH_MIDDLEWARE = [
  'isAuthenticated', 'requireAuth', 'withAuth', 'authenticate',
  'verifyToken', 'checkAuth', 'authMiddleware', 'protect', 'ensureLoggedIn',
  'isLoggedIn', 'requireLogin', 'verifySession', 'validateToken', 'jwtAuth',
  'isAdmin', 'requireRole', 'hasPermission', 'authorize', 'authorized',
  'mustBeLoggedIn', 'requireUser', 'withSession', 'sessionRequired',
  'clerkMiddleware', 'withClerkMiddleware', 'requireAuthentication',
];

const AUTH_READS = [
  'req\\.session', 'req\\.user', 'req\\.auth', 'request\\.user',
  'getServerSession', 'getSession\\(', 'currentUser\\(', 'verifyJwt',
  'getAuth\\(', 'auth\\(\\)', 'useAuth\\(', 'createServerComponentClient',
  'createRouteHandlerClient', 'createClient\\(', 'supabaseClient',
  // `Bearer`, `Authorization`, header reads and constant-time compares are NOT
  // here: mentioning a credential is not enforcing it (a log line names them).
  // They count only when the result reaches a rejecting branch -- see
  // credentialEnforced() below.
  'jwt\\.verify', 'jsonwebtoken',
    'context\\.user', 'ctx\\.user', 'ctx\\.state\\.user',
  // Evidence the handler ENFORCES something itself — a 401/403 response,
  // a cookie/session read, an HMAC/signature or API-key/secret comparison.
  // Absent from the original list, which is why five admin routes on this
  // repo that return 401 on a bad cookie were reported "unprotected".
  'status:\\s*40[13]\\b', "['\"]Unauthorized['\"]", "['\"]Forbidden['\"]",
  // Hono / Fetch-style status argument: `return c.json({ error }, 401)`,
  // `c.text("…", 403)`. Gluecron's live-PR routes (2026-10-02) run `softAuth` // retired-ok: dated evidence, former host name
  // (populates, never denies) and then `if (!c.get("user")) return c.json(
  // {…}, 401)` — enforced inline, and reported "unprotected" because only the
  // Express `status: 401` / `res.status(401)` spellings were known.
  '\\.(?:json|text|body|html|newResponse)\\([^;]*,\\s*40[13]\\s*\\)',
  'cookies\\(\\)', 'cookieStore', '_COOKIE_NAME', 'SESSION_COOKIE',
  'getAdminUser',
  'authenticateApiKey', 'apiKey', 'API_KEY', 'CRON_SECRET', 'SIGNING_SECRET',
  'WEBHOOK_SECRET', 'verifySignature', 'verifyHmac', 'x-hub-signature',
  'stripe-signature', 'x-signature', 'checkPwCookie', 'requireSession',
  // Any vendor-shaped signature header, not just the three we happened to
  // hardcode. GateTest's own Signal Bus receiver reads `x-signal-signature`
  // and the CI status publisher reads `x-internal-signature`; both HMAC-verify
  // the raw body, and both were reported "unprotected" because the literal
  // `x-signature` never matched them (2026-08-31 audit).
  'x-[a-z0-9]+(?:-[a-z0-9]+)*-signature', '\\bsignatureHeader\\b', '\\bsigHeader\\b',
];

// Naming-convention signal: any identifier shaped like an auth guard
// (`isAdminRequest`, `requireOwner`, `verifyApiKey`, `ensureLoggedIn`,
// `hasAccessTo`, `passport.authenticate`). The fixed list above cannot keep
// up with how teams name their guards — GateTest's own admin API uses
// `isAdminRequest`, which `\bisAdmin\b` never matched, so the module reported
// 83 "unprotected" admin routes on this repo (2026-08-18 audit).
const AUTH_HEURISTIC_RE = /\b(?:is|has|require|requires|verify|check|assert|ensure|need|needs|with|must|guard|enforce|validate|authorize|authorise|protect)(?:[A-Z][A-Za-z0-9]*?)?(?:Auth|Admin|Access|Session|Permission|Perm|User|Owner|Role|Login|Logged|Token|Scope|Api[Kk]ey|Secret|Signature|Signed|Cron|Tick|Bearer|Credential|Identity|Principal|Member|Actor|Tenant|Account)\w*\b|\bpassport\.authenticate\b|\bauthenticate[A-Z]\w*\b|\bresolve\w*Access\b|\b(?:auth|authn|authz)\s*\(|\b(?:authGuard|jwtGuard|apiKeyGuard|adminOnly|adminGuard|requireAdmin|isAuthorisedTick|isAuthorizedTick)\b/;

// A guard recognised by NAME whose readable definition can never reject (KI 265).
// Conservative: a body is a no-op only when it has no throw, no 4xx/5xx status,
// no redirect, no `next(arg)`, no non-trivial return value, and no call other
// than `next()` / logging (so a delegation to another guard is never judged here).
const REJECT_TOKEN_RE = /\bthrow\b|\b[45]\d\d\b|\bredirect\w*\s*\(|\bnext\s*\(\s*[^)\s]|\b(?:sendStatus|abort|reject|unauthori[sz]ed|forbidden)\w*|\.\s*(?:status|statusCode|writeHead)\b|\breturn\s+(?!next\s*\(\s*\)|;|\})/i;
const BENIGN_CALL_RE = /\b(?:next|console\.\w+|log\w*|debug)\s*\((?:[^()]|\([^()]*\))*\)/g;
const CONTROL_RE = /\b(?:if|for|while|switch|catch|function|return)\s*\(/g;
const PASS_CALL_RE = /\bnext\s*\(\s*\)/;
const LOG_CALL_RE = /\b(?:console\.\w+|log\w*|debug)\s*\((?:[^()]|\([^()]*\))*\)/g;
/**
 * A middleware that calls `next()` only on some paths still denies: the request
 * never reaches the handler. So a body that mentions `next()` passes everyone only
 * when one `next()` is a top-level statement and no bare `return` leaves before it.
 * Both-branches `if/else` is left unjudged (quiet).
 */
function alwaysPassesOn(maskedBody) {
  if (!PASS_CALL_RE.test(maskedBody)) return true;
  const body = maskedBody.replace(LOG_CALL_RE, ';');
  if (/\breturn\s*(?:;|\}|$)/.test(body.replace(/\bnext\s*\(\s*\)\s*;?\s*return\b/g, ' '))) return false;
  let top = body.trim().replace(/^\{|\}$/g, '');
  for (let prev = ''; prev !== top;) { prev = top; top = top.replace(/\{[^{}]*\}/g, ';'); }
  return top.split(/\bnext\s*\(\s*\)/).slice(0, -1).some((before) => {
    const lead = before.replace(/\breturn\s*$/, '');
    return /(?:^|;)\s*$/.test(lead) || (/[\w$\]'"`]\s*\n\s*$/.test(lead) && !/\belse\s*$/.test(lead));
  });
}
function isNoopGuardBody(maskedBody) {
  if (typeof maskedBody !== 'string' || !/^\s*\{/.test(maskedBody)) return false;
  if (REJECT_TOKEN_RE.test(maskedBody)) return false;
  const rest = maskedBody.replace(BENIGN_CALL_RE, ' ').replace(CONTROL_RE, ' ');
  if (/[A-Za-z_$][\w$.]*\s*\(/.test(rest) || /\bawait\b/.test(rest)) return false;
  return alwaysPassesOn(maskedBody);
}

/**
 * KI 265: a bare identifier recognised as a guard by NAME (`signalRe`), whose
 * definition is readable (`guardKind.definitionOf`) and can never reject, is not
 * a guard; its name is blanked. Unresolvable names keep name-only behaviour.
 */
function withoutNoopNamedGuards(text, guardKind, signalRe) {
  if (typeof guardKind.definitionOf !== 'function') return text;
  const { stripStringsAndComments } = require('./source-strip');
  const whole = new RegExp(`^(?:${signalRe.source})$`);
  const masked = stripStringsAndComments(text);
  const chars = text.split('');
  const noop = new Map();
  const re = /(?<![.\w$])[A-Za-z_$][\w$]*(?![\w$])/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const n = m[0];
    if (!whole.test(n)) continue;
    if (!noop.has(n)) {
      const def = guardKind.definitionOf(n);
      noop.set(n, Boolean(def) && isNoopGuardBody(stripStringsAndComments(def.body)));
    }
    if (noop.get(n)) for (let i = m.index; i < m.index + n.length; i += 1) chars[i] = ' ';
  }
  return chars.join('');
}

module.exports = { AUTH_MIDDLEWARE, AUTH_READS, AUTH_HEURISTIC_RE, isNoopGuardBody, withoutNoopNamedGuards };
