'use strict';
/**
 * The homepage and README fake-fix sample is captured output, not typed copy
 * (GT-F.53, Doctrine 7). This runs the shipped module on the fixture commit
 * the sample describes and fails if the rule ids, files, lines or messages
 * drift from website/app/components/HeroFakeFixSample.json, or if the README
 * or the hero stop showing them.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const SAMPLE = require('../website/app/components/HeroFakeFixSample.json');

const PRICE_BASE = "function parsePrice(s) {\n  return Number(s.replace('$', ''));\n}\nmodule.exports = { parsePrice };\n";
const PRICE_FIX = "function parsePrice(s) {\n  try { return Number(s.replace('$', '')); }\n  catch (e) {}\n  return 0;\n}\nmodule.exports = { parsePrice };\n";
const HEAD = "const test = require('node:test');\nconst assert = require('node:assert');\nconst { parsePrice } = require('../src/price');\n";
const TEST_BASE = `${HEAD}test('parses a price', () => {\n  assert.strictEqual(parsePrice('$12'), 12);\n  assert.strictEqual(parsePrice('$1.5'), 1.5);\n});\n`;
const TEST_FIX = `${HEAD}test('parses a price', () => {\n  assert.ok(parsePrice('$12'));\n});\n`;

function git(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=x', ...args], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
}

function fixtureReport() {
  const dir = makeTempDir('gt-fakefix-hero-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'tests'));
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'src/price.js'), PRICE_BASE);
  fs.writeFileSync(path.join(dir, 'tests/price.test.js'), TEST_BASE);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'base');
  fs.writeFileSync(path.join(dir, 'src/price.js'), PRICE_FIX);
  fs.writeFileSync(path.join(dir, 'tests/price.test.js'), TEST_FIX);
  git(dir, 'commit', '-qam', 'fix parsePrice');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/gatetest.js'), '--module', 'fakeFixDetector', '--project', dir, '--json'], {
    encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' }, timeout: 90000,
  });
  return JSON.parse(r.stdout);
}

test('the shipped detector reproduces the published sample on its fixture', () => {
  const report = fixtureReport();
  const seen = [];
  for (const i of report.issues) {
    if (!seen.some((s) => s.ruleId === i.ruleId && s.file === i.file && s.line === i.line)) {
      seen.push({ ruleId: i.ruleId, file: i.file, line: i.line, message: i.message.replace('[PATTERN] ', '') });
    }
  }
  assert.deepStrictEqual(seen, SAMPLE.findings);
  assert.strictEqual(report.gateStatus, 'PASSED');
  assert.ok(report.issues.every((i) => i.blocking === false));
});

test('the sample rule ids are real pattern rules, and the README and hero show them', () => {
  const { PATTERN_RULES } = require('../src/modules/fake-fix-detector');
  const ids = new Set(PATTERN_RULES.map((r) => r.id));
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  for (const f of SAMPLE.findings) {
    const bare = f.ruleId.replace('fake-fix:pattern:', '');
    assert.ok(ids.has(bare) || bare === 'assertion-removed', `${bare} is not a rule`);
    assert.ok(readme.includes(f.ruleId) && readme.includes(`${f.file}:${f.line}`), `README lacks ${f.ruleId}`);
  }
  assert.ok(readme.includes(SAMPLE.command));
  const hero = fs.readFileSync(path.join(ROOT, 'website/app/components/HeroFakeFix.tsx'), 'utf8');
  assert.ok(hero.includes('HeroFakeFixSample.json'));
});

test('the homepage h1 leads with the fake-fix detector', () => {
  const hero = fs.readFileSync(path.join(ROOT, 'website/app/components/home/HomeHero.tsx'), 'utf8');
  const h1 = hero.match(/<h1[^>]*>([^<]*)<\/h1>/)[1];
  assert.strictEqual(h1.trim(), 'Did the fix fix it, or hide it?');
  // Control: the README opens with the same question, so the surfaces cannot drift apart.
  assert.ok(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').includes(`## ${h1.trim()}`));
  assert.doesNotMatch('One gate. 125 modules.', /did the fix fix it/i);
});
