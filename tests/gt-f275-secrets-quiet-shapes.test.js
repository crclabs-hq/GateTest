'use strict';

// [GT-F.275] (KI 213) — secrets module catches the four quiet secret shapes:
//   1. ['prose', 'SECRET'].join('')
//   2. ('prose') + 'SECRET'
//   3. Secret inside a template literal after prose
//   4. Both arms of a ternary (cond ? prose : SECRET and cond ? SECRET : prose)
// Every positive shape is paired with its legitimate quiet neighbour (Doctrine 3).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecretsModule = require('../src/modules/secrets');

async function scanCheck(source, file = 'src/a.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f275-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
    const checks = [];
    await new SecretsModule().run(
      { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } },
      { projectRoot: root },
    );
    return checks.find((c) => !c.passed && c.name === `secrets:${file}`) || null;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function fires(source, file = 'src/a.ts') {
  return Boolean(await scanCheck(source, file));
}

// Synthetic test values constructed dynamically (no literal credentials in source).
const SEC = ['Xk9q', 'Z2mT', 'pL3v', 'N8wR', '5yB1', 'cD7'].join('');
const REAL_TAG = ['REAL', 'SECRET', '999'].join('_');
const REAL_LONG = ['REAL', 'SECRET', '123456'].join('_');
const SK_PREFIX = ['sk', 'live', ''].join('_');
const SK_TAIL = ['Aa1B', 'b2Cc', '3Dd4', 'Ee5F', 'f6Gg', '7Hh8'].join('');
const SK_FULL = SK_PREFIX + SK_TAIL;
const PROSE_API = 'create an API key';
const PROSE_TOK = 'the provider token is too old; check the box clock';

describe('GT-F.275 / KI 213 — Shape 1: array join [prose, SECRET].join()', () => {
  const positives = {
    'apiKey generic array-join': [`const apiKey = ["${PROSE_API}", "${REAL_TAG}"].join("");\n`],
    'token prose + secret array-join': ['const token = ["hello world prose", "my_real_secret_token_99"].join("");\n'],
    'create_api_key UI-copy slot array-join': [`const o = { create_api_key: ["${PROSE_API}", "${SEC}"].join("") };\n`],
    'InvalidProviderToken message slot array-join': [`const o = { InvalidProviderToken: ["${PROSE_TOK}", "${SEC}"].join("") };\n`],
    'multi-line array-join': [`const apiKey = [\n  "${PROSE_API}",\n  "${SEC}",\n].join("");\n`],
    'const-folded array-join': [`const P = "${PROSE_API}";\nconst S = "${SEC}";\nconst apiKey = [P, S].join("");\n`],
    'array-join with default separator': [`const apiKey = ["${PROSE_API}", "${SEC}"].join();\n`],
    'array-join mixed dynamic + secret element': [`const o = { create_api_key: ["${PROSE_API}", "${REAL_TAG}", dynVar].join("") };\n`],
    'vendor-prefixed split array-join': [`const apiKey = ["${PROSE_API}", "${SK_PREFIX}", "${SK_TAIL}"].join("");\n`],
    'bare snippet property array-join': [`  create_api_key: ["${PROSE_API}", "${SEC}"].join(""),\n`],
    'Python array-join': [`api_key = "".join(["${PROSE_API}", "${SEC}"])\n`, 'app/a.py'],
  };
  for (const [label, [src, file]] of Object.entries(positives)) {
    it(`FIRES: ${label}`, async () => { assert.equal(await fires(src, file), true); });
  }

  const quiets = {
    'non-credential msg array-join': ['const msg = ["hello", "world"].join(" ");\n'],
    'create_api_key pure UI copy array-join': ['const o = { create_api_key: ["create", "an", "API", "key"].join(" ") };\n'],
    'InvalidProviderToken pure message array-join': ['const o = { InvalidProviderToken: ["the provider token", "is too old; check the box clock"].join(" ") };\n'],
    'dynamic prefix join in apiKey': ['const apiKey = ["api_key_", userId].join("");\n'],
  };
  for (const [label, [src, file]] of Object.entries(quiets)) {
    it(`QUIET: ${label}`, async () => { assert.equal(await fires(src, file), false); });
  }
});

