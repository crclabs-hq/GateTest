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

module.exports = { AUTH_MIDDLEWARE, AUTH_READS, AUTH_HEURISTIC_RE };
