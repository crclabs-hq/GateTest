'use strict';

// =============================================================================
// NodeGoat's planted vulnerabilities, judged one by one (2026-10-25).
//
// The duplicate fold lowered NodeGoat's count 41 -> 33 on purpose (one eval()
// reported by three modules is one defect). A floor that only counts could
// then hold while a planted vulnerability went quiet and an unrelated finding
// took its place, so reliability-corpus/nodegoat-planted.json lists every
// planted vulnerable line and the corpus requires each `expect: "blocks"`
// entry to be in the blocking COUNT (blocking, not folded away) at its own
// file and line. A missing one FAILS the corpus — in the shard
// (judgeRepo) and in the verdict (precision-verdict.js) — whatever the count.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const rw = require('../scripts/real-world-precision');
const { verdict } = require('../scripts/ops/precision-verdict');

const CORPUS = path.join(__dirname, '..', 'reliability-corpus');
const manifest = JSON.parse(fs.readFileSync(rw.MANIFEST, 'utf8'));
const goat = manifest.repos.find((r) => r.name === 'NodeGoat');
const planted = rw.loadPlanted(goat, CORPUS);
const judged = planted.filter((v) => v.expect === 'blocks');

/** A finding exactly as findingsFromReport shapes it. */
const finding = (module, rule, file, line, extra = {}) => ({ rule, confidence: 1, module, blocking: true, file, line, foldedInto: null, ...extra });

/** One counted finding per judged vulnerability, by its first listed rule. */
function allFiring() {
  return judged.map((v) => finding(v.rules[0].module, v.rules[0].rule, v.file, v.line));
}

describe('the checked-in planted list', () => {
  it('is NodeGoat\'s, read at the commit the manifest pins', () => {
    assert.equal(goat.planted, 'nodegoat-planted.json');
    const data = JSON.parse(fs.readFileSync(path.join(CORPUS, goat.planted), 'utf8'));
    assert.equal(data.repo, 'NodeGoat');
    assert.equal(data.sha, goat.sha);
  });

  it('judges the nineteen vulnerabilities measured to block, each on its own line', () => {
    assert.deepEqual(judged.map((v) => v.id), [
      'a1-ssjs-eval-pretax', 'a1-ssjs-eval-aftertax', 'a1-ssjs-eval-roth',
      'a1-nosql-where-threshold', 'a3-xss-autoescape-off', 'a4-idor-userid-from-params',
      'a10-open-redirect-learn', 'redos-bank-routing', 'ssrf-research-url',
      // promoted from recall gaps 2026-10-25 (tests/recall-nodegoat-gaps.test.js)
      'a1-log-injection-username', 'a2-plaintext-password-stored', 'a2-plaintext-password-compared',
      'a2-session-not-regenerated', 'a2-weak-password-policy',
      // promoted back 2026-10-27 on a repository fact (GT-F.17, tests/recall-nodegoat-f17.test.js)
      'a3-session-cookie-flags', 'a6-insecure-http',
      'a7-benefits-get-no-admin-check', 'a7-benefits-post-no-admin-check',
      // added 2026-10-27 beside the dependency line, which stays a gap
      'a9-marked-sanitize-option',
    ]);
    const lines = new Set(judged.map((v) => `${v.file}:${v.line}`));
    assert.equal(lines.size, judged.length, 'two planted entries on one line would let one finding prove both');
  });

  it('every id is unique, and every recall gap says what fires there today', () => {
    assert.equal(new Set(planted.map((v) => v.id)).size, planted.length);
    for (const v of planted.filter((x) => x.expect === 'not-blocking')) assert.ok(v.today, `${v.id} needs a "today" note`);
  });

  it('the floor was raised by the promoted gaps, lowered by the two cleartext demotions, with each reason recorded, and is backed by the per-vulnerability check', () => {
    assert.equal(goat.minBlocking, 41);
    assert.match(goat.floorReason, /2026-11-25.*lowered 42 -> 41.*docker-compose\.yml:8.*19 of 19 planted/);
    assert.match(goat.floorReason, /rollups no longer count as a second blocking unit \(PR 7639\).*43 -> 42/);
    assert.match(goat.floorReason, /raised 40 -> 43/);
    assert.match(goat.floorReason, /load balancer/);
    assert.match(goat.floorReason, /33 -> 42/);
    assert.match(goat.floorReason, /duplicate fold/);
    assert.match(goat.floorReason, /planted vulnerabilit/);
  });

  it('the one recall gap left open is the vulnerable dependency line, with its reason; the cleartext pair and the code that trusts marked\'s sanitiser are judged, none dropped silently', () => {
    const open = planted.filter((v) => v.expect === 'not-blocking');
    assert.deepEqual(open.map((v) => v.id), ['a9-marked-xss-dependency']);
    assert.match(open[0].today, /advisory database/);
    assert.match(open[0].today, /a9-marked-sanitize-option/);
    // the promoted ones say what proof moved them, and the entries they came from are still present
    for (const id of ['a3-session-cookie-flags', 'a6-insecure-http', 'a9-marked-sanitize-option']) {
      const v = planted.find((x) => x.id === id);
      assert.ok(v && v.expect === 'blocks' && /2026-10-27/.test(v.promoted), id);
    }
    assert.deepEqual(planted.filter((v) => /^(?:a3-session-cookie-flags|a6-insecure-http)$/.test(v.id)).map((v) => v.rules[0].rule),
      ['cookie-sec:js-session-cleartext', 'cookie-sec:js-session-cleartext-listener']);
  });
});

