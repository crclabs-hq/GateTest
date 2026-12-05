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
 *     server, not its user). A DOCUMENTATION file (.md .html .txt .rst .adoc)
 *     that names the pair DOES count (review of PR 7295, round 1): a README that
 *     says "put your key in certs/server.key" is a documented development pair
 *     (mkcert-style), kept on purpose, not an abandoned one. And a SHELL script
 *     that names a file without its extension (`-key certs/server`, `$DIR/server`)
 *     names it: the words of the script are read, comments aside;
 *   - the pair is not a mutual-TLS CLIENT credential (`client.key`, `certs/client/`,
 *     `mtls-client.pem`): it authenticates this program to someone else's server,
 *     so there is no server of its own whose HTTPS could have been switched off;
 *   - every file of the repository was read (`blind` is the answer "a user
 *     could be hiding": then nothing is proven).
 *
 * Anything else is `{ proven: false }` with the reason, and the caller keeps
 * its warning. Pure but for the read: `projectRoot` in, an answer out.
 */

const fs = require('fs');
const path = require('path');
const { readProjectTexts } = require('./caller-index');
const { maskSource, literalKindAt } = require('./source-strip');
const { isIllustrationPath } = require('./scan-scope');
const { JS_SOURCE_EXTS } = require('./source-extensions');
const { nameTokens } = require('./password-rules');
const { isShellScript } = require('./shell-files');

const PRIVATE_KEY_RE = /-----BEGIN (?:(?:RSA|EC|DSA|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/;
const CERT_RE = /-----BEGIN CERTIFICATE-----/;
const CREDENTIAL_EXT_RE = /\.(?:key|pem|crt|cer|cert)$/i;

// A mutual-TLS client credential, by the NAME TOKENS of any path segment.
const CLIENT_TOKENS = new Set(['client', 'mtls']);
const isClientCredential = (rel) => rel.split('/').some((seg) => nameTokens(seg.replace(/\.[^.]*$/, '')).some((t) => CLIENT_TOKENS.has(t)));

const stemOf = (rel) => path.posix.basename(rel).replace(/\.[^.]*$/, '');

/** The words of a shell script, comments dropped: `-key "$DIR/server"` -> `-key`, `DIR`, `/server`. */
function shellWords(text) {
  return text.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '$1')).join('\n').split(/[\s'"`=:,;(){}[\]$<>|&]+/).filter(Boolean);
}
/** Does a shell script name the credential by its stem alone (`server` or `<path>/server`)? */
const shellNamesStem = (text, stems) => shellWords(text).some((w) => stems.some((st) => w === st || w.endsWith(`/${st}`)));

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
 * @param {{ incomplete?: boolean }} [opts]  the tree was declared partial (src/core/tree-coverage.js): a user of the credentials may be in an unread file, so nothing is proven
 * @returns {{ proven: boolean, files: string[], reason: string }}
 *   `files`: the unreferenced key and certificate files (repo-relative) when proven.
 */
function unusedTlsCredentials(projectRoot, isTestPath, opts = {}) {
  const { sources, blind } = readProjectTexts(projectRoot, undefined, { incomplete: Boolean(opts && opts.incomplete) });
  if (blind) return { proven: false, files: [], reason: 'a file of the repository could not be read, so a user of the credentials could be hiding' };
  const gitignore = (sources.find((s) => s.rel === '.gitignore') || { text: '' }).text;
  const candidates = sources.filter((s) => CREDENTIAL_EXT_RE.test(s.rel) && !isTestPath(s.rel) && !isIllustrationPath(s.rel.toLowerCase()) && !gitignored(s.rel, gitignore) && !isClientCredential(s.rel));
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
    const stems = [...new Set(group.map((g) => stemOf(g.rel)))];
    const used = sources.some((s) => !own.has(s.rel) && (needles.some((n) => namesLive(s.rel, s.text, n)) || (isShellScript(s.file, s.rel) && shellNamesStem(s.text, stems))));
    if (used) return { proven: false, files: [], reason: `a file of the repository names ${needles.join(' or ')}: the credentials are in use` };
    group.forEach((g) => files.add(g.rel));
  }
  return { proven: true, files: [...files].sort(), reason: 'a TLS private key and certificate are committed and no live file names them' };
}

/** Nearest enclosing nested `package.json` directory ('' when only repo root applies). */
function resolvePackageScope(projectRoot, rel, cache) {
  const dir = path.dirname(rel).replace(/\\/g, '/');
  if (cache && cache.has(dir)) return cache.get(dir);
  let cur = dir === '.' ? '' : dir;
  let found = '';
  while (cur) {
    if (fs.existsSync(path.join(projectRoot, cur, 'package.json'))) { found = cur; break; }
    const parent = path.posix.dirname(cur);
    if (parent === cur || parent === '.') break;
    cur = parent;
  }
  if (cache) cache.set(dir, found);
  return found;
}

/** Group session configs and plain-HTTP listeners by enclosing package scope and emit findings. */
function reportSessionTransport(transport, result, projectRoot, isTestPath, incomplete) {
  const tlsScopes = transport.tlsScopes || new Set();
  const listenersByScope = new Map();
  for (const l of transport.listeners) {
    const sc = l.scope || '';
    if (!listenersByScope.has(sc)) listenersByScope.set(sc, []);
    listenersByScope.get(sc).push(l);
  }
  const sessionsByScope = new Map();
  for (const s of transport.sessions) {
    const sc = s.scope || '';
    if (!sessionsByScope.has(sc)) sessionsByScope.set(sc, []);
    sessionsByScope.get(sc).push(s);
  }
  const hasProvenScope = [...sessionsByScope.entries()].some(([sc, ss]) =>
    ss.some((s) => s.appCode) && (listenersByScope.get(sc) || []).length > 0 && !tlsScopes.has(sc) && !tlsScopes.has('')
  );
  const creds = hasProvenScope && projectRoot ? unusedTlsCredentials(projectRoot, isTestPath, { incomplete }) : null;
  const disabled = Boolean(creds && creds.proven);
  const severity = disabled ? 'error' : 'warning';
  const why = disabled ? ` The repository commits its own TLS private key and certificate (${creds.files.join(', ')}) and no live code or config loads them: the HTTPS server was switched off, not moved behind a proxy.` : '';
  let n = 0;
  for (const [sc, ss] of sessionsByScope.entries()) {
    const scopeListeners = listenersByScope.get(sc) || [];
    const scopeTls = tlsScopes.has(sc) || tlsScopes.has('');
    const appSessions = ss.filter((s) => s.appCode);
    const proven = appSessions.length > 0 && scopeListeners.length > 0 && !scopeTls;
    for (const s of ss) {
      if (proven && s.appCode) {
        const via = scopeListeners.map((l) => `${l.rel}:${l.line}`).join(', ');
        result.addCheck(`cookie-sec:js-session-cleartext:${s.rel}:${s.line}`, false, {
          severity,
          message: `session cookie never sets \`secure: true\`, and this app serves it over plain HTTP only (http.createServer at ${via}; no HTTPS/TLS server, https/tls module or \`trust proxy\` anywhere in live code) — ${disabled ? 'the session id crosses the network in cleartext on every request (CWE-614, CWE-319).' + why : 'unless a load balancer terminates TLS in front of it, the session id crosses the network in cleartext on every request (CWE-614, CWE-319)'}`,
          file: s.rel,
          line: s.line,
          fix: 'Serve over TLS (`https.createServer({ key, cert }, app)`, or a TLS proxy with `app.set("trust proxy", 1)`) and set `cookie: { secure: true, httpOnly: true }` (or `secure: "auto"`).',
        });
      } else {
        result.addCheck(`cookie-sec:js-session-secure-absent:${s.rel}:${s.line}`, false, {
          severity: s.appCode ? 'warning' : 'info',
          message: 'session cookie config never sets `secure: true` — the session id will be sent over plain HTTP (a commented-out flag is an absent flag)',
          file: s.rel,
          line: s.line,
          fix: 'Set `cookie: { secure: true }` (behind a proxy also set `app.set("trust proxy", 1)`), or `secure: "auto"`.',
        });
      }
      n += 1;
    }
    if (proven) {
      for (const l of scopeListeners) {
        result.addCheck(`cookie-sec:js-session-cleartext-listener:${l.rel}:${l.line}`, false, {
          severity,
          message: `the app's only server is plain HTTP (http.createServer) and it issues a session cookie (${appSessions.map((x) => `${x.rel}:${x.line}`).join(', ')}) — ${disabled ? 'logins and the session id cross the network unencrypted' : 'unless a load balancer terminates TLS in front of it, logins and the session id cross the network unencrypted'}; no HTTPS/TLS server, https/tls module or \`trust proxy\` exists anywhere in live code (CWE-319).${why}`,
          file: l.rel,
          line: l.line,
          fix: 'Start an HTTPS server (`https.createServer({ key, cert }, app)`) or terminate TLS at a proxy and declare it (`app.set("trust proxy", 1)`), then set the session cookie `secure: true`.',
        });
        n += 1;
      }
    }
  }
  return n;
}

module.exports = { unusedTlsCredentials, gitignored, resolvePackageScope, reportSessionTransport };
