'use strict';
// Control pair (sazvy install-spam.sh:173): a connection string whose
// "password" is regex syntax (class, group, backref) is inert; a real
// password that merely contains brackets or parens is not.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { connectionStringIsInert } = require('../src/core/secret-value-shape');
const SecretsModule = require('../src/modules/secrets');

const mod = new SecretsModule();
const URL_RE = /(?:mongodb|postgres(?:ql)?|mysql|redis):\/\/[^'"`\s]{6,}/i;
const urlIn = (line) => URL_RE.exec(line)[0];

const quiet = [
  String.raw`REDIS_PASS="$(printf '%s' "$REDIS_URL_VALUE" | sed -nE 's#^redis://[^:]*:([^@]+)@.*#\1#p')"`,
  String.raw`const re = /^postgres:\/\/[^:]+:([^@]+)@/;`,
  String.raw`re.compile(r"mysql://(\w+):([^@]+)@")`,
];

describe('secrets: regex password slots are inert', () => {
  for (const line of quiet) {
    it(`quiet: ${line}`, () => {
      const m = URL_RE.exec(line);
      if (m) assert.strictEqual(connectionStringIsInert(m[0], line), true);
    });
  }
  const regexLine = (u) => `sed -nE 's#^${u}#x#p'`;
  for (const url of ['redis://[^:]*:([^@]+)@host', 'postgres://u:[^@]+@h/db', 'mysql://(\\w+):([^@]+)@h/db']) {
    it(`inert on a regex line: ${url}`, () => {
      assert.strictEqual(connectionStringIsInert(url, regexLine(url)), true);
      assert.strictEqual(mod._databaseUrlIsPlaceholder(url, false, regexLine(url)), true);
    });
    it(`not inert without regex context: ${url}`, () => {
      assert.strictEqual(connectionStringIsInert(url, 'const u = "' + url + '";'), false);
      assert.strictEqual(connectionStringIsInert(url), false);
    });
  }
  const probes = ['[abc]', '[abcdef]', '[Ss3cr3t]', '[a-z]{8}', '(secret.pw)', '(p4ss|w0rd)', 'p@ss[1]x', '(hunter2)', '[abc]x',
    '[abc][def]', '(a1b2c3)', 'hunter2[a]', '[a]+hunter2', '(x)(y)', '\\1', '\\w+x', '[^@]+x1', '(hunter2)+', '\\1\\2', 'pa[ss]', '[a]b', '^secret+'];
  for (const pw of probes) {
    it(`fires even on a regex line: ${pw}`, () => {
      const url = 'postgres://app:' + pw + '@db:5432/x';
      assert.strictEqual(connectionStringIsInert(url, regexLine(url)), false);
      assert.strictEqual(mod._databaseUrlIsPlaceholder(url, false, regexLine(url)), false);
    });
  }
  for (const url of [
    'redis://:hunter2longpw@10.0.0.1:6379',
    'postgres://app:S3cr3t[x]pw@db:5432/app',
    'mongodb://u:p4ss(word)99@h/db',
  ]) {
    it(`fires: ${url}`, () => {
      assert.strictEqual(connectionStringIsInert(url, regexLine(url)), false);
      assert.strictEqual(mod._databaseUrlIsPlaceholder(url), false);
    });
  }
});

// End to end through the module: the real line, in a file, decides.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function fires(file, source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-regex-slot-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', file), source);
    const checks = [];
    await new SecretsModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.some((c) => !c.passed && c.name === `secrets:src/${file}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('secrets: regex password slots, end to end', () => {
  it('quiet: the sazvy sed line', async () => {
    assert.equal(await fires('a.sh', quiet[0] + '\n'), false);
  });
  it('quiet: JS regex literal', async () => {
    assert.equal(await fires('a.js', quiet[1] + '\n'), false);
  });
  it('quiet: python re.compile', async () => {
    assert.equal(await fires('a.py', quiet[2] + '\n'), false);
  });
  it('fires (positive control): real password', async () => {
    assert.equal(await fires('a.js', 'const u = "redis://:hunter2longpw@10.0.0.1:6379";\n'), true);
  });
  it('fires: real password with brackets', async () => {
    assert.equal(await fires('a.js', 'const u = "postgres://app:S3cr3t[x]pw@db:5432/app";\n'), true);
  });
  it('fires: probe [abc] in a plain string', async () => {
    assert.equal(await fires('a.js', 'const u = "postgres://app:[abc]@db:5432/x";\n'), true);
  });
  it('fires: probe (p4ss|w0rd) on a sed line', async () => {
    assert.equal(await fires('a.sh', "sed -n 's#postgres://app:(p4ss|w0rd)@db:5432/x#y#p'\n"), true);
  });
  it('fires: real password with parens', async () => {
    assert.equal(await fires('a.js', 'const u = "mongodb://u:p4ss(word)99@h/db";\n'), true);
  });
});
