'use strict';
/**
 * The password that IS the request (GT-F.16): the pieces src/core/
 * password-rules.js needs to recognise `req.body.password` itself, not only a
 * function parameter named `password`.
 *
 *   plaintext-password-stored   `User.create({ email, password: req.body.password })`
 *       and `const { password } = req.body; … User.create({ email, password })`
 *       put the request's password into the persistence call unchanged.
 *   plaintext-password-compare  `user.password === req.body.password` compares
 *       the stored field with the typed one; the stored value is the
 *       plaintext, and `===` leaks its length / prefix by timing.
 *
 * Same evidence as the parameter forms (no hash call in the file, no hash hook
 * in the repo, no identity-provider receiver — password-rules decides that):
 * this file only says WHERE the value came from. The request root is `req`,
 * `request`, or `ctx.request` / `ctx.req`; the part is `body`, `query` or
 * `params`. A bracket form (`req.body["password"]`) is not read (the mask
 * blanks the key).
 *
 * Pure: text in, answers out.
 */

// `req.body`, `request.query`, `ctx.request.body` — the request's own payload.
const REQ_ROOT = '(?:(?:ctx|context)\\s*\\.\\s*)?(?:req|request)\\s*\\.\\s*(?:body|query|params)';

/** The request's password field as an expression: `req.body.password` (capture-free, no trailing member / call). */
const requestPassword = (names) => `${REQ_ROOT}\\s*\\.\\s*(?:${names})\\b(?![\\w$]|\\s*[.(\\[])`;

/**
 * Does `tail` — the masked text right after a `password` key — read
 * `: req.body.password` and end the property there (`,` `}` or a newline)?
 */
function valueIsRequestPassword(tail, names) {
  return new RegExp(`^\\s*:\\s*${requestPassword(names)}\\s*(?=[,}\\n)])`, 'i').test(tail);
}

/**
 * Is `name` (a password-named local) bound straight from the request inside
 * this function body — `const { name } = req.body` or `const name = req.body.name`
 * — and never assigned to again (a later `name = await hash(name)` is the
 * author's own answer)?
 */
function boundFromRequest(body, name) {
  const n = name.replace(/\$/g, '\\$');
  const destructured = new RegExp(`\\b(?:const|let|var)\\s*\\{[^{}]*(?<![\\w$.:])${n}\\b(?!\\s*:)[^{}]*\\}\\s*=\\s*${REQ_ROOT}(?!\\s*\\.)`, 'i');
  const assigned = new RegExp(`\\b(?:const|let|var)\\s+${n}\\s*=\\s*${REQ_ROOT}\\s*\\.\\s*${n}\\b(?![\\w$]|\\s*[.(\\[])`, 'i');
  if (!destructured.test(body) && !assigned.test(body)) return false;
  // Any assignment that is not the declaration itself re-binds it.
  return !new RegExp(`(?<!\\b(?:const|let|var)\\s+)(?<![\\w$.])${n}\\s*=(?!=)`).test(body);
}

// Receivers that are not a stored credential record: the request itself, a
// plain options bag, and configuration (a shared secret from the environment
// is a different defect — CWE-208 only — and not a user's stored password).
const NOT_A_RECORD_RE = /^(?:req|request|body|ctx|context|params|query|form|input|data|args|options|opts|this|config|conf|cfg|settings|env|secrets?|credentials?)$/i;

/** `<record>.password === req.body.password` (either order), as a RegExp source over masked text. */
function storedFieldVersusRequest(names) {
  const field = `([A-Za-z_$][\\w$]*)\\s*\\.\\s*(?:${names})\\b(?![\\w$]|\\s*[.(\\[])`;
  const op = '\\s*[!=]==?\\s*';
  return `(?<![\\w$.])${field}${op}${requestPassword(names)}|${requestPassword(names)}${op}(?<![\\w$.])${field}`;
}

