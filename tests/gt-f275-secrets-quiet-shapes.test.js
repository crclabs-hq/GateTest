'use strict';

// [GT-F.275] (KI 213) — secrets module catches the four quiet secret shapes:
//   1. ['prose', 'SECRET'].join('')
//   2. ('prose') + 'SECRET'
//   3. Secret inside a template literal after prose
//   4. Both arms of a ternary (cond ? prose : SECRET and cond ? SECRET : prose)
// Every positive shape is paired with its legitimate quiet neighbour (Doctrine 3).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const SecretsModule = require('../src/modules/secrets');
const { ParseIndex } = require('../src/core/parse-index');
const { findIdentifierShapeCandidates } = require('../src/core/ast-secrets');
const { tsToEstree } = require('../src/core/ts-estree-adapter');

function loadTypeScript() {
  try { return require('typescript'); } catch { try { return require(path.join(__dirname, '..', 'website', 'node_modules', 'typescript')); } catch { return null; } }
}

async function scanCheck(source, file = 'src/a.ts', opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f275-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
    const checks = [];
    const runCfg = opts.ts ? { projectRoot: root, parseIndex: new ParseIndex(root, { ts: opts.ts }) } : { projectRoot: root };
    await new SecretsModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, runCfg);
    return checks.find((c) => !c.passed && c.name === `secrets:${file}`) || null;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const fires = async (source, file = 'src/a.ts', opts = {}) => Boolean(await scanCheck(source, file, opts));
function runCases(prefix, cases, expectFire, opts) {
  for (const [label, entry] of Object.entries(cases)) {
    const [src, file] = Array.isArray(entry) ? entry : [entry];
    it(`${prefix}: ${label}`, async () => { assert.equal(await fires(src, file, opts), expectFire); });
  }
}

// Synthetic test values constructed dynamically (no literal credentials in source).
const SEC = ['Xk9q', 'Z2mT', 'pL3v', 'N8wR', '5yB1', 'cD7'].join('');
const REAL_TAG = ['REAL', 'SECRET', '999'].join('_'); const REAL_LONG = ['REAL', 'SECRET', '123456'].join('_');
const SK_PREFIX = ['sk', 'live', ''].join('_'); const SK_TAIL = ['Aa1B', 'b2Cc', '3Dd4', 'Ee5F', 'f6Gg', '7Hh8'].join(''); const SK_FULL = SK_PREFIX + SK_TAIL;
const PROSE_API = 'create an API key'; const PROSE_TOK = 'the provider token is too old; check the box clock';

describe('GT-F.275 / KI 213 — Shape 1: array join [prose, SECRET].join()', () => {
  runCases('FIRES', {
    'apiKey generic array-join': `const apiKey = ["${PROSE_API}", "${REAL_TAG}"].join("");\n`,
    'token prose + secret array-join': 'const token = ["hello world prose", "my_real_secret_token_99"].join("");\n',
    'create_api_key UI-copy slot array-join': `const o = { create_api_key: ["${PROSE_API}", "${SEC}"].join("") };\n`,
    'InvalidProviderToken message slot array-join': `const o = { InvalidProviderToken: ["${PROSE_TOK}", "${SEC}"].join("") };\n`,
    'multi-line array-join': `const apiKey = [\n  "${PROSE_API}",\n  "${SEC}",\n].join("");\n`,
    'const-folded array-join': `const P = "${PROSE_API}";\nconst S = "${SEC}";\nconst apiKey = [P, S].join("");\n`,
    'array-join with default separator': `const apiKey = ["${PROSE_API}", "${SEC}"].join();\n`,
    'array-join mixed dynamic + secret element': `const o = { create_api_key: ["${PROSE_API}", "${REAL_TAG}", dynVar].join("") };\n`,
    'vendor-prefixed split array-join': `const apiKey = ["${PROSE_API}", "${SK_PREFIX}", "${SK_TAIL}"].join("");\n`,
    'bare snippet property array-join': `  create_api_key: ["${PROSE_API}", "${SEC}"].join(""),\n`,
    'Python array-join': [`api_key = "".join(["${PROSE_API}", "${SEC}"])\n`, 'app/a.py'],
  }, true);
  runCases('QUIET', {
    'non-credential msg array-join': 'const msg = ["hello", "world"].join(" ");\n',
    'create_api_key pure UI copy array-join': 'const o = { create_api_key: ["create", "an", "API", "key"].join(" ") };\n',
    'InvalidProviderToken pure message array-join': 'const o = { InvalidProviderToken: ["the provider token", "is too old; check the box clock"].join(" ") };\n',
    'dynamic prefix join in apiKey': 'const apiKey = ["api_key_", userId].join("");\n',
  }, false);
});

