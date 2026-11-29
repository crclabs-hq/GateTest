'use strict';
// weak-kdf: an encryption key derived by hashing a secret once.
const { isComment } = require('./disclosure-line-utils');

const CREATE_HASH_RE = /createHash\(\s*['"`](?:sha1|sha-1|sha256|sha-256|sha384|sha512|md5)['"`]\s*\)/i;
const SHARED_SECRET_NAME_RE = /SESSION_SECRET|JWT_SECRET|COOKIE_SECRET|AUTH_SECRET|SIGNING_(?:KEY|SECRET)|sessionSecret|jwtSecret/;
const SECRETISH_RE = /secret|SECRET|passphrase|masterKey|MASTER_KEY|process\.env\./;
const KEY_CONTEXT_RE = /\bfunction\s+\w*[Kk]ey\w*\s*\(|\b\w*[Kk]ey\w*\s*=\s*(?:\(|function|async)|createCipheriv|createDecipheriv/;

function weakKdf(relPath, lines) {
  const out = [];
  const fileUsesCipher = lines.some((l) => /createCipheriv|createDecipheriv/.test(l));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isComment(line) || !CREATE_HASH_RE.test(line)) continue;
    const chain = lines.slice(i, i + 4).join(' ');
    const upd = /\.update\(\s*([^)]+)\)/.exec(chain);
    if (!upd || !/\.digest\(\s*\)/.test(chain)) continue; // a Buffer digest is a key; a hex/base64 digest is an id
    const context = lines.slice(Math.max(0, i - 10), i + 1).join('\n');
    const keyish = fileUsesCipher || KEY_CONTEXT_RE.test(context);
    if (!keyish || !(SECRETISH_RE.test(upd[1]) || SECRETISH_RE.test(context))) continue;
    // ERROR when the secret demonstrably does a second job (it also signs,
    // or it is the session/JWT secret) — key separation is broken, which is
    // the defect Tallrig shipped. A dedicated secret hashed once is weaker
    // practice but not that bug: warning.
    const arg = upd[1].replace(/\s+as\s+\w+/, '').trim();
    const shared = SHARED_SECRET_NAME_RE.test(context + upd[1])
      || lines.some((l) => /createHmac\(/.test(l) && arg && l.includes(arg));
    out.push({
      rule: 'weak-kdf',
      line: i + 1,
      severity: shared ? 'error' : 'warning',
      message: shared
        ? `${relPath}:${i + 1} encryption key derived by hashing a secret that also signs/authenticates — no key separation, no salt, no work factor`
        : `${relPath}:${i + 1} encryption key derived by hashing a secret once — prefer HKDF with a salt and a purpose label`,
      suggestion: 'Derive with HKDF (crypto.hkdfSync, a salt and a purpose label such as "at-rest-v1") or scrypt; keep the at-rest key separate from the session-signing secret.',
    });
  }
  return out;
}

module.exports = { weakKdf };
