/**
 * Auth Bypass Detector — finds routes that are missing authentication.
 *
 * Scans Express / Next.js App Router / Fastify route handlers for HTTP
 * endpoints that never call an auth middleware or check a session/token.
 *
 * Detection strategy:
 *   1. Collect all route-defining files.
 *   2. For each handler function body, check for at least one auth signal.
 *   3. Flag handlers with no auth signal at all (unless the file or route
 *      is explicitly marked public).
 *
 * Auth signals recognised:
 *   - Middleware names: isAuthenticated, requireAuth, withAuth, authenticate,
 *     verifyToken, checkAuth, authMiddleware, protect, ensureLoggedIn,
 *     isLoggedIn, requireLogin, verifySession, validateToken, jwtAuth,
 *     isAdmin, requireRole, hasPermission
 *   - Session / JWT reads: req.session, req.user, req.auth,
 *     getServerSession, getSession, auth(), currentUser(), verifyJwt
 *   - Clerk / NextAuth / Supabase: clerkMiddleware, withClerkMiddleware,
 *     getAuth, useAuth, createServerComponentClient, createRouteHandlerClient
 *
 * Two cross-file rules (src/core/session-auth-rules.js; the NodeGoat
 * recall gaps of 2026-10-25), both errors and both application code only:
 *   - `auth-bypass:session-fixation` — a login handler (the request handler
 *     names a password) writes an identity into `req.session` without
 *     `req.session.regenerate()` (or passport `req.login`, or a repo helper
 *     that regenerates), with express-session in live code. CWE-384.
 *   - `auth-bypass:admin-gate-unapplied` — the app redirects admins to a
 *     path BY the admin flag, defines an admin-gate middleware, and
 *     registers that path without it. CWE-285.
 *
 * Public-route suppression: comment `// auth-public` or `// no-auth` on
 * the handler line suppresses the warning. Files named `public/`, `health`,
 * `webhook`, or `callback` are skipped entirely.
 */

'use strict';

const fs   = require('fs');
const { honoured } = require('../core/inline-markers');
const { stripStringsAndComments, literalKindAt } = require('../core/source-strip');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { makeAutoFix } = require('../core/ai-fix-engine');
const { isIllustrationPath } = require('../core/scan-scope');
const { edgesForFile } = require('../core/import-graph');
const { readImports } = require('../core/ts-tokens');
const { workspacePackageMap } = require('../core/workspaces');
const { isPublicDiscoveryRoute } = require('../core/public-discovery-routes');
const { isHttpClientCall } = require('../core/http-client-calls');
const { isPythonRouteFile, findPythonRoutes, appLevelProtectedRouters } = require('../core/python-routes');
const { maskSource } = require('../core/source-strip');
const { reasonIsSubstantive, isSpaceCh, stripAsCast, unbrace, takesVerdictStatus, declaredNoteMeta, nextRoutePath } = require('../core/auth-bypass-text');
const { ParseIndex } = require('../core/parse-index');
const { analyzeAuthBypassAst } = require('../core/ast-auth-bypass');
const {
  findSessionIdentityWrites, regeneratingFunctions, adminDestinations, adminGates, gateAliases, ungatedAdminRoutes,
} = require('../core/session-auth-rules');

const JS_EXT_RE = /\.(?:js|ts|jsx|tsx|mjs|cjs)$/;
const EXPRESS_SESSION_RE = /require\s*\(\s*['"]express-session['"]\s*\)|from\s+['"]express-session['"]/g;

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
  // `c.text("…", 403)`. Gluecron's live-PR routes (2026-10-02) run `softAuth`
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

const AUTH_SIGNAL_RE = new RegExp(
  [
    ...AUTH_MIDDLEWARE.map(m => `\\b${m}\\b`),
    ...AUTH_READS,
    AUTH_HEURISTIC_RE.source,
  ].join('|')
);

// ─── route detection patterns ──────────────────────────────────────────────

// A ROUTE registration is `<obj>.<verb>('<path>', <handler...>)`: the path
// starts with `/` (or `*`) AND is followed by a comma — there is always at
// least a handler argument. `app.get('trust proxy fn')` is Express's
// SETTINGS GETTER, not a route; it produced "unprotected routes" in express
// core itself (2026-08-18 audit). One regex covers Express / Hono / Koa /
// Fastify receivers so the same route is not reported 2–3× by overlapping
// per-framework patterns. The receiver is captured so the same shape on an
// HTTP CLIENT — `api.post('/support/tickets', body)` where `api` is
// `axios.create(...)` — can be told apart (src/core/http-client-calls.js).
const EXPRESS_ROUTE_RE = /\b(app|router|hono|fastify|server|api|route[rs]?)\s*\.\s*(get|post|put|patch|delete|all|route)\s*\(\s*['"`]([/*][^'"`,\n]*)['"`]\s*,/g;

// Next.js App Router: exported async function GET/POST/PUT/PATCH/DELETE
// An exported ARROW handler (`export const POST = async (req) => {`) is the same route (KI 174):
// its parameter list is parenthesised and its body is a block, so it reads like a declaration.
const NEXTJS_EXPORT_RE = /^export\s+(?:(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|ALL)\s*\(|const\s+(GET|POST|PUT|PATCH|DELETE|ALL)\b(?=\s*(?::[^=\n]+)?=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=\n{]+)?=>\s*\{))/gm;

// Kept as named aliases for readers of the code paths below; all four are
// the same registration grammar.
const FASTIFY_ROUTE_RE = EXPRESS_ROUTE_RE;
const HONO_ROUTE_RE = EXPRESS_ROUTE_RE;
const KOA_ROUTE_RE = EXPRESS_ROUTE_RE;

// ─── helpers ───────────────────────────────────────────────────────────────

const PUBLIC_ROUTE_KEYWORDS = [
  '/health', '/healthz', '/ping', '/status', '/metrics',
  '/webhook', '/callback', '/oauth', '/auth/callback',
  '/public/', '/static/', '/assets/', '/favicon',
  '/login', '/signup', '/register', '/logout',
  '/verify-email', '/reset-password', '/forgot-password', '/password-reset',
  // Public-by-design website surfaces: badges, sitemaps, robots, LLM manifests,
  // OG images, platform status, checkout creation (Stripe hosts the payment).
  '/badge', '/sitemap', '/robots', 'llms.txt', '.txt', '/og', '/opengraph',
  '/platform-status', '/checkout', '/preview', '/playground',
];

// Paths whose data is sensitive whatever the HTTP method.
const SENSITIVE_PATH_RE = /\b(admin|internal|private|account|settings|billing|user|users|me|profile|secret|token|key|keys|db|database|config|debug|cron|tick|worker|fix|server-fix|nuclear|delete|export)\b/i;
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'ALL', 'ROUTE']);

// Auth-flow routes are unauthenticated by design: the caller has no session
// yet (the refresh token, the reset link or the password travels in the
// request body). Judged by the LAST PATH SEGMENT, never a substring: the
// unambiguous compounds count anywhere, the bare words (`refresh`, `reset`,
// `forgot`) only directly under an auth-flavoured segment, and nothing under a
// privileged segment (`/admin/refresh-tokens`, `/db/reset`) is ever exempt.
const AUTH_FLOW_COMPOUND_RE = /^(?:refresh[-_]?tokens?|token[-_]refresh|forgot[-_]password|reset[-_]password|password[-_](?:reset|forgot)|sign[-_]?in|sign[-_]?up)$/;
const AUTH_FLOW_BARE_RE = /^(?:refresh|reset|forgot)$/;
const AUTH_FLOW_PARENT_RE = /^(?:auth|oauth|token|tokens|session|sessions|jwt|password|passwords)$/;
const PRIVILEGED_SEGMENT_RE = /^(?:admin|administrator|internal|private|debug|db|database|root|superuser|system)$/;

function isAuthFlowRoute(routePath) {
  const segs = String(routePath).toLowerCase().split('/').filter(Boolean);
  if (segs.length === 0 || segs.some((x) => PRIVILEGED_SEGMENT_RE.test(x))) return false;
  const last = segs[segs.length - 1];
  if (AUTH_FLOW_COMPOUND_RE.test(last)) return true;
  return AUTH_FLOW_BARE_RE.test(last) && segs.length > 1 && AUTH_FLOW_PARENT_RE.test(segs[segs.length - 2]);
}

function isPublicRoute(routePath) {
  // GT-11 (#771): `/`, `/v1`, `/v1/uptime`, `/openapi.yaml`, `/.well-known/*`,
  // `/healthz`, `/api/version` — public-by-design discovery endpoints, one
  // definition in src/core/public-discovery-routes.js (whole-path matched,
  // so `/api/admin/users`, `/v1/users` and `/api/versions/1` are never
  // caught by this branch). Checked ahead of the substring keyword list
  // below, which is looser by design for the rest of this module's
  // exemptions.
  if (isPublicDiscoveryRoute(routePath)) return true;
  if (isAuthFlowRoute(routePath)) return true;
  return PUBLIC_ROUTE_KEYWORDS.some(kw => routePath.toLowerCase().includes(kw));
}

// Illustration directories come from src/core/scan-scope.js — ONE definition
// shared with a11y, visual and seo, which all had the same false positives on
// the same third-party repos. Measured 2026-09-01: all 12 of this module's
// findings on expressjs/express @023767f were inside `examples/`.
function isPublicFile(relPath) {
  const lower = relPath.toLowerCase();
  if (isIllustrationPath(lower)) return true;
  return (
    lower.includes('public/') ||
    lower.includes('/health') ||
    lower.includes('/webhook') ||
    lower.includes('/callback') ||
    lower.includes('/auth/') ||
    lower.includes('middleware') ||
    lower.includes('login') ||
    lower.includes('logout') ||
    lower.includes('signup') ||
    lower.includes('register') ||
    // Test trees by SEGMENT (base-module's TEST_PATH_RE), not substring:
    // `lower.includes('test')` exempted src/latest/, contest/ and
    // attestation.js from the auth check entirely (Move 10, 2026-09-05).
    BaseModule.TEST_PATH_RE.test(lower)
  );
}

/**
 * Return the WHOLE registration call expression starting at the match —
 * `app.get('/x', isLoggedIn, handler)` — by balancing parentheses (strings
 * skipped). The previous implementation walked to the first `{`, so a route
 * whose middleware and handler were bare identifiers (no brace on that
 * statement) was judged by whatever the NEXT statement's body contained, and
 * every `isLoggedIn`-guarded route in OWASP NodeGoat came out "unprotected".
 * Falls back to the handler's brace body, then to a 300-char window.
 */
// The mask of the file last asked about — every handler in a file is
// extracted in one pass, so the file is masked once (offsets preserved).
let lastContent = null;
let lastMask = null;
function maskOf(content) {
  if (content !== lastContent) { lastContent = content; lastMask = stripStringsAndComments(content); }
  return lastMask;
}

// Brackets are balanced on the MASKED text (a paren inside a string or a
// comment is not a paren — src/core/source-strip.js, one definition) and the
// body is sliced from the raw content at the same offsets.
/** The text before an arrow const's parameter list: `export const POST = async `. */
const ARROW_CONST_HEAD_RE = /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=\n]+)?=\s*(?:async\s*)?$/;

function extractHandlerBody(content, matchIndex) {
  const code = maskOf(content);
  const open = code.indexOf('(', matchIndex);
  // `export function GET(req)` is a DECLARATION — its parens are the
  // parameter list, so balance braces (the body) instead of parens.
  const isDeclaration = open !== -1 && (/function\s+[A-Za-z0-9_$]*\s*$/.test(code.slice(matchIndex, open)) ||
    ARROW_CONST_HEAD_RE.test(code.slice(matchIndex, open)));
  if (!isDeclaration && open !== -1 && open - matchIndex < 120) {
    let depth = 0;
    for (let i = open; i < code.length; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')' && --depth === 0) return content.slice(matchIndex, i + 1);
    }
  }
  let depth = 0;
  let start = -1;
  // The body's `{` comes AFTER the parameter list: a destructured second
  // argument (`{ params }: Ctx`) is a brace pair too, and balancing it made the
  // "body" `{ params }` -- so a handler with an auth gate in its real body was
  // reported unprotected (KI 167, the count defect).
  let from = matchIndex;
  if (isDeclaration) {
    let pd = 0;
    for (let i = open; i < code.length; i++) {
      if (code[i] === '(') pd++;
      else if (code[i] === ')' && --pd === 0) { from = i + 1; break; }
    }
  }
  for (let i = from; i < code.length; i++) {
    if (code[i] === '{') {
      if (start === -1) start = i;
      depth++;
    } else if (code[i] === '}') {
      depth--;
      if (depth === 0 && start !== -1) return content.slice(start, i + 1);
    }
  }
  return content.slice(matchIndex, nextRegistrationStart(content, matchIndex, matchIndex + 300));
}

// The 300-char fallback window stops where the NEXT route registration starts:
// past it the text is a neighbour's middleware and body, and crediting it (or
// blaming this route for it) swaps one route's verdict for another's (KI 180).
// Clones of the module's own registration regexes (one definition) so the
// shared lastIndex the route loops depend on is never touched.
// A registration spelled inside a string or a comment is not one: a match counts
// only where its first non-space character survives the mask (src/core/source-strip.js).
function nextRegistrationStart(content, matchIndex, limit) {
  const code = maskOf(content);
  let end = limit;
  for (const re of [EXPRESS_ROUTE_RE, NEXTJS_EXPORT_RE]) {
    const next = new RegExp(re.source, re.flags);
    next.lastIndex = matchIndex + 1;
    let m;
    while ((m = next.exec(content)) !== null && m.index < end) {
      const lead = m.index + (m[0].length - m[0].trimStart().length);
      if (code[lead] === content[lead]) { end = m.index; break; }
      if (next.lastIndex === m.index) next.lastIndex++;
    }
  }
  return end;
}

/**
 * A handler whose ENTIRE behaviour is "return 405 Method Not Allowed" is the
 * absence of an endpoint, not an unauthenticated one — there is nothing behind
 * it to authenticate. Next.js already 405s an unexported method; teams export
 * these stubs only to return a JSON body the client can distinguish from a
 * transient error.
 *
 * Deliberately tight so a handler that does real work and 405s on one branch
 * still counts as a route: exactly one `return`, no `await`, and every status
 * literal in the body is 405. (2026-08-31 audit — five of GateTest's sixteen
 * blocking findings were 405 stubs: `GET /api/mcp`, `GET /api/billing/portal`,
 * `GET /api/scan/recommend`, `POST` + `DELETE /api/recipes`.)
 */
function isMethodNotAllowedStub(body) {
  if (/\bawait\b/.test(body)) return false;
  const statuses = body.match(/status\s*:\s*(\d{3})/g) || [];
  if (statuses.length === 0) return false;
  if (!statuses.every((s) => /(?:404|405|410)/.test(s))) return false;
  return (body.match(/\breturn\b/g) || []).length === 1;
}

/**
 * The comment block ATTACHED to a declaration — every contiguous comment line
 * immediately above it, however long, terminating at the first line that is not
 * a comment.
 *
 * The suppression window used to be a flat 5 lines, which meant a marker that
 * actually justified itself scrolled out of its own window: the `// auth-public`
 * on `POST /api/scan/guidance` sat 9 lines above the handler, explaining exactly
 * why the route is reachable credential-free, and was not seen. A rule that only
 * accepts unexplained suppressions is backwards. Attachment (not a line count) is
 * the right boundary — a contiguous block cannot leak onto a different handler.
 */
function precedingCommentBlock(lines, lineNo) {
  const out = [];
  for (let i = lineNo - 2; i >= 0; i--) {
    const t = lines[i].trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) { out.push(lines[i]); continue; }
    break;
  }
  return out.join('\n');
}

/** Parameter list source of a function declaration starting at `idx`. */
function paramListAt(content, idx) {
  const open = content.indexOf('(', idx);
  if (open === -1) return '';
  let depth = 0;
  for (let i = open; i < content.length; i++) {
    if (content[i] === '(') depth++;
    else if (content[i] === ')') {
      depth--;
      if (depth === 0) return content.slice(open + 1, i);
    }
  }
  return '';
}

/** First identifier in a parameter list — the request object, by convention. */
function firstParamName(params) {
  const m = params.match(/^\s*([A-Za-z_$][\w$]*)/);
  return m ? m[1] : null;
}

/**
 * Index every function DEFINED in this file, name → body, so a handler that
 * merely forwards the request can be judged by what actually runs.
 */
function sameFileFunctionBodies(content) {
  const bodies = new Map();
  const re = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    const name = m[1] || m[2];
    if (bodies.has(name)) continue;
    // Keep the DEFINITION offset: the body string starts at `{`, so re-finding
    // it in `content` would resolve the wrong parentheses when recursing.
    bodies.set(name, {
      body: extractHandlerBody(content, m.index),
      param: firstParamName(paramListAt(content, m.index)),
    });
  }
  return bodies;
}

