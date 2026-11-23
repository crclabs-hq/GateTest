'use strict';

// =============================================================================
// Rule CLASS ids: telemetry uploads and /noise publishes `dependencies:wildcard:bundler`,
// never `dependencies:wildcard:bundler:solid_queue` (a dependency name from the scanned
// repository). Control pairs for the rule, plus an enumeration of every id constructor in
// src/ so a new customer-derived segment fails CI.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { classRuleId, isClassRuleId } = require('../src/core/rule-class-id');
const { ruleIdentity } = require('../src/core/rule-identity');
const scanTelemetry = require('../src/core/scan-telemetry');
const gen = require('../scripts/generate-rule-class-table');
const { sanitizeRecord } = require('../website/app/lib/scan-telemetry-sanitize');
const { aggregateRuleNoise, MIN_FINDINGS_FLOOR, MIN_SCANS } = require('../website/app/lib/rule-noise');
const { buildEstateRecord } = require('../website/app/lib/estate-flywheel');
const { parseBlocks } = require('../website/app/lib/migrate/runner');

const SENTINEL = 'CUSTOMERSEG';

function summaryWith(checks) {
  return { gateStatus: 'BLOCKED', duration: 1, suite: 'quick', checks: { errors: 1, warnings: 0 },
    results: [{ module: 'm', status: 'failed', errors: 1, warnings: 0, softErrors: 0, checks }] };
}
const base = { source: 'cli', suite: 'quick', gateStatus: 'PASSED', durationMs: 1, totalErrors: 0, totalWarnings: 0, modules: [] };

describe('classRuleId: control pairs', () => {
  it('a class id is uploaded unchanged', () => {
    assert.equal(classRuleId('dependencies:wildcard:bundler'), 'dependencies:wildcard:bundler');
    assert.equal(classRuleId('hardcoded-url:localhost'), 'hardcoded-url:localhost');
    assert.equal(classRuleId('fake-fix:pattern:test-skipped'), 'fake-fix:pattern:test-skipped');
  });

  it('an id with a package, env or host segment is uploaded stripped', () => {
    assert.equal(classRuleId('dependencies:wildcard:bundler:solid_queue'), 'dependencies:wildcard:bundler');
    assert.equal(classRuleId('dependencies:wildcard:gradle:com.acme:billing'), 'dependencies:wildcard:gradle');
    assert.equal(classRuleId('dockerfile:secret-in-env:STRIPE_KEY'), 'dockerfile:secret-in-env');
    assert.equal(classRuleId('cve-feed:malicious:npm:evil-pkg'), 'cve-feed:malicious');
    assert.equal(classRuleId('native-bundler-guard:sharp'), 'native-bundler-guard');
    assert.equal(classRuleId('security:license:lodash'), 'security:license');
  });

  it('is idempotent and never returns an id it would change', () => {
    for (const id of ['dependencies:wildcard:pip:requests', 'compat:css:grid', 'a11y:img-alt', 'secrets']) {
      const c = classRuleId(id);
      assert.equal(classRuleId(c), c);
      assert.ok(isClassRuleId(c));
    }
    assert.equal(isClassRuleId('dependencies:wildcard:bundler:solid_queue'), false);
  });

  it('fail-closed: an unknown root drops the whole id, an unknown segment is stripped, at every position', () => {
    assert.equal(classRuleId('acme-secret-pkg:x'), null);
    assert.equal(classRuleId('some-new-module:acme-secret-pkg'), null);
    assert.equal(classRuleId('dependencies:acme-secret-pkg'), 'dependencies');
    assert.equal(classRuleId('security:acme-secret-pkg'), 'security');
    assert.equal(classRuleId('toString:x'), null, 'a prototype name is not a root');
    // controls: real ids stay whole
    assert.equal(classRuleId('taint:sink:eval'), 'taint:sink:eval');
    assert.equal(classRuleId('fake-fix:pattern:test-skipped'), 'fake-fix:pattern:test-skipped');
    assert.equal(classRuleId('security:docker-root'), 'security:docker-root');
  });

  it('a customer-named viewport or scenario id never reaches an id', () => {
    assert.equal(classRuleId('explorer:acme-ipad:discover:x'), 'explorer');
    assert.equal(classRuleId('ai-guardrails:bypassed:acme-probe'), 'ai-guardrails:bypassed');
    for (const head of gen.ENUM_HEADS) {
      assert.ok(!/viewport|scenario|\br\.id\b/.test(head), `${head} takes its value from the scanned repo's config`);
    }
  });

  it('ids carrying whitespace or a path are not classed at all', () => {
    assert.equal(classRuleId('weird rule:x'), null);
    assert.equal(classRuleId('unmatched:src/win/path.js:7'), null);
    assert.equal(classRuleId(''), null);
    assert.equal(classRuleId(null), null);
  });

  it('the recorder uploads the class id and the local identity keeps the full one', () => {
    const check = { name: 'dependencies:wildcard:bundler:solid_queue', passed: false, file: 'Gemfile', line: 3 };
    assert.equal(ruleIdentity(check), 'dependencies:wildcard:bundler:solid_queue', 'the local report is unchanged');
    const rec = scanTelemetry._buildRecord(summaryWith([check, { ...check, name: 'dependencies:wildcard:bundler:pg' }]), { source: 'cli' });
    assert.deepEqual(rec.rules, [{ id: 'dependencies:wildcard:bundler', fired: 2, silenced: 0 }]);
    assert.ok(!JSON.stringify(rec).includes('solid_queue'));
  });
});