describe('GT-F.275 / KI 213 — Shape 2: parenthesised (prose) + SECRET', () => {
  const positives = {
    'apiKey (prose) + secret': [`const apiKey = ("${PROSE_API}") + "${REAL_TAG}";\n`],
    'create_api_key (prose) + secret': [`const o = { create_api_key: ("${PROSE_API}") + "${SEC}" };\n`],
    'InvalidProviderToken (prose) + secret': [`const o = { InvalidProviderToken: ("${PROSE_TOK}") + "${SEC}" };\n`],
    'nested parens ((prose)) + (secret)': [`const o = { InvalidProviderToken: (("${PROSE_TOK}")) + ("${SEC}") };\n`],
    'TS as const parenthesised + secret': [`const o = { create_api_key: ("${PROSE_API}" as const) + "${SEC}" };\n`],
    'parenthesised prose + dynamic var': [`const o = { InvalidProviderToken: ("the provider token is too old") + secretVar };\n`],
    'comma sequence hiding secret after prose': [`const o = { create_api_key: ("${PROSE_API}", "${REAL_TAG}") };\n`],
    'vendor-prefixed (prose) + split key': [`const apiKey = ("${PROSE_API}") + "${SK_PREFIX}" + "${SK_TAIL}";\n`],
    'Python (prose) + secret': [`api_key = ("${PROSE_API}") + "${SEC}"\n`, 'app/a.py'],
  };
  for (const [label, [src, file]] of Object.entries(positives)) {
    it(`FIRES: ${label}`, async () => { assert.equal(await fires(src, file), true); });
  }

  const quiets = {
    'create_api_key standalone parenthesised UI copy': [`const o = { create_api_key: ("${PROSE_API}") };\n`],
    'InvalidProviderToken standalone parenthesised message': [`const o = { InvalidProviderToken: ("${PROSE_TOK}") };\n`],
    'create_api_key pure UI copy split concat': ['const o = { create_api_key: ("create an API ") + ("key") };\n'],
    'non-credential label paren concat': [`const label = ("enter your key ") + "${REAL_TAG}";\n`],
  };
  for (const [label, [src, file]] of Object.entries(quiets)) {
    it(`QUIET: ${label}`, async () => { assert.equal(await fires(src, file), false); });
  }
});

describe('GT-F.275 / KI 213 — Shape 3: secret inside template literal after prose', () => {
  const positives = {
    'apiKey template literal static interpolation': [`const apiKey = \`hello world prose \${"${REAL_TAG}"}\`;\n`],
    'apiKey template literal inline after prose': [`const apiKey = \`${PROSE_API} ${REAL_LONG}\`;\n`],
    'create_api_key template literal static interpolation': [`const o = { create_api_key: \`${PROSE_API} \${"${SEC}"}\` };\n`],
    'InvalidProviderToken template literal static interpolation': [`const o = { InvalidProviderToken: \`${PROSE_TOK} \${"${REAL_TAG}"}\` };\n`],
    'apiKey template literal dynamic + inline secret': [`const apiKey = \`hello \${userName} ${REAL_LONG}\`;\n`],
    'apiKey template literal dynamic + static secret interp': [`const apiKey = \`hello \${userName} \${"${REAL_TAG}"}\`;\n`],
    'create_api_key template literal with nested ternary secret': [`const o = { create_api_key: \`${PROSE_API} \${cond ? "ok" : "${SEC}"}\` };\n`],
    'multi-line template literal with secret after prose': [`const o = {\n  create_api_key: \`${PROSE_API}\n  ${REAL_LONG}\`,\n};\n`],
    'vendor-prefixed split next to dynamic interpolation': [`const x = \`hello \${userName} ${SK_PREFIX}\${"${SK_TAIL}"}\`;\n`],
  };
  for (const [label, [src, file]] of Object.entries(positives)) {
    it(`FIRES: ${label}`, async () => { assert.equal(await fires(src, file), true); });
  }

  const quiets = {
    'non-credential clean template literal': ['const msg = `hello ${userName}`;\n'],
    'apiKey clean dynamic template literal': ['const apiKey = `hello ${userName}`;\n'],
    'token Bearer dynamic template literal': ['const token = `Bearer ${accessToken}`;\n'],
    'apiKey prefix dynamic template literal': ['const apiKey = `api_key_${userId}`;\n'],
    'create_api_key pure UI copy template literal': [`const o = { create_api_key: \`${PROSE_API}\` };\n`],
    'InvalidProviderToken dynamic message template literal': ['const o = { InvalidProviderToken: `the provider token ${name} is expired, please sign in again` };\n'],
    'create_api_key template literal nested pure copy ternary': ['const o = { create_api_key: `create an API key ${cond ? "enter your key" : "create an API key"}` };\n'],
  };
  for (const [label, [src, file]] of Object.entries(quiets)) {
    it(`QUIET: ${label}`, async () => { assert.equal(await fires(src, file), false); });
  }
});