/** What kind of scope the `{` at `pos` opens: a function or class body, a catch block (with its parameter), or a plain block. */
function braceKind(src, pos) {
  const before = src.slice(0, pos).replace(/\s+$/, '');
  if (before.endsWith('=>')) return { kind: 'fn' };
  if (/\bclass\b[^{;()]*$/.test(before)) return { kind: 'fn' };
  if (/\bcatch$/.test(before)) return { kind: 'catch', param: null };
  if (!before.endsWith(')')) return { kind: 'block' };
  let depth = 0;
  let i = before.length - 1;
  for (; i >= 0; i--) {
    if (before[i] === ')') depth++;
    else if (before[i] === '(' && --depth === 0) break;
  }
  const head = before.slice(0, Math.max(i, 0)).replace(/\s+$/, '');
  if (/\bcatch$/.test(head)) {
    const p = /^\(\s*([A-Za-z_$][\w$]*)\s*\)$/.exec(before.slice(i));
    return { kind: 'catch', param: p ? p[1] : null };
  }
  if (/\b(?:if|for|while|switch|with)$/.test(head)) return { kind: 'block' };
  return { kind: 'fn' };
}

/**
 * Does the function body `src` (starting at its `{`) hold a `throw` at its OWN function scope that
 * is not a bare rethrow of a caught error? A throw inside a nested function, arrow or class body
 * stops nothing in the helper, and `catch (e) { throw e }` only passes an error along.
 */
function throwsAtOwnScope(src) {
  const code = stripComments(src);
  const stack = [];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i++; i < code.length && code[i] !== ch; i++) if (code[i] === '\\') i++;
    } else if (ch === '{') {
      stack.push(i === 0 ? { kind: 'root' } : braceKind(code, i));
    } else if (ch === '}') {
      stack.pop();
    } else if (ch === 't' && /^throw\b/.test(code.slice(i, i + 6)) && !/[\w$.]/.test(code[i - 1] || ' ')) {
      if (stack.some((s) => s.kind === 'fn')) continue;
      const catchFrame = [...stack].reverse().find((s) => s.kind === 'catch');
      const operand = /^throw\s+([A-Za-z_$][\w$]*)\s*(?:;|\}|$)/.exec(code.slice(i));
      if (catchFrame && operand && operand[1] === catchFrame.param) continue;
      return true;
    }
  }
  return false;
}

/**
 * The call `m` (a `callee(req` match in `body`) forwards or enforces its result: it is not bound
 * to a variable, or the bound value is tested with an exit, or it is returned.
 */
function resultActedOn(body, m, calleeBody = '') {
  // A helper whose failure path THROWS enforces by itself: the handler never reaches the next line.
  if (throwsAtOwnScope(calleeBody)) return true;
  const head = body.slice(0, m.index);
  const bound = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?$/.exec(head);
  if (!bound) return true;
  const open = m.index + m[0].indexOf('(');
  const close = open + balancedArgs(body, open).length + 2;
  const tail = body.slice(close);
  return resultEnforced(tail, bound[1]) || new RegExp(`\\breturn\\s+(?:await\\s+)?${escapeRe(bound[1])}\\s*;?\\s*\\}?\\s*$`).test(tail);
}

/**
 * Follow request-forwarding delegation before calling a handler unprotected.
 *
 * `export async function GET(req) { return POST(req); }` and
 * `export async function POST(req) { return await _postImpl(req); }` carry no
 * auth signal of their own — the check lives one hop away, in the same file.
 * Judging the wrapper alone reported `GET /api/scan/worker/tick` as having no
 * authentication when it 401s in production (verified 2026-08-31), and
 * `POST /api/scan/run` likewise, whose `_postImpl` calls `isAdminRequest`.
 *
 * Precision comes from requiring the callee to RECEIVE THE REQUEST OBJECT —
 * `helper(req)`, not any local call — so a handler that merely formats output
 * with a local helper does not inherit that helper's vocabulary. Two hops max;
 * a name is never re-entered, so mutual recursion terminates.
 */
function delegatedAuth(content, body, paramName, bodies, seen = new Set(), depth = 0) {
  if (!paramName || depth >= 2) return false;
  const callRe = new RegExp(`(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*\\(\\s*${paramName}\\b`, 'g');
  let m;
  while ((m = callRe.exec(body)) !== null) {
    const callee = m[1];
    if (seen.has(callee) || !bodies.has(callee)) continue;
    seen.add(callee);
    const { body: calleeBody, param: calleeParam } = bodies.get(callee);
    // A same-file helper whose result is bound and never acted on stops nothing (KI 175):
    // its auth vocabulary is not this handler's protection.
    if (!resultActedOn(body, m, calleeBody)) continue;
    if (hasAuth(calleeBody)) return true;
    if (delegatedAuth(content, calleeBody, calleeParam || paramName, bodies, seen, depth + 1)) return true;
  }
  return false;
}

/**
 * Router-level protection: `app.use(requireAuth)` / `router.use('/admin',
 * adminOnly)` before a route protects matching routes on the SAME receiver
 * registered after it. Path-scoped middleware (`router.use('/admin', auth)`)
 * only protects routes under that prefix — never sibling routes like `/billing`.
 */
