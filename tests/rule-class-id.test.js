'use strict';

// =============================================================================
// Telemetry sends and /noise publishes rule CLASS ids: `dependencies:wildcard:bundler`,
// never `dependencies:wildcard:bundler:solid_queue` (a dependency name from the scanned
// repository). Control pairs at every exit (recorder, local buffer, uploader, server,
// estate feed, /noise), plus an enumeration of every id constructor in src/ and of
// every registered module, so a new customer-derived segment cannot leak.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { ruleIdentity, classRuleId, isClassRuleId, isBuiltInModuleName, isBuiltInSuiteName } = require('../src/core/rule-identity');
const scanTelemetry = require('../src/core/scan-telemetry');
const uploader = require('../src/core/telemetry-uploader');
const demotion = require('../src/core/rule-demotion');
const { BUILT_IN_MODULES } = require('../src/core/registry');
const { LANGUAGE_SPECS } = require('../src/core/universal-checker');
const gen = require('../scripts/generate-rule-class-ids');
const { sanitizeRecord } = require('../website/app/lib/scan-telemetry-sanitize');
const { aggregateRuleNoise, aggregateRuleNoiseByOrg } = require('../website/app/lib/rule-noise');
const { buildEstateRecord } = require('../website/app/lib/estate-flywheel');
const { makeTempDir } = require('./helpers/tmp-dir');

const SENTINEL = 'CUSTOMERSEG';

// [full identity, the class that may leave, the customer text that may not]. Each is a
// name a module on main emits today.
const LEAKY = [
  ['dependencies:wildcard:bundler:solid_queue', 'dependencies:wildcard:bundler', 'solid_queue'],
  ['dependencies:wildcard:npm:acme-billing', 'dependencies:wildcard:npm', 'acme-billing'],
  ['dependencies:wildcard:npm:@acme/billing', 'dependencies:wildcard:npm', 'acme'],
  ['dependencies:wildcard:gradle:com.acme:billing', 'dependencies:wildcard:gradle', 'acme'],
  ['security:license:acme-billing', 'security:license', 'acme'],
  ['native-bundler-guard:acme-native', 'native-bundler-guard', 'acme'],
  ['env-vars:missing-from-example:ACME_DB_URL', 'env-vars:missing-from-example', 'ACME'],
  ['secret-rotation:env-drift:missing-from-env:ACME_KEY', 'secret-rotation:env-drift:missing-from-env', 'ACME'],
  ['dockerfile:secret-in-env:ACME_KEY', 'dockerfile:secret-in-env', 'ACME'],
  ['runtime-errors:network:api.acme.internal', 'runtime-errors:network', 'acme'],
  ['estate:dead:admin.acme.example', 'estate:dead', 'acme'],
  ['hardcoded-url:retired-host-invalid:acme.example', 'hardcoded-url:retired-host-invalid', 'acme'],
  ['undefined-ref:acmeHelper', 'undefined-ref', 'acme'],
  ['explorer:acme-ipad:js-errors', 'explorer', 'acme'],
  ['cookie-sec:live-httponly-missing:acme_session', 'cookie-sec:live-httponly-missing', 'acme'],
  ['openapi-drift:undocumented-route:GET:/acme/ledger', 'openapi-drift:undocumented-route', 'acme'],
];

// A real rule id still counts, whole.
const CONTROLS = ['dependencies:wildcard:bundler', 'hardcoded-url:localhost', 'security:docker-root',
  'fake-fix:pattern:test-skipped', 'taint:sink:eval', 'rust:unwrap', 'api-routes-no-cache', 'sql:drop-table'];

const failing = (name, extra = {}) => ({ name, passed: false, severity: 'error', ...extra });
function summaryWith(checks, module = 'dependencies') {
  return { gateStatus: 'BLOCKED', duration: 1, suite: 'quick', checks: { errors: 1, warnings: 0 },
    results: [{ module, status: 'failed', errors: 1, warnings: 0, softErrors: 0, checks }] };
}
const base = { source: 'cli', suite: 'quick', gateStatus: 'PASSED', durationMs: 1, totalErrors: 0, totalWarnings: 0, modules: [] };

describe('classRuleId: control pairs', () => {
  for (const [id, cls, text] of LEAKY) {
    it(`${id} -> ${cls}`, () => {
      assert.equal(classRuleId(id), cls);
      assert.ok(!cls.includes(text));
      assert.equal(isClassRuleId(id), false);
    });
  }

  it('a normal rule id is its own class, and classing is idempotent', () => {
    for (const id of CONTROLS) {
      assert.equal(classRuleId(id), id);
      assert.ok(isClassRuleId(id));
    }
  });

  it('fails closed: an unknown root is null, an unknown segment is cut, a known word behind it goes too', () => {
    for (const id of ['acme-pkg:x', 'some-new-module:acme', 'toString:x', '__proto__', SENTINEL, 'weird rule:x', 'src/win/path.js:7', '', null, undefined, 7, {}]) {
      assert.equal(classRuleId(id), null, String(id));
    }
    assert.equal(classRuleId('dependencies:acme-pkg'), 'dependencies');
    assert.equal(classRuleId('dependencies:acme-pkg:bundler'), 'dependencies');
    assert.equal(classRuleId('dependencies:wildcardacme'), 'dependencies', 'a segment, not a substring');
    assert.equal(classRuleId(`dependencies:wildcard:bundler:${'a'.repeat(5000)}`), 'dependencies:wildcard:bundler');
  });
});

