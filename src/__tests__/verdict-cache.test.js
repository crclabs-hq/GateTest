'use strict';

const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { hashTree, rulesetHash, buildKey, lookup, store } = require('../core/verdict-cache');

const ENGINE = '1.2.3';
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

let base;
let root;
let ledgerPath;

function write(rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function keyFor(overrides = {}) {
  return buildKey({
    projectRoot: root,
    engineVersion: ENGINE,
    suite: 'full',
    config: { strict: true },
    ledgerPath,
    ...overrides,
  });
}

function entryFile(key) {
  return path.join(root, '.gatetest', 'cache', 'verdicts', key.split('/').pop() + '.json');
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-cache-'));
  root = path.join(base, 'project');
  ledgerPath = path.join(base, 'ledger.json');
  fs.mkdirSync(root);
  write('src/index.js', 'module.exports = 1;');
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe('hashTree', () => {
  test('returns a stable sha256 hex digest for an unchanged tree', () => {
    const first = hashTree(root);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(hashTree(root)).toBe(first);
  });

  test('changes when file content changes', () => {
    const before = hashTree(root);
    write('src/index.js', 'module.exports = 2;');
    expect(hashTree(root)).not.toBe(before);
  });

  test('changes when a file is added or renamed', () => {
    const original = hashTree(root);
    write('src/other.js', '');
    const added = hashTree(root);
    expect(added).not.toBe(original);

    fs.renameSync(path.join(root, 'src/other.js'), path.join(root, 'src/renamed.js'));
    expect(hashTree(root)).not.toBe(added);
  });

  test('ignores .git and node_modules', () => {
    const before = hashTree(root);
    write('.git/HEAD', 'ref: refs/heads/main');
    write('node_modules/dep/index.js', 'x');
    write('src/node_modules/dep/index.js', 'y');
    expect(hashTree(root)).toBe(before);
  });

  test('ignores GateTest output under .gatetest', () => {
    const before = hashTree(root);
    write('.gatetest/reports/latest.json', '{}');
    write('.gatetest/cache/verdicts/abc.json', '{}');
    write('.gatetest/.eslintcache', '[]');
    expect(hashTree(root)).toBe(before);
  });

  test('includes custom modules under .gatetest/modules', () => {
    const before = hashTree(root);
    write('.gatetest/modules/custom.js', 'module.exports = 1;');
    const added = hashTree(root);
    expect(added).not.toBe(before);

    write('.gatetest/modules/custom.js', 'module.exports = 2;');
    expect(hashTree(root)).not.toBe(added);
  });

  test.skipIf(process.platform === 'win32')('hashes a symlink by its target string without following it', () => {
    const outside = path.join(base, 'outside.txt');
    const link = path.join(root, 'link');
    fs.writeFileSync(outside, 'one');
    fs.symlinkSync(outside, link);
    const before = hashTree(root);

    fs.writeFileSync(outside, 'two');
    expect(hashTree(root)).toBe(before);

    fs.unlinkSync(link);
    fs.symlinkSync(path.join(base, 'elsewhere.txt'), link);
    expect(hashTree(root)).not.toBe(before);
  });

  test('returns null when the root cannot be read', () => {
    expect(hashTree(path.join(base, 'missing'))).toBeNull();
  });
});

describe('rulesetHash', () => {
  test('hashes the ledger content', () => {
    fs.writeFileSync(ledgerPath, '{"rule":"active"}');
    expect(rulesetHash(ledgerPath)).toBe(sha('{"rule":"active"}'));
  });

  test('uses a fixed hash when there is no ledger', () => {
    expect(rulesetHash(ledgerPath)).toBe(sha('no-ledger'));
  });
});

describe('buildKey', () => {
  test('is deterministic for identical inputs', () => {
    const key = keyFor();
    expect(typeof key).toBe('string');
    expect(keyFor()).toBe(key);
  });

  test('changes when the engine version, suite or config changes', () => {
    const key = keyFor();
    for (const override of [{ engineVersion: '1.2.4' }, { suite: 'quick' }, { config: { strict: false } }]) {
      const changed = keyFor(override);
      expect(changed).not.toBeNull();
      expect(changed).not.toBe(key);
    }
  });

  test('changes when the tree changes', () => {
    const key = keyFor();
    write('src/index.js', 'module.exports = 2;');
    expect(keyFor()).not.toBe(key);
  });

  test('changes when the rule-standing ledger changes', () => {
    const key = keyFor();
    fs.writeFileSync(ledgerPath, '{"rule":"demoted"}');
    expect(keyFor()).not.toBe(key);
  });

  test('treats an undefined config as an empty object', () => {
    expect(keyFor({ config: undefined })).toBe(keyFor({ config: {} }));
  });

  test('accepts a precomputed tree hash', () => {
    expect(keyFor({ treeHash: hashTree(root) })).toBe(keyFor());
  });

  test('returns null when the tree cannot be hashed', () => {
    expect(keyFor({ projectRoot: path.join(base, 'missing') })).toBeNull();
  });
});

describe('store and lookup', () => {
  const NOW = Date.now();

  for (const gateStatus of ['PASSED', 'BLOCKED']) {
    test('round-trips a ' + gateStatus + ' verdict labelled as cached', () => {
      const key = keyFor();
      const summary = { gateStatus, checks: { total: 3 } };

      expect(store(root, key, ENGINE, summary, NOW)).toBe(true);
      expect(lookup(root, key, ENGINE, NOW)).toEqual({
        ...summary,
        cached: { cached: true, originalScanAt: new Date(NOW).toISOString(), key },
      });
    });
  }

  test('writing the cache does not change the key', () => {
    const key = keyFor();
    expect(store(root, key, ENGINE, { gateStatus: 'PASSED' }, NOW)).toBe(true);
    expect(keyFor()).toBe(key);
  });

  test('does not persist an incoming cached label', () => {
    const key = keyFor();
    const summary = { gateStatus: 'PASSED', cached: { cached: true, originalScanAt: 'old' } };

    expect(store(root, key, ENGINE, summary, NOW)).toBe(true);
    const entry = JSON.parse(fs.readFileSync(entryFile(key), 'utf8'));
    expect(entry.payload).toEqual({ gateStatus: 'PASSED' });
    expect(summary.cached.originalScanAt).toBe('old');
  });

  test('refuses NOT CHECKED and partial runs', () => {
    const key = keyFor();
    expect(store(root, key, ENGINE, { gateStatus: 'NOT CHECKED' }, NOW)).toBe(false);
    expect(store(root, key, ENGINE, { gateStatus: 'PASSED', partial: true }, NOW)).toBe(false);
    expect(fs.existsSync(entryFile(key))).toBe(false);
    expect(lookup(root, key, ENGINE, NOW)).toBeNull();
  });

  test('returns false without a key or summary', () => {
    expect(store(root, null, ENGINE, { gateStatus: 'PASSED' }, NOW)).toBe(false);
    expect(store(root, keyFor(), ENGINE, null, NOW)).toBe(false);
  });

  test('returns false instead of throwing for an unserialisable summary', () => {
    const summary = { gateStatus: 'PASSED' };
    summary.self = summary;
    expect(store(root, keyFor(), ENGINE, summary, NOW)).toBe(false);
  });

  test('returns false instead of throwing when the cache cannot be written', () => {
    const key = keyFor();
    write('.gatetest', 'a file where the directory should be');
    expect(store(root, key, ENGINE, { gateStatus: 'PASSED' }, NOW)).toBe(false);
  });

  test('misses when there is no key or no entry', () => {
    expect(lookup(root, null, ENGINE, NOW)).toBeNull();
    expect(lookup(root, keyFor(), ENGINE, NOW)).toBeNull();
  });

  test('misses when the engine version differs', () => {
    const key = keyFor();
    expect(store(root, key, ENGINE, { gateStatus: 'PASSED' }, NOW)).toBe(true);
    expect(lookup(root, key, '9.9.9', NOW)).toBeNull();
  });

  test('misses on a corrupt entry', () => {
    const key = keyFor();
    expect(store(root, key, ENGINE, { gateStatus: 'PASSED' }, NOW)).toBe(true);
    fs.writeFileSync(entryFile(key), '{not json');
    expect(lookup(root, key, ENGINE, NOW)).toBeNull();
  });

  test('misses when the stored payload has been tampered with', () => {
    const key = keyFor();
    expect(store(root, key, ENGINE, { gateStatus: 'BLOCKED' }, NOW)).toBe(true);
    const entry = JSON.parse(fs.readFileSync(entryFile(key), 'utf8'));
    entry.payload.gateStatus = 'PASSED';
    fs.writeFileSync(entryFile(key), JSON.stringify(entry));
    expect(lookup(root, key, ENGINE, NOW)).toBeNull();
  });
});
