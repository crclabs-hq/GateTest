'use strict';
// =============================================================================
// GT-F.17 — NodeGoat recall: the three planted vulnerabilities that did not block
// =============================================================================
// reliability-corpus/nodegoat-planted.json listed three recall gaps after the
// review of PR 7022:
//
//   a9-marked-xss-dependency   package.json:17, marked 0.3.5
//   a3-session-cookie-flags    server.js:78, session cookie without `secure`
//   a6-insecure-http           server.js:145, http.createServer, no TLS
//
// a3 and a6 had been demoted because "no TLS in the code" is not proof of
// cleartext: a load balancer terminates TLS in front of a plain-HTTP Node
// process, and a repository cannot show which. 7022's first round fired on
// 7 of 8 safe shapes. The two rules here each state a fact the code proves:
//
//   security:marked-sanitize-option       marked's own `sanitize` option is on.
//       The library documents it as not secure and removed it in 8.0.0 (where
//       it is ignored). The statement is about the OPTION, never a version table.
//   cookie-sec:js-session-cleartext(-listener)  an ERROR (was a warning) when the
//       repository also COMMITS a TLS private key and certificate that no live
//       file names (src/core/tls-credentials.js): an app behind a balancer has
//       no reason to commit the balancer's key, so its HTTPS server was switched
//       off, not moved.
//
// The dependency LINE itself (package.json:17) stays a listed recall gap: only
// an advisory database says marked 0.3.5 is vulnerable, and that is live
// evidence the corpus does not judge. Each control below is a safe shape the
// rule must leave alone.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecurityModule = require('../src/modules/security');
const CookieSecurityModule = require('../src/modules/cookie-security');
const { findMarkedSanitize } = require('../src/core/marked-sanitize');
const { unusedTlsCredentials, gitignored } = require('../src/core/tls-credentials');
const { isTestPath } = require('../src/core/test-paths');

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}
async function run(Mod, root) {
  const checks = [];
  await new Mod().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root, getModuleConfig: () => ({}) });
  return checks.filter((c) => !c.passed).map((c) => ({ ...c, name: c.name.replace(/\\/g, '/') }));
}
const lines = (findings) => findings.map((f) => f.line);

// ── the marked option ───────────────────────────────────────────────────────

// OWASP NodeGoat server.js:13 and :125-129, at the pinned commit.
const NODEGOAT_MARKED = [
  'const http = require("http");',
  'const marked = require("marked");',                           // 2
  'const app = express();',
  '    // Initializing marked library',
  '    // Fix for A9 - Insecure Dependencies',
  '    marked.setOptions({',                                      // 6
  '        sanitize: true',                                       // 7
  '    });',
  '    app.locals.marked = marked;',
  '',
].join('\n');