describe('GT-F.275 / KI 213 — Shape 2: parenthesised (prose) + SECRET', () => {
  runCases('FIRES', {
    'apiKey (prose) + secret': `const apiKey = ("${PROSE_API}") + "${REAL_TAG}";\n`,
    'create_api_key (prose) + secret': `const o = { create_api_key: ("${PROSE_API}") + "${SEC}" };\n`,
    'InvalidProviderToken (prose) + secret': `const o = { InvalidProviderToken: ("${PROSE_TOK}") + "${SEC}" };\n`,
    'nested parens ((prose)) + (secret)': `const o = { InvalidProviderToken: (("${PROSE_TOK}")) + ("${SEC}") };\n`,
    'TS as const parenthesised + secret': `const o = { create_api_key: ("${PROSE_API}" as const) + "${SEC}" };\n`,
    'parenthesised prose + dynamic var': `const o = { InvalidProviderToken: ("the provider token is too old") + secretVar };\n`,
    'comma sequence hiding secret after prose': `const o = { create_api_key: ("${PROSE_API}", "${REAL_TAG}") };\n`,
    'vendor-prefixed (prose) + split key': `const apiKey = ("${PROSE_API}") + "${SK_PREFIX}" + "${SK_TAIL}";\n`,
    'Python (prose) + secret': [`api_key = ("${PROSE_API}") + "${SEC}"\n`, 'app/a.py'],
  }, true);
  runCases('QUIET', {
    'create_api_key standalone parenthesised UI copy': `const o = { create_api_key: ("${PROSE_API}") };\n`,
    'InvalidProviderToken standalone parenthesised message': `const o = { InvalidProviderToken: ("${PROSE_TOK}") };\n`,
    'create_api_key pure UI copy split concat': 'const o = { create_api_key: ("create an API ") + ("key") };\n',
    'non-credential label paren concat': `const label = ("enter your key ") + "${REAL_TAG}";\n`,
  }, false);
});

describe('GT-F.275 / KI 213 — Shape 3: secret inside template literal after prose', () => {
  runCases('FIRES', {
    'apiKey template literal static interpolation': `const apiKey = \`hello world prose \${"${REAL_TAG}"}\`;\n`,
    'apiKey template literal inline after prose': `const apiKey = \`${PROSE_API} ${REAL_LONG}\`;\n`,
    'create_api_key template literal static interpolation': `const o = { create_api_key: \`${PROSE_API} \${"${SEC}"}\` };\n`,
    'InvalidProviderToken template literal static interpolation': `const o = { InvalidProviderToken: \`${PROSE_TOK} \${"${REAL_TAG}"}\` };\n`,
    'apiKey template literal dynamic + inline secret': `const apiKey = \`hello \${userName} ${REAL_LONG}\`;\n`,
    'apiKey template literal dynamic + static secret interp': `const apiKey = \`hello \${userName} \${"${REAL_TAG}"}\`;\n`,
    'create_api_key template literal with nested ternary secret': `const o = { create_api_key: \`${PROSE_API} \${cond ? "ok" : "${SEC}"}\` };\n`,
    'multi-line template literal with secret after prose': `const o = {\n  create_api_key: \`${PROSE_API}\n  ${REAL_LONG}\`,\n};\n`,
    'vendor-prefixed split next to dynamic interpolation': `const x = \`hello \${userName} ${SK_PREFIX}\${"${SK_TAIL}"}\`;\n`,
  }, true);
  runCases('QUIET', {
    'non-credential clean template literal': 'const msg = `hello ${userName}`;\n',
    'apiKey clean dynamic template literal': 'const apiKey = `hello ${userName}`;\n',
    'token Bearer dynamic template literal': 'const token = `Bearer ${accessToken}`;\n',
    'apiKey prefix dynamic template literal': 'const apiKey = `api_key_${userId}`;\n',
    'create_api_key pure UI copy template literal': `const o = { create_api_key: \`${PROSE_API}\` };\n`,
    'InvalidProviderToken dynamic message template literal': 'const o = { InvalidProviderToken: `the provider token ${name} is expired, please sign in again` };\n',
    'create_api_key template literal nested pure copy ternary': 'const o = { create_api_key: `create an API key ${cond ? "enter your key" : "create an API key"}` };\n',
  }, false);
});