function routerLevelAuthRules(content) {
  const rules = [];
  const re = /\b([A-Za-z_$][\w$]*)\s*\.\s*use\s*\(/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    const args = balancedArgs(content, re.lastIndex - 1);
    if (!hasAuth(args)) continue;
    const prefixMatch = /^\s*['"`]([^'"`]*)['"`]\s*,/.exec(args);
    let prefix = '';
    if (prefixMatch) {
      const raw = prefixMatch[1].trim().replace(/\/?\*.*$/, '').replace(/\/+$/, '');
      prefix = raw && raw !== '/' ? raw : '';
    }
    rules.push({ receiver: m[1], prefix, index: m.index });
  }
  return rules;
}

function isRouterAuthGuarded(rules, receiver, routePath, matchIdx) {
  for (const rule of rules) {
    if (matchIdx <= rule.index) continue;
    if (rule.receiver !== receiver) continue;
    if (!rule.prefix) return true;
    if (routePath === rule.prefix || routePath.startsWith(`${rule.prefix}/`)) return true;
  }
  return false;
}

/** Text between `(` at `open` and its matching `)`, capped at `cap` chars. */
function balancedArgs(content, open, cap = 4000) {
  let depth = 0;
  const end = Math.min(content.length, open + cap);
  for (let i = open; i < end; i += 1) {
    const ch = content[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && (depth -= 1) === 0) return content.slice(open + 1, i);
  }
  return content.slice(open + 1, end);
}

/**
 * A registration whose handler is a PARAMETER of the enclosing function —
 *
 *     public setNotFoundHandler(handler: Function, prefix?: string) {
 *       const router = express.Router();
 *       router.all('*path', handler as any);
 *
 * (nestjs/nest packages/platform-express/adapters/express-adapter.ts:171) — is
 * a framework adapter registering on behalf of the application. The adapter
 * cannot carry the auth check: whether `handler` is guarded is decided by
 * whoever passes it in. Reporting it as an unauthenticated route says "you
 * shipped an endpoint with no auth" about code that ships no endpoint.
 *
 * Precision: EVERY argument after the path must be a bare identifier (a TS
 * `as` cast allowed) that appears in a parameter list declared before the
 * registration. An inline `(req, res) => …`, a member expression
 * (`ctrl.list`), or a module-level `const handler = …` all still fire.
 */
const FN_PARAMS_RE = /(?<![\w$])\$*(?!if\b|for\b|while\b|switch\b|catch\b|with\b|return\b)[A-Za-z_][\w$]*\s*(?:<[^>]*>)?\s*\(([^()]*)\)\s*(?::\s*[^{;=()]+)?\s*\{/g;
const ARROW_PARAMS_RE = /\(([^()]*)\)\s*(?::\s*[^{;=()]+)?\s*=>/g;

function handlerIsForwardedParameter(content, callExpr, matchIdx) {
  const firstComma = callExpr.indexOf(',');
  if (firstComma === -1) return false;
  const args = callExpr
    .slice(firstComma + 1)
    .replace(/\)\s*$/, '')
    .split(',')
    .map((a) => a.trim().replace(/\s+as\s+[\s\S]*$/, '').trim());
  if (args.length === 0 || !args.every((a) => /^[A-Za-z_$][\w$]*$/.test(a))) return false;

  const declaredBefore = content.slice(0, matchIdx);
  const params = new Set();
  for (const re of [FN_PARAMS_RE, ARROW_PARAMS_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(declaredBefore)) !== null) {
      for (const raw of m[1].split(',')) {
        const name = raw.match(/^\s*(?:\.\.\.)?([A-Za-z_$][\w$]*)/);
        if (name) params.add(name[1]);
      }
    }
  }
  return args.every((a) => params.has(a));
}

// ─── scoped exemptions (precision, 2026-10-31 full scans of two platforms) ───

// A guard that admits only a caller on the same machine.
const LOOPBACK_GUARD_RE = /\b(?:isOnBoxCaller|isOnBox\w*|isLoopback\w*|loopbackOnly|onlyLoopback|requireLoopback|isLocalhost\w*|isLocalCaller|isLocalRequest|isInternalCaller|requireLocal\w*)\b|remoteAddress[^;\n]{0,80}(?:127\.0\.0\.1|::1|localhost)|(?:127\.0\.0\.1|::1)[^;\n]{0,80}remoteAddress/;
const LOOPBACK_HOST_RE = /['"`](?:127(?:\.\d{1,3}){3}|localhost|::1)['"`]/;
const ANY_HOST_RE = /['"`](?:0\.0\.0\.0|::|\d{1,3}(?:\.\d{1,3}){3}|[a-z][\w.-]*)['"`]/i;
// Routes that change what is deployed or running: "any process on the host"
// is a real exposure there, so loopback alone is reported (lower confidence).
const CONTROL_ROUTE_RE = /(?:^|[/_-])(?:deploy|rollback|restart|quarantine|promote|shutdown|reload|control|provision|migrate)(?:$|[/_:.-])/i;
// A path parameter that is itself the credential.
const TOKEN_PARAM_RE = /token|secret|signature/i;
// A call that compares, verifies or looks up a credential.
const COMPARE_FN_RE = /\b(?:timingSafeEqual|safeEqual|safeCompare|constantTimeEqual)\b|\b\w*(?:Token|Secret|Key|Signature|Credential)s?(?:Match(?:es)?|Equals?|Valid|Ok|Verified|Check)\b|\b(?:compare|match|equals?|verify|validate)\w*(?:Token|Secret|Key|Signature|Hmac)\w*\b/;
const CRED_WORD_RE = /auth|bearer|token|secret|signature|credential|apikey|api[-_]key|password/i;
const REJECT_RE = /\b(?:return|throw)\b|\bnext\s*\(\s*(?:new\s+)?[A-Za-z]/;
const PARAM_CHECK_FN_RE = /\b\w*(?:verify|compare|equal|match|valid|check|lookup|find|redeem|consume|resolve)\w*/i;
// Reasons "public by design" may state. A word count is not a safeguard; a
// recognised reason is greppable and reviewable. Anything else belongs in
// .gatetestignore, which is reviewed config rather than a free-text comment.
const READ_ONLY_REASON_RE = /\b(?:public read(?:-only)?|static assets?|usernames? are public)\b/i;
const ANY_METHOD_REASON_RE = /\b(?:health[- ]?check|webhook signature (?:is )?verified)\b/i;

// `// gatetest: public-by-design: <reason>`: the repo's own statement, on the handler, that it is open
// on purpose. It is read only from a real comment token (never a string or template), and the reason is
// REQUIRED: at least three DISTINCT words of three or more letters that are not stopwords or stand-ins.
const PUBLIC_ANNOTATION_RE = /\bgatetest:\s*public-by-design\s*:\s*(\S[^\n]*)/i;

/** Annotations with a substantive reason that sit in a real comment: [{ line, reason }] (1-based lines). */
function realPublicAnnotations(content, lines) {
  if (!/gatetest:\s*public-by-design/i.test(content)) return [];
  const masked = maskOf(content).split(/\r?\n/);
  const out = [];
  lines.forEach((text, i) => {
    const m = PUBLIC_ANNOTATION_RE.exec(text);
    if (!m || literalKindAt(lines, masked, i, m.index) !== 'comment') return;
    const reason = m[1].replace(/\*\/\s*$/, '').trim();
    if (reasonIsSubstantive(reason)) out.push({ line: i + 1, reason });
  });
  return out;
}

/** The annotation attached to a handler spanning `from`..`to` (its preceding comment block, its own lines), or null. */
const annotationBetween = (anns, from, to) => anns.find((a) => a.line >= from && a.line <= to) || null;


function isControlRoute(route) { return CONTROL_ROUTE_RE.test(route); }

/** Every comment in `text` (line and block), joined. */
function commentsIn(text) {
  return (text.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g) || []).join('\n');
}

/**
 * "public by design" is honoured only with a RECOGNISED reason on the same
 * comment line (READ_ONLY_REASON_RE for a non-mutating route, ANY_METHOD_REASON_RE
 * for any). A word count let `public by design, trust me ok` through; a bare
 * marker never suppresses. Justification: a small closed vocabulary can be
 * grepped and reviewed; free text cannot.
 */
function hasPublicByDesignReason(commentText, method = 'GET') {
  const re = /public[- ]by[- ]design/i;
  const mutating = MUTATING.has(String(method).toUpperCase());
  for (const line of commentText.split(/\r?\n/)) {
    if (!re.test(line)) continue;
    const rest = line.replace(re, ' ');
    if (ANY_METHOD_REASON_RE.test(rest)) return true;
    if (!mutating && READ_ONLY_REASON_RE.test(rest)) return true;
  }
  return false;
}

/** Comments removed (strings left), so a guard named in a comment is not a guard. */
function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/** The statement an `if (...)` guards: its braces, or up to the next `;`. */
function consequentAt(src, pos) {
  let i = pos;
  while (i < src.length && /\s/.test(src[i])) i += 1;
  if (src[i] === '{') {
    let depth = 0;
    for (let j = i; j < src.length; j += 1) {
      if (src[j] === '{') depth += 1;
      else if (src[j] === '}' && (depth -= 1) === 0) return src.slice(i, j + 1);
    }
    return src.slice(i, i + 400);
  }
  const semi = src.indexOf(';', i);
  return src.slice(i, semi === -1 ? i + 300 : Math.min(semi + 1, i + 400));
}

/** Variables assigned from an expression satisfying `test`. */
function assignedFrom(src, test) {
  const names = [];
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]*)/g;
  let m;
  while ((m = re.exec(src)) !== null) if (test(m[2])) names.push(m[1]);
  return names;
}

/**
 * Does some `if (<cond>)` in `text` hold a condition satisfying `condTest`
 * (directly, or through a variable assigned from `valueTest`) whose body
 * REJECTS (return / throw / next(err))? Enforcement is the result reaching a
 * rejecting branch; a call whose result is ignored, a const alias and a
 * comment all fail this.
 */
function gatesWithReject(text, condTest, valueTest) {
  const src = stripComments(text);
  const vars = valueTest ? assignedFrom(src, valueTest) : [];
  const ifRe = /\bif\s*\(/g;
  while (ifRe.exec(src) !== null) {
    const open = ifRe.lastIndex - 1;
    const cond = balancedArgs(src, open);
    const viaVar = vars.some((v) => new RegExp(`(?<![\\w$.])${v.replace(/\$/g, '\\$')}(?![\\w$])`).test(cond));
    if (!viaVar && !condTest(cond)) continue;
    if (REJECT_RE.test(consequentAt(src, open + cond.length + 2))) return true;
  }
  return false;
}

// The request's own Authorization header: `req.headers.authorization`, `headers['authorization']`,
// `headers.get('authorization')`.
const PRESENTED_CREDENTIAL_RE = /\bheaders\s*(?:\??\.\s*authorization\b|\[\s*['"`]authorization['"`]\s*\]|\??\.\s*get\s*\(\s*['"`]authorization['"`]\s*\))/i;
// A callee that names verifying, not parsing or logging (`tallrigAuth`, `checkBearer`, `verifyKey`).
const VERIFYING_CALLEE_RE = /auth|verif|check|valid|compar|equal|match|bearer|token|secret|signature|credential/i;
const DENIAL_BODY_RE = /\.status\s*\(\s*4\d\d|\.code\s*\(\s*4\d\d|sendStatus\s*\(\s*4\d\d|,\s*4\d\d\s*\)|\bunauthori[sz]ed\b|\bforbidden\b|\bnew\s+\w*Error\b|\bnext\s*\(\s*(?:new\b|err\w*|error\w*)/i;
/** A statement that DENIES: a return or throw of a 4xx response / error, never `next()` and never a success value. One definition for every gate shape. */
const isDenialStmt = (t, v) => /^\s*(?:return|throw)\b/.test(t) && !/\bnext\s*\(\s*\)/.test(t) && (isRejectionStmt(t) || DENIAL_BODY_RE.test(t) || (v !== undefined && takesVerdictStatus(t, v)));

/** `!v`, `!v.ok`, `v === false|null|undefined`, `v.ok === false`, `v.ok !== true`: the verdict FAILED. */
function isFailedVerdict(cond, v) {
  const x = `${escapeRe(v)}(?:\\??\\.[A-Za-z_$][\\w$]*)*`;
  const norm = cond.replace(/\s+/g, ' ').trim();
  return new RegExp(`^(?:!\\s*${x}|${x}\\s*(?:===?)\\s*(?:false|null|undefined)|${x}\\s*!==\\s*true)$`).test(norm);
}

/** The statement after a verdict is `if (<failed verdict>) <return|throw a refusal>`, with no else. */
function refusesFailedVerdict(code, stmt, v) {
  if (!stmt) return false;
  const [a, b] = stmt;
  const im = /^\s*if\s*\(/.exec(code.slice(a, b));
  if (!im) return false;
  const open = a + im[0].length - 1;
  const condLen = balancedArgs(code, open).length;
  if (!isFailedVerdict(code.slice(open + 1, open + 1 + condLen), v)) return false;
  if (/^\s*else\b/.test(code.slice(b, b + 12))) return false;
  const body = unbrace(code.slice(open + condLen + 2, b));
  const first = topStatements(body)[0];
  const stmtText = first ? body.slice(first[0], first[1]) : '';
  return isDenialStmt(stmtText, v);
}

/**
 * A middleware body that VERIFIES the request's Authorization header (#23574, rebuilt after the #9923
 * review): after statements that only read (no `if`, `return`, `throw`, `try` and no effectful call),
 * `const v = [await] fn(<header>, <something else>)`, where `fn` is named for verifying (not
 * `parseHeader`, `logIt`) and the other argument is not the header again, then the NEXT statement is
 * `if (<v failed>) return|throw <a 4xx / error>` with no else. A verdict computed and ignored, a
 * rejection on SUCCESS, an early `return next()`, and a denial inside `try` / `catch` are not matched.
 */
function headerVerifyingGuard(def) {
  const code = maskOf(def);
  if (!/^\s*\{/.test(code)) return false;
  const base = code.indexOf('{') + 1;
  const stmts = topStatements(code.slice(base, code.lastIndexOf('}'))).map(([a, b]) => [a + base, b + base]);
  for (let i = 0; i < stmts.length; i += 1) {
    const t = code.slice(stmts[i][0], stmts[i][1]);
    const d = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/.exec(t);
    if (d && VERIFYING_CALLEE_RE.test(d[2].split('.').pop())) {
      const open = stmts[i][0] + d[0].length - 1;
      const argText = balancedArgs(code, open);
      const tail = code.slice(open + argText.length + 2, stmts[i][1]).replace(/;/g, '');
      const raw = topArgs(balancedArgs(def, open));
      const hdr = raw.findIndex((x) => PRESENTED_CREDENTIAL_RE.test(x));
      if (hdr === -1) { if (/^\s*(?:if\b|return\b|throw\b|try\b|switch\b|for\b|while\b)/.test(t) || callsIn(t).some(callIsEffectful)) return false; continue; }
      // The other argument must be the EXPECTED value: a non-literal, credential-named identifier. A scheme literal or an options object (`parse(h, 'Bearer')`) only checks presence.
      const other = raw.filter((x, k) => k !== hdr && !/^\s*(?:['"`{[]|-?\d|true\b|false\b|null\b|undefined\b)/.test(x) && CRED_WORD_RE.test(x) && x.replace(/\s+/g, '') !== '' && x.replace(/\s+/g, '') !== raw[hdr].replace(/\s+/g, ''));
      if (!/\S/.test(tail) && hdr !== -1 && other.length > 0) return refusesFailedVerdict(code, stmts[i + 1], d[1]);
    }
    if (/^\s*(?:if\b|return\b|throw\b|try\b|switch\b|for\b|while\b)/.test(t) || callsIn(t).some(callIsEffectful)) return false;
  }
  return false;
}

// Globals whose calls do something (log, fetch) but verify nothing about a request.
const NON_VERIFYING_GLOBALS = new Set(['fetch', 'console', 'setTimeout', 'setInterval', 'JSON', 'Promise', 'Object', 'Array', 'Math', 'Date',
  'String', 'Number', 'Boolean', 'Error', 'Response', 'NextResponse', 'URL', 'Buffer', 'process', 'parseInt', 'parseFloat', 'structuredClone']);
/** `return`, `return null|false|undefined|void 0`, each with an optional `;`, nothing else. Read by hand: a regex with `\s*` on both sides of an optional group is cubic on a long whitespace run. */
const FALSY_RETURN_RE = {
  test(t) {
    const s = t.trim();
    if (!s.startsWith('return')) return false;
    let rest = s.slice(6).trimStart();
    const lit = ['null', 'false', 'undefined'].find((w) => rest.startsWith(w));
    if (lit) rest = rest.slice(lit.length);
    else if (rest.startsWith('void') && isSpaceCh(rest[4] || 'x') && rest.slice(4).trimStart().startsWith('0')) rest = rest.slice(4).trimStart().slice(1);
    rest = rest.trimStart();
    if (rest.startsWith(';')) rest = rest.slice(1).trimStart();
    return rest === '';
  },
};
const INPUT_TEST_RE = /===?|!==?|[<>]=?|\?|&&|\|\||\bin\b|\binstanceof\b/;

/** Identifier names in a parameter list, type annotations and defaults removed. */
function paramNames(params) {
  return new Set((params.replace(/:\s*[^,={}]+/g, '').replace(/=[^,]*/g, '').match(/[A-Za-z_$][\w$]*/g) || []));
}

/** Does `expr` read one of the tainted names (a bare identifier, not a property of something else)? */
function readsTainted(expr, tainted) {
  for (const n of tainted) if (new RegExp(`(?<![\\w$.])${escapeRe(n)}(?![\\w$])`).test(expr)) return true;
  return false;
}

/** `{ ... }` or a single statement starting at `pos`: [text of its statements, end offset]. */
function blockAt(code, pos) {
  let i = pos;
  while (/\s/.test(code[i] || '')) i += 1;
  if (code[i] !== '{') {
    const semi = code.indexOf(';', i);
    return [code.slice(i, semi === -1 ? code.length : semi + 1), semi === -1 ? code.length : semi + 1];
  }
  let depth = 0;
  for (let k = i; k < code.length; k += 1) {
    if (code[k] === '{') depth += 1;
    else if (code[k] === '}' && (depth -= 1) === 0) return [code.slice(i + 1, k), k + 1];
  }
  return [code.slice(i + 1), code.length];
}

const deniesOrFalsy = (t) => isDenialStmt(t) || /^\s*throw\b/.test(t) || FALSY_RETURN_RE.test(t);

/**
 * A reachable denial conditioned on input: an `if` whose condition reads a parameter (or a value derived from
 * one) and whose branch throws, denies, or returns a falsy verdict, or a `return` of a test of input
 * (`return req.headers.get('k') === KEY`). Nested functions are not entered (a throw there is never reached),
 * constant conditions read nothing, and a loop or switch is not decided, so it proves nothing.
 */
function scanVerifies(code, tainted) {
  for (const [a, b] of topStatements(code)) {
    const t = code.slice(a, b);
    const decl = /^\s*(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\})\s*=\s*([\s\S]*)$/.exec(t);
    if (decl && readsTainted(decl[3], tainted)) {
      for (const n of (decl[1] ? [decl[1]] : decl[2].split(',').map((x) => x.split(':').pop().trim()))) if (n) tainted.add(n);
    }
    const im = /^\s*if\s*\(/.exec(t);
    if (im) {
      const open = im[0].length - 1;
      const cond = balancedArgs(t, open);
      const [inner, end] = blockAt(t, open + cond.length + 2);
      const first = topStatements(inner)[0];
      if (readsTainted(cond, tainted) && first && deniesOrFalsy(inner.slice(first[0], first[1]))) return true;
      if (scanVerifies(inner, tainted)) return true;
      const rest = t.slice(end).replace(/^\s*else\b\s*/, (m) => (m.includes('else') ? '' : m));
      if (/^\s*else\b/.test(t.slice(end)) && scanVerifies(blockAt(rest, 0)[0], tainted)) return true;
      continue;
    }
    if (/^\s*try\s*\{/.test(t) && scanVerifies(blockAt(t, t.indexOf('{'))[0], tainted)) return true;
    const ret = /^\s*return\b\s*([\s\S]*)$/.exec(t);
    if (ret && readsTainted(ret[1], tainted) && INPUT_TEST_RE.test(ret[1])) return true;
  }
  return false;
}

/**
 * Does the repo's definition of a declared gate VERIFY something? Yes when it has a reachable denial conditioned on
 * input (`scanVerifies`), or it calls a function it cannot resolve inside the repo (an imported package, or a barrel
 * chain that leaves the repo: trusted, as a declaration is), or it calls a repo function that verifies. A log or a
 * `fetch`, a constant return, an empty body, `if (false)` and a throw in a nested function do not. Undecidable is no.
 */
function definitionVerifies(def, defIn, depth = 0, seen = new Set()) {
  const key = `${def.file}#${def.name}`;
  if (depth > 3 || seen.has(key)) return false;
  seen.add(key);
  const code = maskOf(def.body);
  let inner;
  if (/^\s*\{/.test(code)) inner = code.slice(code.indexOf('{') + 1, code.lastIndexOf('}'));
  else if (code.includes('=>')) inner = `return ${code.slice(code.indexOf('=>') + 2).split(/[;\n]/)[0]}`;
  else return false;
  const tainted = paramNames(def.params);
  if (scanVerifies(inner, tainted)) return true;
  const imported = importedLocals(def.text);
  for (const c of callsIn(inner)) {
    const root = c.chain[0];
    if (NON_VERIFYING_GLOBALS.has(root) || tainted.has(root) || (c.chain.length === 1 && root === def.name)) continue;
    const callee = defIn(def.file, def.text, root);
    if (callee === null) { if (imported.has(root)) return true; continue; }
    if (c.chain.length === 1 && definitionVerifies(callee, defIn, depth + 1, seen)) return true;
  }
  return false;
}

/** The declared gate names that count: a name whose definition IS in the repo and verifies nothing is dropped; a name defined outside the repo stays trusted by declaration. */
function usableGates(declared, kindOf) {
  if (declared.size === 0 || typeof kindOf.definitionOf !== 'function') return declared;
  return new Set([...declared].filter((n) => { const d = kindOf.definitionOf(n); return d === null || definitionVerifies(d, kindOf.definitionIn); }));
}

/**
 * Same-file middleware passed BY NAME before the handler (every argument but the path and the last): { kind: 'verified' }
 * when it verifies the Authorization header, { kind: 'declared', name } when it is a usable declared gate, else null.
 */
function middlewareProtects(content, callExpr, declared) {
  const masked = stripStringsAndComments(callExpr);
  const open = masked.indexOf('(');
  const all = open === -1 ? [] : topArgs(balancedArgs(masked, open));
  const args = all.slice(1, -1).map((a) => stripAsCast(a)).filter((a) => /^[A-Za-z_$][\w$]*$/.test(a));
  const fns = namedFunctionBodies(content);
  const gate = args.find((a) => declared.has(a));
  if (gate) return { kind: 'declared', name: gate };
  return args.some((a) => fns.has(a) && headerVerifyingGuard(fns.get(a))) ? { kind: 'verified' } : null;
}

/**
 * A handler (or call) text whose own function body verifies the Authorization header in place:
 * `(req, res) => { const a = verify(req.headers.authorization, token); if (!a.ok) return res.status(401).end(); ... }`.
 * It is `headerVerifyingGuard`'s structural proof (first effect is the verify, the next statement denies, no else,
 * nothing in try/catch), applied to the first function body in the text, so a handler is judged exactly like a
 * middleware passed by name.
 */
function verifiesHeaderInline(text) {
  const m = /(?:=>|\))\s*\{/.exec(maskOf(text));
  return m !== null && headerVerifyingGuard(text.slice(m.index + m[0].length - 1));
}

/** A credential compared/verified with the failure path rejecting. */
function credentialEnforced(text) {
  const isCompare = (t) => COMPARE_FN_RE.test(t) || (CRED_WORD_RE.test(t) && /[!=]==?/.test(t));
  return gatesWithReject(text, isCompare, isCompare) || verifiesHeaderInline(text);
}

const ENFORCES_RE = /\breturn\b|\bthrow\b|\bnext\s*\(\s*(?:new\s+\w+|err\w*|error\w*|e)\b|\bprocess\.exit\b/;
const PASSES_ON_RE = /\bnext\s*\(\s*(?:['"`]\w*['"`])?\s*\)/;
const exits = (body) => ENFORCES_RE.test(body) && !PASSES_ON_RE.test(body);

/**
 * Does the code after `v = <gate call>;` act on `v`: an `if` whose condition reads it and whose
 * consequent (or its else) leaves the handler? `if (!auth.ok) return ..`, `if (refused) return
 * refused`, `if (auth.ok) {..} else return ..`. One definition for both the inert-guard rule and
 * the one-hop delegation rule (KI 175).
 */
function resultEnforced(tail, v) {
  const word = v ? new RegExp(`\\b${escapeRe(v)}\\b`) : null;
  const ifs = /\bif\s*\(/g;
  let im;
  while (word && (im = ifs.exec(tail)) !== null) {
    const op = im.index + im[0].length - 1;
    const cond = balancedArgs(tail, op);
    if (!word.test(cond)) continue;
    const at = op + cond.length + 2;
    const body = consequentAt(tail, at);
    const afterBody = at + tail.slice(at).match(/^\s*/)[0].length + body.length;
    const elseM = /^\s*else\b\s*/.exec(tail.slice(afterBody, afterBody + 60));
    if (exits(body) || (elseM && exits(consequentAt(tail, afterBody + elseM[0].length)))) return true;
  }
  return false;
}

/**
 * A named guard counts only if failing it stops the handler. Three inert shapes
 * are blanked (offsets kept) before the auth vocabulary is applied:
 *
 *  1. A failure branch (`if (!guard()) ...`, `!==`, `=== false`) that cannot
 *     exit: it must contain `return`, `throw`, `next(err | new Error..)` or
 *     `process.exit`. `res.status(403).json(..)` / `.end()` count only when
 *     returned. A no-argument `next()` (or `next('route')`) hands the request on,
 *     so a branch that calls it is inert even if it also returns.
 *  2. The success form with an `else`: `if (guard()) { work } else { other }` --
 *     the else is the failure path and must itself exit.
 *  3. An expression-statement guard that is not returned:
 *     `guard() || res.status(403).end();`, `guard() ? a : res.status(403).end();`,
 *     `const ok = guard() ? true : res.status(403).end();`. Nothing stops the
 *     handler. `return guard() || res.status(403).end();` exits, so it stays a
 *     guard, and an `if (!(guard() || reject)) {}` is judged by shape 1.
 *
 * The success form without an else (`if (await isAdmin(req)) { work() }`) and
 * a failure branch with an else are left alone.
 */
function withoutInertGuards(text, guardKind = () => 'unresolved') {
  const FAILURE_COND_RE = /(?:^|[^=!<>&|])!(?!=)|!==?|===?\s*(?:false|null|undefined)\b/;
  const RESPONSE_RE = /\bres\.|\.status\s*\(|\.end\s*\(|\.send\w*\s*\(|\.json\s*\(|\bredirect\s*\(|\bthrow\b|\bc\.(?:text|json|body)\s*\(/;
  const isGuardName = (n) => AUTH_SIGNAL_RE.test(n) || LOOPBACK_GUARD_RE.test(n) || COMPARE_FN_RE.test(n);
  const chars = text.split('');
  const blank = (from, len) => { for (let i = from; i < from + len; i += 1) chars[i] = ' '; };

  // 3. expression-statement guards that nothing returns
  const exprRe = /((?:await\s+)?([A-Za-z_$][\w$.]*)\s*\((?:[^()]|\([^()]*\))*\))\s*(\|\||&&|\?(?![.?:]))([^;]*)/g;
  let m;
  while ((m = exprRe.exec(text)) !== null) {
    if (!isGuardName(m[2]) || !RESPONSE_RE.test(m[4])) continue;
    const stmt = text.slice(0, m.index).split(/[;{}\n]/).pop();
    if (/\breturn\s*$/.test(stmt) || /\b(?:if|while)\s*\(/.test(stmt)) continue;
    blank(m.index, m[1].length);
  }

  // 4. a VERDICT guard (its definition is in the repo and, on failure, returns
  // instead of throwing) whose result is assigned (`const auth = await
  // requireActor(..)`) or discarded is inert unless the result is tested and the
  // failure branch exits. Shapes 1-2 already judge a guard named in an `if`.
  const callRe = /(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*)?((?:await\s+)?([A-Za-z_$][\w$.]*)\s*\((?:[^()]|\([^()]*\))*\))\s*;/g;
  const pre = chars.join('');
  while ((m = callRe.exec(pre)) !== null) {
    // `resolve*Access` returns a level the handler branches on, not a verdict, so
    // the result need not gate the handler
    if (!isGuardName(m[3]) || /(?:^|\.)resolve\w*Access$/.test(m[3])) continue;
    // Only a guard whose definition we read and which returns a verdict is
    // judged here; one that throws / redirects / returns a Response stops the
    // handler by itself, and one we cannot read keeps counting (not judged).
    if (guardKind(m[3]) !== 'verdict') continue;
    const before = pre.slice(0, m.index).split(/[;{}\n]/).pop();
    if (/\b(?:return|if|while)\b/.test(before) || (!m[1] && /\S/.test(before))) continue;
    const v = m[1];
    const tail = pre.slice(m.index + m[0].length);
    const enforced = resultEnforced(tail, v);
    if (!enforced) blank(m.index, m[0].length - 1);
  }

  // 1 + 2. `if` guards, judged on the text with shape 3 already blanked
  const cur = chars.join('');
  const ifRe = /\bif\s*\(/g;
  while ((m = ifRe.exec(cur)) !== null) {
    const open = m.index + m[0].length - 1;
    const cond = balancedArgs(cur, open);
    if (!(AUTH_SIGNAL_RE.test(cond) || LOOPBACK_GUARD_RE.test(cond) || COMPARE_FN_RE.test(cond))) continue;
    const start = open + cond.length + 2;
    const body = consequentAt(cur, start);
    const afterIdx = start + cur.slice(start).match(/^\s*/)[0].length + body.length;
    const elseM = /^\s*else\b\s*/.exec(cur.slice(afterIdx, afterIdx + 60));
    if (FAILURE_COND_RE.test(cond)) {
      if (exits(body) || elseM) continue;
    } else {
      if (!elseM || /^if\b/.test(cur.slice(afterIdx + elseM[0].length, afterIdx + elseM[0].length + 3))) continue;
      if (exits(consequentAt(cur, afterIdx + elseM[0].length))) continue;
    }
    blank(open + 1, cond.length);
  }
  return chars.join('');
}

/** `hasAuth`: the strong vocabulary, or an enforced credential compare. */
function hasAuth(text) {
  return AUTH_SIGNAL_RE.test(text) || credentialEnforced(text);
}

/** A loopback guard whose result gates the handler. */
function loopbackEnforced(text) {
  const isGuard = (t) => LOOPBACK_GUARD_RE.test(t);
  return gatesWithReject(text, isGuard, isGuard);
}

/** Route middleware arguments (bare identifiers after the path). */
function bareArgs(callExpr) {
  const firstComma = callExpr.indexOf(',');
  if (firstComma === -1) return [];
  return callExpr.slice(firstComma + 1).replace(/\)\s*$/, '').split(',')
    .map((a) => a.trim().replace(/\s+as\s+[\s\S]*$/, '').trim())
    .filter((a) => /^[A-Za-z_$][\w$]*$/.test(a));
}

/**
 * An unguessable token in the URL path (`/handoff/:token`): the handler must
 * pass that parameter to a compare / verify / lookup call whose result reaches
 * a rejecting branch. Reading the parameter is not verifying it, and only
 * token / secret / signature names qualify (not :id, :key, :code, :ticket).
 */
function pathTokenVerified(routePath, handlerText) {
  const names = [...routePath.matchAll(/:([A-Za-z_]\w*)/g)].map((m) => m[1]).filter((n) => TOKEN_PARAM_RE.test(n));
  if (names.length === 0) return false;
  const text = handlerText.split(routePath).join(' ');
  return names.some((n) => {
    const word = new RegExp(`\\b${n}\\b`);
    const mentions = (t) => word.test(t) && PARAM_CHECK_FN_RE.test(t);
    return gatesWithReject(text, mentions, mentions);
  });
}

/**
 * A failure path that stops the request by ITSELF is one that throws. A
 * returned Response (or any returned value) stops nothing unless the caller
 * returns it, so it is a verdict. next/navigation's redirect / notFound / ...
 * throw; they are recognised by their import from it, never by name alone (a
 * local `redirect` that returns a value is a verdict).
 */
const THROWING_NAVIGATION = new Set(['redirect', 'permanentRedirect', 'notFound', 'unauthorized', 'forbidden']);

/** Local names bound to a throwing next/navigation helper in this file (aliases included). */
function navigationThrowers(content) {
  let statements;
  try { ({ statements } = readImports(content)); } catch { return []; }
  const out = [];
  for (const st of statements) {
    if (st.form !== 'import' || st.typeOnly || !/^next\/navigation(?:\.js)?$/.test(st.spec)) continue;
    for (const b of st.bindings) if (THROWING_NAVIGATION.has(b.imported)) out.push(b.local);
  }
  return out;
}

/**
 * Calls that are known never to throw and never to stop a request. DELIBERATELY
 * SMALL: a call in a guard's body that is not an in-repo definition proven
 * non-stopping and not on this list makes the guard `unresolved` (it counts as
 * a guard, as on main), so growing the list trades recall for nothing but
 * speed. (`find` / `findIndex` are left out: they are also ORM and store lookups.) Member calls match by their full dotted name, or (ARRAY_METHODS) by
 * the method name on any receiver.
 */
const SAFE_BUILTIN_CALLS = Object.freeze({
  bare: ['String', 'Number', 'Boolean', 'Error', 'Response'],
  dotted: ['JSON.stringify', 'Response.json', 'NextResponse.json', 'Object.keys', 'Object.entries', 'Array.isArray'],
  roots: ['console'],
  // Web API reads that return null rather than throw. Matched as `<receiver>.<holder>.get|has(..)`
  // on any receiver, and as `cookies().get|has(..)` / `headers().get|has(..)` when the
  // defining file imports cookies / headers from next/headers. NOT here, because they can
  // throw or reach a store: req.json(), req.formData(), jwt.verify, crypto.subtle.*, any
  // DB or session-store call.
  webReads: { holders: ['headers', 'cookies', 'searchParams'], methods: ['get', 'has'], nextHeaders: ['cookies', 'headers'] },
  arrayMethods: ['map', 'filter', 'some', 'every', 'includes', 'indexOf', 'join', 'slice', 'concat', 'push', 'flat', 'flatMap', 'reduce'],
});
const CALL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'async', 'void', 'new', 'super', 'import', 'delete', 'in', 'of', 'do', 'else', 'try', 'throw']);

/** Receiver chain of the call whose callee identifier starts at `idx` (`a.b.c(` -> ['a','b','c']; an unknown receiver is '?'). */
function calleeChain(code, idx, name) {
  const chain = [name];
  let i = idx;
  for (;;) {
    let j = i - 1;
    while (j >= 0 && /\s/.test(code[j])) j -= 1;
    if (code[j] === '?' && code[j - 1] !== undefined && code[j + 1] === '.') j += 1;
    if (code[j] !== '.') return chain;
    j -= 1;
    if (code[j] === '?') j -= 1;
    while (j >= 0 && /\s/.test(code[j])) j -= 1;
    if (code[j] === ')' || code[j] === ']') {
      const head = /\b(cookies|headers)\s*\(\s*\)\s*\)?\s*$/.exec(code.slice(0, j + 1));
      chain.unshift(head ? `${head[1]}()` : '?');
      return chain;
    }
    let k = j;
    while (k >= 0 && /[\w$]/.test(code[k])) k -= 1;
    if (k === j) return chain;
    chain.unshift(code.slice(k + 1, j + 1));
    i = k + 1;
  }
}

/** Every call in a masked body as [{ chain }] (control-flow keywords and the definition's own head excluded). */
function callsIn(code) {
  const out = [];
  const re = /([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    if (CALL_KEYWORDS.has(m[1]) && !/\.\s*$/.test(code.slice(0, m.index))) continue;
    out.push({ chain: calleeChain(code, m.index, m[1]) });
  }
  return out;
}

/** `cookies` / `headers` imported from next/headers in this file (aliases included, by imported name). */
function nextHeadersImports(content) {
  let statements;
  try { ({ statements } = readImports(content)); } catch { return []; }
  const out = [];
  for (const st of statements) {
    if (st.form !== 'import' || st.typeOnly || !/^next\/headers(?:\.js)?$/.test(st.spec)) continue;
    for (const b of st.bindings) if (SAFE_BUILTIN_CALLS.webReads.nextHeaders.includes(b.imported)) out.push(b.local);
  }
  return out;
}

const isSafeBuiltin = (chain, nextHeaders = []) => {
  const { holders, methods } = SAFE_BUILTIN_CALLS.webReads;
  if (chain.length === 1) return SAFE_BUILTIN_CALLS.bare.includes(chain[0]) || nextHeaders.includes(chain[0]);
  const [holder, method] = chain.slice(-2);
  if (methods.includes(method) && (holders.includes(holder) || (/\(\)$/.test(holder) && nextHeaders.includes(holder.slice(0, -2))))) return true;
  return SAFE_BUILTIN_CALLS.dotted.includes(chain.join('.')) || SAFE_BUILTIN_CALLS.roots.includes(chain[0])
    || SAFE_BUILTIN_CALLS.arrayMethods.includes(chain[chain.length - 1]);
};

/** Does a body throw or reject directly (or call a throwing next/navigation helper)? */
function throwsDirectly(code, definingContent) {
  if (/\bthrow\b|\bPromise\.reject\s*\(/.test(code)) return true;
  return navigationThrowers(definingContent).some((n) => new RegExp(`(?<![\\w$])${escapeRe(n)}\\s*\\(`).test(code));
}

/** An explicit failure return of a value: false / null / undefined / { ok: false } / a Response. */
const FAILURE_RETURN_RE = /\breturn\s+(?:false|null|undefined)\b|\breturn\s*;|\b(?:ok|success|authorized|allowed|authenticated)\s*:\s*false\b|\breturn\s+(?:await\s+)?(?:new\s+)?(?:Next)?Response\b/;

/**
 * What a guard does when it fails, read from its DEFINITION, found through the
 * one import graph (src/core/import-graph.js `edgesForFile`; binding names from
 * src/core/ts-tokens.js `readImports`). `verdict` must be PROVEN; everything
 * else is `unresolved`, which counts as a guard exactly as on main:
 *   'stops'      a throw, Promise.reject or next/navigation redirect / notFound / ...
 *                in the guard's body or in ANY resolved callee, whatever its name
 *   'verdict'    ONLY IF (a) the definition resolves in the repo, (b) it has an
 *                explicit failure return of a value (or inherits one from the
 *                guard it wraps), (c) every call in it is an
 *                in-repo definition itself proven `verdict`, or a SAFE_BUILTIN_CALLS
 *                entry, and (d) no package call or member call on an unresolved
 *                object appears in it or its callees
 *   'unresolved' anything else, including a cycle
 */
function makeGuardClassifier(projectRoot, files) {
  const fileSet = new Set(files);
  const ctx = { projectRoot, workspaces: workspacePackageMap(projectRoot) };
  const readCache = new Map();
  const bodiesCache = new Map();
  const memo = new Map();
  const read = (f) => {
    if (!readCache.has(f)) {
      let t = null;
      try { t = fs.readFileSync(f, 'utf-8'); } catch { /* unreadable: unresolved */ }
      readCache.set(f, t);
    }
    return readCache.get(f);
  };
  const bodiesOf = (f, text) => {
    if (!bodiesCache.has(f)) bodiesCache.set(f, new Map(namedFunctionBodies(text)));
    return bodiesCache.get(f);
  };
  const importedFrom = (file, content, name) => {
    let statements;
    try { ({ statements } = readImports(content)); } catch { return null; }
    let binding = null;
    const st = statements.find((x) => x.form === 'import' && !x.typeOnly && x.bindings.some((b) => { if (b.local === name) binding = b; return b.local === name; }));
    if (!st) return null;
    const edge = edgesForFile(file, fileSet, ctx).find((e) => e.line >= st.line && e.line <= st.endLine);
    return edge ? { target: edge.to, name: binding.imported || name } : null;
  };
  const targetOfStatement = (file, st) => {
    const edge = edgesForFile(file, fileSet, ctx).find((e) => e.line >= st.line && e.line <= st.endLine);
    return edge ? edge.to : null;
  };
  // Where `name` is defined: this file, the file an import resolves to, or, through `export { x as name } from`
  // and `export * from` barrels, the file behind them (bounded depth; null when the chain leaves the repo).
  const locate = (file, content, name, depth = 0) => {
    if (depth > 5) return null;
    if (bodiesOf(file, content).get(name) !== undefined) return { file, text: content, name };
    const imp = importedFrom(file, content, name);
    if (imp) {
      const text = read(imp.target);
      if (text === null) return null;
      return locate(imp.target, text, imp.name, depth + 1);
    }
    let statements;
    try { ({ statements } = readImports(content)); } catch { return null; }
    for (const st of statements) {
      if (st.form !== 'export-from' || st.typeOnly) continue;
      const b = st.star ? null : st.bindings.find((x) => x.local === name && !x.typeOnly);
      if (!st.star && !b) continue;
      const target = targetOfStatement(file, st);
      const text = target ? read(target) : null;
      const hit = text === null ? null : locate(target, text, st.star ? name : b.imported, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  const classify = (file, content, name, active) => {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) return 'unresolved';
    const def = locate(file, content, name);
    if (!def) return 'unresolved';
    const body = bodiesOf(def.file, def.text).get(def.name);
    if (body === undefined) return 'unresolved';
    const key = `${def.file}#${def.name}`;
    if (memo.has(key)) return memo.get(key);
    if (active.has(key)) return 'unresolved';
    const code = maskOf(body);
    let kind;
    if (throwsDirectly(code, def.text)) kind = 'stops';
    else {
      active.add(key);
      const kinds = callsIn(code).filter((c) => !isSafeBuiltin(c.chain, nextHeadersImports(def.text)))
        .map((c) => (c.chain.length === 1 && c.chain[0] !== def.name ? classify(def.file, def.text, c.chain[0], active) : 'unresolved'));
      active.delete(key);
      if (kinds.includes('stops')) kind = 'stops';
      else if (kinds.includes('unresolved')) kind = 'unresolved';
      // every callee proven `verdict`: a wrapper inherits it; with no callee to inherit from the body needs its own failure return
      else kind = kinds.length > 0 || FAILURE_RETURN_RE.test(code) ? 'verdict' : 'unresolved';
    }
    // a result reached through a cycle depends on the path; only top-level results are cached
    if (active.size === 0) memo.set(key, kind);
    return kind;
  };
  // A project-local function is a GATE only in two exact shapes. (1) Its masked
  // definition opens with a VERIFIED auth read (an imported recognised auth
  // call, awaited) and refuses on its negation (`refusesOnAuth`); a header-presence
  // check is not verification. (2) It delegates: its first effectful statement is one of
  // the handler-side shapes (`leadingGateCall`) calling a recognised guard or
  // another proven gate. Anything else (a throw on a bad body, a 403 in a log
  // line, an unreachable refusal) proves nothing.
  const provesGate = (file, content, name, depth = 0, seen = new Set()) => {
    if (depth > 3 || !/^[A-Za-z_$][\w$]*$/.test(name)) return false;
    const def = locate(file, content, name);
    if (!def) return false;
    const body = bodiesOf(def.file, def.text).get(def.name);
    const key = `${def.file}#${def.name}`;
    if (body === undefined || seen.has(key)) return false;
    seen.add(key);
    const code = maskOf(body);
    const params = paramListOf(def.text, def.name);
    if (refusesOnAuth(code, params, { refusers: navigationRefusers(def.text), imported: importedLocals(def.text) })) return true;
    const inner = (n) => classify(def.file, def.text, n, new Set());
    return leadingGateCall(code, code.indexOf('{') + 1, params,
      (n) => n !== def.name && (AUTH_SIGNAL_RE.test(n) || provesGate(def.file, def.text, n, depth + 1, seen)), inner, { inDefinition: true }) !== null;
  };
  return (file, content) => {
    const kindOf = (name) => classify(file, content, name, new Set());
    kindOf.provesGate = (name) => provesGate(file, content, name);
    // The repo's own definition of `name` (this file, or the file its import resolves to), or null when it is not in the repo.
    const defIn = (f, text, name) => {
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
      const def = locate(f, text, name);
      const body = def ? bodiesOf(def.file, def.text).get(def.name) : undefined;
      return body === undefined ? null : { ...def, body, params: paramListOf(def.text, def.name) };
    };
    kindOf.definitionOf = (name) => defIn(file, content, name);
    kindOf.definitionIn = defIn;
    kindOf.provesGateFrom = (f, c, name) => provesGate(f, c, name);
    // Where `name` is defined, for a call in `file`: this file, or the repo file it is imported from.
    kindOf.locateFrom = (f, c, name) => {
      const def = locate(f, c, name);
      const body = def ? bodiesOf(def.file, def.text).get(def.name) : undefined;
      return body === undefined ? null : { file: def.file, text: def.text, name: def.name, body };
    };
    return kindOf;
  };
}

// A cookie read proves a session only when something session-shaped is named.
const SESSIONISH_RE = /['"`][\w.-]*(?:session|token|auth|jwt|sid)[\w.-]*['"`]/i;

/**
 * The route delegates to a function defined in ANOTHER file of the repo
 * (`return revalidate(req)`, `const user = await getUser()`), and that
 * function does the auth or secret check. Found through the one import graph
 * (the guard classifier's `locateFrom`); the callee must itself carry the
 * auth vocabulary AND enforcing shape (`hasAuth`), judged on its own masked
 * text. A bare `cookies()` read counts only with a session-shaped name. Two
 * hops at most; a callee that does not check, however it is named, protects
 * nothing.
 */
function importedCalleeAuth(kindOf, file, content, handlerBody, seen = new Set(), depth = 0) {
  if (depth >= 2 || typeof kindOf.locateFrom !== 'function') return false;
  for (const { chain } of callsIn(maskOf(handlerBody))) {
    if (chain.length !== 1 || isSafeBuiltin(chain)) continue;
    // A callee NAMED like a guard is judged by its definition and by what the
    // handler does with its result (withoutInertGuards); a discarded verdict
    // must not become protection here.
    if (AUTH_SIGNAL_RE.test(chain[0]) || LOOPBACK_GUARD_RE.test(chain[0]) || COMPARE_FN_RE.test(chain[0])) continue;
    const def = kindOf.locateFrom(file, content, chain[0]);
    if (!def || (depth === 0 && def.file === file)) continue;
    const key = `${def.file}#${def.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // A callee that REFUSES for its caller is a gate: its placement and the use of
    // its result are judged by the gate machinery, never by this delegation.
    if (kindOf.provesGateFrom(file, content, chain[0])) continue;
    // Two proofs only, both read off the callee's own text: an enforced
    // credential compare (`secret !== process.env.X` rejecting), or a read of a
    // session-named cookie that is then verified. A name, a status literal or a
    // bare vocabulary hit is the gate machinery's business, not this one's.
    const text = stripComments(def.body);
    if (credentialEnforced(text) && /\b(?:process\.env|env)\.[A-Z0-9_]*(?:SECRET|TOKEN|KEY)[A-Z0-9_]*\b/.test(text)) return true;
    const readsSessionCookie = /\bcookies\s*\(\)|\bcookieStore\b/.test(text) && SESSIONISH_RE.test(text);
    if (readsSessionCookie && /\b(?:verifyToken|verifyJwt|jwt\.verify|verifySession|getSession|getServerSession|validateToken|decrypt)\s*\(/.test(text)) return true;
    if (importedCalleeAuth(kindOf, def.file, def.text, def.body, seen, depth + 1)) return true;
  }
  return false;
}

// ─── environment-gated Python routers ──────────────────────────────────────
//
//     if settings.FASTAPI_ENV == "development":
//         api_router.include_router(private.router)
//
// A router mounted ONLY when the environment names a development tier does not
// exist in production: there is no endpoint to protect. The gate must be an
// `if`/`elif` line indented LESS than the include, comparing an environment-
// shaped name with a development literal (`==` / `in`), or with `production`
// (`!=` / `not in`). Every include of the stem must be gated; one plain
// include elsewhere keeps it reported.
const ENV_NAME_RE = /\b\w*(?:env|environment|mode|stage|debug)\w*\b/i;
const DEV_LITERAL_RE = /['"](?:local|dev|development|debug|test|testing)['"]/i;
const PROD_LITERAL_RE = /['"](?:prod|production)['"]/i;

function isDevOnlyCondition(cond) {
  if (!ENV_NAME_RE.test(cond)) return false;
  if (/\bnot\s+in\b|!=/.test(cond)) return PROD_LITERAL_RE.test(cond) && !DEV_LITERAL_RE.test(cond);
  if (/==|\bin\b/.test(cond)) return DEV_LITERAL_RE.test(cond) && !PROD_LITERAL_RE.test(cond);
  return /^\s*(?:\w+\.)*debug\s*$/i.test(cond);
}

/** Stems of Python routers that the app includes only under a development-only `if`. */
function envGatedRouterStems(pyFiles) {
  const gated = new Map();
  for (const { content } of pyFiles) {
    if (typeof content !== 'string' || !content.includes('include_router')) continue;
    const lines = content.split(/\r?\n/);
    lines.forEach((line, i) => {
      const inc = /\.include_router\s*\(\s*([\w.]+)\.router\b/.exec(line);
      if (!inc) return;
      const stem = inc[1].split('.').pop();
      const indent = line.match(/^\s*/)[0].length;
      let ok = false;
      for (let j = i - 1; j >= 0; j -= 1) {
        if (!lines[j].trim() || lines[j].trim().startsWith('#')) continue;
        const ind = lines[j].match(/^\s*/)[0].length;
        if (ind >= indent) continue;
        const cond = /^\s*(?:if|elif)\s+(.+?):\s*(?:#.*)?$/.exec(lines[j]);
        ok = cond !== null && isDevOnlyCondition(cond[1]);
        break;
      }
      gated.set(stem, (gated.get(stem) ?? true) && ok);
    });
  }
  return new Set([...gated].filter(([, ok]) => ok).map(([stem]) => stem));
}

/** A literal text as a RegExp source (a gate name may contain `$`). */
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Names that VERIFY a session. `decode*` / `parse*` only read a token and prove nothing.
const VERIFYING_SESSION_RE = /^(?:getSession|getServerSession|auth|currentUser)$/;

/** Local names under which a file imports next/navigation's `unauthorized` / `forbidden` (the only calls that refuse by themselves). */
function navigationRefusers(content) {
  let statements;
  try { ({ statements } = readImports(content)); } catch { return []; }
  const out = [];
  for (const st of statements) {
    if (st.form !== 'import' || st.typeOnly || !/^next\/navigation(?:\.js)?$/.test(st.spec)) continue;
    for (const b of st.bindings) if (b.imported === 'unauthorized' || b.imported === 'forbidden') out.push(b.local);
  }
  return out;
}

/** Local names a file imports (type-only imports excluded). */
function importedLocals(content) {
  let statements;
  try { ({ statements } = readImports(content)); } catch { return new Set(); }
  const out = new Set();
  for (const st of statements) {
    if (st.typeOnly) continue;
    for (const b of st.bindings) out.add(b.local);
  }
  return out;
}

/** Top-level `,`-separated parts of a masked argument list. */
function topArgs(args) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < args.length; i += 1) {
    if ('([{'.includes(args[i])) depth += 1;
    else if (')]}'.includes(args[i])) depth -= 1;
    else if (args[i] === ',' && depth === 0) { parts.push(args.slice(from, i)); from = i + 1; }
  }
  parts.push(args.slice(from));
  return parts.map((x) => x.trim());
}

/** Is `init` an object literal with its own top-level `status: 401|403`? Nested objects do not count. */
function initHasRefusalStatus(init) {
  if (!init || init[0] !== '{') return false;
  let depth = 0;
  let flat = '';
  for (const ch of init) {
    if ('([{'.includes(ch)) { depth += 1; if (depth === 1) flat += ch; continue; }
    if (')]}'.includes(ch)) { depth -= 1; if (depth === 0) flat += ch; continue; }
    if (depth === 1) flat += ch;
  }
  return /[{,]\s*status\s*:\s*40[13]\s*(?=[,}])/.test(flat);
}

/**
 * A returned refusal is a Response whose INIT argument (the second) is an object
 * literal with `status: 401|403`, or `unauthorized()` / `forbidden()` imported
 * from next/navigation: never a plain object, another call, or a status in the body.
 */
function returnsRefusal(t, refusers) {
  const m = /^\s*return\s+(?:await\s+)?/.exec(t);
  if (!m) return false;
  const expr = t.slice(m[0].length).replace(/[\s;]+$/, '');
  const named = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(expr);
  if (named) return refusers.includes(named[1]);
  const call = /^(?:new\s+(?:Next)?Response|(?:Next)?Response\.json)\s*\(/.exec(expr);
  if (!call) return false;
  const args = balancedArgs(expr, call[0].length - 1);
  return call[0].length + args.length + 1 === expr.length && initHasRefusalStatus(topArgs(args)[1]);
}

const isRefusalStmt = (t, refusers) => /^\s*throw\b/.test(t)
  || returnsRefusal(t, refusers)
  || ((m) => Boolean(m) && refusers.includes(m[1]))(/^\s*([A-Za-z_$][\w$]*)\s*\(\s*\)\s*;?\s*$/.exec(t));

const IDENTITY_PROP_RE = /^(?:user|id|userId|uid|sub|email|session)$/;

/**
 * `<NEG>`: an `||` of `!v`, `!v.prop` / `!v?.prop` chains, and `v == null` /
 * `=== null` / `=== undefined`. Nothing else. A property term counts only beside
 * a bare `!v` / `v == null` term, or when its LAST segment is identity-shaped:
 * `!s.theme` alone is not a gate.
 */
function isNegation(cond, v) {
  if (/[()&]|\?(?!\.)/.test(cond)) return false;
  const x = escapeRe(v);
  const bare = new RegExp(`^(?:!\\s*${x}|${x}\\s*(?:==|===)\\s*(?:null|undefined))$`);
  const prop = new RegExp(`^!\\s*${x}((?:\\??\\.[A-Za-z_$][\\w$]*)+)$`);
  const parts = cond.split('||').map((t) => t.trim());
  const hasBare = parts.some((t) => bare.test(t));
  return parts.every((t) => {
    if (bare.test(t)) return true;
    const m = prop.exec(t);
    return Boolean(m) && (hasBare || IDENTITY_PROP_RE.test(m[1].split('.').pop()));
  });
}

/** `if (<NEG of v>) <refuse>` where <refuse> is one statement or a block whose first statement is. */
function negatedRefusal(code, stmt, v, refusers) {
  if (!stmt) return false;
  const [a, b] = stmt;
  const im = /^\s*if\s*\(/.exec(code.slice(a, b));
  if (!im) return false;
  const open = a + im[0].length - 1;
  const condLen = balancedArgs(code, open).length;
  const cond = code.slice(open + 1, open + 1 + condLen);
  if (!isNegation(cond, v)) return false;
  let bs = open + condLen + 2;
  while (bs < b && /\s/.test(code[bs])) bs += 1;
  const first = code[bs] === '{'
    ? topStatements(code.slice(bs + 1, Math.max(bs + 1, code.lastIndexOf('}', b))))[0]
    : [0, b - bs];
  if (!first) return false;
  const base = code[bs] === '{' ? bs + 1 : bs;
  return isRefusalStmt(code.slice(base + first[0], base + first[1]), refusers);
}

/**
 * Does a MASKED helper body refuse on a verified auth read? One opening shape,
 * after statements that do nothing: `const|let s = await A(..)` with A an
 * imported, unshadowed recognised auth call, then `if (<NEG of s>) <refuse>`.
 * A header-presence check (`req.headers.get('authorization')`) verifies nothing
 * and is not a gate. An earlier `if`, `return` or effectful call disqualifies it.
 */
function refusesOnAuth(code, params, ctx) {
  if (!/^\s*\{/.test(code)) return false;
  const base = code.indexOf('{') + 1;
  const stmts = topStatements(code.slice(base, code.lastIndexOf('}'))).map(([a, b]) => [a + base, b + base]);
  for (let i = 0; i < stmts.length; i += 1) {
    const t = code.slice(stmts[i][0], stmts[i][1]);
    if (/^\s*(?:if\s*\(|return\b|throw\b)/.test(t)) return false;
    const d = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(await\s+)/.exec(t);
    if (d) {
      const rhs = t.slice(d[0].length).replace(/;\s*$/, '');
      const call = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/.exec(rhs);
      const wholeCall = call && balancedArgs(rhs, call[0].length - 1).length + call[0].length + 1 === rhs.trim().length;
      const head = wholeCall ? call[1].split('.')[0] : '';
      if (wholeCall && ctx.imported.has(head) && !shadowed(head, params, code)
        && (AUTH_SIGNAL_RE.test(call[1]) || VERIFYING_SESSION_RE.test(call[1]))) {
        return negatedRefusal(code, stmts[i + 1], d[1], ctx.refusers);
      }
    }
    if (callsIn(t).some(callIsEffectful)) return false;
  }
  return false;
}

/** Top-level statements of a masked body as [start, end) offsets. */
function topStatements(code) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    const closes = ch === '}' && depth === 0 && !/^\s*(?:else|catch|finally)\b/.test(code.slice(i + 1, i + 12));
    if ((ch === ';' && depth === 0) || closes) {
      if (/\S/.test(code.slice(start, i + 1))) out.push([start, i + 1]);
      start = i + 1;
    }
  }
  if (/\S/.test(code.slice(start))) out.push([start, code.length]);
  return out;
}

const BENIGN_CALL_RE = /^(?:URL|URLSearchParams|parseInt|parseFloat|Date|JSON\.parse|Object\.\w+|Math\.\w+)$|\.(?:get|has|json|text|formData|trim|toLowerCase|split|startsWith|endsWith)$/;
const callIsEffectful = (c) => !isSafeBuiltin(c.chain) && !BENIGN_CALL_RE.test(c.chain.join('.'));
const PURE_ARG_RE = /^(?:[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)*|-?\d+(?:\.\d+)?|(["'])\s*\1)$/;

/** Gate arguments: the handler's own request first, then identifiers, member reads and literals; no call, no await. */
function argsPure(args, param) {
  const parts = args.split(',').map((x) => x.trim());
  return parts[0] === param && parts.every((x) => PURE_ARG_RE.test(x));
}

/** The one statement allowed to follow `const r = await G(req)`: a positive test of r that returns r itself, with no else. */
function resultReturned(code, stmts, i, v) {
  const next = stmts[i + 1];
  if (!next) return false;
  const r = escapeRe(v);
  const re = new RegExp(`^\\s*if\\s*\\(\\s*(?:${r}\\s+instanceof\\s+(?:Next)?Response|${r})\\s*\\)\\s*(?:return\\s+${r}\\s*;?|\\{\\s*return\\s+${r}\\s*;?\\s*\\})\\s*;?\\s*$`);
  return re.test(code.slice(next[0], next[1])) && !/^\s*else\b/.test(code.slice(next[1]));
}

/** Parameter list text of the function `name` defined in `text` ('' when not found). */
function paramListOf(text, name) {
  const n = escapeRe(name);
  const m = new RegExp(`function\\s*\\*?\\s*${n}\\s*\\(|(?:const|let|var)\\s+${n}\\s*=\\s*(?:async\\s*)?\\(`).exec(text);
  return m ? paramListAt(text, m.index + m[0].length - 1) : '';
}

/** Is `name` rebound by a parameter, a declaration or a destructuring in this scope? A shadowed name is not the imported gate. */
function shadowed(name, params, code) {
  const n = escapeRe(name);
  if (new RegExp(`(?<![\\w$.])${n}(?![\\w$])`).test(params)) return true;
  return new RegExp(`\\b(?:const|let|var|function|class)\\s+${n}(?![\\w$])|\\b(?:const|let|var)\\s*[\\[{][^=;]*(?<![\\w$.])${n}(?![\\w$])|(?<![\\w$.])${n}\\s*=(?![=>])`).test(code);
}

/** A returned or thrown rejection: `throw`, a Response with a 4xx status, or a call whose first argument is a literal 4xx status (`refuse(403, ..)`). */
function isRejectionStmt(t) {
  if (/^\s*throw\b/.test(t)) return true;
  // The returned expression, without trailing whitespace and one closing `;` (trimmed by hand: a lazy `[\s\S]*?;?\s*$` is quadratic on a long whitespace run).
  const head = /^\s*return\s+(?:await\s+)?(?:new\s+)?/.exec(t);
  if (!head) return false;
  let expr = t.slice(head[0].length).trimEnd();
  if (expr.endsWith(';')) expr = expr.slice(0, -1);
  return /^[A-Za-z_$][\w$.]*\s*\(\s*4\d\d\s*[,)]/.test(expr) || /\bstatus\s*:\s*4\d\d\b/.test(expr);
}

/**
 * A bare `if (<cond>) <rejection>` (no else) ahead of a gate's own auth read, as in
 * `if (!sameOriginWrite(req)) return siteAnswer(403, ..)`. It can only turn a caller away, never
 * admit one, so it does not disqualify the gate that follows. Its body must reject: a plain
 * success value returned early (`if (isPublic) return { ok: true }`) is a bypass and does not match.
 */
function isRejectingPrecondition(t) {
  const im = /^\s*if\s*\(/.exec(t);
  if (!im) return false;
  const condLen = balancedArgs(t, im[0].length - 1).length;
  const rest = t.slice(im[0].length + condLen + 1).trim();
  if (/\belse\b/.test(rest)) return false;
  const body = rest.startsWith('{') ? unbrace(rest) : rest;
  return topStatements(body).length === 1 && isRejectionStmt(body);
}

/**
 * The gate call that opens a body, or null. After the benign reads, the FIRST
 * statement must be exactly one of: `return [await] G(req, ..)`;
 * `const|let r = await G(req, ..)` followed by `if (r instanceof Response) return r;`
 * or `if (r) return r;`; or a bare `await G(req, ..);` where G throws. Returns { name, at }.
 */
function leadingGateCall(code, from, params, isGate, kindOf, opts = {}) {
  const param = firstParamName(params);
  if (!param) return null;
  const stmts = topStatements(code.slice(from)).map(([a, b]) => [a + from, b + from]);
  for (let i = 0; i < stmts.length; i += 1) {
    const [a, b] = stmts[i];
    const t = code.slice(a, b);
    const m = /^\s*(?:(return)\s+|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*)?(await\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(t);
    if (m && isGate(m[4])) {
      if (shadowed(m[4], params, code)) return null;
      const open = a + m[0].length - 1;
      const args = balancedArgs(code, open);
      const close = open + args.length + 1;
      if (code[close] !== ')' || /\S/.test(code.slice(close + 1, b).replace(/;/g, '')) || !argsPure(args, param)) return null;
      const hit = { name: m[4], at: a + m[0].lastIndexOf(m[4]) };
      if (m[1]) return hit;
      // A gate DEFINITION may call a sync verdict gate (`const o = requireOwner(req); if (o instanceof Response) return o;`)
      if (m[2]) return (m[3] || opts.inDefinition) && resultReturned(code, stmts, i, m[2]) ? hit : null;
      return m[3] && !opts.inTry && kindOf(m[4]) === 'stops' ? hit : null;
    }
    // `try { const g = await gate(req); if (g instanceof Response) return g; ... } catch`: the gate leads the try body.
    // A THROWING gate is not accepted inside it (the catch may swallow the denial); a returned verdict is.
    if (/^\s*try\s*\{/.test(t)) {
      const open = a + t.indexOf('{');
      let depth = 0;
      let close = -1;
      for (let k = open; k < b && close === -1; k += 1) {
        if (code[k] === '{') depth += 1;
        else if (code[k] === '}' && (depth -= 1) === 0) close = k;
      }
      return close === -1 ? null : leadingGateCall(code.slice(0, close), open + 1, params, isGate, kindOf, { ...opts, inTry: true });
    }
    if (opts.inDefinition && isRejectingPrecondition(t)) continue;
    if (callsIn(t).some(callIsEffectful)) return null;
  }
  return null;
}

// An in-repo gate whose NAME is not a guard name (`admitSiteWrite(req, id)`):
// proven by its definition, then rewritten to a guard-shaped name and judged by
// the same shape rules as a named guard. Only the exact opening shapes of
// `leadingGateCall` are rewritten; everything else stays unprotected.
const PROVEN_GATE_PREFIX = 'requireAuth_GT_';
function withProvenGates(text, kindOf, params, declared = new Set(), onDeclared = () => {}) {
  if (typeof kindOf.provesGate !== 'function') return text;
  const code = stripStringsAndComments(text);
  const from = /^\s*\{/.test(code) ? code.indexOf('{') + 1 : 0;
  const g = leadingGateCall(code, from, params, (n) => !AUTH_SIGNAL_RE.test(n) && kindOf.provesGate(n), kindOf)
    || (declared.size > 0 ? leadingDeclaredGate(code, from, params, declared, kindOf) : null);
  if (g && g.declared) onDeclared(g.name);
  return g ? text.slice(0, g.at) + PROVEN_GATE_PREFIX + text.slice(g.at) : text;
}

/** The result test that follows `const v = G(..)` for a DECLARED gate: `v instanceof Response`, `!v`, `!v.ok`, `v === null|false`, or `v` itself, then a return or throw, no else. */
function declaredVerdictGates(code, stmts, i, v) {
  const next = stmts[i + 1];
  if (!next) return false;
  const t = code.slice(next[0], next[1]);
  const im = /^\s*if\s*\(/.exec(t);
  if (!im) return false;
  const open = next[0] + im[0].length - 1;
  const condLen = balancedArgs(code, open).length;
  const cond = code.slice(open + 1, open + 1 + condLen).replace(/\s+/g, ' ').trim();
  const x = escapeRe(v);
  const positive = new RegExp(`^(?:${x}|${x}\\s+instanceof\\s+(?:Next)?Response)$`).test(cond);
  if (!positive && !isFailedVerdict(cond, v)) return false;
  if (/^\s*else\b/.test(code.slice(next[1], next[1] + 12))) return false;
  const body = unbrace(code.slice(open + condLen + 2, next[1]));
  const first = topStatements(body)[0];
  const head = first ? body.slice(first[0], first[1]) : '';
  // A positive test must hand the verdict back (`return r`); a failure test must DENY (same rule as a named guard).
  return positive ? new RegExp(`^\\s*return\\s+(?:await\\s+)?${x}(?![\\w$])`).test(head) : isDenialStmt(head);
}

/**
 * A gate the repo DECLARES (`modules.authBypass.gates`): it counts only as the first effectful
 * statement of the handler, called with the request (or a value read from it) among its arguments,
 * and only when its result gates the response: `return G(req, ..)`; `const r = [await] G(..)` followed
 * by `if (r) return r` / `if (r instanceof Response) return r` / `if (!r) return ..` / `if (!r.ok) return ..`;
 * or a bare `await G(req)` that the repo proves throws. A name in the list that is merely called
 * later, inside a branch, in a try, or whose result is ignored protects nothing.
 */
function leadingDeclaredGate(code, from, params, declared, kindOf) {
  const param = firstParamName(params);
  if (!param) return null;
  const stmts = topStatements(code.slice(from)).map(([a, b]) => [a + from, b + from]);
  for (let i = 0; i < stmts.length; i += 1) {
    const [a, b] = stmts[i];
    const t = code.slice(a, b);
    const m = /^\s*(?:(return)\s+|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*)?(await\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(t);
    if (m && declared.has(m[4])) {
      if (shadowed(m[4], params, code)) return null;
      const open = a + m[0].length - 1;
      const args = balancedArgs(code, open);
      const close = open + args.length + 1;
      if (code[close] !== ')' || /\S/.test(code.slice(close + 1, b).replace(/;/g, ''))) return null;
      if (!new RegExp(`(?<![\\w$.])${escapeRe(param)}(?![\\w$])`).test(args)) return null;
      const hit = { name: m[4], at: a + m[0].lastIndexOf(m[4]), declared: true };
      if (m[1]) return hit;
      if (m[2]) return declaredVerdictGates(code, stmts, i, m[2]) ? hit : null;
      return m[3] && kindOf(m[4]) === 'stops' ? hit : null;
    }
    if (callsIn(t).some(callIsEffectful)) return null;
  }
  return null;
}
/** The classifier as the shape rules see it: a rewritten gate name is looked up by its real name. */
function unwrapGateKind(kindOf) {
  const f = (name) => kindOf(name.startsWith(PROVEN_GATE_PREFIX) ? name.slice(PROVEN_GATE_PREFIX.length) : name);
  return f;
}

/**
 * Offset of a function declaration's body brace after its parameter list. A return type annotation
 * may itself hold braces (`: Promise<{ keys: string[] } | Response> {`, `: { a: 1 } | Response {`),
 * so the body brace is the first `{` at bracket depth 0 that follows a type's end (an identifier,
 * `>`, `]`, `)` or `}`), not one that follows `:`, `|`, `&`, `<`, `,` or `=>`.
 */
function bodyBraceAfterParams(code, from) {
  let i = from;
  while (/\s/.test(code[i] || '')) i += 1;
  if (code[i] !== ':') return code.indexOf('{', from);
  let depth = 0;
  let prev = ':';
  for (i += 1; i < code.length; i += 1) {
    const ch = code[i];
    if (/\s/.test(ch)) continue;
    if (ch === '{' && depth === 0 && /[\w$>\])}]/.test(prev)) return i;
    if ('<([{'.includes(ch)) depth += 1;
    else if ('>)]}'.includes(ch) && !(ch === '>' && prev === '=')) depth -= 1;
    else if (ch === ';' && depth === 0) return -1;
    prev = ch;
  }
  return -1;
}

let namedFnContent = null;
let namedFnBodies = null;
/** name -> body text for the functions and arrow consts defined in a file. */
function namedFunctionBodies(content) {
  if (content === namedFnContent) return namedFnBodies;
  const code = maskOf(content);
  const out = new Map();
  const re = /(?:^|[\s;])(?:export\s+)?(?:(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::\s*[^=\n{]+)?=>)/g;
  let m;
  while ((m = re.exec(code)) !== null) {
    const name = m[1] || m[2];
    if (out.has(name)) continue;
    const from = m.index + m[0].length;
    // A function declaration ends its match at `(`: skip the parameter list, so
    // `opts: { role: string }` is not read as the body.
    const afterParams = m[1] ? from + balancedArgs(code, from - 1).length + 1 : from - 1;
    const open = m[1] ? bodyBraceAfterParams(code, afterParams) : code.indexOf('{', afterParams);
    const stop = code.indexOf(';', from);
    if (open === -1 || (stop !== -1 && stop < open && m[2])) {
      out.set(name, content.slice(m.index, m.index + 300));
      continue;
    }
    let depth = 0;
    for (let i = open; i < code.length; i += 1) {
      if (code[i] === '{') depth += 1;
      else if (code[i] === '}' && (depth -= 1) === 0) { out.set(name, content.slice(open, i + 1)); break; }
    }
  }
  namedFnContent = content;
  namedFnBodies = out;
  return out;
}

/** Bodies of same-file functions passed BY NAME as route handlers/middleware:
 *  `app.post('/x', handleX)`. The check lives in the function, not the call. */
function namedHandlerBodies(content, callExpr) {
  const firstComma = callExpr.indexOf(',');
  if (firstComma === -1) return '';
  const fns = namedFunctionBodies(content);
  const parts = [];
  for (const raw of callExpr.slice(firstComma + 1).replace(/\)\s*$/, '').split(',')) {
    const a = raw.trim().replace(/\s+as\s+[\s\S]*$/, '').trim();
    if (/^[A-Za-z_$][\w$]*$/.test(a) && fns.has(a)) parts.push(fns.get(a));
  }
  return parts.join('\n');
}

/** `text` with each loopback-guard statement removed: the guard line and, when
 *  it opens a block or continues, the line after it (the rejection). */
function withoutLoopbackGuard(text) {
  if (!LOOPBACK_GUARD_RE.test(text)) return text;
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!LOOPBACK_GUARD_RE.test(lines[i])) { out.push(lines[i]); continue; }
    if (/[{(]\s*$/.test(lines[i]) && i + 1 < lines.length) i += 1;
  }
  return out.join('\n');
}

/** Offset of a router-level `.use(<loopback guard>)` that gates, or -1. */
function routerLevelLoopbackOffset(content) {
  const re = /\.use\s*\(/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    const args = balancedArgs(content, re.lastIndex - 1);
    if (!LOOPBACK_GUARD_RE.test(args)) continue;
    const bare = args.split(',').map((a) => a.trim()).some((a) => /^[A-Za-z_$][\w$]*$/.test(a) && LOOPBACK_GUARD_RE.test(a));
    if (bare || loopbackEnforced(args)) return m.index;
  }
  return -1;
}

/**
 * Is the server that registers routes on `receiver` bound to loopback only?
 * Only a listen/serve/createServer that names that receiver counts; a DB or
 * client `connect({ host: "localhost" })` never does. Any non-loopback bind of
 * the same receiver cancels it (`app.listen(3000, "0.0.0.0")`).
 */
function loopbackBoundFor(content, receiver) {
  const code = stripComments(content);
  const r = receiver.replace(/\$/g, '\\$');
  const named = new RegExp(`(?<![\\w$.])${r}(?![\\w$])`);
  let loopback = false;
  let open = false;
  const consider = (hostText) => {
    if (LOOPBACK_HOST_RE.test(hostText)) loopback = true;
    else if (ANY_HOST_RE.test(hostText)) open = true;
    else open = open || false;
  };
  // receiver.listen(port, "host")
  const listenRe = new RegExp(`(?<![\\w$.])${r}\\s*\\.listen\\s*\\(`, 'g');
  while (listenRe.exec(code) !== null) {
    const args = balancedArgs(code, listenRe.lastIndex - 1);
    const hostArg = args.split(',').slice(1).join(',');
    if (hostArg.trim()) consider(hostArg); else open = true;
  }
  // serve({ hostname, fetch: receiver.fetch }) / createServer(receiver).listen(port, host)
  const serveRe = /\b(?:Bun\.serve|Deno\.serve|serve|createServer)\s*\(/g;
  while (serveRe.exec(code) !== null) {
    const args = balancedArgs(code, serveRe.lastIndex - 1);
    if (!named.test(args)) continue;
    const host = args.match(/\b(?:hostname|host)\s*:\s*(['"`][^'"`]*['"`])/);
    if (host) { consider(host[1]); continue; }
    const after = code.slice(serveRe.lastIndex + args.length + 1, serveRe.lastIndex + args.length + 200);
    const chained = after.match(/^\s*\.listen\s*\(/);
    if (chained) {
      const la = balancedArgs(after, after.indexOf('('));
      const hostArg = la.split(',').slice(1).join(',');
      if (hostArg.trim()) consider(hostArg); else open = true;
    } else open = true;
  }
  return loopback && !open;
}

// ─── module ────────────────────────────────────────────────────────────────

class AuthBypassDetector extends BaseModule {
  constructor() {
    super('authBypass', 'Auth Bypass Detector — routes missing authentication');
    this._declaredGates = new Set();
    this._notes = [];
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    // `.py` — FastAPI / Starlette / Flask registrations (issue #842, DR-4):
    // on an SPA + API repo the endpoints are the Python half, and the auth
    // check is a dependency (`Depends(get_current_user)`), a router-level
    // `dependencies=[...]`, or an `app.include_router(..., dependencies=)`
    // in another file. src/core/python-routes.js is the one grammar.
    const extensions  = ['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs', '.py'];
    const files = this._collectFiles(projectRoot, extensions);

    let routeFiles  = 0;
    let unprotected = 0;
    let declaredPublic = 0;
    let trustedByDeclaration = 0;
    // Built once per run, lazily — only when a Python route file is seen.
    let appProtected = null;
    const appProtectedRouters = () => {
      if (appProtected === null) {
        const py = [];
        for (const f of files) {
          if (!f.endsWith('.py')) continue;
          try { py.push({ content: fs.readFileSync(f, 'utf-8') }); } catch { /* unreadable: not a router include */ }
        }
        appProtected = new Set([...appLevelProtectedRouters(py), ...envGatedRouterStems(py)]);
      }
      return appProtected;
    };

    this._checkSessionFixationAndAdminGates(projectRoot, files, result);
    this._guardClassifier = makeGuardClassifier(projectRoot, files);
    this._declaredGates = this._readDeclaredGates(config, result);
    const parseIndex = config.parseIndex || new ParseIndex(projectRoot);

    for (const file of files) {
      // Forward slashes always — findings must not differ by host OS.
      const rel = repoRelative(projectRoot, file);
      if (isPublicFile(rel) || this._isTestPath(rel)) continue;

      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }

      const isPy = file.endsWith('.py');
      const isNextRouteFile = !isPy && (file.includes('/api/') || file.endsWith('route.ts') || file.endsWith('route.js'));
      const astAnalysis = isPy ? null : analyzeAuthBypassAst(file, content, { parseIndex, isNextRouteFile });

      // IDOR / identity-shadowing runs on EVERY file that touches
      // req.session — the vulnerable handler is often in a module the
      // route regexes don't recognise (NodeGoat exports a function that
      // receives `app`).
      this._checkSessionIdentityShadowing(rel, content, result, astAnalysis);

      // Skip files with no route definitions
      const hasRoutes = isPy ? isPythonRouteFile(content) : (
        EXPRESS_ROUTE_RE.test(content) ||
        NEXTJS_EXPORT_RE.test(content) ||
        FASTIFY_ROUTE_RE.test(content) ||
        HONO_ROUTE_RE.test(content) ||
        KOA_ROUTE_RE.test(content) ||
        Boolean(astAnalysis && astAnalysis.ok && (
          astAnalysis.supplementalExpressRoutes.length > 0
          || astAnalysis.supplementalNextExports.length > 0
        ))
      );

      // Reset lastIndex after test()
      EXPRESS_ROUTE_RE.lastIndex  = 0;
      NEXTJS_EXPORT_RE.lastIndex  = 0;
      FASTIFY_ROUTE_RE.lastIndex  = 0;
      HONO_ROUTE_RE.lastIndex     = 0;
      KOA_ROUTE_RE.lastIndex      = 0;

      if (!hasRoutes) continue;
      routeFiles++;

      const lines = content.split(/\r?\n/);
      const issues = isPy
        ? this._findUnauthenticatedPythonRoutes(rel, content, appProtectedRouters)
        : this._findUnauthenticatedRoutes(file, rel, content, lines, astAnalysis);

      for (const n of this._notes) {
        if (n.kind === 'public') declaredPublic += 1; else trustedByDeclaration += 1;
        result.addCheck(`auth-bypass:${n.kind === 'public' ? 'declared-public' : 'trusted-by-declaration'}:${n.rel}:${n.line}`, !(n.kind === 'public' && MUTATING.has(String(n.method).toUpperCase())), declaredNoteMeta(n, MUTATING));
      }
      this._notes = [];

      const loopbackOnly = issues.filter((i) => i.kind === 'loopback-only');
      if (loopbackOnly.length > 0) {
        // Lower confidence than "no auth at all": there IS a guard, but it
        // admits any process on the host, not an authenticated caller.
        result.addCheck(`auth-bypass:loopback-only:${rel}`, false, {
          severity: 'warning',
          message: `control route relies only on loopback; reachable by any process on the host: ${loopbackOnly.map((i) => `\`${i.method.toUpperCase()} ${i.route}\` (line ${i.line})`).join(', ')} in \`${rel}\``,
          file: rel,
          line: loopbackOnly[0].line,
          details: loopbackOnly.map((i) => ({ method: i.method.toUpperCase(), route: i.route, line: i.line })),
          fix: 'Add a credential check (bearer token compared in constant time) to deploy/rollback/restart routes; a loopback bind or caller check admits every local process, including a compromised neighbour on shared hosting.',
        });
        issues.splice(0, issues.length, ...issues.filter((i) => i.kind !== 'loopback-only'));
      }
      if (issues.length === 0) continue;
      unprotected += issues.length;

      // Group all unprotected routes in this file into ONE finding to avoid
      // 252-finding spam when a whole router file lacks auth middleware.
      const routeList = issues
        .slice(0, 10)
        .map((i) => `\`${i.method.toUpperCase()} ${i.route}\` (line ${i.line})`)
        .join(', ');
      const extra = issues.length > 10 ? ` + ${issues.length - 10} more` : '';
      // Severity is decided by RISK, not by "no keyword matched": an
      // unauthenticated write, or a read of a sensitive path, blocks; an
      // anonymous GET of a non-sensitive path is a warning — most public
      // APIs serve exactly that on purpose, and blocking a build for it is
      // Forbidden #25 (we are the painkiller, not the bottleneck).
      const risky = issues.some((i) => MUTATING.has(i.method.toUpperCase()) || SENSITIVE_PATH_RE.test(i.route));
      result.addCheck(`auth-bypass:${rel}`, false, {
        severity: risky ? 'error' : 'warning',
        message: `${issues.length} unprotected route${issues.length !== 1 ? 's' : ''} in \`${rel}\`: ${routeList}${extra}`,
        file: rel,
        line: issues[0].line,
        details: issues.map((i) => ({ method: i.method.toUpperCase(), route: i.route, line: i.line })),
        fix: `Add authentication middleware at the router level (e.g. \`router.use(requireAuth)\`) or add \`getServerSession()\` / \`req.user\` checks to each handler. Mark intentionally public routes with \`// auth-public\`.`,
        autoFix: makeAutoFix(
          file,
          'auth-bypass',
          `${issues.length} routes in ${rel} have no authentication check`,
          issues[0].line,
          `Add requireAuth middleware or session check to routes in ${rel}`
        ),
      });
    }

    if (routeFiles === 0) {
      result.addCheck('auth-bypass:no-routes', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No route files found — auth bypass check skipped',
      });
      return;
    }

    if (unprotected === 0) {
      result.addCheck('auth-bypass:all-protected', true, {
        severity: 'info',
        message: declaredPublic + trustedByDeclaration === 0
          ? `All ${routeFiles} route file(s) have authentication`
          : `No unprotected routes in ${routeFiles} route file(s); ${declaredPublic} declared public (annotated, not authenticated, not checked), ${trustedByDeclaration} trusted by declaration (gate named in modules.authBypass.gates, not verified)`,
      });
    }
  }

  /**
   * Session fixation and an admin gate that exists but is not applied —
   * src/core/session-auth-rules.js holds both rules and the facts each
   * needs. Repo-wide, because the facts live in different files: the login
   * handler and the session store, the admin redirect (session.js), the gate
   * (a middleware module) and the route table (index.js).
   *
   * Scope is application code: test paths and example/demo directories are
   * out (isIllustrationPath). Unlike the unprotected-route rule this does NOT
   * use isPublicFile — a login handler lives in `login.js` or `auth/` by
   * nature, which that exemption exists to skip.
   *
   * Session fixation needs a server-side session id (express-session in live
   * code), and is judged per login handler: a handler that regenerates, or
   * calls a helper of this repo that does, is not reported. Suppress a reviewed line
   * with `// auth-public` / `// no-auth`.
   */
  /**
   * `modules.authBypass.gates` in `.gatetest.json`: the names of this repo's own gate functions.
   * Only plain identifiers are accepted; anything else is reported (not silently dropped).
   */
  _readDeclaredGates(config, result) {
    const cfg = typeof config.getModuleConfig === 'function' ? config.getModuleConfig('authBypass') : null;
    const raw = cfg && cfg.gates !== undefined ? cfg.gates : [];
    const names = new Set();
    for (const g of Array.isArray(raw) ? raw : [raw]) {
      if (typeof g === 'string' && /^[A-Za-z_$][\w$]*$/.test(g)) { names.add(g); continue; }
      result.addCheck('auth-bypass:config:invalid-gate', false, {
        severity: 'warning',
        message: `modules.authBypass.gates entry ${JSON.stringify(g)} is not a function name: it declares no gate and was not applied`,
        fix: 'List plain function names, e.g. "gates": ["requireAdminOperator"].',
      });
    }
    return names;
  }

  _checkSessionFixationAndAdminGates(projectRoot, files, result) {
    const app = [];
    for (const file of files) {
      if (!JS_EXT_RE.test(file)) continue;
      const rel = repoRelative(projectRoot, file);
      if (this._isTestPath(rel) || isIllustrationPath(rel.toLowerCase())) continue;
      let raw;
      try { raw = fs.readFileSync(file, 'utf-8'); } catch { continue; }
      if (raw.length > 2 * 1024 * 1024) continue;
      if (!/session|redirect|next/.test(raw)) continue;
      app.push({ rel, raw, masked: maskSource(raw, rel) });
    }
    if (app.length === 0) return;
    const suppressed = (raw, line) => {
      const lines = raw.split(/\r?\n/);
      const present = /auth-public|no-auth/.test(lines[line - 1] || '') || /auth-public|no-auth/.test(lines[line - 2] || '');
      return honoured('auth-public', present);
    };

    // ── session fixation ──
    const codeMatch = (f, re) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(f.raw)) !== null) if (f.masked[m.index] === f.raw[m.index]) return true;
      return false;
    };
    const serverSession = app.some((f) => codeMatch(f, EXPRESS_SESSION_RE));
    if (serverSession) {
      const helpers = new Set();
      for (const f of app) for (const h of regeneratingFunctions(f.masked)) helpers.add(h);
      for (const f of app) {
        for (const w of findSessionIdentityWrites(f.raw, f.masked, helpers)) {
          if (suppressed(f.raw, w.line)) continue;
          result.addCheck(`auth-bypass:session-fixation:${f.rel}:${w.line}`, false, {
            severity: 'error',
            message: `login writes \`req.session.${w.key}\` into the session the browser arrived with — this handler never calls \`req.session.regenerate()\`, so a session id planted before login is logged in as the victim (CWE-384 session fixation)`,
            file: f.rel,
            line: w.line,
            fix: 'Regenerate the session on login, then write the identity: `req.session.regenerate((err) => { if (err) return next(err); req.session.userId = user._id; res.redirect(...); })`.',
          });
        }
      }
    }

    // ── admin gate defined but not applied ──
    const destinations = new Set();
    const gates = new Set();
    for (const f of app) {
      for (const d of adminDestinations(f.raw, f.masked)) destinations.add(d);
      for (const g of adminGates(f.masked)) gates.add(g);
    }
    if (destinations.size === 0 || gates.size === 0) return;
    const gateNames = new Set(gates);
    for (const f of app) for (const a of gateAliases(f.masked, gates)) gateNames.add(a);
    for (const f of app) {
      for (const r of ungatedAdminRoutes(f.raw, f.masked, destinations, gateNames)) {
        if (suppressed(f.raw, r.line)) continue;
        result.addCheck(`auth-bypass:admin-gate-unapplied:${f.rel}:${r.line}`, false, {
          severity: 'error',
          message: `\`${r.method} ${r.path}\` is where the app sends admins (a redirect chosen by the admin flag), and an admin gate exists (${[...gates].join(', ')}) — but this route does not use it: any logged-in user reaches it by URL (CWE-285, missing function-level access control)`,
          file: f.rel,
          line: r.line,
          fix: `Add the admin gate to the route: \`app.${r.method.toLowerCase()}("${r.path}", isLoggedIn, ${[...gateNames].pop()}, handler)\`.`,
        });
      }
    }
  }

  /**
   * IDOR by identity shadowing (2026-08-18 audit advancement #6 — the
   * NodeGoat A4 plant): a handler reads an identity value from the
   * session, then re-reads THE SAME NAME from req.params/query/body,
   * silently replacing the authenticated identity with a client-supplied
   * one:
   *     const { userId } = req.session;
   *     const { userId } = req.params;   // ← any user can pass any id
   *
   * Precision comes from requiring the SAME identifier on both sides and
   * the client read to come AFTER the session read within a 40-line
   * window (same handler in practice). Suppress with `// idor-ok`.
   */
  _checkSessionIdentityShadowing(rel, content, result, astAnalysis = null) {
    const lines = content.split(/\r?\n/);
    if (astAnalysis && astAnalysis.ok) {
      let flagged = 0;
      const seen = new Set();
      for (const hit of astAnalysis.shadowing) {
        const key = `${hit.name}:${hit.overrideLine}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const lineIdx = hit.overrideLine - 1;
        const line = lines[lineIdx] || '';
        if (honoured('idor-ok', /\bidor-ok\b/.test(line) || (lineIdx > 0 && /\bidor-ok\b/.test(lines[lineIdx - 1])))) continue;
        result.addCheck(`auth-bypass:idor-shadow:${rel}:${hit.overrideLine}`, false, {
          severity: 'error',
          message: `\`${hit.name}\` from the session (line ${hit.sessionLine}) is overridden by client-controlled \`req.params/query/body\` at line ${hit.overrideLine} — any caller can act as any ${hit.name} (IDOR)`,
          file: rel,
          line: hit.overrideLine,
          fix: `Use the session-derived \`${hit.name}\` for authorization; if the client may pass one, verify it matches the session identity (or the caller's permissions) before use. Mark a reviewed exception with \`// idor-ok\`.`,
        });
        flagged += 1;
      }
      return flagged;
    }

    const sessionReads = new Map(); // name → first line (1-indexed)
    const SESSION_DESTRUCTURE = /(?:const|let|var)\s*\{([^}]*)\}\s*=\s*req\.session\b/;
    const SESSION_ASSIGN = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*req\.session\.([A-Za-z_$][\w$]*)/;
    let flagged = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (/^\s*(?:\/\/|\*)/.test(line)) continue;
      let m = line.match(SESSION_DESTRUCTURE);
      if (m) {
        for (const raw of m[1].split(',')) {
          const name = raw.split(':')[0].trim();
          if (/^[A-Za-z_$][\w$]*$/.test(name) && !sessionReads.has(name)) sessionReads.set(name, i + 1);
        }
      }
      m = line.match(SESSION_ASSIGN);
      if (m && !sessionReads.has(m[1])) sessionReads.set(m[1], i + 1);
    }
    if (sessionReads.size === 0) return 0;

    for (const [name, sessionLine] of sessionReads) {
      // The destructure regularly spans lines —
      //     const {
      //         userId
      //     } = req.params;
      // — so the client-read is matched against a joined 40-line WINDOW
      // ([^}]* crosses newlines), and the finding line is recovered from
      // the match offset.
      const windowEnd = Math.min(lines.length, sessionLine + 40);
      const windowText = lines.slice(sessionLine, windowEnd).join('\n');
      const clientRe = new RegExp(
        `(?:const|let|var)\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=\\s*req\\.(?:params|query|body)\\b` +
        `|\\b${name}\\s*=\\s*req\\.(?:params|query|body)\\.`);
      const m = windowText.match(clientRe);
      if (!m) continue;
      const matchedUpTo = windowText.slice(0, m.index + m[0].length);
      const lineIdx = sessionLine + matchedUpTo.split(/\r?\n/).length - 1; // 0-indexed into lines
      const line = lines[lineIdx] || '';
      if (/^\s*(?:\/\/|\*)/.test(line)) continue;
      if (honoured('idor-ok', /\bidor-ok\b/.test(line) || (lineIdx > 0 && /\bidor-ok\b/.test(lines[lineIdx - 1])))) continue;
      result.addCheck(`auth-bypass:idor-shadow:${rel}:${lineIdx + 1}`, false, {
        severity: 'error',
        message: `\`${name}\` from the session (line ${sessionLine}) is overridden by client-controlled \`req.params/query/body\` at line ${lineIdx + 1} — any caller can act as any ${name} (IDOR)`,
        file: rel,
        line: lineIdx + 1,
        fix: `Use the session-derived \`${name}\` for authorization; if the client may pass one, verify it matches the session identity (or the caller's permissions) before use. Mark a reviewed exception with \`// idor-ok\`.`,
      });
      flagged += 1;
    }
    return flagged;
  }

  /**
   * FastAPI / Starlette / Flask (issue #842, DR-4). A route is protected by
   * a dependency on the endpoint, a router-level `dependencies=[...]`, a
   * guard the handler enforces itself, or an app-level
   * `include_router(<stem>.router, dependencies=[...])` matched by this
   * file's basename. Suppression is `# auth-public` / `# no-auth` on or
   * above the decorator.
   */
  _findUnauthenticatedPythonRoutes(rel, content, appProtectedRouters) {
    const routes = findPythonRoutes(content);
    if (routes.length === 0) return [];
    const stem = rel.replace(/\\/g, '/').split('/').pop().replace(/\.py$/, '');
    const appGuarded = appProtectedRouters().has(stem);
    const issues = [];
    for (const r of routes) {
      if (r.suppressed || r.protectedBy || appGuarded) continue;
      if (isPublicRoute(r.route)) continue;
      issues.push({ method: r.method, route: r.route, line: r.line });
    }
    return issues;
  }

  _findUnauthenticatedRoutes(file, rel, content, lines, astAnalysis = null) {
    const issues = [];
    const anns = realPublicAnnotations(content, lines);
    const attached = (lineNo, context, body) => annotationBetween(anns, lineNo - (context ? context.split(/\r?\n/).length : 0), lineNo + body.split(/\r?\n/).length - 1);

    // Check Next.js App Router exports first (method-level granularity)
    if (file.includes('/api/') || file.endsWith('route.ts') || file.endsWith('route.js')) {
      let m;
      // Built once per file, lazily — most route files never need it.
      let fnBodies = null;
      // `/api/` is a directory name, not a framework. An Express app at
      // `server/api/account.js` used to enter this branch, match no Next.js
      // export, and return [] — its routes were never scanned by any
      // grammar. Track whether this really is an App Router file; if not,
      // fall through to the Express/Fastify pass below.
      let sawNextExport = false;
      const seenNextMethods = new Set();
      NEXTJS_EXPORT_RE.lastIndex = 0;
      while ((m = NEXTJS_EXPORT_RE.exec(content)) !== null) {
        const method = m[1] || m[2];
        sawNextExport = true;
        seenNextMethods.add(method);
        const matchIdx = m.index;
        const lineNo   = content.slice(0, matchIdx).split(/\r?\n/).length;
        const lineText = lines[lineNo - 1] || '';

        if (honoured('auth-public', lineText.includes('// auth-public') || lineText.includes('// no-auth'))) continue;

        // Suppression may be anywhere in the comment block attached above.
        const context = precedingCommentBlock(lines, lineNo);
        if (honoured('auth-public', context.includes('// auth-public') || context.includes('// no-auth'))) continue;

        const body = extractHandlerBody(content, matchIdx);
        const kindOf = this._guardClassifier(file, content);
        const routePath = nextRoutePath(rel);
        const stripped = stripComments(body);
        const params = paramListAt(content, matchIdx);
        const judge = (declaredSet, onDeclared) => hasAuth(withoutInertGuards(withProvenGates(stripped, kindOf, params, declaredSet, onDeclared), unwrapGateKind(kindOf)));
        if (judge(new Set())) continue;
        let trustedBy = null;
        if (judge(usableGates(this._declaredGates, kindOf), (n) => { trustedBy = n; })) {
          if (trustedBy) this._notes.push({ kind: 'trusted', rel, method, route: routePath, line: lineNo, gate: trustedBy });
          continue;
        }
        const declaredPublic = attached(lineNo, context, body);
        if (declaredPublic) {
          this._notes.push({ kind: 'public', rel, method, route: routePath, line: lineNo, reason: declaredPublic.reason });
          continue;
        }
        if (hasPublicByDesignReason(context + '\n' + lineText + '\n' + commentsIn(body), method)) continue;

        // A method stub that only 405s is not an endpoint.
        if (isMethodNotAllowedStub(body)) continue;

        // The check may live one hop away: `GET(req) { return POST(req); }`.
        if (fnBodies === null) fnBodies = sameFileFunctionBodies(content);
        const paramName = firstParamName(paramListAt(content, matchIdx));
        if (delegatedAuth(content, body, paramName, fnBodies, new Set([method]))) continue;
        // ... or in another file of the repo, reached through its import.
        if (importedCalleeAuth(kindOf, file, content, body)) continue;

        if (isPublicRoute(routePath)) continue;

        issues.push({ method, route: routePath, line: lineNo });
      }
      NEXTJS_EXPORT_RE.lastIndex = 0;

      // AST-resolved Next.js aliased/re-exported handlers (`export const POST = handlePost;` / `export { handleDelete as DELETE };`)
      if (astAnalysis && astAnalysis.ok && astAnalysis.supplementalNextExports.length > 0) {
        const routePath = rel
          .replace(/\\/g, '/')
          .replace(/^(?:.*\/)?(?:app|pages)\//, '/')
          .replace(/^app$/, '/')
          .replace(/\/route\.(ts|js|tsx|jsx)$/, '')
          .replace(/\/\(.*?\)/g, '')
          || '/';

        for (const exp of astAnalysis.supplementalNextExports) {
          if (seenNextMethods.has(exp.method)) continue;
          sawNextExport = true;
          seenNextMethods.add(exp.method);
          const lineNo = exp.line;
          const lineText = lines[lineNo - 1] || '';
          if (honoured('auth-public', lineText.includes('// auth-public') || lineText.includes('// no-auth'))) continue;
          const context = precedingCommentBlock(lines, lineNo);
          if (honoured('auth-public', context.includes('// auth-public') || context.includes('// no-auth'))) continue;

          const body = exp.handlerText;
          const kindOf = this._guardClassifier(file, content);
          const stripped = stripComments(body);
          const judge = (declaredSet, onDeclared) => hasAuth(withoutInertGuards(withProvenGates(stripped, kindOf, exp.paramList, declaredSet, onDeclared), unwrapGateKind(kindOf)));
          if (judge(new Set())) continue;
          let trustedBy = null;
          if (judge(usableGates(this._declaredGates, kindOf), (n) => { trustedBy = n; })) {
            if (trustedBy) this._notes.push({ kind: 'trusted', rel, method: exp.method, route: routePath, line: lineNo, gate: trustedBy });
            continue;
          }
          const declaredPublic = attached(lineNo, context, body);
          if (declaredPublic) {
            this._notes.push({ kind: 'public', rel, method: exp.method, route: routePath, line: lineNo, reason: declaredPublic.reason });
            continue;
          }
          if (hasPublicByDesignReason(context + '\n' + lineText + '\n' + commentsIn(body), exp.method)) continue;
          if (isMethodNotAllowedStub(body)) continue;
          if (fnBodies === null) fnBodies = sameFileFunctionBodies(content);
          const paramName = firstParamName(exp.paramList);
          if (delegatedAuth(content, body, paramName, fnBodies, new Set([exp.method, exp.targetName]))) continue;
          if (importedCalleeAuth(kindOf, file, content, body)) continue;
          if (isPublicRoute(routePath)) continue;

          issues.push({ method: exp.method, route: routePath, line: lineNo });
        }
      }

      if (sawNextExport) return issues;
      // Not an App Router handler after all — keep going.
    }

    // Express / Fastify / Hono / Koa — one registration grammar, one pass
    // (the per-framework regexes used to overlap and list each route 2–3×).
    const routePatterns = [{ re: EXPRESS_ROUTE_RE, framework: 'express' }];
    const routerAuthRules = routerLevelAuthRules(content);
    const guardedLoopbackFrom = routerLevelLoopbackOffset(content);
    const seen = new Set();
    // Strings, regex literals and comments blanked to spaces, offsets kept
    // (BaseModule._maskedLines — the one stripper). The route regex reads the
    // path out of its quotes (it must start with `/`), so it still runs on
    // the raw content; whether the match START is code is decided against
    // the masked line below.
    const masked = this._maskedLines(content);

    for (const { re } of routePatterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(content)) !== null) {
        const [, receiver, method, routePath] = m;
        if (isPublicRoute(routePath)) continue;

        const matchIdx = m.index;
        // Registered after a matching router-level auth middleware on the same receiver → protected.
        if (isRouterAuthGuarded(routerAuthRules, receiver, routePath, matchIdx)) continue;
        const key = `${method}:${routePath}:${matchIdx}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const lineNo   = content.slice(0, matchIdx).split(/\r?\n/).length;
        const lineText = lines[lineNo - 1] || '';

        if (honoured('auth-public', lineText.includes('// auth-public') || lineText.includes('// no-auth'))) continue;

        // A route quoted inside a string literal or a comment is not a route.
        //
        // This module had NO string guard at all — KI #77 listed it as the
        // highest-severity class with no guards — and its route regexes run
        // against whole-file content, so
        //     example: "app.get('/r', (req, res) => handler(req))",
        // in a documentation object read as a real unauthenticated endpoint and
        // reported at ERROR severity. Blocking a build over a quoted example is
        // Forbidden #25, and auth-bypass is the worst place for it: the finding
        // says "you shipped an endpoint with no auth", which nobody ignores.
        // Caught by tests/heavy/inert-fixture-sweep.test.js. A character the
        // mask blanked sits inside a string literal or a comment — including
        // a template literal or a block comment opened on an earlier line,
        // which the per-line quote counter this replaced (2026-09-05) could
        // not see.
        if (this._isCommentLine(lineText)) continue;
        const col = matchIdx - (content.lastIndexOf('\n', matchIdx - 1) + 1);
        if ((masked[lineNo - 1] || '')[col] !== lineText[col]) continue;

        const body = extractHandlerBody(content, matchIdx);

        // `api.post('/support/tickets', body)` on an axios instance is the
        // CLIENT asking a route, not the server defining one — 73 of 73
        // DavenRoe errors (#842 DR-4). One definition, three signals:
        // src/core/http-client-calls.js.
        const callEnd = body.startsWith(receiver) ? matchIdx + body.length : -1;
        if (isHttpClientCall({ content, masked: maskOf(content), receiver, start: matchIdx, end: callEnd })) continue;

        // The check may live in a same-file function passed by name.
        const named = namedHandlerBodies(content, body);
        const all = body + '\n' + named;
        // Middleware passed by name ahead of the handler that verifies the Authorization header, or a declared gate.
        const mw = middlewareProtects(content, body, usableGates(this._declaredGates, this._guardClassifier(file, content)));
        if (mw) {
          if (mw.kind === 'declared') this._notes.push({ kind: 'trusted', rel, method, route: routePath, line: lineNo, gate: mw.name });
          continue;
        }
        // A loopback guard counts only when its result gates the handler: an
        // `if (!guard(..)) return`, or middleware passed in the route's
        // arguments. A referenced, aliased or ignored guard is nothing.
        const loopbackGated = loopbackEnforced(all) || bareArgs(body).some((a) => {
          if (!LOOPBACK_GUARD_RE.test(a)) return false;
          const def = namedFunctionBodies(content).get(a);
          return def === undefined || loopbackEnforced(def);
        });
        // A loopback guard's own 401/403 rejection is not a credential check,
        // so it is cut out before the auth vocabulary is applied.
        const handlerText = loopbackGated ? withoutLoopbackGuard(all) : all;
        if (hasAuth(withoutInertGuards(stripComments(handlerText), this._guardClassifier(file, content)))) continue;

        // The path is the credential and the handler verifies it.
        if (pathTokenVerified(routePath, all)) continue;

        // `// gatetest: public-by-design: <reason>` on this route: listed, never silent.
        const declaredPublic = attached(lineNo, precedingCommentBlock(lines, lineNo), body);
        if (declaredPublic) {
          this._notes.push({ kind: 'public', rel, method, route: routePath, line: lineNo, reason: declaredPublic.reason });
          continue;
        }

        // "public by design" with a recognised reason, above the route or in it.
        if (hasPublicByDesignReason(precedingCommentBlock(lines, lineNo) + '\n' + lineText + '\n' + commentsIn(all), method)) continue;

        // Loopback-only: an enforced guard, an enforced router-level one, or a
        // bind of THIS route's server. Quiet for ordinary routes; a CONTROL
        // route is reported once, as a lower-confidence finding of its own.
        const loopback = loopbackGated || loopbackBoundFor(content, receiver) ||
          (guardedLoopbackFrom !== -1 && matchIdx > guardedLoopbackFrom);
        if (loopback) {
          if (isControlRoute(routePath)) issues.push({ method, route: routePath, line: lineNo, kind: 'loopback-only' });
          continue;
        }

        // A handler forwarded from the enclosing function's parameters is
        // framework plumbing, not an endpoint (nest's express adapter).
        if (handlerIsForwardedParameter(content, body, matchIdx)) continue;

        issues.push({ method, route: routePath, line: lineNo });
      }
      re.lastIndex = 0;
    }

    // AST-resolved constant-path (`router.delete(ADMIN_PATH, handler)`) and chained
    // (`router.route('/admin').post(handler)`) routes missed by literal-quote regexes.
    if (astAnalysis && astAnalysis.ok && astAnalysis.supplementalExpressRoutes.length > 0) {
      for (const sr of astAnalysis.supplementalExpressRoutes) {
        if (isPublicRoute(sr.route)) continue;
        const lineNo = sr.line;
        const lineText = lines[lineNo - 1] || '';
        const approxOffset = lines.slice(0, Math.max(0, lineNo - 1)).join('\n').length;
        if (isRouterAuthGuarded(routerAuthRules, sr.receiver, sr.route, approxOffset)) continue;
        if (honoured('auth-public', lineText.includes('// auth-public') || lineText.includes('// no-auth'))) continue;
        const body = sr.callText;
        if (isHttpClientCall({ content, masked: maskOf(content), receiver: sr.receiver, start: approxOffset, end: approxOffset + body.length })) continue;
        const named = namedHandlerBodies(content, body);
        const all = body + '\n' + named;
        const mw = middlewareProtects(content, body, usableGates(this._declaredGates, this._guardClassifier(file, content)));
        if (mw) {
          if (mw.kind === 'declared') this._notes.push({ kind: 'trusted', rel, method: sr.method, route: sr.route, line: lineNo, gate: mw.name });
          continue;
        }
        const loopbackGated = loopbackEnforced(all) || bareArgs(body).some((a) => {
          if (!LOOPBACK_GUARD_RE.test(a)) return false;
          const def = namedFunctionBodies(content).get(a);
          return def === undefined || loopbackEnforced(def);
        });
        const handlerText = loopbackGated ? withoutLoopbackGuard(all) : all;
        if (hasAuth(withoutInertGuards(stripComments(handlerText), this._guardClassifier(file, content)))) continue;
        if (pathTokenVerified(sr.route, all)) continue;
        const declaredPublic = attached(lineNo, precedingCommentBlock(lines, lineNo), body);
        if (declaredPublic) {
          this._notes.push({ kind: 'public', rel, method: sr.method, route: sr.route, line: lineNo, reason: declaredPublic.reason });
          continue;
        }
        if (hasPublicByDesignReason(precedingCommentBlock(lines, lineNo) + '\n' + lineText + '\n' + commentsIn(all), sr.method)) continue;
        const loopback = loopbackGated || loopbackBoundFor(content, sr.receiver) ||
          (guardedLoopbackFrom !== -1 && approxOffset > guardedLoopbackFrom);
        if (loopback) {
          if (isControlRoute(sr.route)) issues.push({ method: sr.method, route: sr.route, line: lineNo, kind: 'loopback-only' });
          continue;
        }
        issues.push({ method: sr.method, route: sr.route, line: lineNo });
      }
    }

    return issues;
  }
}

module.exports = AuthBypassDetector;
module.exports.SAFE_BUILTIN_CALLS = SAFE_BUILTIN_CALLS;
module.exports.extractHandlerBody = extractHandlerBody;