/**
 * Does this masked text REWRITE the request's own password with a hash — the
 * middleware that answers a `User.create({ password: req.body.password })`
 * written in another file (review of PR 7295, round 1)?
 *
 *   req.body.password = await bcrypt.hash(req.body.password, 12)
 *   req.body = { ...req.body, password: await argon2.hash(req.body.password) }
 *   Object.assign(req.body, { password: await hashPassword(req.body.password) })
 *
 * `hashCall` is src/core/password-rules.js HASH_CALL_RE, passed in: what a hash
 * call IS has one definition and this file does not restate it. The hash must
 * sit on the right-hand side of THAT assignment (to its `;`, or 300 characters),
 * so a request field assigned something else, or a hash somewhere else in the
 * file, proves nothing here. Every assignment is judged, not the first.
 */
function rewritesRequestPasswordWithHash(masked, names, hashCall) {
  const field = new RegExp(`${REQ_ROOT}\\s*\\.\\s*(?:${names})\\b\\s*=(?!=)`, 'gi');
  const whole = new RegExp(`(?:Object\\s*\\.\\s*assign\\s*\\(\\s*${REQ_ROOT}\\s*,|${REQ_ROOT}\\s*=(?!=))`, 'gi');
  const key = new RegExp(`(?<![\\w$.])(?:${names})\\s*:\\s*`, 'gi');
  const rhs = (from) => { const end = masked.indexOf(';', from); return masked.slice(from, end === -1 || end - from > 300 ? from + 300 : end); };
  let m;
  while ((m = field.exec(masked)) !== null) if (hashCall.test(rhs(m.index + m[0].length))) return true;
  while ((m = whole.exec(masked)) !== null) {
    const text = rhs(m.index + m[0].length);
    key.lastIndex = 0;
    for (let k = key.exec(text); k !== null; k = key.exec(text)) if (hashCall.test(text.slice(k.index + k[0].length, k.index + k[0].length + 160))) return true;
  }
  return false;
}

// Non-DB factory receivers whose `.create({...})` builds an in-memory DTO,
// request/payload object, HTTP client, or mailer — not a database write.
const NON_DB_CREATE_RE = /(?:^|\.)\s*(?:[A-Za-z_$][\w$]*(?:Dto|DTO|Request|Command|Payload|Validator|Schema|Token|Error|Client|Mailer|Transporter)|Object|axios|http|https|nodemailer)\s*$/;