describe('GT-F.275 / KI 213 — Shape 4: both arms of a ternary', () => {
  runCases('FIRES', {
    'apiKey cond ? prose : SECRET (arm 2)': `const apiKey = cond ? "${PROSE_API}" : "${REAL_TAG}";\n`,
    'apiKey cond ? SECRET : prose (arm 1)': `const apiKey = cond ? "${REAL_TAG}" : "${PROSE_API}";\n`,
    'create_api_key cond ? prose : SECRET (arm 2)': `const o = { create_api_key: cond ? "${PROSE_API}" : "${SEC}" };\n`,
    'create_api_key cond ? SECRET : prose (arm 1)': `const o = { create_api_key: cond ? "${SEC}" : "${PROSE_API}" };\n`,
    'InvalidProviderToken cond ? prose : SECRET (arm 2)': `const o = { InvalidProviderToken: cond ? "${PROSE_TOK}" : "${SEC}" };\n`,
    'InvalidProviderToken cond ? SECRET : prose (arm 1)': `const o = { InvalidProviderToken: cond ? "${SEC}" : "${PROSE_TOK}" };\n`,
    'password cond ? changeme : SECRET (arm 2)': `const password = cond ? "changeme" : "${SEC}";\n`,
    'password cond ? SECRET : changeme (arm 1)': `const password = cond ? "${SEC}" : "changeme";\n`,
    'vendor key in ternary arm 2': `const apiKey = cond ? "${PROSE_API}" : "${SK_FULL}";\n`,
    'vendor key in ternary arm 1': `const apiKey = cond ? "${SK_FULL}" : "${PROSE_API}";\n`,
    'multi-line ternary secret in arm 2': `const o = {\n  create_api_key: cond\n    ? "${PROSE_API}"\n    : "${SEC}",\n};\n`,
    'nested ternary secret in third arm': `const o = { create_api_key: a ? "${PROSE_API}" : b ? "enter your key" : "${SEC}" };\n`,
    'API_KEY_COPY map ternary with secret arm': `const API_KEY_COPY = { apiKey: cond ? "enter your key" : "${SEC}" };\n`,
    'errors.password ternary with secret arm': `errors.password = cond ? "Password is required." : "${SEC}";\n`,
    'Python ternary arm 2': [`create_api_key = "${PROSE_API}" if cond else "${SEC}"\n`, 'app/a.py'],
    'Python ternary arm 1': [`create_api_key = "${SEC}" if cond else "${PROSE_API}"\n`, 'app/a.py'],
  }, true);
  runCases('QUIET', {
    'non-credential label ternary': 'const label = cond ? "enter your key" : "create an API key";\n',
    'create_api_key both arms pure UI copy': 'const o = { create_api_key: cond ? "enter your key" : "create an API key" };\n',
    'API_KEY_COPY inline both arms pure UI copy': 'const API_KEY_COPY = { apiKey: cond ? "enter your key" : "create an API key" };\n',
    'API_KEY_COPY multi-line both arms pure UI copy': 'const API_KEY_COPY = {\n  apiKey: cond\n    ? "enter your key"\n    : "create an API key",\n};\n',
    'InvalidProviderToken both arms pure message': `const o = { InvalidProviderToken: cond ? "${PROSE_TOK}" : "the provider token you supplied is not valid." };\n`,
    'apiKey ternary of env reads': 'const apiKey = cond ? process.env.PROD_KEY : process.env.DEV_KEY;\n',
    'password ternary of placeholders': 'const password = cond ? "changeme" : "your-password-here";\n',
    'errors.password both arms validation messages': 'errors.password = cond ? "Password is required." : "Password is invalid.";\n',
    'self-referential in-operator ternary': 'const jwtSecret = "jwtSecret" in options ? options.jwtSecret : undefined;\n',
  }, false);
});

