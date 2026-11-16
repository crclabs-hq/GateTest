'use strict';
// RULES-SECURITY item 5: the .gitignore advisory parses lines, it does not
// substring-match them.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecurityModule = require('../src/modules/security');
const SecretsModule = require('../src/modules/secrets');
const { gitignoreCovers } = require('../src/core/gitignore-covers');

function advisories(gitignore) {
  const root = makeTempDir('gt-gitignore-');
  try {
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.gitignore'), gitignore);
    fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
    fs.writeFileSync(path.join(root, 'key.pem'), 'x\n');
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), '\n');
    const sec = [];
    new SecurityModule()._checkGitignore(root, { addCheck(n, p, m) { sec.push({ n, p, ...m }); } });
    const sct = [];
    new SecretsModule()._checkGitignore(root, { addCheck(n, p, m) { sct.push({ n, p, ...m }); } });
    return {
      security: sec.filter((c) => !c.p).map((c) => c.n),
      secrets: sct.filter((c) => !c.p).map((c) => c.n),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('gitignoreCovers parses gitignore lines', () => {
  it('RED-BEFORE shapes: negation, .envrc, .environment, a comment do not cover .env', () => {
    for (const text of ['!.env.example\n', '.envrc\n', '.environment\n', '# .env\n', '.env.local\n']) {
      assert.strictEqual(gitignoreCovers(text, '.env'), false, text);
    }
  });
  it('CONTROLS: real coverage', () => {
    for (const text of ['.env\n', '.env*\n', '*.env\n', '**/.env\n', '.env\n!.env.example\n', 'x\r\n.env\r\n']) {
      assert.strictEqual(gitignoreCovers(text, '.env'), true, text);
    }
    assert.strictEqual(gitignoreCovers('node_modules/\n', 'node_modules', true), true);
    assert.strictEqual(gitignoreCovers('*.pem\n', 'key.pem'), true);
  });
  it('a later negation un-ignores; a dir-only pattern does not ignore a file', () => {
    assert.strictEqual(gitignoreCovers('.env\n!.env\n', '.env'), false);
    assert.strictEqual(gitignoreCovers('.env/\n', '.env', false), false);
  });
});

describe('the gitignore advisories use it', () => {
  it('RED-BEFORE: a .gitignore that only mentions .env in other shapes still advises', () => {
    const r = advisories('node_modules/\n*.pem\n*.key\n!.env.example\n# .env\n.envrc\n');
    assert.ok(r.security.includes('security:gitignore:.env'), JSON.stringify(r));
    assert.ok(r.secrets.some((n) => /gitignore/.test(n)), JSON.stringify(r));
  });
  it('CONTROL: a .gitignore that really ignores all three is quiet', () => {
    const r = advisories('node_modules/\n.env\n*.pem\n*.key\n');
    assert.deepStrictEqual(r, { security: [], secrets: [] });
  });
});