describe('server side: only class ids are stored; small samples are not published', () => {
  it('the server refuses a non-class id and keeps the rest of the record', () => {
    const r = sanitizeRecord({ ...base, rules: [
      { id: 'dependencies:wildcard:bundler:solid_queue', fired: 1, silenced: 0 },
      { id: 'dependencies:wildcard:bundler', fired: 1, silenced: 0 },
    ] });
    assert.equal(r.ok, true);
    assert.equal(r.rulesRefused, 1);
    assert.equal(r.rulesDropped, 0);
    assert.deepEqual(r.record.rules, [{ id: 'dependencies:wildcard:bundler', fired: 1, silenced: 0 }]);
    assert.ok(!JSON.stringify(r.record).includes('solid_queue'));
  });

  it('the server drops an id whose root is no module, counted in rulesDropped, using the engine function', () => {
    const r = sanitizeRecord({ ...base, rules: [
      { id: 'acme-secret-pkg:x', fired: 1, silenced: 0 },
      { id: 'security:acme-secret-pkg', fired: 1, silenced: 0 },
      { id: 'taint:sink:eval', fired: 1, silenced: 0 },
    ] });
    assert.equal(r.rulesDropped, 1);
    assert.equal(r.rulesRefused, 1);
    assert.deepEqual(r.record.rules.map((x) => x.id), ['taint:sink:eval']);
  });

  it('the hosted estate record carries class ids too', () => {
    const rec = buildEstateRecord({ suite: 'full', scanResult: { findings: [
      { id: 'dependencies:dependencies:wildcard:bundler:solid_queue', module: 'dependencies', file: 'Gemfile' },
    ] } });
    assert.deepEqual(rec.rules.map((r) => r.id), ['dependencies:wildcard:bundler']);
  });

  it('/noise hides a rate over a small sample and publishes one over a real sample', () => {
    const rowsOf = (n, fired) => Array.from({ length: n }, () => ({ rules: [{ id: 'hardcoded-url:localhost', fired, silenced: 1 }] }));
    const small = aggregateRuleNoise(rowsOf(MIN_SCANS + 14, 0)).rules[0]; // 19 scans, 19 findings
    assert.equal(small.thin, false);
    assert.equal(small.belowFloor, true, '19 findings are not a rate');
    const real = aggregateRuleNoise(rowsOf(MIN_SCANS + 14, 3)).rules[0]; // 19 scans, 76 findings
    assert.equal(real.belowFloor, false);
    assert.ok(76 >= MIN_FINDINGS_FLOOR);
    const page = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'noise', 'page.tsx'), 'utf8');
    assert.match(page, /!r\.thin && !r\.belowFloor/, 'the page ranks only rules above both floors');
  });

  it('the migration is three blocks, idempotent by construction, and logs its count', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'website', 'migrations', 'schema', '0012_telemetry_rule_class_ids.sql'), 'utf8');
    const { blocks, noTransaction } = parseBlocks(sql);
    assert.equal(noTransaction, false);
    assert.equal(blocks.length, 3);
    assert.match(sql, /RAISE NOTICE '0012 telemetry_rule_class_ids: %/);
    assert.match(sql, /vocab \? seg/, 'an enum value must be one our source spells');
    assert.match(sql, /NOT \(node \? 'm'\)/, 'an unknown root is dropped');
    assert.match(sql, /IS DISTINCT FROM \(e->>'id'\)/, 'only rows with a non-class id are rewritten');
  });
});

