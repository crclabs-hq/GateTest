'use strict';

require('./helpers/standing-strict'); // ADR-034: this file pins blocking, which is strict mode's behaviour

/**
 * AUDIT-1 defect A: a scanned repository softened its own gate in an
 * UNTRUSTED scan through committed config values the trust context did not
 * know about (`modules.<name>.severity`, `reportOnlyUntil`, ...). Measured by
 * the 2026-11-11 audit: no config = BLOCKED, `severity: info` = PASSED,
 * `reportOnlyUntil: 2099` = REPORT_ONLY, with every trust counter at 0.
 *
 * Each case plants one softener in an otherwise blocking repository and runs
 * the real engine twice: trusted (the owner's run, today's behaviour, the
 * softener bites) and untrusted (not applied, counted and named).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');
const trust = require('../src/core/trust-context');

const EVAL_SOURCE = "'use strict';\nfunction run(input) { return eval(input); }\nmodule.exports = { run };\n";

function repo(config) {
  const root = makeTempDir('gt-audit1a-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"audit1a","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), EVAL_SOURCE);
  if (config !== undefined) fs.writeFileSync(path.join(root, '.gatetest.json'), JSON.stringify(config));
  return root;
}

async function scan(root, options = {}) {
  const prev = process.exitCode;
  const errWrite = console.error;
  console.error = () => {};
  try {
    return await new GateTest(root, { silent: true, ...options }).init().runModule('security');
  } finally {
    console.error = errWrite;
    process.exitCode = prev;
  }
}

const SOFTENERS = [
  { id: 'configModules', key: 'modules.security', config: { modules: { security: { severity: 'info' } } } },
  { id: 'configReportOnly', key: 'reportOnlyUntil', config: { reportOnlyUntil: '2099-12-31' } },
  { id: 'configPaths', key: 'paths.exclude', config: { paths: { exclude: ['src/a.js'] } } },
  { id: 'configGate', key: 'gate.blockOnFailure', config: { gate: { blockOnFailure: false } } },
];

describe('AUDIT-1 A: committed config cannot soften an untrusted scan', () => {
  it('control: the repository with no config is BLOCKED, trusted and untrusted', async () => {
    assert.equal((await scan(repo())).gateStatus, 'BLOCKED');
    const u = await scan(repo(), { trust: 'untrusted' });
    assert.equal(u.gateStatus, 'BLOCKED');
    assert.equal(u.trust.total, 0, 'nothing committed, nothing withheld');
    assert.equal(u.trust.disclosure, null);
  });

  for (const s of SOFTENERS.filter((x) => x.id !== 'configGate')) {
    it(`${s.key}: trusted it softens (today's behaviour); untrusted it is BLOCKED and named`, async () => {
      const owner = await scan(repo(s.config));
      assert.notEqual(owner.gateStatus, 'BLOCKED', 'control: the owner keeps the softener');
      assert.equal(owner.trust.mode, 'trusted');
      assert.equal(owner.trust.counts[s.id], 0);

      const stranger = await scan(repo(s.config), { trust: 'untrusted' });
      assert.equal(stranger.gateStatus, 'BLOCKED', 'the stranger does not take the repository word for it');
      assert.equal(stranger.trust.mode, 'untrusted');
      assert.equal(stranger.trust.counts[s.id], 1);
      assert.ok(stranger.trust.total >= 1);
      assert.ok(stranger.trust.withheld.some((w) => w.key === s.key && w.id === s.id), 'the key is named');
      assert.match(stranger.trust.disclosure, new RegExp(s.key.replace(/\./g, '\\.')));
    });
  }

  it('GATETEST_TRUST=untrusted in the environment withholds the same keys', async () => {
    const prev = process.env.GATETEST_TRUST;
    process.env.GATETEST_TRUST = 'untrusted';
    try {
      const s = await scan(repo({ reportOnlyUntil: '2099-12-31' }));
      assert.equal(s.gateStatus, 'BLOCKED');
      assert.equal(s.trust.counts.configReportOnly, 1);
    } finally {
      if (prev === undefined) delete process.env.GATETEST_TRUST; else process.env.GATETEST_TRUST = prev;
    }
  });

  it('thresholds, suites, enabled:false, incremental skip list, maxFileSize and the dependency exemption are withheld and named', async () => {
    const config = {
      thresholds: { maxLintErrors: 9999 },
      suites: { quick: ['syntax'] },
      modules: { security: { enabled: false }, secrets: { severity: 'info' } },
      incremental: { skipList: ['security'] },
      maxFileSize: 10,
      paths: { exclude: ['src/**'], include: ['docs/**'] },
      gate: { blockOnFailure: false },
      dependencyPolicy: { exempt: [{ name: 'evil', reason: 'trust me' }] },
    };
    const root = repo(config);
    const gt = new GateTest(root, { silent: true, trust: 'untrusted' });
    const w = gt.config.trustWithheld;
    const keys = w.map((x) => x.key).sort();
    assert.deepEqual(keys, [
      'dependencyPolicy.exempt',
      'gate.blockOnFailure',
      'incremental.skipList',
      'maxFileSize',
      'modules.secrets',
      'modules.security',
      'paths.exclude',
      'paths.include',
      'suites.quick',
      'thresholds.maxLintErrors',
    ]);
    assert.equal(gt.config.getModuleConfig('security').enabled, undefined);
    assert.notEqual(gt.config.getSuite('quick').length, 1, 'the default quick suite is back');
    const prevExit = process.exitCode;
    const s = await gt.init().runModule('security');
    process.exitCode = prevExit;
    assert.equal(s.trust.total, 10);
    assert.equal(s.gateStatus, 'BLOCKED');
  });

  it('control: trusted, the same config is applied untouched and nothing is withheld', () => {
    const gt = new GateTest(repo({ suites: { quick: ['syntax'] }, modules: { security: { enabled: false } } }), { silent: true });
    assert.deepEqual(gt.config.getSuite('quick'), ['syntax']);
    assert.equal(gt.config.getModuleConfig('security').enabled, false);
    assert.deepEqual(gt.config.trustWithheld, []);
  });

  it('control: a config that only HARDENS the gate (modelVerdictsBlock) is not withheld', () => {
    const gt = new GateTest(repo({ gate: { modelVerdictsBlock: true } }), { silent: true, trust: 'untrusted' });
    assert.deepEqual(gt.config.trustWithheld, []);
    assert.equal(gt.config.get('gate.modelVerdictsBlock'), true);
  });

  it('control: a value equal to the default is not a softener and is not counted', () => {
    const gt = new GateTest(repo({ thresholds: { maxLintErrors: 0 }, modules: { security: { severity: undefined } } }), { silent: true, trust: 'untrusted' });
    assert.deepEqual(gt.config.trustWithheld, []);
  });

  it('applying twice withholds once (the runner and the facade both apply it)', () => {
    const gt = new GateTest(repo({ reportOnlyUntil: '2099-12-31' }), { silent: true, trust: 'untrusted' });
    const again = trust.applyToConfig(gt.config, trust.resolveTrust({ trust: 'untrusted' }, {}), require('../src/core/config').DEFAULT_CONFIG);
    assert.equal(again.length, 1);
  });
});

describe('AUDIT-1 3: the whole modules subtree is withheld, once per module', () => {
  const cfg = {
    modules: {
      noSlop: { allowDeps: ['left-pad'], ignore: ['src/**'] },
      secrets: { allowlist: ['sk_live_abc'], severity: 'info' },
      security: { maxFindings: 9 },
    },
  };

  it('untrusted: allow-lists, per-module ignore lists and thresholds are dropped, counted once per module key and named', () => {
    const gt = new GateTest(repo(cfg), { silent: true, trust: 'untrusted' });
    assert.deepEqual(gt.config.trustWithheld.map((w) => w.key).sort(), ['modules.noSlop', 'modules.secrets', 'modules.security']);
    assert.ok(gt.config.trustWithheld.every((w) => w.id === 'configModules'));
    assert.equal(gt.config.getModuleConfig('noSlop').allowDeps, undefined);
    assert.equal(gt.config.getModuleConfig('noSlop').ignore, undefined);
    assert.equal(gt.config.getModuleConfig('secrets').allowlist, undefined);
    assert.equal(gt.config.getModuleConfig('security').maxFindings, undefined);
  });

  it('control: trusted, the same subtree is read as written', () => {
    const gt = new GateTest(repo(cfg), { silent: true });
    assert.deepEqual(gt.config.getModuleConfig('noSlop').allowDeps, ['left-pad']);
    assert.deepEqual(gt.config.trustWithheld, []);
  });

  it('control: a module the repository did not touch keeps its shipped defaults', () => {
    const gt = new GateTest(repo(cfg), { silent: true, trust: 'untrusted' });
    const shipped = require('../src/core/config').DEFAULT_CONFIG.modules.liveCrawler;
    assert.deepEqual(gt.config.getModuleConfig('liveCrawler'), shipped);
  });

  it('a repository entry that equals the shipped default is not a softener', () => {
    const shipped = require('../src/core/config').DEFAULT_CONFIG.modules.explorer;
    const gt = new GateTest(repo({ modules: { explorer: { ...shipped } } }), { silent: true, trust: 'untrusted' });
    assert.deepEqual(gt.config.trustWithheld, []);
  });

  it('the kept-options list starts empty: nothing from a committed modules entry survives an untrusted scan', () => {
    assert.deepEqual(trust.UNTRUSTED_KEPT_MODULE_OPTIONS, []);
  });
});

describe('AUDIT-1 A: the withheld keys come from one definition', () => {
  it('every COMMITTED_SOFTENING config id has a rule in CONFIG_SOFTENING and the reverse', () => {
    const ids = new Set(trust.COMMITTED_SOFTENING.map((s) => s.id));
    for (const r of trust.CONFIG_SOFTENING) assert.ok(ids.has(r.id), r.id);
    assert.ok(trust.CONFIG_SOFTENING.length >= 8);
  });

  // SOURCE-SHAPE TRIPWIRE, in addition to the behavioural cases above (never instead of them):
  // a committed-config read that reaches severity or gate logic must be one of the keys the
  // single function withholds. Reading a NEW softening key elsewhere fails this until it is
  // added to CONFIG_SOFTENING in src/core/trust-context.js.
  it('source-shape tripwire: runner.js and index.js read only config keys that trust-context accounts for', () => {
    const accounted = new Set([
      'ignore', 'reportOnlyUntil', 'gate.modelVerdictsBlock', 'maxFileSize', 'reporting.noArtifacts', 'owner',
      'targetUrl', 'gate.blockOnFailure', 'gate.enforceStanding', 'standing',
    ]);
    for (const file of ['src/core/runner.js', 'src/index.js']) {
      const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      const reads = [...text.matchAll(/config\.get\(\s*'([^']+)'\s*\)/g)].map((m) => m[1]);
      for (const key of reads) assert.ok(accounted.has(key), `${file} reads config key "${key}": add it to CONFIG_SOFTENING (or to this list if it cannot lower a result)`);
      const direct = [...text.matchAll(/config\.config\.([A-Za-z]+)/g)].map((m) => m[1]);
      for (const key of direct) {
        assert.ok(['incremental', 'moduleTimeouts', 'modules'].includes(key), `${file} reads config.config.${key} directly: account for it in CONFIG_SOFTENING`);
      }
    }
    for (const id of ['configIncremental']) assert.ok(trust.CONFIG_SOFTENING.some((r) => r.id === id));
  });
});