describe('what leaves the machine', () => {
  const checks = LEAKY.map(([id]) => failing(id));

  it('the record carries the class ids and none of the customer text; the local identity is unchanged', () => {
    const check = failing('dependencies:wildcard:bundler:solid_queue', { file: 'Gemfile', line: 3 });
    assert.equal(ruleIdentity(check), 'dependencies:wildcard:bundler:solid_queue');
    const rec = scanTelemetry._buildRecord(summaryWith([check, failing('dependencies:wildcard:bundler:pg')]), { source: 'cli' });
    assert.deepEqual(rec.rules, [{ id: 'dependencies:wildcard:bundler', fired: 2, silenced: 0 }]);
    const wire = JSON.stringify(scanTelemetry._buildRecord(summaryWith(checks), { source: 'cli' }));
    for (const [, , text] of LEAKY) assert.ok(!wire.includes(text), text);
  });

  it("a custom module's name (the customer's file name) and suite name are not sent; built-ins are", () => {
    const summary = summaryWith([failing('acme-ledger-check:row')], 'acme-ledger-check');
    summary.results.push({ module: 'secrets', status: 'passed', errors: 0, warnings: 0, softErrors: 0, checks: [] });
    const rec = scanTelemetry._buildRecord(summary, { source: 'cli', suite: 'acme-nightly' });
    assert.deepEqual(rec.modules.map((m) => m.name), ['secrets']);
    assert.equal(rec.suite, 'custom');
    assert.deepEqual(rec.rules, []);
    assert.equal(scanTelemetry._buildRecord(summary, { source: 'cli', suite: 'full' }).suite, 'full');
    assert.equal(scanTelemetry._buildRecord(summary, { source: 'cli', suite: 'module' }).suite, 'module');
    assert.ok(isBuiltInSuiteName('smart') && !isBuiltInSuiteName('acme-nightly'));
  });

  it('a line an older version buffered with a full id is narrowed before it is uploaded', async () => {
    const file = path.join(makeTempDir('gt-rule-class-'), 'scan-findings.jsonl');
    const line = { ...base, suite: 'acme-nightly', modules: [{ name: 'acme-ledger-check', errors: 1 }, { name: 'secrets', errors: 0 }],
      rules: [...LEAKY.map(([id]) => ({ id, fired: 1, silenced: 0 })), { id: 'acme:x', fired: 1, silenced: 0 }, { id: 'hardcoded-url:localhost', fired: 4, silenced: 1 }] };
    fs.writeFileSync(file, `${JSON.stringify(line)}\n`);
    let sent = null;
    const keys = ['GATETEST_NO_TELEMETRY', 'GATETEST_TELEMETRY', 'GATETEST_OFFLINE'];
    const saved = keys.map((k) => process.env[k]);
    delete process.env.GATETEST_NO_TELEMETRY;
    delete process.env.GATETEST_OFFLINE;
    process.env.GATETEST_TELEMETRY = '1';
    try {
      const out = await uploader.flush({ filePath: file, url: uploader.DEFAULT_URL, installIdFile: path.join(path.dirname(file), 'id'),
        _fetch: async (u, o) => { sent = o.body; return { status: 200 }; } });
      assert.equal(out.uploaded, 1, JSON.stringify(out));
    } finally {
      keys.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
    }
    for (const [, , text] of LEAKY) assert.ok(!sent.includes(text), text);
    assert.ok(!sent.includes('acme'));
    const rec = JSON.parse(sent).records[0];
    assert.deepEqual(rec.rules.find((r) => r.id === 'hardcoded-url:localhost'), { id: 'hardcoded-url:localhost', fired: 4, silenced: 1 });
    assert.deepEqual(rec.modules.map((m) => m.name), ['secrets']);
    assert.equal(rec.suite, 'custom');
  });
});