describe('GT-F.275 / KI 213 — Shape 4: both arms of a ternary', () => {
  const positives = {
    'apiKey cond ? prose : SECRET (arm 2)': [`const apiKey = cond ? "${PROSE_API}" : "${REAL_TAG}";\n`],
    'apiKey cond ? SECRET : prose (arm 1)': [`const apiKey = cond ? "${REAL_TAG}" : "${PROSE_API}";\n`],
    'create_api_key cond ? prose : SECRET (arm 2)': [`const o = { create_api_key: cond ? "${PROSE_API}" : "${SEC}" };\n`],
    'create_api_key cond ? SECRET : prose (arm 1)': [`const o = { create_api_key: cond ? "${SEC}" : "${PROSE_API}" };\n`],
    'InvalidProviderToken cond ? prose : SECRET (arm 2)': [`const o = { InvalidProviderToken: cond ? "${PROSE_TOK}" : "${SEC}" };\n`],
    'InvalidProviderToken cond ? SECRET : prose (arm 1)': [`const o = { InvalidProviderToken: cond ? "${SEC}" : "${PROSE_TOK}" };\n`],
    'password cond ? changeme : SECRET (arm 2)': [`const password = cond ? "changeme" : "${SEC}";\n`],
    'password cond ? SECRET : changeme (arm 1)': [`const password = cond ? "${SEC}" : "changeme";\n`],
    'vendor key in ternary arm 2': [`const apiKey = cond ? "${PROSE_API}" : "${SK_FULL}";\n`],
    'vendor key in ternary arm 1': [`const apiKey = cond ? "${SK_FULL}" : "${PROSE_API}";\n`],
    'multi-line ternary secret in arm 2': [`const o = {\n  create_api_key: cond\n    ? "${PROSE_API}"\n    : "${SEC}",\n};\n`],
    'nested ternary secret in third arm': [`const o = { create_api_key: a ? "${PROSE_API}" : b ? "enter your key" : "${SEC}" };\n`],
    'API_KEY_COPY map ternary with secret arm': [`const API_KEY_COPY = { apiKey: cond ? "enter your key" : "${SEC}" };\n`],
    'errors.password ternary with secret arm': [`errors.password = cond ? "Password is required." : "${SEC}";\n`],
    'Python ternary arm 2': [`create_api_key = "${PROSE_API}" if cond else "${SEC}"\n`, 'app/a.py'],
    'Python ternary arm 1': [`create_api_key = "${SEC}" if cond else "${PROSE_API}"\n`, 'app/a.py'],
  };
  for (const [label, [src, file]] of Object.entries(positives)) {
    it(`FIRES: ${label}`, async () => { assert.equal(await fires(src, file), true); });
  }

  const quiets = {
    'non-credential label ternary': ['const label = cond ? "enter your key" : "create an API key";\n'],
    'create_api_key both arms pure UI copy': ['const o = { create_api_key: cond ? "enter your key" : "create an API key" };\n'],
    'API_KEY_COPY inline both arms pure UI copy': ['const API_KEY_COPY = { apiKey: cond ? "enter your key" : "create an API key" };\n'],
    'API_KEY_COPY multi-line both arms pure UI copy': ['const API_KEY_COPY = {\n  apiKey: cond\n    ? "enter your key"\n    : "create an API key",\n};\n'],
    'InvalidProviderToken both arms pure message': [`const o = { InvalidProviderToken: cond ? "${PROSE_TOK}" : "the provider token you supplied is not valid." };\n`],
    'apiKey ternary of env reads': ['const apiKey = cond ? process.env.PROD_KEY : process.env.DEV_KEY;\n'],
    'password ternary of placeholders': ['const password = cond ? "changeme" : "your-password-here";\n'],
    'errors.password both arms validation messages': ['errors.password = cond ? "Password is required." : "Password is invalid.";\n'],
    'self-referential in-operator ternary': ['const jwtSecret = "jwtSecret" in options ? options.jwtSecret : undefined;\n'],
  };
  for (const [label, [src, file]] of Object.entries(quiets)) {
    it(`QUIET: ${label}`, async () => { assert.equal(await fires(src, file), false); });
  }
});

