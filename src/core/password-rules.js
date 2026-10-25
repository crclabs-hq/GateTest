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
 *
 *   plaintext-password-compare  a password comparator — a function NAMED for
 *       comparing/verifying/matching a password — whose body is a plain
 *       `===`/`==` of its own two parameters, or a stored-record field
 *       `<record>.password === password`, in a file with no hash-compare
 *       call. The password is checked as stored, so it is stored as typed;
 *       and `===` leaks its length/prefix by timing. CWE-256 / CWE-208.
 *
 *   weak-password-policy        the regex a password is VALIDATED with
 *       (`<NAME>.test(<password-named value>)` in the same file) is a pure
 *       length/charset pattern — no lookahead requirement — whose shortest
 *       accepted string is under 8 characters (`/^.{1,20}$/` accepts "a").
 *       NIST SP 800-63B §5.1.1.2: at least 8. CWE-521.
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
const { findFunctions, matchForward } = require('./js-functions');

const PASSWORD_NAME = 'password|passwd|pass|pwd';
const PASSWORD_IDENT_RE = new RegExp(`^(?:${PASSWORD_NAME})$`, 'i');

// A hashing / KDF CALL in live code. Identifiers survive masking; the call
// shape (`.x(` or `name(`) is what distinguishes use from an unused import.
const HASH_CALL_RE = /\b(?:bcrypt\w*|argon2\w*|scrypt\w*|pbkdf2\w*)\s*\.\s*\w+\s*\(|\b(?:hash|hashSync|hashPassword|hashpw|scrypt|scryptSync|pbkdf2|pbkdf2Sync|createHash|genSalt|genSaltSync|digest|subtle\s*\.\s*\w+)\s*\(/;

// The persistence calls a document/row is written with (Mongo driver,
// Mongoose, Sequelize, Prisma, TypeORM, Knex). `.set`, `.add`, `.put` are
// deliberately absent: Map/Set/HTTP clients use them for everything.
const PERSIST_RE = '(?:insert|insertOne|insertMany|save|create|upsert|updateOne|updateMany|findOneAndUpdate|replaceOne)';

// Comparator names: `comparePassword`, `checkPassword`, `verifyPassword`,
// `passwordMatches`, `isPasswordValid`, `validatePassword`.
const COMPARATOR_NAME_RE = /^(?:(?:compare|check|verify|match|validate|equals?|test)\w*(?:password|passwd|pwd)\w*|(?:is)?(?:password|passwd|pwd)\w*(?:match(?:es)?|equals?|valid|ok|correct|compare)\w*)$/i;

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
function findPlaintextStored(raw, masked, fns) {
  if (HASH_CALL_RE.test(masked)) return [];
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
    const after = masked.slice(keyAt + key.length).match(/^\s*:\s*([A-Za-z_$][\w$]*)\s*(?=[,}])/);
    if (after) value = after[1];
    else if (/^\s*:/.test(masked.slice(keyAt + key.length))) continue; // `password: <expression>` — not the raw value
    if (!PASSWORD_IDENT_RE.test(value)) continue;
    const fn = enclosingFn(fns, keyAt);
    if (!fn || !fn.params.includes(value)) continue;
    const body = masked.slice(fn.bodyStart, fn.bodyEnd + 1);
    // The raw parameter, never reassigned before use (`password = await hash(password)`).
    if (new RegExp(`(?:^|[^.\\w$])${value}\\s*=(?!=)`).test(body)) continue;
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
    if (!persisted && bound) {
      const rest = masked.slice(open, fn.bodyEnd);
      persisted = new RegExp(`\\.\\s*${PERSIST_RE}\\s*\\(\\s*${bound[1]}\\b`).test(rest);
    }
    if (!persisted) continue;
    out.push({
      rule: 'plaintext-password-stored',
      line: lineOf(raw, keyAt),
      message: `the \`${value}\` parameter is written to the database as received — no bcrypt/scrypt/argon2/pbkdf2 call anywhere in this file (an unused import does not hash). Anyone who reads the table reads every password (CWE-256)`,
      fix: 'Store a slow salted hash instead: `password: await bcrypt.hash(password, 12)` (or argon2id / scrypt), and compare with `bcrypt.compare` at login.',
    });
  }
  return out;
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
  const DEF_RE = /(?:\bfunction\s+([\w$]+)\s*\(([^()]*)\)\s*\{|\b([\w$]+)\s*[:=]\s*(?:function\b[^(]*)?\(([^()]*)\)\s*(?:=>\s*)?\{|\b([\w$]+)\s*[:=]\s*\(([^()]*)\)\s*=>\s*(?!\{))/g;
  let m;
  while ((m = DEF_RE.exec(masked)) !== null) {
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
    const [a, b] = ps.map((p) => p.replace(/\$/g, '\\$'));
    const EQ_RE = new RegExp(`\\b(?:${a}\\s*={2,3}\\s*${b}|${b}\\s*={2,3}\\s*${a})\\b`);
    const eq = body.match(EQ_RE);
    if (!eq) continue;
    push(start + eq.index, `\`${name}\` compares the stored password to the submitted one with \`===\` — the password is kept as typed (no hash to compare against) and the comparison leaks by timing (CWE-256, CWE-208)`);
  }
  // 2. `<record>.password === password` — a stored field against the raw input.
  const FIELD_RE = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\.(?:${PASSWORD_NAME})\\s*[!=]==?\\s*(${PASSWORD_NAME})\\b(?!\\s*[.(\\[])|\\b(${PASSWORD_NAME})\\s*[!=]==?\\s*([A-Za-z_$][\\w$]*)\\.(?:${PASSWORD_NAME})\\b`, 'gi');
  while ((m = FIELD_RE.exec(masked)) !== null) {
    const record = m[1] || m[4];
    if (/^(?:req|request|body|ctx|params|query|form|input|data|args|options|opts|this)$/i.test(record)) continue;
    push(m.index, `\`${record}.password\` is compared to the submitted password with \`===\` — the stored value is the plaintext password (CWE-256)`);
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

/** Weak password policy: see the file header. */
function findWeakPolicy(raw, masked) {
  const out = [];
  const DECL_RE = /(?:\b(?:const|let|var)\s+([\w$]+)\s*=\s*|\b([\w$]+)\s*:\s*)\/(?=[ ])/g;
  let m;
  while ((m = DECL_RE.exec(masked)) !== null) {
    const name = m[1] || m[2];
    if (!new RegExp(`(?:${PASSWORD_NAME})`, 'i').test(name)) continue;
    const at = m.index + m[0].length - 1; // the opening `/`
    const close = masked.indexOf('/', at + 1);
    if (close === -1) continue;
    const source = raw.slice(at + 1, close);
    const min = minLengthOf(source);
    if (min === null || min >= 8) continue;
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
 * @returns {Array<{rule: string, line: number, message: string, fix: string}>}
 */
function findPasswordDefects(raw) {
  const text = String(raw);
  if (!new RegExp(PASSWORD_NAME, 'i').test(text)) return [];
  const masked = maskSource(text);
  return [
    ...findPlaintextStored(text, masked, findFunctions(masked)),
    ...findPlaintextCompare(text, masked),
    ...findWeakPolicy(text, masked),
  ];
}

module.exports = { findPasswordDefects, minLengthOf, enclosingFn, lineOf, COMPARATOR_NAME_RE };
