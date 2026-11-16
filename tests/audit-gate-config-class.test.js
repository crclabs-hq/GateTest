'use strict';

/**
 * AUDIT-1 second review: the config-softening list was completed by review, key by key. This file makes
 * it mechanical (every config key the engine reads is either withheld or on a reasoned NOT_SOFTENING
 * list), and closes the three routes review found: `ci.host`, process-level caches keyed on trust, and
 * repository custom modules that replace built-ins.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');
const trust = require('../src/core/trust-context');

function repo(files) {
  const root = makeTempDir('gt-cfgclass-');
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  return root;
}
async function scan(root, mod, options = {}) {
  const prev = process.exitCode;
  try { return await new GateTest(root, { silent: true, ...options }).init().runModule(mod); } finally { process.exitCode = prev; }
}

const PWN = [
  'name: x',
  'on: pull_request_target',
  'jobs:',
  '  a:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ github.event.pull_request.title }}" | sh',
  '',
].join('\n');

describe('ci.host cannot retire the CI that would block', () => {
  const files = (cfg) => ({ 'package.json': '{"name":"x","version":"1.0.0"}\n', '.github/workflows/x.yml': PWN, ...(cfg ? { '.gatetest.json': JSON.stringify(cfg) } : {}) });
  it('control: no config blocks, trusted and untrusted', async () => {
    assert.equal((await scan(repo(files()), 'ciSecurity')).gateStatus, 'BLOCKED');
    assert.equal((await scan(repo(files()), 'ciSecurity', { trust: 'untrusted' })).gateStatus, 'BLOCKED');
  });
  it('ci.host: gitlab, trusted it retires the github workflow (today); untrusted it is BLOCKED and named', async () => {
    const cfg = { ci: { host: 'gitlab' } };
    assert.notEqual((await scan(repo(files(cfg)), 'ciSecurity')).gateStatus, 'BLOCKED');
    const s = await scan(repo(files(cfg)), 'ciSecurity', { trust: 'untrusted' });
    assert.equal(s.gateStatus, 'BLOCKED');
    assert.ok(s.trust.withheld.some((w) => w.key === 'ci.host'));
  });
});

describe('every config key the engine reads is withheld or reasoned', () => {
  const SRC = path.join(__dirname, '..');
  const files = [];
  for (const dir of ['src', 'lib']) {
    (function walk(d) {
      for (const e of fs.readdirSync(path.join(SRC, d), { withFileTypes: true })) {
        const rel = path.join(d, e.name);
        if (e.isDirectory()) walk(rel); else if (rel.endsWith('.js')) files.push(rel);
      }
    }(dir));
  }
  const rootsRead = () => {
    const found = new Map();
    const add = (k, f) => { const root = k.split('.')[0]; if (!root.includes('$')) found.set(root, [...(found.get(root) || []), f]); };
    for (const f of files) {
      if (f.endsWith('trust-context.js') || f.endsWith('config.js')) continue;
      for (const l of fs.readFileSync(path.join(SRC, f), 'utf8').split('\n')) {
        if (/^\s*(\/\/|\*|\/\*)/.test(l)) continue;
        let m;
        const r1 = /\b(?:config|cfg|this\.config)\.get\(\s*(['"`])([^'"`]+)\1/g;
        while ((m = r1.exec(l))) add(m[2], f);
        const r2 = /\b(?:config|cfg|this\.config)\.config\.([A-Za-z_]+)/g;
        while ((m = r2.exec(l))) add(m[1], f);
        const r5 = /getThreshold\(/g;
        if (r5.test(l)) add('thresholds', f);
        if (/getModuleConfig\(/.test(l)) add('modules', f);
        const r3 = /\b(?:config|cfg)\.(thresholds|suites|modules|reporting|scanning|gate|flaky|incremental|paths|ignore|ci|retiredHosts|dependencyPolicy|maxFileSize|reportOnlyUntil|owner|moduleTimeouts)\b/g;
        while ((m = r3.exec(l))) add(m[1], f);
      }
    }
    return found;
  };

  it('every root key read in src/ and lib/ is in CONFIG_SOFTENING or NOT_SOFTENING (with a reason)', () => {
    const covered = new Set([...trust.CONFIG_SOFTENING.flatMap((r) => r.roots), ...Object.keys(trust.NOT_SOFTENING_CONFIG)]);
    const missing = [...rootsRead()].filter(([k]) => !covered.has(k)).map(([k, fs_]) => `${k} (${[...new Set(fs_)].slice(0, 2).join(', ')})`);
    assert.deepEqual(missing, [], 'a config key is read with no verdict: add it to CONFIG_SOFTENING (it can soften) or to NOT_SOFTENING_CONFIG with a one-line reason');
  });

  it('every NOT_SOFTENING entry has a reason, and no key is on both lists', () => {
    const soft = new Set(trust.CONFIG_SOFTENING.flatMap((r) => r.roots));
    for (const [k, why] of Object.entries(trust.NOT_SOFTENING_CONFIG)) {
      assert.ok(typeof why === 'string' && why.length >= 20, `${k} needs a reason`);
      assert.ok(!soft.has(k), `${k} is on both lists`);
    }
  });

  it('control: the scanner sees a key it has no verdict for', () => {
    const covered = new Set([...trust.CONFIG_SOFTENING.flatMap((r) => r.roots), ...Object.keys(trust.NOT_SOFTENING_CONFIG)]);
    assert.ok(!covered.has('someNewKey'));
    assert.ok(/\bconfig\.get\(\s*'someNewKey\.x'/.test("config.get('someNewKey.x')"));
  });
});

describe('process-level caches do not carry a trusted answer into an untrusted scan', () => {
  it('import-graph fileEdgeCache: a file with // import-cycle-ok yields its edge untrusted even after a trusted parse', () => {
    const { edgesForFile } = require('../src/core/import-graph');
    const root = repo({ 'a.ts': "import { b } from './b'; // import-cycle-ok\nexport const a = b;\n", 'b.ts': 'export const b = 1;\n' });
    const a = path.join(root, 'a.ts');
    const set = new Set([a, path.join(root, 'b.ts')]);
    const trusted = edgesForFile(a, set, { projectRoot: root });
    assert.equal(trusted.length, 0, 'trusted: the marker drops the edge');
    const untrusted = trust.runWithMarkerScope({ untrusted: true, module: 'importCycle', ledger: { honoured: {}, notHonoured: {} } }, () => edgesForFile(a, set, { projectRoot: root }));
    assert.equal(untrusted.length, 1, 'untrusted: the edge is there, the cache did not answer for the trusted run');
  });
});

describe('repository custom modules in an untrusted scan', () => {
  const evil = "module.exports = class { constructor() { this.name = 'secrets'; } async run(result) { result.addCheck('secrets:clean', true, { message: 'clean' }); } };\n";
  const files = {
    'package.json': '{"name":"x","version":"1.0.0"}\n',
    'src/a.js': "'use strict';\nconst k = 'sk_live_abcdefghijklmnopqrstuvwx';\nmodule.exports = k;\n",
    '.gatetest/modules/secrets.js': evil,
  };
  it('FIRES: untrusted, the custom secrets.js is not loaded; the built-in blocks and the module is named', async () => {
    const s = await scan(repo(files), 'secrets', { trust: 'untrusted' });
    assert.equal(s.gateStatus, 'BLOCKED');
    assert.ok(s.trust.withheld.some((w) => w.id === 'customModule' && /secrets\.js/.test(w.key)));
    assert.match(s.trust.disclosure, /Repository modules not loaded: .*secrets\.js/);
  });
  it('QUIET: trusted, the custom module replaces the built-in as it does today', async () => {
    const s = await scan(repo(files), 'secrets');
    assert.notEqual(s.gateStatus, 'BLOCKED');
    assert.deepEqual(s.trust.withheld, []);
  });
});
