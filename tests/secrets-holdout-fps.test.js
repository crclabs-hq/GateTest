// Holdout false positives (2026-11-24): secrets + secret-rotation on 20 unseen repos.
'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const SecretsModule = require('../src/modules/secrets');
const RotationModule = require('../src/modules/secret-rotation');

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-secfp-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function put(files) {
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
    fs.writeFileSync(path.join(tmp, f), body);
    const old = new Date(Date.now() - 400 * 864e5);
    fs.utimesSync(path.join(tmp, f), old, old); // age the file past the rotation window
  }
}
async function run(Mod, files) {
  put(files);
  const checks = [];
  const result = { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
  await new Mod().run(result, { projectRoot: tmp });
  return checks.filter((c) => !c.passed);
}
const secrets = (files) => run(SecretsModule, files).then((c) => c.filter((x) => /^secrets:/.test(x.name) && !/gitignore/.test(x.name)));
const rotation = (files) => run(RotationModule, files).then((c) => c.filter((x) => /stale:jwt|aging:jwt|jwt/.test(x.name)));

const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

describe('secrets holdout FPs', () => {
  it('CONTROL: template slot followed by a real secret still fires', async () => {
    assert.ok((await secrets({ 'emails/n.tsx': 'export default function E({ password = "{{x}}Zq8vN3xRt7Lp2Kd" }) { return null; }\n' })).length > 0);
  });
  it('CONTROL: .env value that merely starts with changethis is real-looking', async () => {
    const out = await secrets({ '.env': 'SECRET_KEY=changethisZq8vN3xRt7Lp2Kd\n' });
    assert.ok(out.some((c) => /real-looking/.test(c.message || '')), JSON.stringify(out));
  });
  it('compose ${VAR:?msg} password is interpolation', async () => {
    assert.deepStrictEqual(await secrets({ 'compose.yml': 'services:\n  b:\n    environment:\n      DATABASE_URL: postgresql://postgres:${POSTGRES_PASSWORD:?Variable not set}@db:5432/app\n' }), []);
  });
  it('CONTROL: literal password in a compose URL fires', async () => {
    assert.ok((await secrets({ 'compose.yml': 'services:\n  b:\n    environment:\n      DATABASE_URL: postgresql://user:Hunter2realpw@db.prod.acme-internal.net:5432/app\n' })).length > 0);
  });
  it('CONTROL: AWS key in a compose file fires', async () => {
    assert.ok((await secrets({ 'compose.yml': 'services:\n  b:\n    environment:\n      AWS_ACCESS_KEY_ID: ' + 'AKIA' + 'J7QXMW3PLRTV5N2A' + '\n' })).length > 0);
  });
  it('MONGODB_URL with no credential is quiet', async () => {
    assert.deepStrictEqual(await secrets({ 'docker-compose.yml': 'services:\n  a:\n    environment:\n      - MONGODB_URL=mongodb://mongodb:27017/x\n' }), []);
  });
  it('CONTROL: mongodb URL with a credential fires', async () => {
    assert.ok((await secrets({ 'docker-compose.yml': 'services:\n  a:\n    environment:\n      - MONGODB_URL=mongodb://admin:Hunter2realpw@mongo.prod.net:27017/x\n' })).length > 0);
  });
  it('react-email template default password is a placeholder', async () => {
    assert.deepStrictEqual(await secrets({ 'emails/new_account.tsx': 'export default function E({ username = "user", password = "{{ password }}" }) { return null; }\n' }), []);
  });
  it('CONTROL: real literal password default fires', async () => {
    assert.ok((await secrets({ 'emails/new_account.tsx': 'export default function E({ password = "Zq8!vN3xRt7Lp2Kd" }) { return null; }\n' })).length > 0);
  });
  it('bcrypt hash in a prisma seed is not a secret', async () => {
    assert.deepStrictEqual(await secrets({ 'prisma/seed.ts': "const a = { password: '$2b$10$EpRnTzVlqHNP0.fUbXUwSOyuiXe/QLSUG6xNekdHgTGmrpHEfIoxm' };\nconst b = { password: '$2a$10$EpRnTzVlqHNP0.fUbXUwSOyuiXe/QLSUG6xNekdHgTGmrpHEfIoxm' };\n" }), []);
  });
  it('CONTROL: plaintext password in a seed still fires', async () => {
    assert.ok((await secrets({ 'prisma/seed.ts': "const a = { password: 'Zq8!vN3xRt7Lp2Kd' };\n" })).length > 0);
  });
  it('.env with changethis placeholders is hygiene only', async () => {
    const out = await secrets({ '.env': 'SECRET_KEY=changethis\nPOSTGRES_PASSWORD=changethis\nFIRST_SUPERUSER_PASSWORD=changethis\nAPI=<your-api-key-here>\nX=example-value\n' });
    assert.ok(!out.some((c) => /real-looking/.test(c.message || '')), JSON.stringify(out));
  });
  it('CONTROL: .env with a real value is real-looking', async () => {
    const out = await secrets({ '.env': 'SECRET_KEY=changethis\nPOSTGRES_PASSWORD=Zq8vN3xRt7Lp2Kd9\n' });
    assert.ok(out.some((c) => /real-looking/.test(c.message || '')), JSON.stringify(out));
  });
});

describe('secret-rotation jwt examples', () => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const tok = (payload, sig = 'k3Jx9Qw2LmZp8Rt5Vb7Nc1Yd4Hs6Fg0A') => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.${sig}`;
  const EXPIRED = tok({ sub: 'u_8841', exp: 1600000000 });
  const LEAKED = tok({ sub: 'svc-prod-admin', exp: 4102444800 });

  it('expired example JWT in a .graphql schema is quiet', async () => {
    assert.deepStrictEqual(await rotation({ 'graphql/auth.graphql': `"""\nexample: ${EXPIRED}\n"""\ntype Token { accessToken: String }\n` }), []);
  });
  it('jwt.io sample token (known signature) in a README is quiet', async () => {
    assert.deepStrictEqual(await rotation({ 'README.md': `curl -H "Authorization: Bearer ${JWT}"\n` }), []);
  });
  it('placeholder-subject JWT is quiet', async () => {
    assert.deepStrictEqual(await rotation({ 'docs/api.md': `token: ${tok({ sub: '1234567890', name: 'John Doe', exp: 4102444800 })}\n` }), []);
  });
  it('unknown-signature JWT on an example: line of an OpenAPI doc is quiet', async () => {
    assert.deepStrictEqual(await rotation({ 'docs/openapi.yaml': `openapi: 3.0.0\ncomponents:\n  schemas:\n    T:\n      example: ${LEAKED}\n` }), []);
  });
  it('CONTROL: leaked-looking JWT in a README curl line fires', async () => {
    assert.ok((await rotation({ 'README.md': `curl -H "Authorization: Bearer ${LEAKED}" https://api.acme.io\n` })).length > 0);
  });
  it('CONTROL: live JWT in an OpenAPI doc off an example: line fires', async () => {
    assert.ok((await rotation({ 'docs/openapi.yaml': `openapi: 3.0.0\nx-debug-token: ${LEAKED}\n` })).length > 0);
  });
  it('CONTROL: leaked-looking JWT in a .graphql file fires', async () => {
    assert.ok((await rotation({ 'graphql/auth.graphql': `# token ${LEAKED}\n` })).length > 0);
  });
  it('CONTROL: JWT in source code fires', async () => {
    assert.ok((await rotation({ 'src/auth.js': `const token = '${LEAKED}';\n` })).length > 0);
  });
  it('CONTROL: JWT in .env fires', async () => {
    assert.ok((await rotation({ '.env': `TOKEN=${LEAKED}\n` })).length > 0);
  });
});
