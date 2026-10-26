'use strict';
/**
 * Two authentication defects that are only visible across a handler and the
 * app around it. Pure: each function reads masked text (src/core/
 * source-strip.js) and returns facts; src/modules/auth-bypass.js joins them
 * repo-wide and decides.
 *
 * SESSION FIXATION (CWE-384). A login handler that writes the user's
 * identity into the EXISTING server-side session —
 *
 *     userDAO.validateLogin(userName, password, (err, user) => {
 *         req.session.userId = user._id;          // same session id as before login
 *
 * — keeps whatever session id the browser arrived with, so an attacker who
 * planted that id (a link, a subdomain cookie, a shared machine) is logged
 * in as the victim. The fix is `req.session.regenerate(cb)` before writing.
 * Facts, all required:
 *   - `req.session.<identity> = <value>` (userId, user, uid, accountId,
 *     authenticated, loggedIn, …; not a falsy reset — that is logout);
 *   - an enclosing function (any level) handles a password — the code names
 *     one — AND has a LOGIN SHAPE: the route or handler is named for
 *     login / signin / authenticate, or, unnamed, it verifies a credential
 *     with no read of the session's existing identity before the write. A
 *     change-password handler (`/account/password`) reads `req.session.userId`
 *     to find the account first and refreshes a profile field afterwards —
 *     the user was already logged in, so there is no pre-login id to fix;
 *   - no `.regenerate(` (or passport's `req.login()`, which regenerates) in
 *     those enclosing functions, and no call there to a helper that
 *     regenerates (this repo's `regenerate` wrapper, or a call named
 *     regenerate / rotate / renew / reissue on the session); and a server-side session store in live code
 *     (express-session — cookie-session has no id to fix). Per HANDLER, not
 *     per repo: NodeGoat's signup regenerates and its login does not.
 *
 * ADMIN GATE NOT APPLIED (CWE-285, OWASP A01 "missing function-level access
 * control"). The app itself says a path is the admin's —
 *
 *     return res.redirect(user.isAdmin ? "/benefits" : "/dashboard");
 *
 * — and defines an admin gate (a `(req, res, next)` middleware that checks
 * the admin flag and calls `next()`), yet registers that path without it:
 *
 *     app.get("/benefits", isLoggedIn, benefitsHandler.displayBenefits);
 *
 * Every logged-in user reaches the admin page by typing its URL. Facts, all
 * required: the admin destination (a redirect chosen BY the admin flag), the
 * gate's existence, and a registration of that exact path whose arguments
 * name neither the gate (or an alias bound to it) nor anything admin-named.
 */

const { findFunctions } = require('./js-functions');
const { lineOf } = require('./password-rules');