describe('GT-F.275 / KI 213 — Reconstructed liveCredential standing (control pairs)', () => {
  for (const [label, src, file, expectFound, expectLive] of [
    ['LIVE: Python array-joined live vendor key sets liveCredential: true', `api_key = "".join(["${SK_PREFIX}", "${SK_TAIL}"])\n`, 'app/a.py', true, true],
    ['LIVE: Python array-joined prose + live vendor key sets liveCredential: true', `api_key = "".join(["${PROSE_API} ", "${SK_PREFIX}", "${SK_TAIL}"])\n`, 'app/a.py', true, true],
    ['LIVE: JS/TS AST-reconstructed live vendor key preserves liveCredential: true', `const apiKey = ["${SK_PREFIX}", "${SK_TAIL}"].join("");\n`, 'src/a.ts', true, true],
    ['NON-LIVE CONTROL: Python array-joined synthetic repeated vendor key stays liveCredential false', `api_key = "".join(["${SK_PREFIX}", "${'A'.repeat(24)}"])\n`, 'app/a.py', null, false],
    ['NON-LIVE CONTROL: Python array-joined placeholder stays quiet and liveCredential false', 'api_key = "".join(["change", "me", "_in_prod"])\n', 'app/a.py', false, false],
    ['NON-LIVE CONTROL: Python array-joined prose UI copy stays quiet and liveCredential false', 'create_api_key = " ".join(["create", "an", "API", "key"])\n', 'app/a.py', false, false],
    ['NON-LIVE CONTROL: Python array-joined non-vendor secret stays liveCredential false', `api_key = "".join(["${PROSE_API}", "${SEC}"])\n`, 'app/a.py', true, false],
  ]) {
    it(label, async () => {
      const check = await scanCheck(src, file);
      if (expectFound === true) assert.ok(check, `expected finding: ${label}`);
      else if (expectFound === false) assert.equal(check, null);
      assert.equal(Boolean(check && check.liveCredential), expectLive);
    });
  }
});

