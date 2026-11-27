'use strict';
/**
 * data-integrity `Sensitive data serialized` — a credential ROW's id is not the
 * credential (Merjax PR 9870, `details: JSON.stringify({ tokenId: auth.tokenId })`).
 * Control table: every FIRE row is a real secret shape that must stay loud,
 * every QUIET row is a row id that must not block a build. The name is judged
 * by its last word AND the value must itself be a row id (src/core/record-id-names.js).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const DataIntegrity = require('../src/modules/data-integrity');
const { isRowIdName } = require('../src/core/record-id-names');

const FIRE = [
  'JSON.stringify({ tokenId: req.sessionID })',
  'JSON.stringify({ tokenId: session.id })',
  'JSON.stringify({ tokenId: req.session.id })',
  'JSON.stringify({ tokenId: process.env.TOKEN_ID })',
  'JSON.stringify({ tokenId: env.API_TOKEN_ID })',
  'JSON.stringify({ secretId: process.env.SECRET_ID })',
  'JSON.stringify({ tokenId: req.cookies.id })',
  'JSON.stringify({ tokenId: req.headers.id })',
  'JSON.stringify({ tokenId: user.passwordResetId })',
  'JSON.stringify({ tokenId: auth.bearer.id })',
  'JSON.stringify({ tokenId: x.accessTokenId })',
  'JSON.stringify({ tokenId: user.sid })',
  'JSON.stringify({ tokenId: claims.jti })',
  'JSON.stringify({ ...auth, tokenId: auth.tokenId })',
  'JSON.stringify({ ...creds, ok: true })',
  'JSON.stringify({ ...req.session, tokenId: row.id })',
  'JSON.stringify(process.env.TOKEN_ID)',
  'JSON.stringify({ idToken: auth.idToken })',
  'JSON.stringify({ id_token: body.id_token })',
  'JSON.stringify({ tokenId: rawToken })',
  'JSON.stringify({ tokenId: req.headers.authorization, token })',
  'JSON.stringify({ token_id: token })',
  'JSON.stringify({ token: auth.token })',
  'JSON.stringify({ tokenValue: v, tokenId: auth.tokenId })',
  'JSON.stringify({ rawToken })',
  'JSON.stringify({ tokenSecret: s })',
  'JSON.stringify({ tokenIdSecret: x })',
  'JSON.stringify({ sessionToken: s.sessionToken })',
  'JSON.stringify({ accessToken, tokenId: auth.tokenId })',
  'JSON.stringify({ tokenId: auth.token.id, password })',
  'JSON.stringify({ tokenId: auth.token })',
  'JSON.stringify({ refreshToken: r })',
  'JSON.stringify(auth.token)',
  'JSON.stringify({ password: p, userId: u.id })',
  'JSON.stringify({ tokenId: req.sessionID ?? null })',
  'JSON.stringify({ tokenId: auth.token ?? null })',
  'JSON.stringify({ tokenId: auth.tokenId ?? req.headers.authorization })',
  'JSON.stringify({ tokenId: row.id ?? process.env.TOKEN_ID })',
  'JSON.stringify({ token: auth.token ?? null })',
  'JSON.stringify({ password: p ?? null, tokenId: auth.tokenId ?? null })',
  'JSON.stringify(f(user.password, auth.tokenId ?? null))',
  'JSON.stringify(f(payload.details, auth.token ?? null))',
];
const QUIET = [
  'JSON.stringify([...response.headers])',
  'JSON.stringify({ tokenId: req.body.id })',
  'JSON.stringify({ tokenId: req.query.id, secretId: req.params.id })',
  'JSON.stringify({ ...row, tokenId: row.id })',
  'JSON.stringify({ tokenId: auth.tokenId, secretId: row.secretId })',
  'JSON.stringify({ tokenId: auth.tokenId, via: "pat" })',
  'JSON.stringify({ tokenId: auth.tokenId })',
  'JSON.stringify({ tokenId: auth.tokenId ?? null })',
  // Merjax PR 9870 src/routes/hooks.ts:1099 (the real line; a helper call, not an object literal).
  // `payload.details` carries no credential word and is judged on its own text; only a
  // credential-named argument keeps the call loud (see the FIRE rows).
  'JSON.stringify(patGateRunDetails(payload.details, auth.tokenId ?? null))',
  'JSON.stringify({ tokenId: auth?.tokenId ?? null, via: "pat" })',
  'JSON.stringify({ tokenId: auth.tokenId || undefined })',
  'JSON.stringify({ token_id: row.id })',
  'JSON.stringify({ apiTokenId: auth.apiTokenId, repo })',
  'JSON.stringify({ refreshTokenId: rt.id })',
  'JSON.stringify({ "token_id": row.id, ok: true })',
  'JSON.stringify({ tokenId: "3f2b8c1e-9d4a-4e6b-8a7c-1b2d3e4f5a6b" })',
  'JSON.stringify({ tokenId, via })',
  'JSON.stringify(auth.tokenId)',
  'JSON.stringify({ TOKEN_ID: row.tokenUuid })',
  'JSON.stringify({ tokenUuid: t.uuid })',
  'JSON.stringify({ secretId: s.id, status })',
  'JSON.stringify({ tokenId: auth?.tokenId })',
  'JSON.stringify({ ok: true, credentials: { token_id: row.id } })',
];

async function fires(snippet) {
  const root = makeTempDir('gt-di-rowid-');
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'runs.ts'), `export const d = { details: ${snippet} };\n`);
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new DataIntegrity().run(result, { projectRoot: root });
    return result.checks.some((c) => !c.passed && c.name.startsWith('data:pii:Sensitive data serialized'));
  } finally {
    removeTempDir(root);
  }
}

describe('data-integrity: credential row id vs credential', () => {
  for (const s of FIRE) it(`FIRES: ${s}`, async () => { assert.strictEqual(await fires(s), true); });
  for (const s of QUIET) it(`quiet: ${s}`, async () => { assert.strictEqual(await fires(s), false); });
  it('the name judge reads the last word only', () => {
    for (const n of ['tokenId', 'token_id', 'apiTokenId', 'TOKEN_ID', 'tokenUuid']) assert.ok(isRowIdName(n), n);
    for (const n of ['idToken', 'id_token', 'token', 'tokenIdSecret', 'tokenHash', 'tokenid', 'sessionToken']) assert.ok(!isRowIdName(n), n);
  });
});
