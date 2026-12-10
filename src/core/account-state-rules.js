'use strict';

/**
 * Account-state rules: the doors that decide whether a credential still
 * opens anything. Built against Tallrig's bug corpus (entries 043-046, added
 * 2026-10-02 from real fix commits; scored by scripts/cross-test-score.js):
 *
 *   identifier-as-credential  an auth function decodes an (id, secret) pair
 *                             and succeeds having read only the id; the
 *                             secret is never compared (TALLRIG-2026-043:
 *                             any secret opened any account by user id)
 *   deny-list-status          a gate written as `status === "suspended"` /
 *                             `!== "suspended"` in auth code; a column with
 *                             more shut-off states (offboarded, removed)
 *                             fails open on every one it does not name
 *                             (TALLRIG-2026-044)
 *   key-door-owner-unchecked  a key/token lookup checks the key row (expiry,
 *                             revocation) and sets the request principal
 *                             from `key.userId` without reading the owner's
 *                             blocked state (TALLRIG-2026-045)
 *   suspend-keeps-keys        a suspend/disable handler writes the blocked
 *                             flag and deletes sessions but revokes no other
 *                             credential kind (TALLRIG-2026-046)
 *
 * All warnings — each names the predicate to add — read on masked source so
 * comments and strings are not evidence. Pure: (relPath, content) → findings.
 * Control pairs in tests/account-state-rules.test.js.
 */

const { maskSource } = require('./source-strip');

const AUTH_PATH_RE = /(?:^|\/)[^/]*(?:auth|credential|session|api-key|apikey|token|login|middleware|vendor)[^/]*(?:\/|\.[jt]sx?$)/i;
const SHUT_OFF = 'suspended|disabled|banned|blocked|deactivated|inactive';

// ── tokens, not substrings (Doctrine 5) ─────────────────────────────────
// An identifier is read as its camelCase / snake_case segments, so
// `loadAccountBlock` is {load, account, block} and `emailTrackingTokens` is
// {email, tracking, tokens}: a word is evidence only as a whole segment.
function identTokens(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[\s_$]+/).map((t) => t.toLowerCase()).filter(Boolean);
}
const IDENT_RE = /[A-Za-z_$][\w$]*/g;
const isIdentChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isDigitChar = (c) => c >= 48 && c <= 57;
const OWNER_STATE_HINT_RE = /suspend|removed|banned|blocked|disabled|deactivat|offboard|eligib|active|account|user|owner|tenant/gi;
const OWNER_STATE_TOKEN_RE = /^(?:suspend\w*|removed|banned|blocked|disabled|deactivat\w*|offboard\w*|eligib\w*|active|inactive)$/;
const OWNER_SUBJECT_TOKENS = new Set(['account', 'user', 'owner', 'tenant']);
const STATE_NOUN_TOKENS = new Set(['block', 'blocks', 'state', 'status']);
/**
 * Check whether any `[A-Za-z_$][\w$]*` identifier in `text` satisfies `pred(identTokens(id))`.
 * Scans only identifiers containing a hint substring so long-line files (e.g. 900 KB chains)
 * do not allocate hundreds of thousands of identifier strings and token arrays.
 */
function hasMatchingIdentTokens(text, hintRe, pred) {
  const src = String(text);
  hintRe.lastIndex = 0;
  let m;
  while ((m = hintRe.exec(src)) !== null) {
    let start = m.index;
    while (start > 0 && isIdentChar(src.charCodeAt(start - 1))) start -= 1;
    while (start < m.index && isDigitChar(src.charCodeAt(start))) start += 1;
    let end = m.index + m[0].length;
    while (end < src.length && isIdentChar(src.charCodeAt(end))) end += 1;
    if (start < end && !isDigitChar(src.charCodeAt(start))) {
      if (pred(identTokens(src.slice(start, end)))) return true;
    }
    hintRe.lastIndex = end;
  }
  return false;
}
/** True when some identifier in `text` names an owner's account state, by segments. */
function hasOwnerStateTokens(text) {
  return hasMatchingIdentTokens(
    text,
    OWNER_STATE_HINT_RE,
    (toks) => toks.some((t) => OWNER_STATE_TOKEN_RE.test(t))
      || (toks.some((t) => OWNER_SUBJECT_TOKENS.has(t)) && toks.some((t) => STATE_NOUN_TOKENS.has(t))),
  );
}
const CRED_HINT_RE = /key|bearer|credential|secret|pat|token/gi;
const CRED_TOKENS = new Set(['key', 'keys', 'apikey', 'apikeys', 'bearer', 'credential', 'credentials', 'secret', 'secrets', 'pat']);
const TOKEN_QUALIFIERS = new Set(['auth', 'access', 'api', 'bearer', 'session']);
/** The code names a credential (an API key, a bearer or access token), not a single-purpose link token. */
function hasCredentialTokens(text) {
  return hasMatchingIdentTokens(
    text,
    CRED_HINT_RE,
    (toks) => toks.some((t) => CRED_TOKENS.has(t))
      || (toks.includes('token') && toks.some((t) => TOKEN_QUALIFIERS.has(t))),
  );
}