describe('GT-F.275 / KI 213 — Redaction sentinels stay quiet while real secrets fire (control pairs)', () => {
  runCases('QUIET', {
    'ternary [REDACTED] sentinel (wp-connector-client shape)': 'const summary = { apiToken: rawToken ? "[REDACTED]" : null };\n',
    'ternary bare REDACTED sentinel': 'const summary = { apiToken: rawToken ? "REDACTED" : null };\n',
    'ternary <redacted> sentinel': 'const summary = { apiToken: rawToken ? "<redacted>" : null };\n',
    'ternary [MASKED] sentinel': 'const summary = { apiToken: rawToken ? "[MASKED]" : null };\n',
    'ternary asterisk mask sentinel': 'const summary = { apiToken: rawToken ? "********" : null };\n',
    'array-join [REDACTED] sentinel': 'const summary = { apiToken: ["[RED", "ACTED]"].join("") };\n',
    'concat [REDACTED] sentinel': 'const summary = { apiToken: ("[RED") + "ACTED]" };\n',
    'unparenthesised concat [REDACTED] sentinel (TS)': 'const summary = { apiToken: "[RED" + "ACTED]" };\n',
    'unparenthesised concat [REDACTED] sentinel (Python)': ['api_token = "[RED" + "ACTED]"\n', 'app/a.py'],
    'Python array-join [REDACTED] sentinel (with ])': ['api_token = "".join(["[RED", "ACTED]"])\n', 'app/a.py'],
    'template [REDACTED] sentinel': 'const summary = { apiToken: `[REDACTED]` };\n',
    'ternary wrapping object with [REDACTED]': 'const summary = rawToken ? { apiToken: "[REDACTED]" } : null;\n',
    'assertion call wrapping object with [REDACTED]': 'expect(sanitize({ apiToken: "[REDACTED]" })).toEqual(out);\n',
    'TS type-asserted [REDACTED] as string': 'const apiToken = "[REDACTED]" as string;\n',
    'Python standalone [REDACTED] followed by call': ['api_token = "[REDACTED]"\nprint(api_token)\n', 'app/a.py'],
    'no-semi JS [REDACTED] followed by call': ['const apiToken = "[REDACTED]"\nconsole.log(apiToken)\n', 'src/a.js'],
    'JSX prop label followed by another prop': ['export const C = () => <Input token="set-password" disabled />;\n', 'src/a.tsx'],
    'Python ternary [REDACTED] if raw_token else None': ['api_token = "[REDACTED]" if raw_token else None\n', 'app/a.py'],
    'Python ternary [REDACTED] if raw_token else empty string': ['api_token = "[REDACTED]" if raw_token else ""\n', 'app/a.py'],
    'Python ternary [REDACTED] if raw_token else [REDACTED]': ['api_token = "[REDACTED]" if raw_token else "[REDACTED]"\n', 'app/a.py'],
    'Python array-join [REDACTED] if cond else None': ['api_token = "".join(["[RED", "ACTED]"]) if cond else None\n', 'app/a.py'],
  }, false);
  for (const [label, src] of Object.entries({
    'ternary real vendor secret with null alternate still fires as liveCredential': `const cfg = { apiToken: useProd ? "${SK_FULL}" : null };\n`,
    '[REDACTED] in arm 1 does not shield real secret in arm 2': `const cfg = { apiToken: rawToken ? "[REDACTED]" : "${SK_FULL}" };\n`,
  })) {
    it(`FIRES (positive control): ${label}`, async () => {
      const check = await scanCheck(src, 'src/a.ts');
      assert.ok(check);
      assert.equal(check.liveCredential, true);
    });
  }
  runCases('FIRES (positive control)', {
    'ternary real non-vendor secret with null alternate still fires': `const cfg = { apiToken: useProd ? "${SEC}" : null };\n`,
    '[REDACTED] in arm 1 does not shield non-vendor secret in arm 2': `const cfg = { apiToken: rawToken ? "[REDACTED]" : "${SEC}" };\n`,
    'unparenthesised "[REDACTED]" + real secret still fires in TS': `const cfg = { apiToken: "[REDACTED]" + "${SEC}" };\n`,
    'unparenthesised "[REDACTED]" + real secret still fires in Python': [`api_token = "[REDACTED]" + "${SEC}"\n`, 'app/a.py'],
    'real secret prefixed with [REDACTED] still fires': `const cfg = { apiToken: rawToken ? "[REDACTED]${SEC}" : null };\n`,
    'array-join combining [REDACTED] with real secret still fires': `const cfg = { apiToken: ["[REDACTED]", "${SEC}"].join("") };\n`,
    'Python array-join combining [REDACTED] (containing ]) with real secret still fires': [`api_token = "".join(["[REDACTED]", "${SEC}"])\n`, 'app/a.py'],
    'Python array-join [REDACTED] + real secret still fires': [`api_token = "".join(["[RED", "ACTED]"]) + "${SEC}"\n`, 'app/a.py'],
    'Python array-join [REDACTED] if cond else real secret still fires': [`api_token = "".join(["[RED", "ACTED]"]) if cond else "${SEC}"\n`, 'app/a.py'],
    'Python array-join UI copy + real secret still fires': [`create_api_key = " ".join(["create", "an", "API", "key"]) + "${SEC}"\n`, 'app/a.py'],
    'Python [REDACTED] if raw_token else real secret still fires': [`api_token = "[REDACTED]" if raw_token else "${SEC}"\n`, 'app/a.py'],
    'TS [REDACTED].concat(secret) still fires': `const cfg = { apiToken: "[REDACTED]".concat("${SEC}") };\n`,
    'Python adjacent literal [REDACTED] + real secret still fires': [`api_token = "[REDACTED]" "${SEC}"\n`, 'app/a.py'],
  }, true);
});