// Custom same-file/imported password-hashing helper calls (e.g. `generateHash(pw)`,
// `encryptPassword(pw)`). Deliberately excludes plain transforms like `.trim()` / `String()`.
const HASH_HELPER_CALL_RE = /\b(?:(?:[A-Za-z_$][\w$]*\s*\.\s*)?(?:hash(?:Password|Passwd|Pwd|Secret|Sync|Async|ed)?|generateHash|makeHash|computeHash|createHash|encrypt(?:Password|Passwd|Pwd)|pbkdf2\w*|scrypt\w*|argon2\w*|bcrypt\w*)|(?:password|passwd|pwd|crypto|hasher)\w*\s*\.\s*(?:hash\w*|encrypt\w*|digest\w*|kdf\w*))\s*\(/i;
const DAO_EXPORT_OR_MODEL_RE = /\b(?:prototype|class|module\s*\.\s*exports|export\s+(?:default|class|const))\b/;
const HTTP_PARAM_RE = /^(?:req|request|res|response|reply|ctx|context|next|event)$/i;

function isProvenHashRhs(rhs, prior, hashCall) {
  const isHash = (expr) => hashCall.test(expr) || HASH_HELPER_CALL_RE.test(expr);
  if (isHash(rhs)) return true;
  const ident = /^(?:await\s+)?([A-Za-z_$][\w$]*)\s*$/.exec(rhs);
  if (!ident) return false;
  const escVar = ident[1].replace(/\$/g, '\\$');
  const varRe = new RegExp(`(?:\\b(?:const|let|var)\\s+|(?<![\\w$.]))${escVar}\\s*=(?!=)\\s*([^;\\n]{1,240})`, 'g');
  let lastVar = null;
  for (let m = varRe.exec(prior); m !== null; m = varRe.exec(prior)) lastVar = m;
  if (lastVar) return isHash(lastVar[1]);
  const cbRe = new RegExp(`(?:\\bfunction\\s*\\([^()]{0,80}\\b${escVar}\\b[^()]{0,80}\\)|\\([^()]{0,80}\\b${escVar}\\b[^()]{0,80}\\)\\s*=>|\\b${escVar}\\s*=>)\\s*\\{`, 'g');
  let lastCb = null;
  for (let m = cbRe.exec(prior); m !== null; m = cbRe.exec(prior)) lastCb = m;
  return Boolean(lastCb && isHash(prior.slice(0, lastCb.index)));
}

/**
 * Was `<objName>.<key>` reassigned inside `between` (before persistence) to a proven
 * password hash — a direct hash call, a same-function variable assigned from one, or
 * a callback/waterfall parameter preceded by one? Never suppresses on `.trim()`.
 */
function reassignedWithHash(between, beforeAssign, objName, key, hashCall) {
  const escObj = objName.replace(/\$/g, '\\$');
  const escKey = key.replace(/\$/g, '\\$');
  const assignRe = new RegExp(`\\b${escObj}\\s*\\.\\s*${escKey}\\s*=(?!=)\\s*([^;\\n]{1,240})`, 'g');
  let last = null;
  for (let m = assignRe.exec(between); m !== null; m = assignRe.exec(between)) last = m;
  if (!last) return false;
  return isProvenHashRhs(last[1].trim(), beforeAssign + between.slice(0, last.index), hashCall);
}

/**
 * Exported model/DAO persistence method (`create`/`insert`/`insertOne`/`save`/`upsert`)
 * defined on a class, prototype, or exported DAO object whose own data parameter's
 * password field is hashed inside that method body. Never matches route handlers
 * (`register`/`(req, res)`), bare calls (`db.save()`), or non-hashing mutations.
 */
function daoCreateHashProof(masked, names, hashCall, matchForward) {
  if (!hashCall.test(masked) || !DAO_EXPORT_OR_MODEL_RE.test(masked)) return false;
  const defRe = /(?:(?:^|[;{},]\s*)(?:(?:public|private|protected|static|async)\s+)*(?:create|insert|insertOne|save|upsert)\s*(?::\s*(?:async\s+)?(?:function\s*)?)?\(\s*([^()]{1,120})\)\s*(?:=>\s*)?\{|\.\s*prototype\s*\.\s*(?:create|insert|insertOne|save|upsert)\s*=\s*(?:async\s+)?(?:function\s*)?\(\s*([^()]{1,120})\)\s*(?:=>\s*)?\{)/gm;
  let m;
  while ((m = defRe.exec(masked)) !== null) {
    const params = (m[1] || m[2] || '').split(',').map((p) => p.trim().replace(/\s*[=:].*$/s, '')).filter(Boolean);
    if (!params.length || params.some((p) => HTTP_PARAM_RE.test(p)) || !/^[A-Za-z_$][\w$]*$/.test(params[0])) continue;
    const open = m.index + m[0].length - 1;
    const close = matchForward(masked, open);
    if (close === -1) continue;
    const body = masked.slice(open + 1, close);
    const assignRe = new RegExp(`\\b${params[0].replace(/\$/g, '\\$')}\\s*\\.\\s*(?:${names})\\s*=(?!=)\\s*([^;\\n]{1,240})`, 'gi');
    let a;
    while ((a = assignRe.exec(body)) !== null) {
      if (isProvenHashRhs(a[1].trim(), body.slice(0, a.index), hashCall)) return true;
    }
  }
  return false;
}

module.exports = { valueIsRequestPassword, boundFromRequest, storedFieldVersusRequest, NOT_A_RECORD_RE, requestPassword, rewritesRequestPasswordWithHash, NON_DB_CREATE_RE, reassignedWithHash, daoCreateHashProof };