/** Function-sized windows: from each line that opens a function to its closing brace. */
function functionBodies(masked) {
  const out = [];
  const OPEN_RE = /\b(?:async\s+)?function\b[^(]*\(|=>\s*\{\s*$|(?<![\w$])(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::[^{]*)?\{\s*$|\.(?:mutation|query|use)\s*\(\s*async\b/;
  for (let i = 0; i < masked.length; i += 1) {
    if (!OPEN_RE.test(masked[i])) continue;
    let depth = 0;
    let seen = false;
    for (let k = i; k < Math.min(masked.length, i + 120); k += 1) {
      for (const ch of masked[k]) {
        if (ch === '{') { depth += 1; seen = true; } else if (ch === '}') depth -= 1;
      }
      if (seen && depth <= 0) { out.push({ start: i, end: k }); break; }
    }
  }
  return out;
}

function identifierAsCredential(relPath, masked) {
  const findings = [];
  masked.forEach((line, i) => {
    const m = line.match(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:decodeBasic|parseBasic\w*|basicAuth\w*|decodeBasicAuth|parseAuthorization\w*)\s*\(/);
    if (!m) return;
    const v = m[1];
    const rest = masked.slice(i + 1, i + 60).join('\n');
    const end = rest.search(/\n\}\s*$/m);
    const body = end > 0 ? rest.slice(0, end) : rest;
    const readsId = new RegExp(`\\b${v}\\.(?:user|username|id|keyId|accessKey|name)\\b`).test(body);
    const readsSecret = new RegExp(`\\b${v}\\.(?:secret|password|pass|token|key)\\b|\\{[^}]*\\b(?:secret|password|pass)\\b[^}]*\\}\\s*=\\s*${v}\\b`).test(body);
    const succeeds = /\bok\s*:\s*true\b|\breturn\s+[A-Za-z_$][\w$]*\s*;|\buserId\s*[,}]/.test(body);
    if (readsId && !readsSecret && succeeds) {
      findings.push({
        rule: 'identifier-as-credential',
        line: i + 1,
        severity: 'warning',
        message: `${relPath}:${i + 1} decodes an id/secret pair into \`${v}\` and authenticates from the id alone — the secret half is never checked, so knowing an account id is enough to act as it`,
        suggestion: 'Verify the secret (hash and compare, or resolve the key from it) and require it to belong to the same account as the id before returning success.',
      });
    }
  });
  return findings;
}

// The receiver of a `X.status === "suspended"` comparison, and whether an
// allow-list `if` on the SAME `X.status` GATES it: the comparison sits inside
// the refusing branch of a negated allow-list, or the allow-list branch exits
// (return / throw) before the comparison is reached. A ternary that picks a
// label, or an allow-list branch that only counts something, gates nothing.
const DENY_RECEIVER_RE = /([\w$][\w$.[\]]*)\.status\s*(?:===|!==|==|!=)\s*["'`]|["'`]\s*(?:===|!==|==|!=)\s*([\w$][\w$.[\]]*)\.status\b/;
const ALLOW_STATE_RE = /["'`](?:active|provisioning|ok|enabled|live|ready|trialing|paid)["'`]/;
const EXIT_RE = /\b(?:return|throw)\b/;

/** The if-body that starts on line k: its last line and its text. */
function ifBody(masked, k) {
  const line = masked[k];
  const open = line.indexOf('{', Math.max(0, line.indexOf('if')));
  if (open === -1) {
    const rest = line.slice(line.lastIndexOf(')') + 1);
    return /\S/.test(rest) ? { end: k, text: rest } : { end: k + 1, text: masked[k + 1] || '' };
  }
  let depth = 0;
  const out = [];
  for (let j = k; j < Math.min(masked.length, k + 80); j += 1) {
    const ln = j === k ? line.slice(open) : masked[j];
    out.push(ln);
    for (const ch of ln) { if (ch === '{') depth += 1; else if (ch === '}') depth -= 1; }
    if (depth <= 0) return { end: j, text: out.join('\n') };
  }
  return { end: k, text: out.join('\n') };
}
/** No `}` between lines a and b closes a scope the guard lives in. */
function scopeKept(masked, a, b) {
  let depth = 0;
  for (let j = a; j < b; j += 1) {
    for (const ch of masked[j]) { if (ch === '{') depth += 1; else if (ch === '}') depth -= 1; }
    if (depth < 0) return false;
  }
  return true;
}
function allowListAbove(masked, i, receiver) {
  const subject = `${receiver}.status`;
  for (let k = Math.max(0, i - 25); k < i; k += 1) {
    const l = masked.raw[k];
    if (l.indexOf(subject) === -1 || !/\bif\s*\(/.test(masked[k])) continue;
    const listed = /\.(?:includes|has)\s*\(/.test(l);
    if (!listed && !(ALLOW_STATE_RE.test(l) && /(?:===|!==|==|!=)/.test(l))) continue;
    const negated = listed ? /!\s*[^;]*?\.(?:includes|has)\s*\(/.test(l) : /!==?\s*["'`]/.test(l);
    const { end, text } = ifBody(masked, k);
    if (negated && i <= end) return true;
    if (i > end && EXIT_RE.test(text) && scopeKept(masked, end + 1, i)) return true;
  }
  return false;
}

function denyListStatus(relPath, masked) {
  if (!AUTH_PATH_RE.test(relPath)) return [];
  const re = new RegExp(`\\.status\\s*(?:===|!==|==|!=)\\s*["'\`](?:${SHUT_OFF})["'\`]|["'\`](?:${SHUT_OFF})["'\`]\\s*(?:===|!==|==|!=)\\s*[\\w$.]+\\.status\\b`);
  const findings = [];
  masked.forEach((line, i) => {
    // Masking blanks string contents, so read the literal from the raw text
    // only where the masked line has the comparison shape.
    if (!/\.status\s*(?:===|!==|==|!=)\s*["'`]/.test(line) && !/["'`]\s*(?:===|!==|==|!=)\s*[\w$.]+\.status\b/.test(line)) return;
    if (!re.test(masked.raw[i])) return;
    const who = DENY_RECEIVER_RE.exec(masked.raw[i]);
    if (who && allowListAbove(masked, i, who[1] || who[2])) return;
    findings.push({
      rule: 'deny-list-status',
      line: i + 1,
      severity: 'warning',
      message: `${relPath}:${i + 1} gates access on one named shut-off status — every other blocked state the column can hold (offboarded, removed, …) is let through`,
      suggestion: 'Allow-list the states that may authenticate (`["active", "provisioning"].includes(status)`) in one shared predicate, so a new blocked state fails closed.',
    });
  });
  return findings;
}

const OWNER_STATE_RE = /\b(?:suspend\w*|Suspend\w*|removed\w*|Removed\w*|blocked\w*|Blocked\w*|disabled\w*|deactivat\w*|accountBlock\w*|isUser\w*|userState|ownerState|isActive\w*|banned\w*)\b/;

// A key door SETS THE PRINCIPAL from the key row: a request context write
// (`c.set("userId", key.userId)`, `req.userId = key.userId`) or an answer a
// caller trusts (`{ valid: true, userId: key.userId }`). A list, an insert, or
// a one-shot link token that merely carries `userId` is not a door.
const OWNER_FIELD = '(?:userId|ownerId|user_id|owner_id)';
const ANSWER_OK_RE = /\b(?:valid|ok|authenticated|authorized|success)\s*:\s*true\b/;
// A resolver handed the key's owner: its name says it loads / checks / guards.
const RESOLVER_TOKENS = new Set(['resolve', 'load', 'check', 'assert', 'require', 'ensure', 'verify', 'authorize', 'validate', 'guard', 'principal', 'owner', 'live', 'eligible']);

function principalSinkAt(body, rawKeyVar) {
  const keyVar = rawKeyVar.replace(/\$/g, '\\$');
  const set1 = new RegExp(`\\.set\\(\\s*["'\`][^"'\`]*["'\`]\\s*,\\s*${keyVar}\\.${OWNER_FIELD}\\b`);
  const assign = new RegExp(`\\b(?:req|request|ctx|context|locals|auth)\\.[\\w.]*\\s*=\\s*${keyVar}\\.${OWNER_FIELD}\\b`);
  const field = new RegExp(`\\buserId\\s*:\\s*${keyVar}\\.${OWNER_FIELD}\\b`);
  const plain = new RegExp(`\\buserId\\s*=\\s*${keyVar}\\.${OWNER_FIELD}\\b`);
  const text = body.join('\n');
  return body.findIndex((l, j) => set1.test(l) || assign.test(l)
    || (field.test(l) && ANSWER_OK_RE.test(body.slice(Math.max(0, j - 3), j + 4).join('\n')))
    || (plain.test(l) && (/\.set\(\s*["'`]/.test(text) || ANSWER_OK_RE.test(text))));
}

const CHECK_NAME_OK = (name) => identTokens(name).some((t) => RESOLVER_TOKENS.has(t)) || hasOwnerStateTokens(name);
const escId = (id) => id.replace(/\$/g, '\\$');

/** A same-file function that THROWS on a blocked owner: its discarded call still decides. */
function throwsOnBlockedOwner(masked, name) {
  const decl = new RegExp(`\\b(?:function\\s+${escId(name)}\\b|(?:const|let)\\s+${escId(name)}\\s*=)`);
  const at = masked.findIndex((l) => decl.test(l));
  if (at < 0) return false;
  const win = masked.slice(at, at + 40).join('\n');
  return /\bthrow\b/.test(win) && (OWNER_STATE_RE.test(win) || hasOwnerStateTokens(win.replace(new RegExp(`\\b${escId(name)}\\b`, 'g'), '')));
}

/**
 * The owner check GATES the principal: a resolver / checker is handed
 * `key.userId` and its result is used in a condition (inline, or through the
 * variable it was assigned to) before the principal is set — or, if after,
 * with no `next()` / `return` between the set and the decision. A call whose
 * result is thrown away decides nothing, unless the callee is a same-file
 * function that throws on a blocked owner.
 */
function ownerCheckGates(body, rawKeyVar, setAt, masked) {
  const keyVar = escId(rawKeyVar);
  const arg = new RegExp(`\\b${keyVar}\\.${OWNER_FIELD}\\b`);
  for (let j = 0; j < body.length; j += 1) {
    const call = new RegExp(`([A-Za-z_$][\\w$]*)\\s*\\([^()\\n]*\\b${keyVar}\\.${OWNER_FIELD}\\b`).exec(body[j]);
    if (!call || !arg.test(body[j]) || !CHECK_NAME_OK(call[1])) continue;
    const before = body[j].slice(0, call.index);
    const assigned = /(?:\b(?:const|let|var)\s+)?(?<![\w$])([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?$/.exec(before);
    let decidedAt = -1;
    if (/\b(?:if|while)\s*\(|!\s*(?:\(\s*)?(?:await\s+)?$|(?:\|\||&&|\?)\s*(?:await\s+)?$|\breturn\s+(?:await\s+)?$/.test(before)) decidedAt = j;
    else if (assigned) {
      const v = escId(assigned[1]);
      const use = new RegExp(`\\b(?:if|while)\\s*\\([^)]*\\b${v}\\b|!\\s*${v}\\b|\\b${v}\\s*(?:\\?|&&|\\|\\|)|\\b${v}\\??\\.\\w+\\s*[!=]==?`);
      decidedAt = body.findIndex((l, k) => k > j && use.test(l));
    } else if (throwsOnBlockedOwner(masked, call[1])) decidedAt = j;
    if (decidedAt < 0) continue;
    if (decidedAt < setAt) return true;
    if (!body.slice(setAt, decidedAt).some((l) => /\bnext\s*\(|\breturn\b/.test(l))) return true;
  }
  return false;
}

function keyDoorOwnerUnchecked(relPath, masked) {
  const findings = [];
  // The file as a whole is the last window: a middleware body is often an
  // arrow passed straight to `app.use(...)`, or a fragment with no opener.
  for (const { start, end } of [...functionBodies(masked), { start: 0, end: masked.length - 1 }]) {
    const body = masked.slice(start, end + 1);
    const text = body.join('\n');
    // Every receiver whose expiry / revocation is read is a candidate key row:
    // a select projection (`expiresAt: apiKeys.expiresAt`) names the table
    // first, but the row the code goes on to trust is the one that sets the principal.
    const candidates = [...new Set([...text.matchAll(/(?<![\w$])\$*([A-Za-z_][\w$]*)\.(?:expiresAt|revokedAt|expires_at|revoked_at)\b/g)].map((m) => m[1]))];
    const hit = candidates.map((v) => ({ keyVar: v, setAt: principalSinkAt(body, v) })).find((c) => c.setAt >= 0);
    if (!hit) continue;
    const { keyVar, setAt } = hit;
    if (!hasCredentialTokens(text)) continue;
    if (OWNER_STATE_RE.test(text) || ownerCheckGates(body, keyVar, setAt, masked)) continue;
    const line = start + setAt + 1;
    if (findings.some((f) => f.line === line)) continue;
    findings.push({
      rule: 'key-door-owner-unchecked',
      line,
      severity: 'warning',
      message: `${relPath}:${line} authenticates as \`${keyVar}.userId\` after checking only the key row — a suspended or removed owner's key still opens every door it reaches`,
      suggestion: 'Check the owner\'s blocked-account state (suspended / removed) through the same shared predicate the session door uses, before setting the principal.',
    });
  }
  return findings;
}

const CLEARING_VALUE_RE = /^(?:null|false|undefined|0)$/;
// Names imported from a central account-state module (path has account +
// state / status / block). Importing one proves nothing: the suspend path has
// to CALL it.
function accountStateImports(raw) {
  const names = new Set();
  for (const l of raw) {
    const m = /(?:\bfrom\s*|\brequire\(\s*|\bimport\(\s*)["'`]([^"'`]+)["'`]/.exec(l);
    if (!m) continue;
    const toks = m[1].split(/[/\-_.]+/).map((t) => t.toLowerCase());
    if (!toks.includes('account') || !toks.some((t) => STATE_NOUN_TOKENS.has(t) || t === 'blocked')) continue;
    const clause = (/\bimport\s+([^;]*?)\s+from\b/.exec(l) || /\b(?:const|let|var)\s+([^=]+?)\s*=\s*require/.exec(l) || [])[1] || '';
    for (const id of clause.replace(/\bas\b/g, ' ').match(IDENT_RE) || []) if (id !== 'type') names.add(id);
  }
  return names;
}
function callsAny(text, names) {
  for (const n of names) if (new RegExp(`\\b${escId(n)}\\s*(?:\\(|\\.)`).test(text)) return true;
  return false;
}

function suspendKeepsKeys(relPath, masked) {
  const findings = [];
  const central = accountStateImports(masked.raw);
  for (const { start, end } of functionBodies(masked)) {
    const body = masked.slice(start, end + 1);
    const text = body.join('\n');
    // The flag must be WRITTEN to a blocking value: `suspendedAt: null` /
    // `suspended: false` is the un-suspend path, which revokes nothing.
    const flagAt = body.findIndex((l) => {
      const m = /\.set\(\s*\{[^}]*\b(?:suspendedAt|disabledAt|deactivatedAt|bannedAt|suspended|disabled)\s*:\s*([^,}]*)/.exec(l);
      return !!m && !CLEARING_VALUE_RE.test(m[1].trim());
    });
    if (flagAt < 0) continue;
    if (callsAny(text, central)) continue;
    if (!/\.delete\(\s*sessions\b|deleteSessions?\w*\(|revokeSessions?\w*\(/.test(text)) continue;
    if (/\b(?:api_?[Kk]eys?|[A-Za-z]*Keys?|tokens?|Tokens?|credentials?|Credentials?)\b(?![^(]*sessions)/.test(text.replace(/\.delete\(\s*sessions\b[^\n]*/g, '').replace(/\bsessions?\w*/gi, ''))) continue;
    const line = start + flagAt + 1;
    findings.push({
      rule: 'suspend-keeps-keys',
      line,
      severity: 'warning',
      message: `${relPath}:${line} suspends an account and revokes its sessions, but no other credential kind — API keys and tokens issued to it keep working`,
      suggestion: 'Revoke every credential kind the account owns (API keys, platform keys, OAuth tokens) in the same handler, or make every key door refuse a suspended owner.',
    });
  }
  return findings;
}

// ── unset-credential-allows (TALLRIG-2026-054) ──────────────────────────
// An auth check whose "credential not configured" branch lets the request
// through on any path: `const expected = process.env.X_API_KEY; if (!expected)
// { if (NODE_ENV === "production") return error; return next(); }`. Whether
// auth runs then keys on an environment label, not on the credential, and a
// box with NODE_ENV unset serves every caller. A missing credential must be
// an error in every environment. Read on the RAW line (the bracketed key is
// a string) for the binding, on the masked lines for the block.
const CREDENTIAL_ENV_BINDING_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*process\.env(?:\.|\[\s*["'`])([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_]*)/;
const LETS_THROUGH_RE = /\bnext\s*\(\s*\)|\breturn\s+true\b/;

function unsetCredentialAllows(relPath, masked) {
  const raw = masked.raw;
  const findings = [];
  raw.forEach((line, i) => {
    const b = CREDENTIAL_ENV_BINDING_RE.exec(line);
    if (!b) return;
    const name = b[1].replace(/\$/g, '\\$');
    const guard = new RegExp(`\\bif\\s*\\(\\s*!\\s*${name}\\s*\\)\\s*\\{`);
    for (let j = i + 1; j <= i + 8 && j < masked.length; j += 1) {
      if (!guard.test(masked[j] || '')) continue;
      // The guarded block, by brace depth on the masked lines.
      let depth = 0;
      const body = [];
      for (let k = j; k < masked.length && k <= j + 30; k += 1) {
        const ln = masked[k] || '';
        body.push(ln);
        for (const ch of ln) { if (ch === '{') depth += 1; else if (ch === '}') depth -= 1; }
        if (depth <= 0 && k > j) break;
        if (depth <= 0 && /\}/.test(ln.slice(ln.indexOf('{') + 1))) break;
      }
      if (LETS_THROUGH_RE.test(body.join('\n'))) {
        findings.push({
          rule: 'unset-credential-allows',
          line: j + 1,
          severity: 'warning',
          message: `${relPath}:${j + 1} lets the request through when \`${b[2]}\` is not configured — whether auth runs depends on the environment, not on the credential, so a box with it unset serves every caller`,
          suggestion: 'Refuse (503) when the credential is unset, in every environment. Give tests and local dev a real test credential instead of a bypass.',
        });
      }
      return;
    }
  });
  return findings;
}

function scanAccountState(relPath, content) {
  const raw = String(content).split(/\r?\n/);
  const masked = maskSource(String(content), relPath).split(/\r?\n/);
  masked.raw = raw;
  return [
    ...identifierAsCredential(relPath, masked),
    ...denyListStatus(relPath, masked),
    ...keyDoorOwnerUnchecked(relPath, masked),
    ...suspendKeepsKeys(relPath, masked),
    ...unsetCredentialAllows(relPath, masked),
  ];
}

module.exports = { identTokens, hasOwnerStateTokens, hasCredentialTokens, scanAccountState, identifierAsCredential, denyListStatus, keyDoorOwnerUnchecked, suspendKeepsKeys, unsetCredentialAllows };
