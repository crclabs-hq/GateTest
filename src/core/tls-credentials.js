'use strict';
/**
 * TLS credentials the repository ships and nothing loads (GT-F.17, 2026-10-27).
 *
 * `cookie-sec:js-session-cleartext` and `-listener` (src/modules/cookie-
 * security.js) say a session app is served over plain HTTP: it starts
 * `http.createServer` and no live file has an HTTPS server, the https / tls
 * module or `trust proxy`. They were demoted to WARNING on 2026-10-26 (review
 * of PR 7022) because that is not proof of cleartext on the wire — a load
 * balancer that terminates TLS in front of a plain-HTTP Node process (socket.io
 * wants `http.createServer(app)` for the same reason) looks identical, and a
 * repository cannot show which.
 *
 * One fact separates the two, and it is in the repository: an app behind a
 * load balancer has no reason to COMMIT the TLS private key and certificate;
 * the balancer holds them. A repository that commits a certificate with its
 * private key, in application paths, and has no file — code, config, script,
 * manifest — that names either of them, switched its own HTTPS off (OWASP
 * NodeGoat: `artifacts/cert/server.key` and `server.crt`, an HTTPS server that
 * reads them left inside a block comment, and a live `http.createServer(app)`
 * beside it).
 *
 * PROVEN only when ALL hold, each read from the files:
 *
 *   - a private key (a PEM `PRIVATE KEY` block, never an `OPENSSH` one) and a
 *     certificate (a PEM `CERTIFICATE` block) sit in the same directory, or in
 *     one file; not in a test, example or illustration path, and not covered
 *     by the root `.gitignore` (an untracked local development pair is not
 *     what ships);
 *   - no other text file names either file's name or its directory — a
 *     JavaScript file counts only where the name is code or a string, never a
 *     comment (a commented-out HTTPS server that reads the key is the disabled
 *     server, not its user); a documentation file (.md .html .txt .rst .adoc)
 *     is a description, not a user;
 *   - every file of the repository was read (`blind` is the answer "a user
 *     could be hiding": then nothing is proven).
 *
 * Anything else is `{ proven: false }` with the reason, and the caller keeps
 * its warning. Pure but for the read: `projectRoot` in, an answer out.
 */

const path = require('path');
const { readProjectTexts } = require('./caller-index');
const { maskSource, literalKindAt } = require('./source-strip');
const { isIllustrationPath } = require('./scan-scope');
const { JS_SOURCE_EXTS } = require('./source-extensions');

const PRIVATE_KEY_RE = /-----BEGIN (?:(?:RSA|EC|DSA|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/;
const CERT_RE = /-----BEGIN CERTIFICATE-----/;
const CREDENTIAL_EXT_RE = /\.(?:key|pem|crt|cer|cert)$/i;
const DOC_EXT_RE = /\.(?:md|markdown|html?|txt|rst|adoc)$/i;

/** Does any line of a root `.gitignore` cover repo-relative `rel` (a file or any directory above it)? */
function gitignored(rel, gitignore) {
  const segs = rel.split('/');
  return gitignore.split(/\r?\n/).some((line) => {
    const p = line.trim();
    if (!p || p.startsWith('#') || p.startsWith('!')) return false;
    const anchored = p.replace(/\/$/, '').includes('/');
    const body = p.replace(/^\//, '').replace(/\/$/, '');
    const re = new RegExp(`^${body.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*')}$`);
    return anchored ? segs.some((_, i) => re.test(segs.slice(0, i + 1).join('/'))) : segs.some((s) => re.test(s));
  });
}

/** Does `text` of `rel` name `needle` where it is not a comment? */
function namesLive(rel, text, needle) {
  if (!text.includes(needle)) return false;
  if (!JS_SOURCE_EXTS.includes(path.extname(rel))) return true;
  const raw = text.split(/\r?\n/);
  const masked = maskSource(text, rel).split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    for (let at = raw[i].indexOf(needle); at !== -1; at = raw[i].indexOf(needle, at + 1)) {
      if (literalKindAt(raw, masked, i, at) !== 'comment') return true;
    }
  }
  return false;
}

/**
 * @param {string} projectRoot
 * @param {(rel: string) => boolean} isTestPath
 * @returns {{ proven: boolean, files: string[], reason: string }}
 *   `files`: the unreferenced key and certificate files (repo-relative) when proven.
 */
function unusedTlsCredentials(projectRoot, isTestPath) {
  const { sources, blind } = readProjectTexts(projectRoot);
  if (blind) return { proven: false, files: [], reason: 'a file of the repository could not be read, so a user of the credentials could be hiding' };
  const gitignore = (sources.find((s) => s.rel === '.gitignore') || { text: '' }).text;
  const candidates = sources.filter((s) => CREDENTIAL_EXT_RE.test(s.rel) && !isTestPath(s.rel) && !isIllustrationPath(s.rel.toLowerCase()) && !gitignored(s.rel, gitignore));
  const keys = candidates.filter((s) => PRIVATE_KEY_RE.test(s.text));
  const certs = candidates.filter((s) => CERT_RE.test(s.text));
  const dirOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
  const pairs = keys.filter((k) => certs.some((c) => c === k || dirOf(c.rel) === dirOf(k.rel)));
  if (pairs.length === 0) return { proven: false, files: [], reason: 'the repository commits no TLS private key with a certificate' };
  const files = new Set();
  for (const k of pairs) {
    const group = [...certs.filter((c) => dirOf(c.rel) === dirOf(k.rel)), k];
    const own = new Set(group.map((g) => g.rel));
    const needles = [...new Set([...group.map((g) => path.posix.basename(g.rel)), ...(dirOf(k.rel) ? [dirOf(k.rel)] : [])])];
    const used = sources.some((s) => !own.has(s.rel) && !DOC_EXT_RE.test(s.rel) && needles.some((n) => namesLive(s.rel, s.text, n)));
    if (used) return { proven: false, files: [], reason: `a file of the repository names ${needles.join(' or ')}: the credentials are in use` };
    group.forEach((g) => files.add(g.rel));
  }
  return { proven: true, files: [...files].sort(), reason: 'a TLS private key and certificate are committed and no live file names them' };
}

module.exports = { unusedTlsCredentials, gitignored };
