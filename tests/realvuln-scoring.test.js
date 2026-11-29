'use strict';

// RealVuln answer key (ADR-034 section 2, tier 1): the label parsing and the published matching
// rule (same file, a CWE the entry accepts, line within 10 of its range), on a few-line fixture of
// the label format (tests/fixtures/realvuln, Apache-2.0, Kolega.ai; see its NOTICE.md). No network.
// Control pair: a line, a file or a CWE just outside the window is NOT a match; just inside is.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const R = require('../scripts/lib/realvuln-scoring');
const L = require('../scripts/lib/realvuln-load');
const { makeTempDir } = require('./helpers/tmp-dir');

const gt = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'realvuln', 'ground-truth.sample.json'), 'utf8'));
const VIEWS = 'badguys/vulnerable/views.py';
const parsed = R.parseGroundTruth(gt);
const entry = (id) => parsed.entries.find((e) => e.id === id);
const at = (file, line, ...cwes) => ({ file, line, cwes: new Set(cwes) });

describe('RealVuln label parsing', () => {
  it('reads CWEs, locations, the scoring flag and counts a malformed row instead of dropping it silently', () => {
    assert.equal(parsed.entries.length, 6);
    assert.equal(parsed.malformed, 1);
    assert.deepEqual([...entry('s-001').cwes].sort(), ['22', '23', '36', '73']);
    assert.equal(entry('s-004').scored, false);
    assert.equal(entry('s-003').vulnerable, false);
    assert.equal(entry('s-005').places.length, 2);
  });
});

describe('the +-10 line window and the CWE match', () => {
  it('a single-line label matches 10 lines either side, not 11', () => {
    const e = entry('s-001');
    for (const line of [32, 42, 52]) assert.equal(R.matches(at(VIEWS, line, '22'), e), true, `line ${line}`);
    for (const line of [31, 53]) assert.equal(R.matches(at(VIEWS, line, '22'), e), false, `line ${line}`);
  });

  it('a ranged label extends the window from its end line', () => {
    const e = entry('s-002');
    assert.equal(R.matches(at(VIEWS, 62, '94'), e), true);
    assert.equal(R.matches(at(VIEWS, 86, '94'), e), true);
    assert.equal(R.matches(at(VIEWS, 61, '94'), e), false);
    assert.equal(R.matches(at(VIEWS, 87, '94'), e), false);
  });

  it('the CWE must be one the entry accepts: 95 is accepted for s-002, 22 is not', () => {
    assert.equal(R.matches(at(VIEWS, 72, '95'), entry('s-002')), true);
    assert.equal(R.matches(at(VIEWS, 72, '22'), entry('s-002')), false);
  });

  it('the file must be the same, and an acceptable location in another file counts', () => {
    assert.equal(R.matches(at('other.py', 42, '22'), entry('s-001')), false);
    assert.equal(R.matches(at('badguys/b.py', 305, '79'), entry('s-005')), true);
    assert.equal(R.matches(at('badguys/b.py', 312, '79'), entry('s-005')), false);
  });

  it('a finding with no line cannot be compared and is not penalised (upstream rule)', () => {
    assert.equal(R.lineWithin(null, 42, 42), true);
    assert.equal(R.lineWithin(900, 42, 42), false);
  });
});

describe('matchRule: assignment, traps and non-scoring entries', () => {
  const entries = parsed.entries;
  const f = (line, file = VIEWS) => ({ file, line });

  it('one finding consumes one entry: a second finding on the same entry is a false positive', () => {
    const m = R.matchRule([f(42), f(43)], entries, new Set(['22']));
    assert.deepEqual([...m.tp], ['s-001']);
    assert.equal(m.fp.length, 1);
  });

  it('a finding on a labelled trap is counted as a trap hit, never a true positive', () => {
    const m = R.matchRule([f(121)], entries, new Set(['89']));
    assert.equal(m.tp.size, 0);
    assert.deepEqual([...m.trap], ['s-003']);
  });

  it('a finding that lands on a non-scoring entry is withheld, not a false positive', () => {
    const m = R.matchRule([f(205)], entries, new Set(['639']));
    assert.equal(m.withheld, 1);
    assert.equal(m.fp.length, 0);
  });

  it('a finding on a labelled file matching nothing is a false positive (control: the same line in-window is not)', () => {
    assert.equal(R.matchRule([f(300)], entries, new Set(['22'])).fp.length, 1);
    assert.equal(R.matchRule([f(50)], entries, new Set(['22'])).fp.length, 0);
  });
});

describe('scoreRepos: per-rule and per-CWE numbers over the fixture', () => {
  const map = {
    cweRules: { 22: ['security:path'], 94: ['python:exec'], 89: ['security:sql'], 79: ['security:xss'] },
    cweParents: {}, cweNames: { 22: 'Path traversal' },
  };
  const findings = [
    { file: VIEWS, line: 44, rule: 'security:path' }, // TP for s-001
    { file: VIEWS, line: 73, rule: 'python:exec' }, // TP for s-002
    { file: VIEWS, line: 119, rule: 'security:sql' }, // lands on the trap s-003
    { file: 'badguys/a.py', line: 400, rule: 'security:xss' }, // matches nothing: FP, and s-005 stays missed
    { file: VIEWS, line: 10, rule: 'unmapped:rule' }, // a rule the map does not score is ignored
  ];
  const out = R.scoreRepos([{ gt, findings }], map, () => ['security:', 'python:']);
  const rule = (id) => out.rules.find((r) => r.rule === id);
  const cwe = (id) => out.cwes.find((c) => c.cwe === id);

  it('counts TP / FP / FN / TN per rule', () => {
    assert.deepEqual([rule('security:path').tp, rule('security:path').fp, rule('security:path').fn], [1, 0, 0]);
    assert.deepEqual([rule('security:sql').tp, rule('security:sql').fp, rule('security:sql').tn], [0, 1, 0]);
    assert.deepEqual([rule('security:xss').tp, rule('security:xss').fp, rule('security:xss').fn], [0, 1, 1]);
    assert.equal(out.rules.some((r) => r.rule === 'unmapped:rule'), false);
  });

  it('recall per CWE, and a CWE no rule maps to is not checked (never a zero-recall pass)', () => {
    assert.equal(cwe('22').recall, 1);
    assert.equal(cwe('79').recall, 0);
    assert.equal(cwe('307').status, 'not checked');
    assert.equal(cwe('307').recall, null);
    assert.equal(out.totals.notCheckedCwes, 1);
    assert.equal(out.totals.notCheckedVulnerable, 1);
  });
});

