'use strict';

const { describe, test, expect, beforeEach, afterEach, spyOn } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const complianceEvidence = require('../src/core/compliance-evidence');
const { AI_ACT, CRA, ITEMS, ARTIFACT_PATHS } = require('../src/core/eu-readiness-catalog');
const {
  buildEuReadiness,
  renderEuReadinessMarkdown,
  runEuReadinessCommand,
  STATES,
  NOTICE,
} = require('../src/core/eu-readiness');

const ALL_MODULES = [...new Set(ITEMS.flatMap((i) => i.modules))];
const USED_KINDS = [...new Set(ITEMS.flatMap((i) => i.artifacts))];
const VALID_BOM = JSON.stringify({ bomFormat: 'CycloneDX', components: [{ name: 'a' }], vulnerabilities: [] });

let tmp;
let spies;
let log;

function write(rel, content) {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function writeValidArtifacts() {
  for (const kind of USED_KINDS) write(ARTIFACT_PATHS[kind][0], VALID_BOM);
}

function summaryWith(checks = [], modules = ALL_MODULES) {
  return { results: modules.map((m) => ({ module: m, status: 'passed', checks })) };
}

function allItems(report) {
  return Object.values(report.scorecards).flatMap((s) => s.items);
}

function itemsWhere(report, predicate) {
  const ids = ITEMS.filter(predicate).map((i) => i.id);
  return allItems(report).filter((i) => ids.includes(i.id));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eu-readiness-'));
  log = { disclosureContact: { status: 'recorded' }, records: [{ status: 'recorded' }] };
  // The source resolves these lazily on each call, so spies give deterministic inputs.
  spies = [
    spyOn(complianceEvidence, 'bucketOf').mockImplementation((check) => check.bucket),
    spyOn(complianceEvidence, 'buildCraVulnerabilityHandlingLog').mockImplementation(() => log),
  ];
});