describe('plantedPresence / judgeRepo — per-vulnerability recall', () => {
  it('all planted vulnerabilities firing → ok', () => {
    const findings = allFiring();
    const v = rw.judgeRepo({ ...goat, minBlocking: judged.length }, { blocking: findings.length, findings, planted });
    assert.equal(v.ok, true, v.failure);
    assert.equal(v.planted.present.length, judged.length);
    assert.deepEqual(v.planted.missing, []);
  });

  it('ONE planted vulnerability gone FAILS — even when the count still clears the floor', () => {
    const findings = allFiring().filter((f) => !(f.file === 'app/routes/research.js' && f.line === 16));
    // an unrelated finding takes its place: the count is unchanged
    findings.push(finding('accessibility', 'a11y:input-label', 'app/views/x.html', 3));
    const v = rw.judgeRepo({ ...goat, minBlocking: 1 }, { blocking: findings.length, findings, planted });
    assert.equal(v.ok, false);
    assert.match(v.failure, /ssrf-research-url \(app\/routes\/research\.js:16/);
    assert.deepEqual(v.planted.missing.map((x) => x.id), ['ssrf-research-url']);
  });

  it('the right rule on ANOTHER line does not prove the vulnerability', () => {
    const findings = allFiring().map((f) => (f.line === 59 ? { ...f, line: 60 } : f));
    assert.deepEqual(rw.plantedPresence(planted, findings).missing.map((x) => x.id), ['redos-bank-routing']);
  });

  it('another rule on the right line does not prove it', () => {
    const findings = allFiring().map((f) => (f.line === 72 ? { ...f, module: 'codeQuality', rule: 'quality:console.log/debug/info found' } : f));
    assert.deepEqual(rw.plantedPresence(planted, findings).missing.map((x) => x.id), ['a10-open-redirect-learn']);
  });

  it('a report that was FOLDED away does not prove it on its own — the counted primary must be there', () => {
    // contributions.js:32 with only codeQuality's report, folded into a
    // primary that is not present: not in the count, so not present
    const findings = allFiring().filter((f) => f.line !== 32 || f.file !== 'app/routes/contributions.js');
    findings.push(finding('codeQuality', 'quality:eval() usage detected', 'app/routes/contributions.js', 32, { foldedInto: 'crossFileTaint:taint:sink:eval:app/routes/contributions.js:32' }));
    assert.deepEqual(rw.plantedPresence(planted, findings).missing.map((x) => x.id), ['a1-ssjs-eval-pretax']);
  });

  it('control: after the fold, the eval line is proven by the counted primary while the other two reports are folded', () => {
    const file = 'app/routes/contributions.js';
    const findings = allFiring().filter((f) => f.file !== file);
    for (const line of [32, 33, 34]) {
      const primary = `crossFileTaint:taint:sink:eval:${file}:${line}`;
      findings.push(finding('crossFileTaint', 'taint:sink:eval', file, line));
      findings.push(finding('security', 'security:eval()', file, line, { foldedInto: primary }));
      findings.push(finding('codeQuality', 'quality:eval() usage detected', file, line, { foldedInto: primary }));
    }
    const r = rw.plantedPresence(planted, findings);
    assert.deepEqual(r.missing, []);
  });

  it('a soft (non-blocking) report does not prove it', () => {
    const findings = allFiring().map((f) => (f.line === 137 ? { ...f, blocking: false, confidence: 0.4 } : f));
    assert.deepEqual(rw.plantedPresence(planted, findings).missing.map((x) => x.id), ['a3-xss-autoescape-off']);
  });

  it('report unreadable → not judged: the repo is NOT CHECKED, never a pass', () => {
    assert.equal(rw.plantedPresence(planted, null), null);
    const v = rw.judgeRepo({ name: 'X', maxBlocking: 99 }, { blocking: 3, findings: null, planted });
    assert.equal(v.unjudged, true);
    assert.equal(v.ok, false);
  });
});

describe('loadPlanted — fails closed', () => {
  const tmpDir = (files) => {
    const d = fs.mkdtempSync(path.join(require('os').tmpdir(), 'gt-planted-'));
    for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(d, n), typeof c === 'string' ? c : JSON.stringify(c));
    return d;
  };
  const good = { repo: 'G', sha: 'abc', vulns: [{ id: 'x', file: 'a.js', line: 1, expect: 'blocks', rules: [{ module: 'm', rule: 'r' }] }] };

  it('a repo without a planted list → null', () => {
    assert.equal(rw.loadPlanted({ name: 'G', sha: 'abc' }, CORPUS), null);
  });

  for (const [why, data, re] of [
    ['pinned to another commit', { ...good, sha: 'def' }, /re-read the planted lines/],
    ['another repo\'s list', { ...good, repo: 'H' }, /not G/],
    ['a judged entry without rules', { ...good, vulns: [{ ...good.vulns[0], rules: [] }] }, /malformed/],
    ['a line that is not a positive integer', { ...good, vulns: [{ ...good.vulns[0], line: '1' }] }, /malformed/],
    ['an unknown expect', { ...good, vulns: [{ ...good.vulns[0], expect: 'maybe' }] }, /malformed/],
    ['nothing judged', { ...good, vulns: [{ id: 'y', file: 'a.js', line: 1, expect: 'not-blocking' }] }, /no entry is judged/],
  ]) {
    it(`throws on ${why}`, () => {
      const d = tmpDir({ 'p.json': data });
      try {
        assert.throws(() => rw.loadPlanted({ name: 'G', sha: 'abc', planted: 'p.json' }, d), re);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    });
  }

  it('throws on a missing file', () => {
    assert.throws(() => rw.loadPlanted({ name: 'G', sha: 'abc', planted: 'nope.json' }, CORPUS));
  });
});

describe('precision-verdict — a planted vulnerability that stopped firing is a FAIL', () => {
  const m = { repos: [{ name: 'NodeGoat', sha: 's', minBlocking: 5, planted: 'nodegoat-planted.json' }] };
  const shard = (row) => [{ file: 'shard-1.json', json: { shard: { index: 1, of: 1 }, expected: ['NodeGoat'], repos: [row], failures: [], complete: true } }];
  const row = (planted, ok) => ({ name: 'NodeGoat', sha: 's', blocking: 33, floor: 5, ok, ...(planted ? { planted } : {}) });

  it('all present → GREEN', () => {
    const v = verdict({ manifest: m, shards: shard(row({ present: ['a'], missing: [] }, true)) });
    assert.equal(v.ok, true, JSON.stringify(v));
  });

  it('one missing → RED with the id named, though the count clears the floor', () => {
    const v = verdict({ manifest: m, shards: shard(row({ present: [], missing: [{ id: 'ssrf-research-url', file: 'app/routes/research.js', line: 16 }] }, false)) });
    assert.equal(v.ok, false);
    assert.equal(v.rows[0].state, 'FAIL');
    assert.match(v.failures.join('\n'), /ssrf-research-url \(app\/routes\/research\.js:16\)/);
    assert.deepEqual(v.problems, [], 'the shard and the verdict agree it failed');
  });

  it('a row without the planted judgement (an older script) → NOT CHECKED, never GREEN', () => {
    const v = verdict({ manifest: m, shards: shard(row(null, true)) });
    assert.equal(v.ok, false);
    assert.equal(v.rows[0].state, 'NOT CHECKED');
  });
});
