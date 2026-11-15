'use strict';
// RULES-SECURITY item 6: reflected XSS through res.send and a hard-coded JWT
// secret, each with a control pair.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');

function scan(method, rel, body) {
  const root = makeTempDir('gt-xss-jwt-');
  try {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
    const checks = [];
    new SecurityModule()[method](root, { addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } });
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const xss = (b, rel = 'app/h.js') => scan('_checkReflectedXss', rel, b);
const jwt = (b, rel = 'app/auth.js') => scan('_checkHardcodedJwtSecret', rel, b);

describe('reflected XSS: request data into an HTML response body', () => {
  it('RED-BEFORE: string concatenation into res.send fires', () => {
    const f = xss('app.get("/", (req, res) => { res.send("<div>" + req.query.x + "</div>"); });\n');
    assert.strictEqual(f.length, 1);
    assert.match(f[0].name, /^security:reflected-xss:/);
  });
  it('a template literal hole fires', () => {
    assert.strictEqual(xss('res.send(`<p>Hello ${req.query.name}</p>`);\n').length, 1);
  });
  it('res.status(200).end and res.write fire; an alias of request data fires', () => {
    assert.strictEqual(xss('res.status(200).end("<b>" + req.body.msg);\n').length, 1);
    assert.strictEqual(xss('const { name } = req.query;\nres.write(`<i>${name}</i>`);\n').length, 1);
  });
  it('CONTROL: res.json stays quiet', () => {
    assert.strictEqual(xss('res.json({ html: "<div>" + req.query.x + "</div>" });\n').length, 0);
  });
  it('CONTROL: a known escaper applied to the same value stays quiet', () => {
    assert.strictEqual(xss('res.send("<div>" + escapeHtml(req.query.x) + "</div>");\n').length, 0);
    assert.strictEqual(xss('res.send(`<p>${escapeHtml(req.query.name)}</p>`);\n').length, 0);
  });
  it('CONTROL: an escaper on a DIFFERENT value does not cover the request value', () => {
    assert.strictEqual(xss('res.send("<div>" + escapeHtml(title) + req.query.x + "</div>");\n').length, 1);
  });
  it('CONTROL: static HTML, plain text, a number and a non-HTML body stay quiet', () => {
    assert.strictEqual(xss('res.send("<h1>Hello</h1>");\n').length, 0);
    assert.strictEqual(xss('res.type("text/plain").send("Hello " + req.query.name);\n').length, 0);
    assert.strictEqual(xss('res.setHeader("Content-Type", "text/plain");\nres.send("<b>" + req.query.name);\n').length, 0);
    assert.strictEqual(xss('res.send("<b>" + Number(req.query.n) + "</b>");\n').length, 0);
  });
  it('CONTROL: a sink quoted in a string or comment is not a call', () => {
    assert.strictEqual(xss('const doc = \'res.send("<p>" + req.query.x)\';\n// res.send("<p>" + req.query.x)\n').length, 0);
  });
});

describe('a tag-less string body is still HTML in Express (decided: fires)', () => {
  it('res.send("Hello " + req.query.name) fires; JSON and typed text stay quiet', () => {
    assert.strictEqual(xss('res.send("Hello " + req.query.name);\n').length, 1);
    assert.strictEqual(xss('res.json("Hello " + req.query.name);\n').length, 0);
  });
});

describe('hard-coded JWT secret', () => {
  it('RED-BEFORE: jwt.sign with a string literal secret fires', () => {
    const f = jwt("const t = jwt.sign(payload, 'secret123');\n");
    assert.strictEqual(f.length, 1);
    assert.match(f[0].name, /^security:jwt-hardcoded-secret:/);
  });
  it('jwt.verify with a literal secret and a callback fires', () => {
    assert.strictEqual(jwt('jwt.verify(token, "literal", (err, d) => cb(err, d));\n').length, 1);
  });
  it('CONTROL: the secret from the environment, a variable or a file stays quiet', () => {
    assert.strictEqual(jwt('jwt.sign(p, process.env.JWT_SECRET);\n').length, 0);
    assert.strictEqual(jwt('jwt.sign(p, secret, { expiresIn: "1h" });\n').length, 0);
    assert.strictEqual(jwt("jwt.verify(token, fs.readFileSync('./pub.pem'));\n").length, 0);
    assert.strictEqual(jwt('jwt.sign(p, config.jwt.secret);\n').length, 0);
  });
  it('CONTROL: a literal in the PAYLOAD or options is not the secret', () => {
    assert.strictEqual(jwt("jwt.sign({ role: 'admin' }, key, { issuer: 'secret123' });\n").length, 0);
  });
});
