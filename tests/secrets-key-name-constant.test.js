/**
 * A constant that holds a key NAME is not a key.
 *
 * Tallrig PR 10224 (a vendor rename) was blocked on
 * `export const MERJAX_LEGACY_TOKEN_SECRET_KEY = "OLDHOST_API_TOKEN"`: the value
 * is the env-var name the secret lives under. Control pair: the same slot
 * holding a real credential still fires.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const SecretsModule = require('../src/modules/secrets');

describe('secrets: key-name constants', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-keyname-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(body) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'cfg.ts'), body);
    const checks = [];
    const result = { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
    await new SecretsModule().run(result, { projectRoot: tmp });
    return checks.filter((c) => c.passed === false && /cfg\.ts/.test(c.file || c.name));
  }

  it('quiet: an UPPER_SNAKE env-var name in a *_SECRET_KEY constant', async () => {
    assert.deepStrictEqual(await scan('export const MERJAX_LEGACY_TOKEN_SECRET_KEY = "OLDHOST_API_TOKEN";\n'), []);
  });

  it('fires: a real Stripe live key in an API_SECRET constant', async () => {
    const got = await scan('export const API_SECRET = "sk_live_' + 'a1B2c3D4e5F6g7H8i9J0k1L2' + '";\n');
    assert.ok(got.length > 0);
  });

  it('fires: a high-entropy mixed-case value in the same slot as the name', async () => {
    const got = await scan('export const MERJAX_LEGACY_TOKEN_SECRET_KEY = "Zx9Kq2Lm8Nv4Bt7Rw3Yp5Hd";\n');
    assert.ok(got.length > 0);
  });
});