describe('security:marked-sanitize-option — marked\'s own sanitiser', () => {
  it('POSITIVE: NodeGoat server.js — marked.setOptions({ sanitize: true }) fires on the option line', () => {
    assert.deepStrictEqual(lines(findMarkedSanitize(NODEGOAT_MARKED)), [7]);
  });

  it('POSITIVE: every way the option reaches marked', () => {
    const cases = [
      'const marked = require("marked");\nconst html = marked(src, { sanitize: true });\n',
      'const { marked } = require("marked");\nconst html = marked.parse(src, { sanitize: true, gfm: true });\n',
      'import { marked } from "marked";\nmarked.use({ sanitize: true });\n',
      'import { marked as md } from "marked";\nmd.setOptions({ breaks: true, sanitize: true });\n',
      'import * as md from "marked";\nmd.parse(src, { sanitize: true });\n',
      'import marked from "marked";\nmarked(src, { sanitizer: (h) => h });\n',
      'const { Marked } = require("marked");\nconst m = new Marked({ sanitize: true });\n',
      'const marked = require("marked");\nmarked.defaults.sanitize = true;\n',
      'const render = require("marked");\nrender.setOptions({ sanitize: true });\n',
    ];
    for (const src of cases) assert.deepStrictEqual(lines(findMarkedSanitize(src)), [2], src);
  });

  it('NEGATIVE: sanitize off, or absent; a real sanitiser on the output', () => {
    for (const src of [
      'const marked = require("marked");\nmarked.setOptions({ sanitize: false });\n',
      'const marked = require("marked");\nmarked.setOptions({ gfm: true, breaks: true });\n',
      'const marked = require("marked");\nconst DOMPurify = require("dompurify");\nconst html = DOMPurify.sanitize(marked.parse(src));\n',
      'import { marked } from "marked";\nimport sanitizeHtml from "sanitize-html";\nexport const render = (s) => sanitizeHtml(marked.parse(s));\n',
    ]) assert.deepStrictEqual(findMarkedSanitize(src), [], src);
  });

  it('NEGATIVE: `sanitize: true` that is not marked\'s — another library, or a file that does not import marked', () => {
    assert.deepStrictEqual(findMarkedSanitize('const marked = require("marked");\nconst clean = sanitizeHtml(html, { sanitize: true });\nmarked(src);\n'), []);
    assert.deepStrictEqual(findMarkedSanitize('const md = require("markdown-it");\nmd.set({ sanitize: true });\n'), []);
    assert.deepStrictEqual(findMarkedSanitize('const form = createForm({ sanitize: true });\n'), []);
    assert.deepStrictEqual(findMarkedSanitize('const marked = {};\nmarked.setOptions({ sanitize: true });\n'), []);
  });

  it('CONTROL PAIR: the option belongs to the call it is written in — a nested non-marked call is quiet, marked\'s own options object fires', () => {
    const head = 'const marked = require("marked");\n';
    const quiet = [
      'marked(cleanup(src, { sanitize: true }));',
      'marked.parse(prepare(src, { sanitize: true, gfm: true }));',
      'marked(src, { renderer: build({ sanitize: true }) });',
      'marked.use({ extensions: [{ name: "x", sanitize: true }] });',
    ];
    for (const line of quiet) assert.deepStrictEqual(findMarkedSanitize(`${head}${line}\n`), [], line);
    const fires = [
      'marked(src, { sanitize: true });',
      'marked(cleanup(src, { gfm: true }), { sanitize: true });',
      'marked(cleanup(src, { sanitize: true }), { sanitizer: (h) => h });',
      'marked(src, strict ? { sanitize: true } : {});',
      'marked.setOptions({ gfm: true, sanitize: true });',
      'marked.use({ sanitize: true });',
    ];
    for (const line of fires) assert.deepStrictEqual(lines(findMarkedSanitize(`${head}${line}\n`)), [2], line);
    // every call on a line is judged: a quiet nested option beside marked's own still fires
    assert.deepStrictEqual(lines(findMarkedSanitize(`${head}marked(cleanup(a, { sanitize: true })); marked(b, { sanitize: true });\n`)), [2]);
  });

  it('NEGATIVE: the call only in a comment or a string', () => {
    assert.deepStrictEqual(findMarkedSanitize('const marked = require("marked");\n// marked.setOptions({ sanitize: true });\nconst note = "marked.setOptions({ sanitize: true })";\nmarked(src);\n'), []);
    assert.deepStrictEqual(findMarkedSanitize('// const marked = require("marked");\nmarked.setOptions({ sanitize: true });\n'), []);
  });

  it('module level: an error in app code; tests, examples and a reviewed line are not reported', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f17-marked-'));
    try {
      write(tmp, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', dependencies: {} }));
      write(tmp, 'server.js', NODEGOAT_MARKED);
      write(tmp, 'tests/render.js', NODEGOAT_MARKED);
      write(tmp, 'examples/render.js', NODEGOAT_MARKED);
      write(tmp, 'lib/reviewed.js', 'const marked = require("marked");\nmarked.setOptions({ sanitize: true }); // gatetest-pattern-ok — input is our own docs\n');
      const hits = (await run(SecurityModule, tmp)).filter((c) => /^security:marked-sanitize-option:/.test(c.name));
      assert.deepStrictEqual(hits.map((c) => c.name), ['security:marked-sanitize-option:server.js:7']);
      assert.strictEqual(hits[0].severity, 'error');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

// ── the plain-HTTP session app with its own TLS credentials ─────────────────

// A PEM private key header, assembled at run time, with a body that is not key material.
const KEY_PEM = `${['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ')}\nAAAAAAAA\n${['-----END', 'RSA PRIVATE KEY-----'].join(' ')}\n`;
const CERT_PEM = '-----BEGIN CERTIFICATE-----\nAAAAAAAA\n-----END CERTIFICATE-----\n';

// OWASP NodeGoat server.js, the lines that matter (line 3 and line 8 are the findings).
const NODEGOAT_SERVER = [
  'const express = require("express");',
  'const session = require("express-session");',                   // 2
  'const http = require("http");',
  'const app = express();',
  '/*',
  '// Fix for A6-Sensitive Data Exposure',
  'const https = require("https");',
  'const httpsOptions = { key: fs.readFileSync("./artifacts/cert/server.key"), cert: fs.readFileSync("./artifacts/cert/server.crt") };',
  '*/',
  'app.use(session({',                                             // 10
  '  secret: cookieSecret,',
  '  saveUninitialized: true,',
  '  resave: true',
  '}));',
  'http.createServer(app).listen(port, () => {',                   // 15
  '  console.log("listening");',
  '});',
  '/*',
  'https.createServer(httpsOptions, app).listen(port, () => {});',
  '*/',
  '',
].join('\n');

const PAIR = { 'artifacts/cert/server.key': KEY_PEM, 'artifacts/cert/server.crt': CERT_PEM };

describe('cookie-sec:js-session-cleartext — an error only when the repository ships TLS credentials nothing loads', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f17-tls-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const severities = async () => {
    const out = {};
    for (const c of await run(CookieSecurityModule, tmp)) if (/^cookie-sec:js-session-cleartext/.test(c.name)) out[c.name] = c.severity;
    return out;
  };
  const ERR = { 'cookie-sec:js-session-cleartext:server.js:10': 'error', 'cookie-sec:js-session-cleartext-listener:server.js:15': 'error' };
  const WARN = { 'cookie-sec:js-session-cleartext:server.js:10': 'warning', 'cookie-sec:js-session-cleartext-listener:server.js:15': 'warning' };
  const files = (extra = {}) => { write(tmp, 'server.js', NODEGOAT_SERVER); for (const [rel, body] of Object.entries(extra)) write(tmp, rel, body); };

  it('POSITIVE: NodeGoat — a committed key and certificate, the HTTPS server only in a comment (server.js:78, :145)', async () => {
    files(PAIR);
    assert.deepStrictEqual(await severities(), ERR);
  });

  it('POSITIVE: a README or a page that names neither the files nor their directory does not use them (NodeGoat\'s own README and tutorial)', async () => {
    // NodeGoat\'s README names no certificate file, and its tutorial page shows `./app/cert/key.pem`, another path.
    files({ ...PAIR, 'README.md': 'Run `npm start`; the HTTPS section is disabled.', 'app/views/tutorial/a6.html': '<code>fs.readFileSync("./app/cert/key.pem")</code>' });
    assert.deepStrictEqual(await severities(), ERR);
  });

  it('CONTROL: a README, an HTML page or a text file that NAMES the pair — a documented (mkcert-style) development pair, not an abandoned one', async () => {
    for (const doc of [
      { 'README.md': 'Put your key in artifacts/cert/server.key' },
      { 'docs/https.md': 'Generate the pair with mkcert; it lands in artifacts/cert' },
      { 'tutorial/a6.html': '<code>artifacts/cert/server.crt</code>' },
      { 'NOTES.txt': 'server.key is the dev key' },
    ]) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      files({ ...PAIR, ...doc });
      assert.deepStrictEqual(await severities(), WARN, Object.keys(doc)[0]);
    }
  });

  it('CONTROL: a shell script that names a credential WITHOUT its extension uses it; one that does not, does not', async () => {
    for (const script of [
      '#!/bin/sh\nopenssl x509 -in "$CERT_DIR/server" -noout\n',
      '#!/bin/sh\nKEY=./certs/server\nuse "$KEY"\n',
      '#!/usr/bin/env bash\nopenssl rsa -in server -check\n',
    ]) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      files({ ...PAIR, 'scripts/check-cert.sh': script });
      assert.deepStrictEqual(await severities(), WARN, script);
    }
    // the twin: the same script shapes with the stem only in a comment, in a longer word, or not at all
    for (const script of [
      '#!/bin/sh\n# restart the server after renewal\nnode server.js\n',
      '#!/bin/sh\nnode ./servers/start.js --server-mode\n',
    ]) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      files({ ...PAIR, 'scripts/start.sh': script });
      assert.deepStrictEqual(await severities(), ERR, script);
    }
  });

  it('CONTROL: a mutual-TLS CLIENT key and certificate with no server of its own is a client credential — a warning', async () => {
    for (const pair of [
      { 'certs/client.key': KEY_PEM, 'certs/client.crt': CERT_PEM },
      { 'mtls/client-key.pem': KEY_PEM, 'mtls/client-cert.pem': CERT_PEM },
      { 'certs/client/tls.key': KEY_PEM, 'certs/client/tls.crt': CERT_PEM },
      { 'certs/mtlsClient.key': KEY_PEM, 'certs/mtlsClient.crt': CERT_PEM },
    ]) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      files(pair);
      assert.deepStrictEqual(await severities(), WARN, Object.keys(pair)[0]);
    }
    // the twin: the same files named for a server are the proven shape
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    files({ 'certs/server.key': KEY_PEM, 'certs/server.crt': CERT_PEM });
    assert.deepStrictEqual(await severities(), ERR);
    // a server pair beside a client pair: the server pair is proven, the client files are not reported as it
    write(tmp, 'certs/client.key', KEY_PEM);
    write(tmp, 'certs/client.crt', CERT_PEM);
    assert.deepStrictEqual(await severities(), ERR);
    assert.deepStrictEqual(unusedTlsCredentials(tmp, isTestPath).files, ['certs/server.crt', 'certs/server.key']);
  });

  it('CONTROL: no credentials committed — the load-balancer shape stays a warning (7022\'s false positive)', async () => {
    files();
    assert.deepStrictEqual(await severities(), WARN);
  });

  it('CONTROL: a file names the pair — a proxy config, a compose volume, a script, live code', async () => {
    for (const user of [
      { 'deploy/nginx.conf': 'ssl_certificate /etc/ssl/server.crt;\nssl_certificate_key /etc/ssl/server.key;\n' },
      { 'docker-compose.yml': 'services:\n  proxy:\n    volumes:\n      - ./artifacts/cert:/etc/certs\n' },
      { 'scripts/renew.sh': '#!/bin/sh\ncp new.crt artifacts/cert/server.crt\n' },
      { 'lib/tls.js': 'module.exports = require("fs").readFileSync("./artifacts/cert/server.key");\n' },
    ]) {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      files({ ...PAIR, ...user });
      assert.deepStrictEqual(await severities(), WARN, Object.keys(user)[0]);
    }
  });

  it('CONTROL: the pair is gitignored (a developer\'s local certificate), under tests/, or in examples/', async () => {
    files({ ...PAIR, '.gitignore': 'node_modules\nartifacts/cert/\n' });
    assert.deepStrictEqual(await severities(), WARN);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    files({ 'test/fixtures/server.key': KEY_PEM, 'test/fixtures/server.crt': CERT_PEM, 'examples/https/key.pem': KEY_PEM, 'examples/https/cert.pem': CERT_PEM });
    assert.deepStrictEqual(await severities(), WARN);
  });

  it('CONTROL: a private key with no certificate (a signing key), a certificate with no key, an SSH key', async () => {
    files({ 'keys/jwt.key': KEY_PEM });
    assert.deepStrictEqual(await severities(), WARN);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    files({ 'keys/ca.crt': CERT_PEM });
    assert.deepStrictEqual(await severities(), WARN);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    files({ 'keys/deploy.key': KEY_PEM.replace('RSA PRIVATE', 'OPENSSH PRIVATE'), 'keys/deploy.crt': CERT_PEM });
    assert.deepStrictEqual(await severities(), WARN);
  });

  it('CONTROL: live TLS anywhere, or `trust proxy`, and neither rule fires at all', async () => {
    write(tmp, 'server.js', NODEGOAT_SERVER.replace('const http = require("http");', 'const http = require("http");\nconst https = require("https");'));
    write(tmp, 'artifacts/cert/server.key', KEY_PEM);
    write(tmp, 'artifacts/cert/server.crt', CERT_PEM);
    assert.deepStrictEqual(await severities(), {});
    write(tmp, 'server.js', NODEGOAT_SERVER.replace('const app = express();', 'const app = express();\napp.set("trust proxy", 1);'));
    assert.deepStrictEqual(await severities(), {});
  });

  it('CONTROL: a repository file too large to read means a user could be hiding — not proven, still a warning', async () => {
    files(PAIR);
    fs.writeFileSync(path.join(tmp, 'big.bin.txt'), Buffer.alloc(17 * 1024 * 1024, 97));
    assert.deepStrictEqual(await severities(), WARN);
    const r = unusedTlsCredentials(tmp, isTestPath);
    assert.strictEqual(r.proven, false);
    assert.match(r.reason, /could not be read/);
  });

  it('unusedTlsCredentials names the files it proves, and says why when it does not', () => {
    files(PAIR);
    const r = unusedTlsCredentials(tmp, isTestPath);
    assert.deepStrictEqual(r, { proven: true, files: ['artifacts/cert/server.crt', 'artifacts/cert/server.key'], reason: r.reason });
    write(tmp, 'deploy/nginx.conf', 'ssl_certificate server.crt;\n');
    assert.match(unusedTlsCredentials(tmp, isTestPath).reason, /in use/);
  });

  it('gitignored reads the forms a .gitignore uses', () => {
    const ign = '# comment\nnode_modules\n*.key\n/certs/\nbuild/**/secrets\n!keep.key\n';
    assert.strictEqual(gitignored('a/b/server.key', ign), true);
    assert.strictEqual(gitignored('certs/x.crt', ign), true);
    assert.strictEqual(gitignored('nested/certs/x.crt', ign), false);
    assert.strictEqual(gitignored('build/a/b/secrets/k.pem', ign), true);
    assert.strictEqual(gitignored('artifacts/cert/server.crt', ign), false);
  });
});
