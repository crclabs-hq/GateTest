'use strict';
/**
 * Credential handling a login system gets wrong in its own code — three
 * shapes, each judged on evidence in the same file, never on a keyword alone.
 *
 *   plaintext-password-stored   a function receives `password`, puts it
 *       UNCHANGED into an object (or straight into the call) that the same
 *       function hands to a persistence call (`insert`, `insertOne`, `save`,
 *       `create`, `updateOne`, …), and the file never hashes anything
 *       (no bcrypt / argon2 / scrypt / pbkdf2 / createHash CALL in live
 *       code — an unused `require("bcrypt")` is not hashing). CWE-256.
 *       Two answers elsewhere also count: a hash hook ANYWHERE in the repo
 *       (`@BeforeInsert`, `beforeCreate`, `pre('save')`, a model that hashes
 *       its own `this.password` — see `hashesPasswordOnModel`, passed in as
 *       `opts.repoHashes`), and an identity-provider receiver
 *       (`management.users.create({ email, password, connection })` — the
 *       provider hashes it on its side).
 *       The value may be the request's own field (GT-F.16, 2026-10-27):
 *       `User.create({ email, password: req.body.password })`, or a local
 *       bound straight from it (`const { password } = req.body`) — see
 *       src/core/password-request.js; a re-binding or any hash answers it
 *       exactly as for a parameter.
 *
 *   plaintext-password-compare  a password comparator — a function NAMED for
 *       comparing/verifying/matching a password — whose body is a plain
 *       `===`/`==` of its own two parameters, or a stored-record field
 *       `<record>.password === password`, in a file with no hash-compare
 *       call. The password is checked as stored, so it is stored as typed;
 *       and `===` leaks its length/prefix by timing. CWE-256 / CWE-208.
 *       Two bare parameters are a password comparison only with a second
 *       fact: one is named for the STORED side (`fromDB`, `stored`, `hash`)
 *       or the function is called with a `<record>.password` field. A
 *       confirm-named operand (`confirmPassword`, `verify`, `repeat`) is a
 *       signup form checking two inputs, never a stored comparison.
 *       The other side may be the request's own field (GT-F.16):
 *       `user.password === req.body.password`, either order. A configured
 *       shared secret (`config.password`) is not a stored user record.
 *
 *   weak-password-policy        the regex a password is VALIDATED with
 *       (`<NAME>.test(<password-named value>)` in the same file) is a pure
 *       length/charset pattern — no lookahead requirement — with an EXPLICIT
 *       short length bound (`{1,20}`, `{3,}`) whose shortest accepted string
 *       is under 8 characters (`/^.{1,20}$/` accepts "a"). A charset-only
 *       `+`/`*` pattern states no length, so it is not judged, and a file
 *       that compares `password.length` against 8 or more has its length rule
 *       elsewhere. NIST SP 800-63B §5.1.1.2: at least 8. CWE-521.
 *
 * WHY THESE SHAPES AND NOT A KEYWORD. `password` appears in every web repo;
 * the precision corpus (reliability-corpus/real-world.json) holds nineteen
 * of them at exact ceilings. Each rule needs two or more facts that only
 * the defect produces together: the raw parameter AND the persistence call
 * AND no hashing; a comparator's NAME and its BODY; a regex's SHAPE and its
 * USE on a password. A signup check `password !== verify` is neither a
 * comparator nor a stored-record field, and is not reported.
 *
 * Callers pass test/example paths through their own scope rules; this file
 * is pure (text in, findings out) so its controls are unit tests.
 */

const { maskSource } = require('./source-strip');
const { execIdentBefore, leftmostMatches } = require('./ident-before');
const { findFunctions, matchForward } = require('./js-functions');
const { valueIsRequestPassword, boundFromRequest, storedFieldVersusRequest, NOT_A_RECORD_RE, rewritesRequestPasswordWithHash, NON_DB_CREATE_RE, reassignedWithHash, daoCreateHashProof } = require('./password-request');

const PASSWORD_NAME = 'password|passwd|pass|pwd';
const PASSWORD_IDENT_RE = new RegExp(`^(?:${PASSWORD_NAME})$`, 'i');