describe('the server and /noise', () => {
  it('the server refuses every id that is not a class id and keeps the rest of the record', () => {
    const r = sanitizeRecord({ ...base, modules: [{ name: 'acme-ledger-check', errors: 1 }, { name: 'secrets', errors: 2 }], rules: [
      ...LEAKY.filter(([id]) => !/[/]/.test(id)).map(([id]) => ({ id, fired: 1, silenced: 0 })),
      { id: 'acme-pkg:x', fired: 1, silenced: 0 },
      ...CONTROLS.map((id) => ({ id, fired: 1, silenced: 0 })),
    ] });
    assert.equal(r.ok, true);
    assert.equal(r.rulesRefused, LEAKY.filter(([id]) => !/[/]/.test(id)).length + 1);
    assert.deepEqual(r.record.rules.map((x) => x.id), CONTROLS);
    assert.deepEqual(r.record.modules.map((m) => m.name), ['secrets']);
  });

  it('a row an older client stored with a full id is published as its class, in both aggregates', () => {
    const rows = [{ org: 'o1', rules: [{ id: 'dependencies:wildcard:npm:acme-a', fired: 2, silenced: 1 }, { id: 'acme:x', fired: 9, silenced: 9 }] },
      { org: 'o2', rules: [{ id: 'dependencies:wildcard:npm:acme-b', fired: 1, silenced: 0 }, { id: 'dependencies:wildcard:npm', fired: 1, silenced: 0 }] }];
    for (const agg of [aggregateRuleNoise(rows), aggregateRuleNoiseByOrg(rows)]) {
      assert.deepEqual(agg.rules.map((r) => [r.id, r.fired, r.silenced]), [['dependencies:wildcard:npm', 4, 1]]);
      assert.equal(agg.rules[0].scans, 2, 'two rules of one scan that share a class are one scan');
    }
  });

  it('the hosted estate record carries class ids', () => {
    const rec = buildEstateRecord({ suite: 'full', scanResult: { findings: [
      { id: 'dependencies:dependencies:wildcard:bundler:solid_queue', module: 'dependencies', file: 'Gemfile' },
      { id: 'acme:whatever', module: 'm', file: 'x' },
    ] } });
    assert.deepEqual(rec.rules, [{ id: 'dependencies:wildcard:bundler', fired: 1, silenced: 0 }]);
  });
});

describe('field demotions are keyed by class id', () => {
  const entry = { from: 'error', to: 'warning', silencedRate: 0.4, sampleSize: 90 };
  const sev = (id, demotions, severity = 'error') => demotion.applyDemotion(id, severity, { demotions }).severity;
  it('a class entry matches a full identity; an exact entry still matches; a neighbour does not', () => {
    const d = { 'env-vars:missing-from-example': entry };
    assert.equal(sev('env-vars:missing-from-example:DB_URL', d), 'warning');
    assert.equal(sev('env-vars:missing-from-example-x:DB_URL', d), 'error');
    assert.equal(sev('env-vars:unused-in-code:DB_URL', d), 'error');
    assert.equal(sev('a:b:c', { 'a:b:c': entry }), 'warning');
  });
  it('a bare root entry never demotes the rules under it', () => {
    assert.equal(sev('security:brand-new-rule', { security: entry }), 'error');
  });
});

describe('every id constructor and every registered module', () => {
  const { text, data, stale, constructors } = gen.generate();

  it('the committed list is the generated one (regenerate: node scripts/generate-rule-class-ids.js --write)', () => {
    assert.deepEqual(stale, [], 'ENUM_HEADS lists only heads our source emits and spells values for');
    assert.equal(fs.readFileSync(gen.LIST_PATH, 'utf8'), text);
    for (const id of data.ids) assert.ok(/^[A-Za-z0-9_.:@*-]{1,120}$/.test(id), `${id} would be rejected by the server`);
  });

  it('a customer value in any dynamic segment of any constructor never survives', () => {
    let checked = 0;
    for (const { segs } of constructors) {
      const dynamic = segs.map((s, i) => (gen.isDynamic(s) ? i : -1)).filter((i) => i >= 0);
      if (dynamic.length === 0) continue;
      const id = segs.map((s) => (gen.isDynamic(s) ? `${SENTINEL}_x.y` : s)).join(':');
      const cls = classRuleId(id);
      assert.ok(cls !== null && !cls.includes(SENTINEL), `${segs.join(':')} -> ${cls}`);
      checked++;
    }
    assert.ok(checked > 300, `expected the full constructor list, got ${checked}`);
  });

  it('every registered module: its own ids are kept, a value after any of them never passes', () => {
    const names = Object.keys(BUILT_IN_MODULES);
    assert.ok(names.length >= 125);
    for (const name of names) {
      assert.ok(isBuiltInModuleName(name), name);
      assert.equal(classRuleId(`${name}:not-checked`), `${name}:not-checked`);
    }
    for (const id of data.ids) {
      assert.equal(classRuleId(id), id);
      assert.equal(classRuleId(`${id}:${SENTINEL}`), id);
    }
    assert.equal(isBuiltInModuleName('acme-ledger-check'), false);
  });

  it('every per-language rule is a class id', () => {
    let n = 0;
    for (const [lang, spec] of Object.entries(LANGUAGE_SPECS)) {
      for (const p of spec.patterns) { n++; assert.ok(isClassRuleId(`${lang}:${p.name}`), `${lang}:${p.name}`); }
    }
    assert.ok(n > 20);
  });

  it('a new constructor contributes its literal prefix only, until its head is listed', () => {
    const extra = [{ segs: ['brandnew', 'rule', '${pkg.name}', 'tail'], files: new Set() }];
    assert.deepEqual(gen.buildIds(extra, new Map()), ['brandnew', 'brandnew:rule']);
    assert.deepEqual(gen.buildIds(extra, new Map([['brandnew:rule:${pkg.name}', ['x']]])),
      ['brandnew', 'brandnew:rule', 'brandnew:rule:x', 'brandnew:rule:x:tail']);
  });
});