const IDENTITY_KEY_RE = /^(?:user|userId|user_id|uid|userid|account|accountId|account_id|currentUser|authUser|authenticated|isAuthenticated|loggedIn|isLoggedIn|logged_in|login|username|userName|email|role|isAdmin)$/;
const FALSY_RE = /^\s*(?:null|undefined|false|0|''|""|``)\s*[;,\n)]?$/;
const PASSWORD_WORD_RE = /\b[\w$]*(?:password|passwd|pwd)[\w$]*\b/i;
const LOGIN_NAME_RE = /log[-_ ]?(?:in|on)\b|logon|sign[-_ ]?in|authenticate|credentials?\b|\bsso\b/i;
const NOT_LOGIN_NAME_RE = /change|update|reset|edit|profile|settings|forgot|recover|set[-_ ]?password|new[-_ ]?password|account/i;
const ROTATES_RE = /\b(?:regenerate|rotate|renew|reissue|cycle)\w*\s*\(/i;
const ADMIN_FLAG = '(?:[\\w$]+\\s*\\.\\s*)*(?:isAdmin|is_admin|admin|isSuperuser|is_superuser|isStaff|is_staff)';

/**
 * Is this request handler a LOGIN? The route / handler name says so
 * (`/login`, `handleLoginRequest`, `authenticate`), or — nothing in the name
 * says otherwise (change / update / reset / profile / account) — it checks a
 * credential and never read the session's identity before the write: the
 * visitor was not logged in yet. `head` is the text between the previous
 * statement and the function (the route string and the handler's name).
 */
function hasLoginShape(raw, handler, body, writeAt) {
  const start = Math.max(0, handler.head - 200);
  let head = raw.slice(start, handler.head).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
  head = head.slice(Math.max(head.lastIndexOf(';'), head.lastIndexOf('}')) + 1);
  if (LOGIN_NAME_RE.test(head) || LOGIN_NAME_RE.test(handler.name || '')) return true;
  if (NOT_LOGIN_NAME_RE.test(head) || NOT_LOGIN_NAME_RE.test(handler.name || '')) return false;
  // Unnamed: an identity READ (not an assignment) before the write means
  // the session was already authenticated.
  const read = /\breq\s*\.\s*session\s*\.\s*([A-Za-z_$][\w$]*)\b(?!\s*=(?!=))/g;
  const before = body.slice(0, writeAt);
  let r;
  while ((r = read.exec(before)) !== null) if (IDENTITY_KEY_RE.test(r[1])) return false;
  return true;
}

/**
 * Login handlers that write an identity into the existing session.
 * @param {string} raw
 * @param {string} masked
 * @returns {Array<{line: number, key: string}>}
 */
function findSessionIdentityWrites(raw, masked, regeneratingHelpers = new Set()) {
  if (!/\breq\s*\.\s*session\s*\.\s*\w+\s*=/.test(masked)) return [];
  const fns = findFunctions(masked);
  const out = [];
  const RE = /\breq\s*\.\s*session\s*\.\s*([A-Za-z_$][\w$]*)\s*=(?!=)([^;\n]*)/g;
  let m;
  while ((m = RE.exec(masked)) !== null) {
    if (!IDENTITY_KEY_RE.test(m[1])) continue;
    if (FALSY_RE.test(m[2])) continue;
    // The REQUEST HANDLER: the outermost enclosing function that takes the
    // request (`req` / `request`). Every fact below is read inside it only —
    // a module-level constructor spans every handler in the file (NodeGoat's
    // SessionHandler holds login AND the signup that does regenerate).
    const handler = fns
      .filter((f) => !f.expression && f.bodyStart < m.index && f.bodyEnd > m.index && f.params.some((p) => p === 'req' || p === 'request'))
      .sort((x, y) => x.bodyStart - y.bodyStart)[0];
    if (!handler) continue;
    const body = masked.slice(handler.bodyStart, handler.bodyEnd);
    if (!PASSWORD_WORD_RE.test(body)) continue;
    if (!hasLoginShape(raw, handler, body, m.index - handler.bodyStart)) continue;
    // Regenerated in this handler, by passport's `req.login()` (which
    // regenerates since 0.6), or by a helper it calls.
    if (/\.\s*(?:regenerate|login|logIn)\s*\(/.test(body) || ROTATES_RE.test(body)) continue;
    let helped = false;
    for (const h of regeneratingHelpers) if (new RegExp(`\\b${h.replace(/\$/g, '\\$')}\\s*\\(`).test(body)) helped = true;
    if (helped) continue;
    out.push({ line: lineOf(raw, m.index), key: m[1] });
  }
  return out;
}

/** Names of this file's functions that regenerate the session (helpers a login may call). */
function regeneratingFunctions(masked) {
  const out = new Set();
  if (!/\.\s*regenerate\s*\(/.test(masked)) return out;
  // Each regenerate call belongs to its nearest NAMED enclosing function —
  // not every function around it (a constructor spanning the file would
  // otherwise "regenerate" for every handler in it).
  const fns = findFunctions(masked).filter((f) => f.name && !f.expression);
  const RE = /\.\s*regenerate\s*\(/g;
  let m;
  while ((m = RE.exec(masked)) !== null) {
    let best = null;
    for (const f of fns) if (f.bodyStart < m.index && f.bodyEnd > m.index && (!best || f.bodyStart > best.bodyStart)) best = f;
    if (best) out.add(best.name);
  }
  return out;
}

/**
 * Paths the app sends ADMINS to, chosen by the admin flag:
 * `redirect(<flag> ? "/x" : …)` and `if (<flag>) … redirect("/x")`.
 * Read from `raw` at offsets where `masked` shows code.
 * @returns {Set<string>}
 */
function adminDestinations(raw, masked) {
  const out = new Set();
  const res = [
    new RegExp(`\\bredirect\\s*\\(\\s*(?:[\\w$]+\\s*&&\\s*)?${ADMIN_FLAG}\\s*\\?\\s*(['"\`])(\\/[^'"\`\\s$]*)\\1\\s*:`, 'g'),
    new RegExp(`\\bif\\s*\\(\\s*(?:[\\w$]+\\s*&&\\s*)?${ADMIN_FLAG}\\s*\\)\\s*\\{?\\s*(?:return\\s+)?[\\w$]+\\s*\\.\\s*redirect\\s*\\(\\s*(['"\`])(\\/[^'"\`\\s$]*)\\1\\s*\\)`, 'g'),
  ];
  for (const re of res) {
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (masked[m.index] !== raw[m.index]) continue; // the match starts in a comment or string
      out.add(m[2]);
    }
  }
  return out;
}

/**
 * Admin-gate middleware defined in this file: functions of `(req, res,
 * next)` whose body checks an admin flag and calls `next()`. Names only.
 * @returns {Set<string>}
 */
function adminGates(masked) {
  const out = new Set();
  if (!/\bnext\s*\(/.test(masked)) return out;
  const flag = new RegExp(`\\b${ADMIN_FLAG}\\b|\\brole\\s*[!=]==?`);
  for (const f of findFunctions(masked)) {
    if (!f.name || f.params.length !== 3 || f.params[2] !== 'next') continue;
    const body = masked.slice(f.bodyStart, f.bodyEnd);
    if (flag.test(body) && /\bnext\s*\(\s*\)/.test(body)) out.add(f.name);
  }
  return out;
}

/** `const alias = <x>.gate` / `= gate` bindings of known gates. */
function gateAliases(masked, gates) {
  const out = new Set();
  const RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:[\w$]+\s*\.\s*)*([A-Za-z_$][\w$]*)\s*[;\n]/g;
  let m;
  while ((m = RE.exec(masked)) !== null) if (gates.has(m[2])) out.add(m[1]);
  return out;
}

/**
 * Route registrations of `paths` whose middleware names no admin gate.
 * @param {string} raw
 * @param {string} masked
 * @param {Set<string>} paths  admin destinations
 * @param {Set<string>} gateNames  gates and their aliases
 * @returns {Array<{line: number, method: string, path: string}>}
 */
function ungatedAdminRoutes(raw, masked, paths, gateNames) {
  if (paths.size === 0) return [];
  const out = [];
  const RE = /\b(?:app|router|route[rs]?|server|api)\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*(['"`])(\/[^'"`]*)\2\s*,/g;
  let m;
  while ((m = RE.exec(raw)) !== null) {
    if (masked[m.index] !== raw[m.index]) continue;
    if (!paths.has(m[3])) continue;
    // The rest of the call: arguments up to the matching `)` on masked text.
    const open = raw.indexOf('(', m.index);
    let depth = 0;
    let end = -1;
    for (let i = open; i < masked.length; i += 1) {
      if (masked[i] === '(') depth += 1;
      else if (masked[i] === ')') { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    if (end === -1) continue;
    const args = masked.slice(m.index + m[0].length, end);
    const idents = args.match(/[A-Za-z_$][\w$]*/g) || [];
    if (idents.some((id) => gateNames.has(id) || /admin/i.test(id))) continue;
    out.push({ line: lineOf(raw, m.index), method: m[1].toUpperCase(), path: m[3] });
  }
  return out;
}

module.exports = {
  findSessionIdentityWrites, regeneratingFunctions, adminDestinations, adminGates, gateAliases, ungatedAdminRoutes,
};