// A hashing / KDF CALL in live code. Identifiers survive masking; the call
// shape (`.x(` or `name(`) is what distinguishes use from an unused import.
// `promisify(bcrypt.hash)` / `promisify(crypto.pbkdf2)` also binds a live KDF.
const HASH_CALL_RE = /\b(?:bcrypt\w*|argon2\w*|scrypt\w*|pbkdf2\w*)\s*\.\s*\w+\s*\(|\b(?:hash|hashSync|hashPassword|hashpw|scrypt|scryptSync|pbkdf2|pbkdf2Sync|createHash|genSalt|genSaltSync|digest|subtle\s*\.\s*\w+)\s*\(|\bpromisify\s*\(\s*(?:bcrypt\w*|argon2\w*|scrypt\w*|pbkdf2\w*|crypto)\s*\.\s*(?:hash|scrypt|pbkdf2)\w*/;

// The persistence calls a document/row is written with (Mongo driver,
// Mongoose, Sequelize, Prisma, TypeORM, Knex). `.set`, `.add`, `.put` are
// deliberately absent: Map/Set/HTTP clients use them for everything.
const PERSIST_RE = '(?:insert|insertOne|insertMany|save|create|upsert|updateOne|updateMany|findOneAndUpdate|replaceOne)';

// Comparator names: `comparePassword`, `checkPassword`, `verifyPassword`,
// `passwordMatches`, `isPasswordValid`, `validatePassword`.
const COMPARATOR_NAME_RE = /^(?:(?:compare|check|verify|match|validate|equals?|test)\w*(?:password|passwd|pwd)\w*|(?:is)?(?:password|passwd|pwd)\w*(?:match(?:es)?|equals?|valid|ok|correct|compare)\w*)$/i;

// A hash hook / a model hashing its own credential field. Strings are masked
// in `masked`, so `pre('save'` is read from raw at a position masked shows as
// code; decorators and hook names survive masking.
const HASH_HOOK_RE = /@\s*(?:BeforeInsert|BeforeUpdate)\b|\b(?:beforeCreate|beforeUpdate|beforeSave|beforeInsert|beforeValidate|beforeChange)\b|\.\s*pre\s*\(\s*(['"`])(?:save|validate)\1|\bthis\s*\.\s*(?:password|passwd|pwd|passwordHash)\s*=\s*(?:await\s+)?[^;\n]*(?:\b(?:bcrypt\w*|argon2\w*|scrypt\w*|pbkdf2\w*)\s*\.\s*\w+|\bhash\w*)\s*\(/g;

// Sequelize registers a hook by NAME: `User.addHook('beforeCreate', fn)`. The
// name is a string, which the mask blanks, so it is read from the raw text at a
// position the mask shows as code (the `.addHook(` call itself).
const ADD_HOOK_RE = /\.\s*(?:addHook|hook)\s*\(\s*(['"`])(?:beforeCreate|beforeUpdate|beforeSave|beforeBulkCreate|beforeValidate|beforeUpsert)\1/g;

const PASSWORD_TOKENS = new Set(['password', 'passwd', 'pwd']);
const namesPassword = (name) => nameTokens(name).some((t) => PASSWORD_TOKENS.has(t));

/** The hook proofs of the lifecycle-hook idioms (`@BeforeInsert`, `pre('save')`, `this.password = hash(…)`, a hook name + a hash call in the file). */
function hashHookProof(text, masked) {
  HASH_HOOK_RE.lastIndex = 0;
  let m;
  while ((m = HASH_HOOK_RE.exec(text)) !== null) {
    if (masked[m.index] !== text[m.index]) continue; // inside a comment or string
    // A hook name alone is not hashing: the file must also hash.
    if (/^\s*@|\b(?:before|pre)/i.test(m[0]) && !HASH_CALL_RE.test(masked)) continue;
    return true;
  }
  return false;
}

/**
 * `User.addHook('beforeCreate', async (u) => { u.password = await bcrypt.hash(…) })`
 * — the hook name is the one string argument read here. The callback itself
 * must hash; a callback passed by name (`addHook('beforeCreate', hashIt)`) is
 * answered by a hash call anywhere in the file, as every other hook is.
 * Every registration is judged, not the first.
 */
function addHookProof(text, masked) {
  ADD_HOOK_RE.lastIndex = 0;
  let m;
  while ((m = ADD_HOOK_RE.exec(text)) !== null) {
    if (masked[m.index] !== text[m.index]) continue;
    const open = text.indexOf('(', m.index);
    const close = matchBrace(masked, open);
    if (close === -1) continue;
    if (HASH_CALL_RE.test(masked.slice(open, close + 1))) return true;
    const hookBody = masked.slice(open, close + 1);
    if (HASH_CALL_RE.test(masked) && (/^\s*,\s*[A-Za-z_$][\w$]*\s*\)$/.test(text.slice(m.index + m[0].length, close + 1)) || new RegExp(`\\b[A-Za-z_$][\\w$]*\\s*\\.\\s*(?:${PASSWORD_NAME})\\s*=\\s*(?:await\\s+)?[^;\\n]*\\b(?:\\w*hash\\w*|bcrypt\\w*|encrypt\\w*|digest\\w*)\\s*\\(`, 'i').test(hookBody))) return true;
  }
  return false;
}

/** Mongoose: `password: { type: String, set: (v) => bcrypt.hashSync(v) }` — a setter on the password field that hashes. */
function schemaSetterProof(masked) {
  const KEY_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*:\s*\{/g;
  let m;
  while ((m = KEY_RE.exec(masked)) !== null) {
    if (!namesPassword(m[1])) continue;
    const open = m.index + m[0].length - 1;
    const close = matchBrace(masked, open);
    const obj = close === -1 ? '' : masked.slice(open, close + 1);
    if (/(?<![\w$.])set\s*(?::|\()/.test(obj) && HASH_CALL_RE.test(obj)) return true;
  }
  return false;
}

/**
 * TypeORM: `@Column({ transformer: { to: (v) => bcrypt.hashSync(v) } }) password` (or the
 * EntitySchema form `password: { transformer: … }`) — a column transformer that hashes,
 * on a password-named column. A transformer on any other column proves nothing.
 */
function columnTransformerProof(masked) {
  const KEY_RE = /(?<![\w$.])transformer\s*:\s*/g;
  let m;
  while ((m = KEY_RE.exec(masked)) !== null) {
    const at = m.index + m[0].length;
    const open = /^[{[(]/.test(masked.slice(at)) ? at : -1;
    const close = open === -1 ? -1 : matchBrace(masked, open);
    const value = close === -1 ? masked.slice(at, at + 200).split(/[,\n]/)[0] : masked.slice(open, close + 1);
    if (!HASH_CALL_RE.test(value)) continue;
    // The options object the transformer sits in, then what that object belongs to.
    let depth = 0;
    let obj = -1;
    for (let i = m.index - 1; i >= 0; i -= 1) {
      if (masked[i] === '}') depth += 1;
      else if (masked[i] === '{') { if (depth === 0) { obj = i; break; } depth -= 1; }
    }
    if (obj === -1) continue;
    const owner = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*:\s*$/.exec(masked.slice(Math.max(0, obj - 80), obj));
    if (owner && namesPassword(owner[1])) return true;
    const end = matchBrace(masked, obj);
    const prop = end === -1 ? null : /^\s*\)\s*(?:(?:public|private|protected|readonly)\s+)*([A-Za-z_$][\w$]*)/.exec(masked.slice(end + 1, end + 120));
    if (prop && namesPassword(prop[1])) return true;
  }
  return false;
}

/**
 * Does this file hash a password on the MODEL / in a lifecycle hook / in the
 * request pipeline — the answer to a `repo.save({ email, password })` (or
 * `User.create({ email, password: req.body.password })`) written in another
 * file? Pure; the caller (src/modules/security.js) asks it of every scanned
 * file and passes the repo-wide answer to `findPasswordDefects` as
 * `repoHashes`. The proofs, each reading a hash call through the one
 * HASH_CALL_RE: a lifecycle hook (`@BeforeInsert`, `pre('save')`,
 * `this.password = hash(…)`, `beforeChange`), a Sequelize `addHook('beforeCreate', …)`,
 * a Mongoose `set:` on the password field, a TypeORM `transformer` on the
 * password column, and middleware that rewrites `req.body.password` with a hash.
 * A proof that throws proves nothing: the finding stays.
 */
function hashesPasswordOnModel(raw) {
  const text = String(raw);
  if (!new RegExp(PASSWORD_NAME, 'i').test(text)) return false;
  let masked;
  try { masked = maskSource(text); } catch { return false; }
  const proofs = [
    () => hashHookProof(text, masked),
    () => addHookProof(text, masked),
    () => schemaSetterProof(masked),
    () => columnTransformerProof(masked),
    () => daoCreateHashProof(masked, PASSWORD_NAME, HASH_CALL_RE, matchForward),
    () => rewritesRequestPasswordWithHash(masked, PASSWORD_NAME, HASH_CALL_RE),
  ];
  return proofs.some((proof) => { try { return proof(); } catch { return false; } });
}

// Identity-provider receivers: the provider stores and hashes the credential,
// so passing it `password` is the documented API, not a plaintext store.
const IDP_RECEIVER_RE = /\b(?:management|auth0|cognito|okta|keycloak|clerk|firebase|supabase|workos|stytch|identity\w*|idp|userPool\w*|directory)\b/i;

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i += 1) if (text.charCodeAt(i) === 10) n += 1;
  return n;
}

/**
 * The innermost function whose body holds `pos`: `{ params, bodyStart,
 * bodyEnd }` from src/core/js-functions.js findFunctions, or null.
 */
function enclosingFn(fns, pos) {
  let best = null;
  for (const fn of fns) {
    if (fn.expression || fn.bodyStart >= pos || fn.bodyEnd < pos) continue;
    if (!best || fn.bodyStart > best.bodyStart) best = fn;
  }
  return best;
}

function matchBrace(masked, open) { return matchForward(masked, open); }

/** Plaintext storage: see the file header. */
function findPlaintextStored(raw, masked, fns, repoHashes = false) {
  if (repoHashes || HASH_CALL_RE.test(masked)) return [];
  const out = [];
  // `password` as a shorthand property or `password: <param>` inside an
  // object literal: preceded by `{` or `,` (whitespace/newlines between),
  // followed by `,` `}` or `:`.
  const PROP_RE = new RegExp(`([{,]\\s*)(${PASSWORD_NAME})\\b\\s*(?=[,}:])`, 'gi');
  let m;
  while ((m = PROP_RE.exec(masked)) !== null) {
    const keyAt = m.index + m[1].length;
    const key = m[2];
    let value = key;
    const tail = masked.slice(keyAt + key.length);
    const after = tail.match(/^\s*:\s*([A-Za-z_$][\w$]*)\s*(?=[,}])/);
    // `password: req.body.password` — the request's own field (src/core/password-request.js).
    const fromRequest = !after && valueIsRequestPassword(tail, PASSWORD_NAME);
    if (after) value = after[1];
    else if (!fromRequest && /^\s*:/.test(tail)) continue; // `password: <expression>` — not the raw value
    if (!fromRequest && !PASSWORD_IDENT_RE.test(value)) continue;
    const found = enclosingFn(fns, keyAt);
    // A request password needs no parameter: a top-level script reads it as well.
    const fn = found || (fromRequest ? { params: [], bodyStart: 0, bodyEnd: masked.length - 1 } : null);
    if (!fn) continue;
    const body = masked.slice(fn.bodyStart, fn.bodyEnd + 1);
    // The raw value: a parameter, or a local bound straight from the request;
    // never reassigned before use (`password = await hash(password)`).
    if (!fromRequest) {
      if (fn.params.includes(value)) {
        if (new RegExp(`(?:^|[^.\\w$])${value}\\s*=(?!=)`).test(body)) continue;
      } else if (!boundFromRequest(body, value)) continue;
    }
    // Which object literal holds the property, and is IT persisted?
    let open = -1;
    let depth = 0;
    for (let i = keyAt - 1; i > fn.bodyStart; i -= 1) {
      const c = masked[i];
      if (c === '}') depth += 1;
      else if (c === '{') { if (depth === 0) { open = i; break; } depth -= 1; }
    }
    if (open === -1) continue;
    const before = masked.slice(Math.max(fn.bodyStart, open - 200), open);
    const bound = before.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*$/);
    const inline = new RegExp(`\\.\\s*${PERSIST_RE}\\s*\\(\\s*(?:[\\w$]+\\s*,\\s*)?$`).test(before);
    let persisted = inline;
    let receiver = '';
    let persistMethod = '';
    if (inline) {
      const chain = new RegExp(`([\\w$]+(?:\\s*(?:\\.\\s*[\\w$]+|\\(\\s*\\)))*)\\s*\\.\\s*(${PERSIST_RE})\\s*\\(\\s*(?:[\\w$]+\\s*,\\s*)?$`).exec(before);
      receiver = chain ? chain[1] : '';
      persistMethod = chain ? chain[2] : '';
    }
    if (!persisted && bound) {
      const rest = masked.slice(open, fn.bodyEnd);
      const call = new RegExp(`([\\w$.\\s()]*?)\\.\\s*(${PERSIST_RE})\\s*\\(\\s*${bound[1]}\\b`).exec(rest);
      if (call) {
        const between = rest.slice(0, call.index);
        if (!reassignedWithHash(between, masked.slice(fn.bodyStart, open), bound[1], key, HASH_CALL_RE)) {
          persisted = true;
          receiver = call[1];
          persistMethod = call[2];
        }
      }
    }
    if (!persisted) continue;
    // The receiver chain names an identity provider (`management.users.create`),
    // a non-DB DTO/client factory (`LoginUserDto.create`), or Auth0's `connection` key.
    if (IDP_RECEIVER_RE.test(receiver)) continue;
    if (persistMethod === 'create' && NON_DB_CREATE_RE.test(receiver.trim())) continue;
    if (/[{,]\s*connection\b\s*[,}:]/.test(masked.slice(open, matchBrace(masked, open) + 1))) continue;
    out.push({
      rule: 'plaintext-password-stored',
      line: lineOf(raw, keyAt),
      message: `${fromRequest ? 'the request\'s password field' : `the \`${value}\` ${fn.params.includes(value) ? 'parameter' : 'value from the request'}`} is written to the database as received — no bcrypt/scrypt/argon2/pbkdf2 call anywhere in this file (an unused import does not hash). Anyone who reads the table reads every password (CWE-256)`,
      fix: 'Store a slow salted hash instead: `password: await bcrypt.hash(password, 12)` (or argon2id / scrypt), and compare with `bcrypt.compare` at login.',
    });
  }
  return out;
}

// Operands of a signup form's two inputs, and operands naming the stored side.
const CONFIRM_TOKENS = new Set(['confirm', 'confirmation', 'verify', 'verification', 'repeat', 'retype', 'again', 'second', 'reenter', 'match', 'matches', 'check']);
const STORED_TOKENS = new Set(['db', 'stored', 'saved', 'store', 'hash', 'hashed', 'record', 'existing', 'actual', 'expected', 'original', 'entity', 'digest']);
/** Camel / snake case split into lower-case tokens: `fromDB` -> from, db. */
function nameTokens(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toLowerCase());
}
const CONFIRM_NAME_RE = { test: (n) => nameTokens(n).some((t) => CONFIRM_TOKENS.has(t)) };
const STORED_SIDE_RE = { test: (n) => nameTokens(n).some((t) => STORED_TOKENS.has(t)) };

/** Is `fnName(` called anywhere in `masked` with a `<record>.password` argument? */
function calledWithStoredField(masked, fnName) {
  const n = fnName.replace(/\$/g, '\\$');
  const re = new RegExp(`\\b${n}\\s*\\(([^()]*)\\)`, 'g');
  let m;
  while ((m = re.exec(masked)) !== null) {
    if (new RegExp(`(?<![\\w$])\\$*(?!req\\b|request\\b|body\\b|form\\b|params\\b|query\\b)[A-Za-z_][\\w$]*\\.(?:${PASSWORD_NAME})\\b`, 'i').test(m[1])) return true;
  }
  return false;
}

/** Plaintext comparison: see the file header. */
function findPlaintextCompare(raw, masked) {
  if (HASH_CALL_RE.test(masked)) return [];
  const out = [];
  const seen = new Set();
  const push = (index, message) => {
    const line = lineOf(raw, index);
    if (seen.has(line)) return;
    seen.add(line);
    out.push({
      rule: 'plaintext-password-compare',
      line,
      message,
      fix: 'Store a slow salted hash (bcrypt / argon2id / scrypt) and verify with its constant-time compare (`await bcrypt.compare(candidate, storedHash)`).',
    });
  };
  // 1. A comparator named for passwords whose body compares its two params.
  for (const m of defMatches(masked)) {
    const name = m[1] || m[3] || m[5];
    if (!COMPARATOR_NAME_RE.test(name)) continue;
    const ps = String(m[2] ?? m[4] ?? m[6] ?? '').split(',').map((p) => p.trim().replace(/\s*=.*$/s, '')).filter((p) => /^[A-Za-z_$][\w$]*$/.test(p));
    if (ps.length !== 2) continue;
    const start = m.index + m[0].length;
    let body;
    if (m[0].endsWith('{')) {
      const close = matchBrace(masked, start - 1);
      if (close === -1) continue;
      body = masked.slice(start, close);
    } else {
      body = masked.slice(start, start + 200).split(/[;\n]/)[0];
    }
    // A confirm-named operand is a signup form checking two inputs.
    if (ps.some((p) => CONFIRM_NAME_RE.test(p))) continue;
    // Two bare parameters: a stored-side name, or a call that passes a
    // `<record>.password` field, says one of them IS the stored value.
    if (!ps.some((p) => STORED_SIDE_RE.test(p)) && !calledWithStoredField(masked, name)) continue;
    const [a, b] = ps.map((p) => p.replace(/\$/g, '\\$'));
    const EQ_RE = new RegExp(`\\b(?:${a}\\s*={2,3}\\s*${b}|${b}\\s*={2,3}\\s*${a})\\b`);
    const eq = body.match(EQ_RE);
    if (!eq) continue;
    push(start + eq.index, `\`${name}\` compares the stored password to the submitted one with \`===\` — the password is kept as typed (no hash to compare against) and the comparison leaks by timing (CWE-256, CWE-208)`);
  }
  // 2. `<record>.password === password` — a stored field against the raw input.
  let m;
  const FIELD_RE = new RegExp(`(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\.(?:${PASSWORD_NAME})\\s*[!=]==?\\s*(${PASSWORD_NAME})\\b(?!\\s*[.(\\[])|\\b(${PASSWORD_NAME})\\s*[!=]==?\\s*([A-Za-z_$][\\w$]*)\\.(?:${PASSWORD_NAME})\\b`, 'gi');
  while ((m = FIELD_RE.exec(masked)) !== null) {
    const record = m[1] || m[4];
    if (NOT_A_RECORD_RE.test(record)) continue;
    push(m.index, `\`${record}.password\` is compared to the submitted password with \`===\` — the stored value is the plaintext password (CWE-256)`);
  }
  // 3. `<record>.password === req.body.password` — a stored field against the
  // request's own field (src/core/password-request.js), in either order.
  const REQUEST_RE = new RegExp(storedFieldVersusRequest(PASSWORD_NAME), 'gi');
  while ((m = REQUEST_RE.exec(masked)) !== null) {
    const record = m[1] || m[2];
    if (NOT_A_RECORD_RE.test(record)) continue;
    push(m.index, `\`${record}.password\` is compared to \`req.body.password\` with \`===\` — the stored value is the plaintext password (CWE-256) and the comparison leaks its length by timing (CWE-208)`);
  }
  return out;
}

/** Shortest string a pure length/charset pattern accepts, or null when the shape is not one. */
function minLengthOf(source) {
  if (/\(\?[=!]/.test(source)) return null; // a lookahead is a composition rule — not ours
  const m = source.match(/^\^((?:\.|\\S|\\w|\[[^\]]+\]))(\{(\d+)(?:,(\d*))?\}|\+|\*)\$$/);
  if (!m) return null;
  if (m[2] === '+') return 1;
  if (m[2] === '*') return 0;
  return Number(m[3]);
}

/** `password.length < 12`, `pwd.length >= 8`, `12 > password.length` — a bound of 8 or more. */
function comparesLengthAtLeastEight(masked) {
  const side = `[\\w$.]*(?:${PASSWORD_NAME})\\w*\\s*\\.\\s*length`;
  const a = new RegExp(`${side}\\s*(?:<=?|>=?|[!=]==?)\\s*(\\d+)`, 'gi');
  const b = new RegExp(`(\\d+)\\s*(?:<=?|>=?|[!=]==?)\\s*${side}`, 'gi');
  for (const re of [a, b]) {
    let m;
    while ((m = re.exec(masked)) !== null) if (Number(m[1]) >= 8) return true;
  }
  return false;
}

// The comparator definitions, three arms of one alternation: `function name(a, b) {`, `name = (a, b) => {` / `name: function (a, b) {`
// and `name = (a, b) => expr`. The last two start `\b([\w$]+)`, which a regex re-reads from every position of a long identifier
// (`$token$`, `a$b`: seconds at 64 KB), so each is read once per identifier run (./ident-before.js). Groups: 1-2, 3-4, 5-6.
const DEF_FUNCTION_RE = /\bfunction\s+([\w$]+)\s*\(([^()]*)\)\s*\{/g;
const DEF_BLOCK_TAIL = /\s*[:=]\s*(?:function\b[^(]*)?\(([^()]*)\)\s*(?:=>\s*)?\{/;
const DEF_EXPR_TAIL = /\s*[:=]\s*\(([^()]*)\)\s*=>\s*(?!\{)/;
// The `/regex/` declarations: `const NAME = /^...$/` and `NAME: /^...$/`. Groups: 1, 2.
const DECL_CONST_RE = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*\/(?=[ ])/g;
const DECL_KEY_TAIL = /\s*:\s*\/(?=[ ])/;

/** An arm's match laid out as the one-regex alternation lays it: arm group k sits at `slots[k]` of `width`. */
function laid(m, width, slots) {
  if (!m) return null;
  const out = Array(width).fill(undefined);
  out[0] = m[0];
  slots.forEach((to, k) => { out[to] = m[k + 1]; });
  out.index = m.index;
  return out;
}
const globalArm = (re, text, width, slots) => (from) => { re.lastIndex = from; return laid(re.exec(text), width, slots); };

function* defMatches(text) {
  for (const [, m] of leftmostMatches([
    globalArm(DEF_FUNCTION_RE, text, 7, [1, 2]),
    (from) => laid(execIdentBefore(text, DEF_BLOCK_TAIL, from), 7, [3, 4]),
    (from) => laid(execIdentBefore(text, DEF_EXPR_TAIL, from), 7, [5, 6]),
  ])) yield m;
}

function* declMatches(text) {
  for (const [, m] of leftmostMatches([
    globalArm(DECL_CONST_RE, text, 3, [1]),
    (from) => laid(execIdentBefore(text, DECL_KEY_TAIL, from), 3, [2]),
  ])) yield m;
}

/** Weak password policy: see the file header. */
function findWeakPolicy(raw, masked) {
  const out = [];
  for (const m of declMatches(masked)) {
    const name = m[1] || m[2];
    if (!new RegExp(`(?:${PASSWORD_NAME})`, 'i').test(name)) continue;
    const at = m.index + m[0].length - 1; // the opening `/`
    const close = masked.indexOf('/', at + 1);
    if (close === -1) continue;
    const source = raw.slice(at + 1, close);
    const min = minLengthOf(source);
    if (min === null || min >= 8) continue;
    // Only an EXPLICIT short bound is a length rule: `+` / `*` after a charset
    // states no length at all (the length is checked somewhere else).
    if (!/\{\d+(?:,\d*)?\}\$$/.test(source)) continue;
    // The file compares password.length against 8+ itself: the length rule
    // exists, this regex is the charset check beside it.
    if (comparesLengthAtLeastEight(masked)) continue;
    // USED on a password: `<NAME>.test(<password-named value>)`.
    const USE_RE = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\s*\\.\\s*test\\s*\\(\\s*[\\w$.]*(?:${PASSWORD_NAME})\\w*\\s*\\)`, 'i');
    if (!USE_RE.test(masked)) continue;
    out.push({
      rule: 'weak-password-policy',
      line: lineOf(raw, at),
      message: `\`${name}\` (/${source}/) is the password rule and accepts a ${min}-character password — guessing needs no dictionary (CWE-521; NIST SP 800-63B asks for at least 8)`,
      fix: 'Require at least 8 characters (NIST SP 800-63B) and check candidates against a breached-password list, e.g. `/^.{8,64}$/` plus a blocklist.',
    });
  }
  return out;
}

/**
 * Every credential-handling defect in one JS/TS source. Pure.
 * @param {string} raw  file content
 * @param {{repoHashes?: boolean}} [opts]  `repoHashes`: another file of the repo hashes passwords on the model / in a hook
 * @returns {Array<{rule: string, line: number, message: string, fix: string}>}
 */
function findPasswordDefects(raw, opts = {}) {
  const text = String(raw);
  if (!new RegExp(PASSWORD_NAME, 'i').test(text)) return [];
  const masked = maskSource(text);
  return [
    ...findPlaintextStored(text, masked, findFunctions(masked), opts.repoHashes === true),
    ...findPlaintextCompare(text, masked),
    ...findWeakPolicy(text, masked),
  ];
}

module.exports = { findPasswordDefects, hashesPasswordOnModel, minLengthOf, enclosingFn, lineOf, nameTokens, COMPARATOR_NAME_RE };
