'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SARIF_SCHEMA, SARIF_VERSION, DEFAULT_INFO_URI, buildSarifReport } = require('../src/core/sarif-builder');
const { validateSarif210 } = require('../src/core/sarif-validator');

const ROOT = path.resolve(__dirname, '..');

const WAVE1_MODULES = [
  ['src/core/cbom-pqc-auditor.js', 'formatSarif', true],
  ['src/core/cloud-iam-policy-auditor.js', 'formatSarif', true],
  ['src/core/container-runtime-auditor.js', 'formatSarif', true],
  ['src/core/data-retention-policy-auditor.js', 'formatSarif', false],
  ['src/core/forensic-ir-packager.js', 'formatSarif', false],
  ['src/core/saml-scim-sso-auditor.js', 'formatSarif', true],
  ['src/core/tfstate-security-auditor.js', 'formatSarif', true],
  ['src/core/vpn-bastion-auditor.js', 'formatSarif', true],
  ['src/core/wp-config-hardening-auditor.js', 'formatSarif', true],
  ['src/core/eu-ai-act-audit.js', 'toSarif', true],
];

describe('[GT-S.0] Wave S1 canonical src/core/sarif-builder.js unification', () => {
  it('all 10 wave-1 auditors import ./sarif-builder and contain zero duplicate SARIF schema boilerplate', () => {
    for (const [rel] of WAVE1_MODULES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/sarif-builder['"]\)/, `${rel} must import ./sarif-builder`);
      assert.doesNotMatch(src, /json\.schemastore\.org\/sarif-2\.1\.0\.json/, `${rel} must not hardcode SARIF schema URL`);
      assert.doesNotMatch(src, /\bconst\s+SARIF_SCHEMA\s*=/, `${rel} must not define local SARIF_SCHEMA`);
    }
  });

  it('supports deterministic deduplication, sorting modes, rule escalation, optional fields, and empty items', () => {
    assert.equal(SARIF_SCHEMA, 'https://json.schemastore.org/sarif-2.1.0.json');
    assert.equal(SARIF_VERSION, '2.1.0');
    assert.equal(DEFAULT_INFO_URI, 'https://gatetest.io');

    const items = [
      { id: 'r:z', level: 'warning', msg: 'w1', file: 'a.js', line: 2 },
      { id: 'r:A', level: 'error', msg: 'e1', file: 'b.js', line: 5 },
      { id: 'r:a', level: 'warning', msg: 'w2', file: 'c.js', line: 9 },
      { id: 'r:z', level: 'error', msg: 'e2', file: 'd.js', line: 11 },
    ];
    const mapper = (x) => ({
      ruleId: x.id, level: x.level, message: x.msg, uri: x.file, line: x.line,
      ruleDefaultLevel: true, ruleHelp: `Fix ${x.id}`,
    });

    const cp = buildSarifReport({ toolName: 'T', toolVersion: '1.2.3', items, mapItem: mapper, sortRules: 'codepoint', escalateRuleLevel: true });
    assert.deepEqual(Object.keys(cp), ['$schema', 'version', 'runs']);
    assert.deepEqual(cp.runs[0].tool.driver.rules.map((r) => r.id), ['r:A', 'r:a', 'r:z']);
    assert.equal(cp.runs[0].tool.driver.rules[2].defaultConfiguration.level, 'error');
    assert.equal(cp.runs[0].tool.driver.version, '1.2.3');
    assert.equal(cp.runs[0].tool.driver.informationUri, DEFAULT_INFO_URI);
    assert.deepEqual(validateSarif210(cp), { ok: true, errors: [] });

    const loc = buildSarifReport({ toolName: 'T', items, mapItem: mapper, sortRules: 'locale' });
    const expectedLocale = ['r:z', 'r:A', 'r:a'].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(loc.runs[0].tool.driver.rules.map((r) => r.id), expectedLocale);
    assert.equal(loc.runs[0].tool.driver.rules.find((r) => r.id === 'r:z').defaultConfiguration.level, 'warning');
    assert.equal('version' in loc.runs[0].tool.driver, false);

    const ins = buildSarifReport({ toolName: 'T', informationUri: null, items, mapItem: mapper, sortRules: false, versionFirst: true });
    assert.deepEqual(Object.keys(ins), ['version', '$schema', 'runs']);
    assert.equal('informationUri' in ins.runs[0].tool.driver, false);
    assert.deepEqual(ins.runs[0].tool.driver.rules.map((r) => r.id), ['r:z', 'r:A', 'r:a']);

    const empty = buildSarifReport({ toolName: 'T', items: null, mapItem: mapper, runProperties: { status: 'PASSED' } });
    assert.deepEqual(empty.runs[0].tool.driver.rules, []);
    assert.deepEqual(empty.runs[0].results, []);
    assert.deepEqual(empty.runs[0].properties, { status: 'PASSED' });
    assert.deepEqual(validateSarif210(empty), { ok: true, errors: [] });
  });

  it('handles hostile inputs: frozen/mutable m.rule escalation without mutation, null/numeric/proto ruleIds, null opts, custom locations/properties/sort', () => {
    // 1. Frozen and mutable m.rule with escalateRuleLevel: true must never throw or mutate caller input
    const frozenCfg = Object.freeze({ level: 'warning' });
    const frozenRule = Object.freeze({ id: 'r:frozen', shortDescription: { text: 'Frozen rule' }, defaultConfiguration: frozenCfg });
    const mutableRule = { id: 'r:mutable', shortDescription: { text: 'Mutable rule' }, defaultConfiguration: { level: 'warning' } };
    const escalated = buildSarifReport({
      toolName: 'Purity', escalateRuleLevel: true,
      items: [
        { id: 'r:frozen', level: 'warning', rule: frozenRule },
        { id: 'r:frozen', level: 'error', rule: frozenRule },
        { id: 'r:mutable', level: 'warning', rule: mutableRule },
        { id: 'r:mutable', level: 'error', rule: mutableRule },
      ],
      mapItem: (x) => ({
        ruleId: x.id, level: x.level, message: `msg ${x.id}`,
        locations: [{ physicalLocation: { artifactLocation: { uri: 'custom.js' }, region: { startLine: 7 } } }],
        properties: { tag: x.id },
        rule: x.rule,
      }),
    });
    assert.equal(frozenRule.defaultConfiguration.level, 'warning', 'frozen caller rule untouched');
    assert.equal(mutableRule.defaultConfiguration.level, 'warning', 'mutable caller rule untouched');
    assert.deepEqual(escalated.runs[0].tool.driver.rules.map((r) => [r.id, r.defaultConfiguration.level]), [['r:frozen', 'error'], ['r:mutable', 'error']]);
    assert.equal(escalated.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'custom.js');
    assert.deepEqual(escalated.runs[0].results[0].properties, { tag: 'r:frozen' });
    assert.deepEqual(validateSarif210(escalated), { ok: true, errors: [] });

    // 2. Undefined, null, numeric, and prototype-key ruleIds under both locale and codepoint sorting
    const oddItems = [
      { id: 'toString' }, { id: undefined }, { id: 10 }, { id: '__proto__' }, { id: null }, { id: 2 }, { id: 'constructor' },
    ];
    const oddMap = (x) => ({ ruleId: x.id, level: 'warning', message: 'odd', uri: 'odd.js', line: 1 });
    for (const mode of ['locale', 'codepoint']) {
      const rep = buildSarifReport({ toolName: 'Odd', items: oddItems, mapItem: oddMap, sortRules: mode });
      assert.equal(rep.runs[0].tool.driver.rules.length, 7, `all 7 odd ruleIds preserved under ${mode}`);
      assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false);
    }
    const cpIds = buildSarifReport({ toolName: 'Odd', items: oddItems, mapItem: oddMap, sortRules: 'codepoint' }).runs[0].tool.driver.rules.map((r) => String(r.id ?? ''));
    assert.deepEqual(cpIds, ['', '', '10', '2', '__proto__', 'constructor', 'toString']);

    // 3. Custom comparator sortRules function
    const rev = buildSarifReport({
      toolName: 'CustomSort',
      items: [{ id: 'a' }, { id: 'c' }, { id: 'b' }],
      mapItem: (x) => ({ ruleId: x.id, level: 'warning', message: x.id, uri: 'x.js', line: 1 }),
      sortRules: (a, b) => (a.id < b.id ? 1 : (a.id > b.id ? -1 : 0)),
    });
    assert.deepEqual(rev.runs[0].tool.driver.rules.map((r) => r.id), ['c', 'b', 'a']);

    // 4. Null / omitted / primitive opts never crash destructuring; non-empty items without mapItem fail-closed
    for (const arg of [undefined, null, 'bad']) {
      const safe = buildSarifReport(arg);
      assert.equal(safe.$schema, SARIF_SCHEMA);
      assert.equal(safe.version, SARIF_VERSION);
      assert.deepEqual(safe.runs[0].results, []);
      assert.deepEqual(safe.runs[0].tool.driver.rules, []);
    }
    assert.throws(() => buildSarifReport({ toolName: 'NoMap', items: [{ id: 'a' }] }), TypeError);
  });

  it('emits valid SARIF 2.1.0 envelopes across all 10 unified auditors (with findings and empty)', () => {
    const sampleReports = {
      'src/core/cbom-pqc-auditor.js': [
        { status: 'PASSED', summary: { total: 0 }, findings: [] },
        { status: 'BLOCKED', summary: { total: 2 }, findings: [
          { rule: 'crypto:md5', blocking: true, message: 'Weak MD5', guidance: 'Use SHA-256', file: 'src/hash.js', line: 10 },
          { rule: 'crypto:rsa-1024', blocking: false, message: 'Short RSA', guidance: 'Use 3072+', file: 'src/key.js', line: 0 },
        ] },
      ],
      'src/core/cloud-iam-policy-auditor.js': [
        { status: 'PASSED', summary: { blocking: 0 }, findings: [] },
        { status: 'BLOCKED', summary: { blocking: 1 }, findings: [
          { rule: 'iam:wildcard', severity: 'blocking', message: 'Wildcard', statement: 'S1', remediation: 'Scope', file: 'policy.json', cloud: 'aws' },
        ] },
      ],
      'src/core/container-runtime-auditor.js': [
        { status: 'PASSED', summary: { blocking: 0 }, findings: [], notChecked: [] },
        { status: 'BLOCKED', summary: { blocking: 1 }, notChecked: [], findings: [
          { rule: 'security:docker-daemon-unsafe-defaults', severity: 'advisory', message: 'Adv', file: 'daemon.json', line: 1 },
          { rule: 'security:docker-daemon-unsafe-defaults', severity: 'blocking', message: 'Blk', file: 'daemon.json', line: 4 },
        ] },
      ],
      'src/core/data-retention-policy-auditor.js': [
        { status: 'PASSED', summary: { blocking: 0 }, findings: [] },
        { status: 'BLOCKED', summary: { blocking: 1 }, findings: [
          { rule: 'data-integrity:pci-pan-or-cvv-stored', blocking: true, message: 'CVV', remediation: 'Drop', file: 'policy.yaml' },
        ] },
      ],
      'src/core/forensic-ir-packager.js': [
        { status: 'PASSED', findings: [] },
        { status: 'BLOCKED', findings: [
          { rule: 'forensic:b', severity: 'ADVISORY', message: 'Warn', location: 'logs/a.log' },
          { rule: 'forensic:a', severity: 'BLOCKED', message: 'Fail' },
        ] },
      ],
      'src/core/saml-scim-sso-auditor.js': [
        { status: 'PASSED', findings: [] },
        { status: 'BLOCKED', findings: [
          { rule: 'sso:z', severity: 'warning', message: 'Warn', file: 'idp.xml', line: 3 },
          { rule: 'sso:a', severity: 'error', message: 'Err', file: 'scim.json', line: 7 },
        ] },
      ],
      'src/core/tfstate-security-auditor.js': [
        { status: 'PASSED', findings: [] },
        { status: 'BLOCKED', findings: [
          { rule: 'tfstate:secret', verdict: 'BLOCKED', message: 'Plaintext secret', file: 'terraform.tfstate', line: 12 },
        ] },
      ],
      'src/core/vpn-bastion-auditor.js': [
        { status: 'PASSED', findings: [] },
        { status: 'BLOCKED', findings: [
          { rule: 'vpn:wireguard-hardcoded-private-key', severity: 'BLOCKING', message: 'Hardcoded key', evidence: 'PrivateKey', file: 'wg0.conf', line: 2 },
        ] },
      ],
      'src/core/wp-config-hardening-auditor.js': [
        { status: 'PASSED', summary: { blocking: 0 }, digest: 'abc', findings: [] },
        { status: 'BLOCKED', summary: { blocking: 1 }, digest: 'def', findings: [
          { rule: 'wp:debug', standing: 'blocking', cwe: 'CWE-200', message: 'WP_DEBUG enabled', file: 'wp-config.php', line: 8 },
        ] },
      ],
      'src/core/eu-ai-act-audit.js': [
        { verdict: 'PASSED', evidenceDigestSha256: '0'.repeat(64), articlesMatrix: [], findings: [] },
        { verdict: 'BLOCKED', evidenceDigestSha256: 'a'.repeat(64), articlesMatrix: [{ article: 'Art. 9', status: 'BLOCKED' }], findings: [
          { ruleId: 'euai:art9', article: 'Art. 9', severity: 'BLOCKED', message: 'Missing risk mgmt', file: 'ai-system.json', systemId: 'sys-1' },
        ] },
      ],
    };

    for (const [rel, fnName, strictRegion] of WAVE1_MODULES) {
      const mod = require(path.join(ROOT, rel));
      const [emptyRep, fullRep] = sampleReports[rel];
      const emptySarif = mod[fnName](emptyRep);
      const fullSarif = mod[fnName](fullRep);
      for (const doc of [emptySarif, fullSarif]) {
        assert.equal(doc.$schema, SARIF_SCHEMA, `${rel} $schema`);
        assert.equal(doc.version, SARIF_VERSION, `${rel} version`);
        assert.equal(Array.isArray(doc.runs) && doc.runs.length === 1, true, `${rel} runs[0]`);
        assert.equal(typeof doc.runs[0].tool.driver.name, 'string', `${rel} driver.name`);
      }
      assert.equal(emptySarif.runs[0].results.length, 0, `${rel} empty results`);
      assert.equal(fullSarif.runs[0].results.length > 0, true, `${rel} populated results`);
      if (strictRegion) {
        assert.deepEqual(validateSarif210(emptySarif), { ok: true, errors: [] }, `${rel} empty SARIF valid`);
        assert.deepEqual(validateSarif210(fullSarif), { ok: true, errors: [] }, `${rel} full SARIF valid`);
      } else {
        assert.deepEqual(validateSarif210(emptySarif), { ok: true, errors: [] }, `${rel} empty SARIF valid`);
        assert.equal(fullSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri.length > 0, true);
      }
    }

    // Verify container-runtime-auditor preserves warning->error escalation parity
    const containerMod = require(path.join(ROOT, 'src/core/container-runtime-auditor.js'));
    const containerSarif = containerMod.formatSarif(sampleReports['src/core/container-runtime-auditor.js'][1]);
    assert.equal(containerSarif.runs[0].tool.driver.rules[0].defaultConfiguration.level, 'error');
    // Verify forensic-ir-packager preserves version-first top-level key order
    const forensicMod = require(path.join(ROOT, 'src/core/forensic-ir-packager.js'));
    assert.deepEqual(Object.keys(forensicMod.formatSarif(sampleReports['src/core/forensic-ir-packager.js'][1])), ['version', '$schema', 'runs']);
  });
});
