/**
 * dependencyPolicy (#17804): Playwright rode into Tallrig as a dev dependency and, one level down,
 * as playwright-core in the lockfile, and nothing flagged either. Control pair: the denied name
 * fires in the manifest AND the lockfile; an exempt, owned, unexpired entry and a lookalike name
 * stay quiet; an expired exemption fires.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DependenciesModule = require('../src/modules/dependencies');
const { parsePolicy, judge, lockfilePackages, manifestPackages } = require('../src/core/supply-chain/policy');
const { DEFAULT_CONFIG, KNOWN_ROOT_KEYS } = require('../src/core/config');
const { findUnknownKeys } = require('../src/core/config-keys');

const DENY = [{ name: '@playwright/*', reason: 'no browser-driver in the box image' }, { name: 'playwright*', reason: 'no browser-driver in the box image' }];

function result() {
  return { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
}
async function run(root, policy) {
  const r = result();
  await new DependenciesModule().run(r, { projectRoot: root, get: (k) => (k === 'dependencyPolicy' ? policy : undefined) });
  return r;
}
const denied = (r) => r.checks.filter((c) => c.name.startsWith('dependencies:policy-denied:'));

const PKG = {
  name: 'tallrig-web',
  version: '1.0.0',
  devDependencies: { '@playwright/test': '^1.48.0', vitest: '^2.0.0' },
  dependencies: { express: '^4.19.0' },
};
const LOCK = {
  name: 'tallrig-web',
  lockfileVersion: 3,
  packages: {
    '': { name: 'tallrig-web', version: '1.0.0', devDependencies: { '@playwright/test': '^1.48.0', vitest: '^2.0.0' }, dependencies: { express: '^4.19.0' } },
    'node_modules/@playwright/test': { version: '1.48.2' },
    'node_modules/playwright-core': { version: '1.48.2' },
    'node_modules/vitest': { version: '2.1.4' },
    'node_modules/express': { version: '4.19.2' },
    'node_modules/some-pkg/node_modules/playwright': { version: '1.40.0' },
  },
};

describe('dependencyPolicy — manifests and lockfiles', () => {
  let tmp;
  const write = (name, body) => fs.writeFileSync(path.join(tmp, name), typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dp-')); write('package.json', PKG); write('package-lock.json', LOCK); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('flags the direct dependency in package.json and the transitive ones in the lockfile', async () => {
    const r = await run(tmp, { deny: DENY });
    const hits = denied(r).map((c) => `${c.name.split(':').slice(2).join(':')}`).sort();
    assert.deepStrictEqual(hits, [
      'npm:@playwright/test:package-lock.json',
      'npm:@playwright/test:package.json',
      'npm:playwright-core:package-lock.json',
      'npm:playwright:package-lock.json',
    ]);
    assert.ok(denied(r).every((c) => c.severity === 'error'));
    assert.match(denied(r).find((c) => c.file === 'package.json').message, /no browser-driver/);
    assert.match(denied(r).find((c) => /playwright-core/.test(c.name)).message, /possibly transitive/);
  });

  it('CONTROL: no policy, or a policy naming something absent, is silent', async () => {
    for (const policy of [undefined, {}, { deny: [] }, { deny: [{ name: 'left-pad', reason: 'x' }] }]) {
      assert.deepStrictEqual(denied(await run(tmp, policy)), []);
    }
  });

  it('CONTROL: lookalike names do not match an exact deny', async () => {
    assert.deepStrictEqual(denied(await run(tmp, { deny: [{ name: 'vitest-fake', reason: 'x' }, { name: 'expres', reason: 'x' }] })), []);
  });

  it('an owned, unexpired exemption silences exactly that name; the rest still fire', async () => {
    const policy = { deny: DENY, exempt: [{ name: 'playwright-core', owner: 'craig', expires: '2999-01-01', reason: 'e2e until GT-F.4' }] };
    const r = await run(tmp, policy);
    assert.ok(!denied(r).some((c) => /playwright-core/.test(c.name)));
    assert.ok(denied(r).some((c) => /@playwright\/test/.test(c.name)), 'a sibling under the same glob is NOT exempted');
    const ex = r.checks.find((c) => c.name.startsWith('dependencies:policy-exempt:'));
    assert.ok(ex && ex.passed);
    assert.match(ex.message, /exempt until 2999-01-01, owner craig/);
  });

  it('an EXPIRED exemption fires, and names its owner and date', async () => {
    const policy = { deny: DENY, exempt: [{ name: 'playwright-core', owner: 'craig', expires: '2000-01-01' }] };
    const hit = denied(await run(tmp, policy)).find((c) => /playwright-core/.test(c.name));
    assert.ok(hit);
    assert.match(hit.message, /EXPIRED on 2000-01-01/);
    assert.match(hit.message, /owner craig/);
  });

  it('an exemption without an owner or a valid expiry is invalid and exempts nothing', async () => {
    const policy = { deny: DENY, exempt: [{ name: 'playwright-core', expires: '2999-01-01' }, { name: 'playwright', owner: 'a', expires: 'someday' }] };
    const r = await run(tmp, policy);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('dependencies:policy-invalid:') && !c.passed).length, 2);
    assert.ok(denied(r).some((c) => /playwright-core/.test(c.name)));
  });

  it('yarn.lock and pnpm-lock.yaml transitive entries are read too', async () => {
    fs.rmSync(path.join(tmp, 'package-lock.json'));
    write('yarn.lock', '# yarn lockfile v1\n\n"@playwright/test@^1.48.0":\n  version "1.48.2"\n\nplaywright-core@1.48.2:\n  version "1.48.2"\n\nexpress@^4.19.0:\n  version "4.19.2"\n');
    const y = denied(await run(tmp, { deny: DENY })).filter((c) => c.file === 'yarn.lock').map((c) => c.name.split(':')[3]).sort();
    assert.deepStrictEqual(y, ['@playwright/test', 'playwright-core']);
    fs.rmSync(path.join(tmp, 'yarn.lock'));
    write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n\npackages:\n\n  '@playwright/test@1.48.2':\n    resolution: {}\n\n  playwright-core@1.48.2:\n    resolution: {}\n\n  express@4.19.2:\n    resolution: {}\n");
    const p = denied(await run(tmp, { deny: DENY })).filter((c) => c.file === 'pnpm-lock.yaml').map((c) => c.name.split(':')[3]).sort();
    assert.deepStrictEqual(p, ['@playwright/test', 'playwright-core']);
  });

  it('Tallrig shape: playwright-core in a WORKSPACE package.json and in bun.lock', async () => {
    fs.rmSync(path.join(tmp, 'package-lock.json'));
    fs.mkdirSync(path.join(tmp, 'apps', 'web-v3'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'apps', 'web-v3', 'package.json'), JSON.stringify({ name: 'web-v3', devDependencies: { 'playwright-core': '1.60.0' } }));
    write('bun.lock', '{\n  "lockfileVersion": 1,\n  "packages": {\n    "express": ["express@4.19.2", "", {}, "sha512-x"],\n    "playwright-core": ["playwright-core@1.60.0", "", { "bin": { "playwright-core": "cli.js" } }, "sha512-y"],\n    "web-v3/@playwright/test": ["@playwright/test@1.60.0", "", {}, "sha512-z"],\n  }\n}\n');
    const r = await run(tmp, { deny: DENY });
    const hits = denied(r).map((c) => `${c.name.split(':')[3]}@${c.file}`).sort();
    assert.ok(hits.includes('playwright-core@apps/web-v3/package.json'), hits.join());
    assert.ok(hits.includes('playwright-core@bun.lock'));
    assert.ok(hits.includes('@playwright/test@bun.lock'));
    assert.ok(!hits.some((h) => h.startsWith('express')));
  });

  it('says what it could not check (maven manifest)', async () => {
    write('pom.xml', '<project></project>');
    const r = await run(tmp, { deny: DENY });
    assert.match(r.checks.find((c) => c.name === 'dependencies:policy-checked').message, /NOT checked: pom\.xml \(maven\)/);
  });

  it('python and cargo: pip names normalise, Cargo.lock is read', async () => {
    write('requirements.txt', 'Flask_Cors==4.0.0\nrequests>=2\n');
    write('Cargo.lock', '[[package]]\nname = "openssl"\nversion = "0.10.0"\n');
    const r = await run(tmp, { deny: [{ name: 'flask-cors', reason: 'x' }, { name: 'openssl', reason: 'use rustls' }] });
    const names = denied(r).map((c) => c.name.split(':').slice(2, 4).join(':')).sort();
    assert.deepStrictEqual(names, ['cargo:openssl', 'pypi:Flask_Cors']);
  });
});

describe('dependencyPolicy — pure functions', () => {
  it('judge: denied / exempt / expired against an explicit clock', () => {
    const policy = parsePolicy({ deny: [{ name: 'playwright*' }], exempt: [{ name: 'playwright', owner: 'o', expires: '2026-11-30' }] });
    assert.strictEqual(judge(policy, 'npm', 'playwright', new Date('2026-11-30T23:00:00Z')).state, 'exempt');
    assert.strictEqual(judge(policy, 'npm', 'playwright', new Date('2026-12-01T00:00:01Z')).state, 'expired');
    assert.strictEqual(judge(policy, 'npm', 'playwright-core', new Date('2026-11-01T00:00:00Z')).state, 'denied');
    assert.strictEqual(judge(policy, 'npm', 'react', new Date()), null);
  });
  it('extractors report not-checked instead of throwing', () => {
    assert.ok(lockfilePackages('package-lock.json', '{not json').notChecked);
    assert.ok(manifestPackages('maven', '<x/>').notChecked);
    assert.ok(lockfilePackages('unknown.lock', '').notChecked);
  });
});

describe('dependencyPolicy — schema', () => {
  const schema = { rootKeys: KNOWN_ROOT_KEYS, defaults: DEFAULT_CONFIG, moduleNames: new Set() };
  it('dependencyPolicy.deny / exempt are known; a typo inside is reported', () => {
    assert.deepStrictEqual(findUnknownKeys({ dependencyPolicy: { deny: [], exempt: [] } }, schema), []);
    assert.deepStrictEqual(findUnknownKeys({ dependencyPolicy: { denny: [] } }, schema).map((e) => e.path), ['dependencyPolicy.denny']);
  });
});