afterEach(() => {
  for (const s of spies) s.mockRestore();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('buildEuReadiness', () => {
  test('returns both scorecards with totals that add up', () => {
    const report = buildEuReadiness(null);
    expect(report.notice).toBe(NOTICE);
    expect(Object.keys(report.scorecards).sort()).toEqual([AI_ACT.key, CRA.key].sort());
    for (const sc of Object.values(report.scorecards)) {
      expect(sc.totals.items).toBe(sc.items.length);
      expect(STATES.reduce((n, s) => n + sc.totals[s], 0)).toBe(sc.items.length);
    }
  });

  test('never passes a module-fed or artifact-fed item without evidence', () => {
    const report = buildEuReadiness(null);
    const fed = itemsWhere(report, (i) => i.modules.length > 0 || i.artifacts.length > 0);
    expect(fed.length).toBeGreaterThan(0);
    for (const item of fed) {
      expect(item.state).toBe('NOT CHECKED');
      expect(item.reasons.length).toBeGreaterThan(0);
    }
  });

  test('passes every sourced item when all evidence is clean', () => {
    writeValidArtifacts();
    const report = buildEuReadiness(summaryWith(), { projectRoot: tmp });
    const sourced = itemsWhere(report, (i) => i.modules.length > 0 || i.artifacts.length > 0 || i.handling);
    for (const item of sourced) {
      expect(item.state).toBe('PASSED');
      expect(item.reasons).toEqual([]);
    }
  });

  test('treats skipped modules as not run', () => {
    writeValidArtifacts();
    const summary = { results: ALL_MODULES.map((m) => ({ module: m, status: 'skipped', checks: [] })) };
    const report = buildEuReadiness(summary, { projectRoot: tmp });
    for (const item of itemsWhere(report, (i) => i.modules.length > 0)) {
      expect(item.state).toBe('NOT CHECKED');
      expect(item.evidence.modulesRan).toEqual([]);
      expect(item.reasons.join(' ')).toContain('modules did not run');
    }
  });

  test('a blocking finding outranks modules that did not run', () => {
    for (const def of ITEMS.filter((i) => i.modules.length > 0)) {
      const first = def.modules[0];
      const summary = summaryWith([{ name: 'bad', bucket: 'blocking', file: 'a.js', line: 7 }], [first]);
      const item = allItems(buildEuReadiness(summary)).find((i) => i.id === def.id);
      expect(item.state).toBe('BLOCKED');
      expect(item.evidence.findings).toContainEqual({
        id: `${first}:bad`, module: first, file: 'a.js', line: 7, severity: 'blocking',
      });
    }
  });

  test('soft and warning findings are advisory, other buckets are ignored', () => {
    writeValidArtifacts();
    for (const bucket of ['soft', 'warning']) {
      const report = buildEuReadiness(summaryWith([{ name: 'w', bucket }]), { projectRoot: tmp });
      for (const item of itemsWhere(report, (i) => i.modules.length > 0)) {
        expect(item.state).toBe('ADVISORY');
        expect(item.evidence.findings[0].severity).toBe(bucket);
      }
    }
    const clean = buildEuReadiness(summaryWith([{ name: 'ok', bucket: 'passed' }]), { projectRoot: tmp });
    for (const item of allItems(clean)) expect(item.evidence.findings).toEqual([]);
  });

  test('passes the summary confidence threshold to bucketOf', () => {
    const check = { name: 'c', bucket: 'passed' };
    buildEuReadiness({ ...summaryWith([check]), confidenceThreshold: 0.8 });
    expect(complianceEvidence.bucketOf).toHaveBeenCalledWith(check, 0.8);
  });
});

describe('artifact validation', () => {
  const cases = [
    ['sbom', 'not json{', 'not valid JSON'],
    ['sbom', 'null', 'not a JSON object'],
    ['sbom', '{}', 'bomFormat is not CycloneDX'],
    ['sbom', '{"bomFormat":"CycloneDX","components":[]}', 'no components listed'],
    ['aibom', '{"bomFormat":"CycloneDX"}', 'no components array'],
    ['vex', '{"bomFormat":"CycloneDX"}', 'no vulnerabilities array'],
    ['signing', '  \n', 'file is empty'],
  ].filter(([kind]) => USED_KINDS.includes(kind));

  test('an artifact that is present but invalid is BLOCKED with the reason', () => {
    expect(cases.length).toBeGreaterThan(0);
    for (const [kind, content, reason] of cases) {
      const rel = ARTIFACT_PATHS[kind][0];
      const full = write(rel, content);
      const report = buildEuReadiness(summaryWith(), { projectRoot: tmp });
      for (const item of itemsWhere(report, (i) => i.artifacts.includes(kind))) {
        expect(item.state).toBe('BLOCKED');
        expect(item.reasons).toContain(`${rel}: ${reason}`);
      }
      fs.rmSync(full);
    }
  });

  test('does not follow a symlinked artifact', () => {
    const target = write('elsewhere/real-artifact', VALID_BOM);
    const kind = USED_KINDS[0];
    const link = path.join(tmp, ARTIFACT_PATHS[kind][0]);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    const report = buildEuReadiness(summaryWith(), { projectRoot: tmp });
    for (const item of itemsWhere(report, (i) => i.artifacts.includes(kind))) {
      const evidence = item.evidence.artifacts.find((a) => a.kind === kind);
      expect(evidence).toEqual({ kind, state: 'NOT CHECKED', source: null });
    }
  });
});

describe('vulnerability-handling evidence', () => {
  test('partial records are advisory', () => {
    writeValidArtifacts();
    log.records = [{ status: 'recorded' }, { status: 'partial' }];
    const report = buildEuReadiness(summaryWith(), { projectRoot: tmp });
    for (const item of itemsWhere(report, (i) => i.handling && i.handling !== 'contact')) {
      expect(item.state).toBe('ADVISORY');
    }
  });

  test('missing contact and records are NOT CHECKED', () => {
    writeValidArtifacts();
    log = { disclosureContact: { status: 'not checked', reason: 'no SECURITY.md' }, records: [] };
    const report = buildEuReadiness(summaryWith(), { projectRoot: tmp });
    for (const item of itemsWhere(report, (i) => Boolean(i.handling))) {
      expect(item.state).toBe('NOT CHECKED');
    }
  });
});

describe('renderEuReadinessMarkdown', () => {
  test('renders notice, headings, finding ids and placeholders', () => {
    const md = renderEuReadinessMarkdown({
      notice: 'N',
      scorecards: {
        x: {
          name: 'Act',
          regulation: 'Reg 1',
          items: [
            { id: 'A', cite: 'Art. 1', state: 'BLOCKED', reasons: ['r1', 'r2'], evidence: { findings: [{ id: 'm:a' }, { id: 'm:b' }] } },
            { id: 'B', cite: 'Art. 2', state: 'PASSED', reasons: [], evidence: { findings: [] } },
          ],
        },
      },
    });
    expect(md).toContain('_N_');
    expect(md).toContain('## Act (Reg 1)');
    expect(md).toContain('| A | Art. 1 | BLOCKED | m:a, m:b | r1; r2 |');
    expect(md).toContain('| B | Art. 2 | PASSED | — | — |');
  });
});

describe('runEuReadinessCommand', () => {
  function capture() {
    const out = [];
    const err = [];
    return { out, err, log: (s) => out.push(s), error: (s) => err.push(s) };
  }

  test('exits 2 when an explicit report is missing', () => {
    const io = capture();
    const code = runEuReadinessCommand([tmp, '--report', path.join(tmp, 'nope.json')], io);
    expect(code).toBe(2);
    expect(io.err[0]).toContain('file not found');
    expect(io.out).toEqual([]);
  });

  test('exits 2 when an explicit report is not valid JSON', () => {
    const io = capture();
    const code = runEuReadinessCommand([tmp, '--report', write('bad.json', '{')], io);
    expect(code).toBe(2);
    expect(io.err[0]).toContain('cannot read');
  });

  test('degrades with a notice when there is no default report', () => {
    const io = capture();
    expect(runEuReadinessCommand([tmp, '--json'], io)).toBe(0);
    expect(JSON.parse(io.out[0]).notice).toContain('No scan report was found');
  });

  test('uses a readable explicit report and emits JSON', () => {
    const io = capture();
    const file = write('scan.json', JSON.stringify(summaryWith()));
    expect(runEuReadinessCommand([tmp, '--report', file, '--json'], io)).toBe(0);
    expect(JSON.parse(io.out[0]).notice).toBe(NOTICE);
  });

  test('renders markdown by default', () => {
    const io = capture();
    expect(runEuReadinessCommand([tmp], io)).toBe(0);
    expect(io.out[0].startsWith('# EU readiness scorecards')).toBe(true);
  });
});