describe('GT-F.275 / KI 213 — TypeScript compiler AST path (tsToEstree)', () => {
  it('handles comma BinaryExpression and multi-line TemplateElement loc in AST fixture', () => {
    const src = `const o = {\n  create_api_key: ("${PROSE_API}", "${REAL_TAG}"),\n  apiKey: \`${PROSE_API} \${a}\n  \${b} ${REAL_LONG}\`,\n};\n`;
    const at = (line, column) => ({ start: { line, column } });
    const te = (raw, line, col, tail = false) => ({ type: 'TemplateElement', loc: at(line, col), value: { raw, cooked: raw }, tail });
    const ast = { type: 'Program', loc: at(1, 0), body: [{ type: 'VariableDeclaration', declarations: [{
      type: 'VariableDeclarator', id: { type: 'Identifier', name: 'o', loc: at(1, 6), start: 6, end: 7 },
      init: { type: 'ObjectExpression', properties: [
        { type: 'Property', loc: at(2, 2), key: { type: 'Identifier', name: 'create_api_key', loc: at(2, 2), start: 14, end: 28 },
          value: { type: 'BinaryExpression', operator: ',', loc: at(2, 31), left: { type: 'Literal', value: PROSE_API, loc: at(2, 31) }, right: { type: 'Literal', value: REAL_TAG, loc: at(2, 52) } } },
        { type: 'Property', loc: at(3, 2), key: { type: 'Identifier', name: 'apiKey', loc: at(3, 2), start: 70, end: 76 },
          value: { type: 'TemplateLiteral', loc: at(3, 10), quasis: [te(`${PROSE_API} `, 3, 10), te('\n  ', 3, 32), te(` ${REAL_LONG}`, 4, 6, true)],
            expressions: [{ type: 'Identifier', name: 'a', loc: at(3, 30) }, { type: 'Identifier', name: 'b', loc: at(4, 4) }] } },
      ] },
    }] }] };
    const cands = findIdentifierShapeCandidates('src/a.ts', src, { parseIndex: { parse: () => ({ ok: true, dialect: 'estree', ast }) } });
    assert.ok(cands.some((c) => c.value === REAL_TAG && c.line === 2));
    assert.ok(cands.some((c) => c.value === REAL_LONG && c.line === 4));
  });

  const ts = loadTypeScript();
  describe('with installed TypeScript compiler', { skip: !ts && 'typescript not installed' }, () => {
    it('tsToEstree preserves NoSubstitutionTemplateLiteral, SequenceExpression, spans, and TemplateElement loc', () => {
      const code = `const a = \`hello\`;\nconst b = ("x", "y");\nconst c = \`p \${u}\n  \${v} tail\`;\n`;
      const sf = ts.createSourceFile('a.ts', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const [declA, declB, declC] = tsToEstree(sf, sf, ts).body.map((s) => s.declarations[0]);
      assert.equal(declA.init.type, 'TemplateLiteral'); assert.equal(declA.init.quasis[0].loc.start.line, 1);
      assert.equal(typeof declA.id.end, 'number'); assert.equal(typeof declA.id.loc.start.column, 'number');
      assert.equal(declB.init.type, 'SequenceExpression'); assert.equal(declB.init.expressions.length, 2);
      assert.equal(declC.init.type, 'TemplateLiteral'); assert.equal(declC.init.quasis[2].loc.start.line, 4);
    });
    runCases('TS-AST FIRES', {
      'Shape 2 (prose) + secret': `const o = { create_api_key: ("${PROSE_API}") + "${SEC}" };\n`,
      'Shape 2 (prose) + dynamic var (paren span detection)': `const o = { InvalidProviderToken: ("the provider token is too old") + secretVar };\n`,
      'Shape 2 comma sequence': `const o = { create_api_key: ("${PROSE_API}", "${REAL_TAG}") };\n`,
      'Shape 2 as const paren + secret': `const o = { create_api_key: ("${PROSE_API}" as const) + "${SEC}" };\n`,
      'Shape 3 NoSubstitutionTemplateLiteral multi-line': `const o = {\n  create_api_key: \`${PROSE_API}\n  ${REAL_LONG}\`,\n};\n`,
      'Shape 3 TemplateExpression multi-line': `const o = {\n  create_api_key: \`${PROSE_API} \${a}\n  \${b} ${REAL_LONG}\`,\n};\n`,
      'Shape 4 [REDACTED] arm 1 + non-vendor secret arm 2': `const cfg = { apiToken: rawToken ? "[REDACTED]" : "${SEC}" };\n`,
    }, true, { ts });
    runCases('TS-AST QUIET', {
      'Shape 2 standalone parenthesised UI copy': `const o = { create_api_key: ("${PROSE_API}") };\n`,
      'Shape 2 parenthesised TS union type annotation on plain copy': `const create_api_key: (string | null) = "${PROSE_API}";\n`,
      'Shape 3 pure UI copy NoSubstitutionTemplateLiteral': `const o = { create_api_key: \`${PROSE_API}\` };\n`,
      'Shape 4 inline API_KEY_COPY ternary (loc.start.column preserved)': 'const API_KEY_COPY = { apiKey: cond ? "enter your key" : "create an API key" };\n',
    }, false, { ts });
  });
});