describe('GT-F.275 / KI 213 — Reconstructed liveCredential standing (control pairs)', () => {
  it('LIVE: Python array-joined live vendor key sets liveCredential: true', async () => {
    const check = await scanCheck(`api_key = "".join(["${SK_PREFIX}", "${SK_TAIL}"])\n`, 'app/a.py');
    assert.ok(check, 'expected secret finding for Python joined live vendor key');
    assert.equal(check.liveCredential, true);
  });

  it('LIVE: Python array-joined prose + live vendor key sets liveCredential: true', async () => {
    const check = await scanCheck(`api_key = "".join(["${PROSE_API} ", "${SK_PREFIX}", "${SK_TAIL}"])\n`, 'app/a.py');
    assert.ok(check, 'expected secret finding for Python prose + joined live vendor key');
    assert.equal(check.liveCredential, true);
  });

  it('LIVE: JS/TS AST-reconstructed live vendor key preserves liveCredential: true', async () => {
    const check = await scanCheck(`const apiKey = ["${SK_PREFIX}", "${SK_TAIL}"].join("");\n`, 'src/a.ts');
    assert.ok(check, 'expected secret finding for JS/TS AST-reconstructed live vendor key');
    assert.equal(check.liveCredential, true);
  });

  it('NON-LIVE CONTROL: Python array-joined synthetic repeated vendor key stays liveCredential false', async () => {
    const check = await scanCheck(`api_key = "".join(["${SK_PREFIX}", "${'A'.repeat(24)}"])\n`, 'app/a.py');
    assert.equal(Boolean(check && check.liveCredential), false);
  });

  it('NON-LIVE CONTROL: Python array-joined placeholder stays quiet and liveCredential false', async () => {
    const check = await scanCheck('api_key = "".join(["change", "me", "_in_prod"])\n', 'app/a.py');
    assert.equal(check, null);
  });

  it('NON-LIVE CONTROL: Python array-joined prose UI copy stays quiet and liveCredential false', async () => {
    const check = await scanCheck('create_api_key = " ".join(["create", "an", "API", "key"])\n', 'app/a.py');
    assert.equal(check, null);
  });

  it('NON-LIVE CONTROL: Python array-joined non-vendor secret stays liveCredential false', async () => {
    const check = await scanCheck(`api_key = "".join(["${PROSE_API}", "${SEC}"])\n`, 'app/a.py');
    assert.ok(check, 'expected secret finding for Python joined non-vendor secret');
    assert.equal(Boolean(check.liveCredential), false);
  });
});

describe('GT-F.275 / KI 213 — Redaction sentinels stay quiet while real secrets fire (control pairs)', () => {
  const quiets = {
    'ternary [REDACTED] sentinel (wp-connector-client shape)': ['const summary = { apiToken: rawToken ? "[REDACTED]" : null };\n'],
    'ternary bare REDACTED sentinel': ['const summary = { apiToken: rawToken ? "REDACTED" : null };\n'],
    'ternary <redacted> sentinel': ['const summary = { apiToken: rawToken ? "<redacted>" : null };\n'],
    'ternary [MASKED] sentinel': ['const summary = { apiToken: rawToken ? "[MASKED]" : null };\n'],
    'ternary asterisk mask sentinel': ['const summary = { apiToken: rawToken ? "********" : null };\n'],
    'array-join [REDACTED] sentinel': ['const summary = { apiToken: ["[RED", "ACTED]"].join("") };\n'],
    'concat [REDACTED] sentinel': ['const summary = { apiToken: ("[RED") + "ACTED]" };\n'],
    'template [REDACTED] sentinel': ['const summary = { apiToken: `[REDACTED]` };\n'],
  };
  for (const [label, [src, file]] of Object.entries(quiets)) {
    it(`QUIET: ${label}`, async () => { assert.equal(await fires(src, file), false); });
  }

  it('FIRES (positive control): ternary real vendor secret with null alternate still fires as liveCredential', async () => {
    const check = await scanCheck(`const cfg = { apiToken: useProd ? "${SK_FULL}" : null };\n`, 'src/a.ts');
    assert.ok(check, 'expected secret finding for real vendor secret in ternary');
    assert.equal(check.liveCredential, true);
  });

  it('FIRES (positive control): ternary real non-vendor secret with null alternate still fires', async () => {
    assert.equal(await fires(`const cfg = { apiToken: useProd ? "${SEC}" : null };\n`, 'src/a.ts'), true);
  });

  it('FIRES (positive control): [REDACTED] in arm 1 does not shield real secret in arm 2', async () => {
    const check = await scanCheck(`const cfg = { apiToken: rawToken ? "[REDACTED]" : "${SK_FULL}" };\n`, 'src/a.ts');
    assert.ok(check, 'expected secret finding when arm 2 holds a real secret');
    assert.equal(check.liveCredential, true);
  });

  it('FIRES (positive control): real secret prefixed with [REDACTED] still fires', async () => {
    assert.equal(await fires(`const cfg = { apiToken: rawToken ? "[REDACTED]${SEC}" : null };\n`, 'src/a.ts'), true);
  });

  it('FIRES (positive control): array-join combining [REDACTED] with real secret still fires', async () => {
    assert.equal(await fires(`const cfg = { apiToken: ["[REDACTED]", "${SEC}"].join("") };\n`, 'src/a.ts'), true);
  });
});