describe('subset selection and the pinned ground-truth hash', () => {
  const repos = ['a', 'b', 'c', 'd', 'e'].map((slug, i) => ({ slug, gt: { language: i === 4 ? 'go' : 'java', loc: i === 3 ? 90000 : 1000, findings: [{ is_vulnerable: true }] } }));
  const opts = { max: 2, maxLoc: 60000, seed: 'x', languages: ['java'] };

  it('is deterministic, drops oversized and unsupported-language repos, and honours the cap', () => {
    const one = L.selectSubset(repos, opts).map((r) => r.slug);
    assert.deepEqual(one, L.selectSubset([...repos].reverse(), opts).map((r) => r.slug));
    assert.equal(one.length, 2);
    assert.equal(one.some((s) => s === 'd' || s === 'e'), false);
  });

  it('a different seed picks a different order over the same repositories', () => {
    const wide = { ...opts, max: 3 };
    assert.notDeepEqual(L.selectSubset(repos, wide).map((r) => r.slug), L.selectSubset(repos, { ...wide, seed: 'y' }).map((r) => r.slug));
  });

  it('the hash covers the sorted whole path, so "a-b/x" precedes "a/x" as upstream globs it', () => {
    const dir = makeTempDir('rv-hash-');
    {
      for (const s of ['a', 'a-b']) { fs.mkdirSync(path.join(dir, 'ground-truth', s), { recursive: true }); fs.writeFileSync(path.join(dir, 'ground-truth', s, 'ground-truth.json'), `{"s":"${s}"}`); }
      const want = require('node:crypto').createHash('sha256');
      for (const rel of ['ground-truth/a-b/ground-truth.json', 'ground-truth/a/ground-truth.json']) { want.update(Buffer.from(`${rel}\n`)); want.update(fs.readFileSync(path.join(dir, rel))); }
      assert.equal(L.groundTruthHash(dir), `sha256:${want.digest('hex')}`);
    }
  });
});

// CWE-321 / CWE-259 are answered only by the kind of finding that IS that class (map.json cweKinds);
// a generic token or API-key finding answers CWE-798 only. Control pair: the same line, a different kind.
describe('the narrowed hard-coded key and password mapping', () => {
  const MAP = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'reliability-corpus', 'answer-keys', 'map.json'), 'utf8'));
  const label = (id, cwe, line) => ({ id, is_vulnerable: true, primary_cwe: `CWE-${cwe}`, acceptable_cwes: [`CWE-${cwe}`], file: 'app/crypto.js', location: { start_line: line, end_line: line } });
  const key = { repo_id: 'r', language: 'javascript', findings: [label('k', 321, 10), label('p', 259, 100), label('c', 798, 200)] };
  const found = (rule, kind, line) => R.scoreRepos([{ gt: key, findings: [{ file: 'app/crypto.js', line, rule, kind }] }], MAP, () => null).cwes
    .filter((c) => c.tp > 0).map((c) => c.cwe).sort();

  it('a generic token or API-key finding counts for CWE-798 only, never 321 or 259', () => {
    for (const kind of ['Token', 'API Key', 'Hardcoded Secret/Token', null]) {
      assert.deepEqual(found('secrets', kind, 10), [], `${kind} near a 321 label`);
      assert.deepEqual(found('secrets', kind, 100), [], `${kind} near a 259 label`);
      assert.deepEqual(found('secrets', kind, 200), ['798'], `${kind} near a 798 label`);
    }
  });

  it('committed private-key material counts for CWE-321, and a password-shaped credential for CWE-259', () => {
    assert.deepEqual(found('secrets', 'Private Key', 10), ['321']);
    assert.deepEqual(found('security:secret', 'Private Key', 10), ['321']);
    assert.deepEqual(found('secrets', 'Password/Secret', 100), ['259']);
    assert.deepEqual(found('security:secret', 'Hardcoded Secret/Password/Token', 100), ['259']);
  });

  it('a literal passed as a JWT signing secret (the key in a crypto call) counts for CWE-321, whatever its kind', () => {
    assert.deepEqual(found('security:jwt-hardcoded-secret', null, 10), ['321']);
    assert.deepEqual(found('security:jwt-hardcoded-secret', null, 200), []);
  });

  it('findingCwes narrows per finding and leaves an unlisted CWE answering every finding', () => {
    const scope = new Set(['321', '259', '798']);
    assert.deepEqual([...R.findingCwes(MAP, 'secrets', scope, 'Token')], ['798']);
    assert.deepEqual([...R.findingCwes(MAP, 'secrets', scope, 'Private Key')].sort(), ['321', '798']);
  });
});