describe('adversarial ids: customer text embedded in a rule id never survives', () => {
  const cases = [
    ['dependencies:vulnerable:lodash@4.17.20', ['lodash', '4.17.20']],
    ['secrets:aws-key:src/config/prod.js', ['src', 'config', 'prod']],
    ['secrets:aws-key:src.config.prod.js', ['src.config', 'prod.js']],
    ['ssrf:host:internal.corp.example', ['internal', 'corp', 'example']],
    ['env:missing:STRIPE_SECRET_KEY', ['STRIPE', 'SECRET']],
  ];
  for (const [id, needles] of cases) {
    it(`${id} is reduced to a class id or dropped, with none of its customer text`, () => {
      const cls = classRuleId(id);
      for (const n of needles) assert.ok(cls === null || !cls.includes(n), `${id} leaked "${n}" as ${cls}`);
      const rec = sanitizeRecord({ ...base, modules: [], rules: [{ id, fired: 1, silenced: 0 }] });
      const wire = JSON.stringify(rec);
      for (const n of needles) assert.ok(!wire.includes(n), `the uploaded record carries "${n}"`);
    });
  }

  it('control: the class of a real rule id is kept, so the probes above are not vacuous', () => {
    assert.equal(classRuleId('dependencies:wildcard:bundler:solid_queue'), 'dependencies:wildcard:bundler');
  });

  it('the migration embeds exactly the committed rule class table (Doctrine 4: one definition)', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'website', 'migrations', 'schema', '0012_telemetry_rule_class_ids.sql'), 'utf8');
    const m = /\$tbl\$([\s\S]*?)\$tbl\$/.exec(sql);
    assert.ok(m, 'the migration carries the table between $tbl$ tags');
    const committed = JSON.parse(fs.readFileSync(gen.TABLE_PATH, 'utf8'));
    assert.deepEqual(JSON.parse(m[1]), committed, 'regenerate the embedded copy from src/core/rule-class-table.json');
    assert.match(sql, /^-- 0012 telemetry_rule_class_ids/, 'the header names its own number');
    assert.ok(!/\b0008\b/.test(sql), 'no stale migration number');
  });
});

describe('every id constructor in src/', () => {
  it('the committed table is the one generated from the source (regenerate: node scripts/generate-rule-class-table.js --write)', () => {
    const { text, conflicts, staleHeads } = (() => {
      const { table, conflicts: c, staleHeads: s } = gen.buildTable(gen.extractConstructors());
      return { text: gen.render(table), conflicts: c, staleHeads: s };
    })();
    assert.deepEqual(conflicts, [], 'a node cannot be both an enum slot and a customer slot');
    assert.deepEqual(staleHeads, [], 'ENUM_HEADS lists only heads that exist');
    assert.equal(fs.readFileSync(gen.TABLE_PATH, 'utf8'), text);
  });

  it('a constructor whose dynamic segment is not a listed enum never leaks it', () => {
    const ctors = gen.extractConstructors();
    assert.ok(ctors.length > 300, `expected the full constructor list, got ${ctors.length}`);
    const enums = new Set(gen.ENUM_HEADS);
    let checked = 0;
    for (const segs of ctors) {
      if (gen.isDynamic(segs[0])) continue;
      const inst = segs.map((s, i) => {
        if (!gen.isDynamic(s)) return s;
        return enums.has(segs.slice(0, i + 1).join(':')) ? 'enumvalue' : `${SENTINEL}_x.y`;
      });
      const cls = classRuleId(inst.join(':'));
      assert.ok(cls === null || !cls.includes(SENTINEL), `${segs.join(':')} uploads a customer-derived segment: ${cls}`);
      checked++;
    }
    assert.ok(checked > 300);
  });

  it('a listed enum segment survives (positive control)', () => {
    assert.equal(classRuleId('security:docker-root:src:3'), 'security:docker-root');
    assert.equal(classRuleId('ai-guardrails:bypassed:p1'), 'ai-guardrails:bypassed');
  });

  it('a new customer-derived constructor is dropped until someone lists it', () => {
    const { table } = gen.buildTable([...gen.extractConstructors(), ['brandnew', 'rule', '${pkg.name}']]);
    assert.ok(table.c.brandnew.c.rule.x, 'recorded as customer-derived');
    assert.equal(table.c.brandnew.c.rule.w, undefined);
  });
});
