// =============================================================================
// THE FREE SCAN'S GRADE IS THE GATE'S RULE — blocking findings set it.
// =============================================================================
// Measured 2026-09-22 on gatetest.io: a free scan of expressjs/express showed
// "Grade F, 0/100 HEALTH SCORE, 71 issues found" where every one of the 71 was
// a WARNING (legacy `var`, console.log in examples/*.js). The same repository
// sits at 0 blocking findings in the homepage precision table, and the gate
// would have passed it. Two surfaces, two answers.
//
// The control pair this file exists for (Doctrine #3):
//   positive — 1 blocking finding grades BELOW the non-failing band
//   negative — 71 warnings and no blocking findings stay INSIDE it
//
// It also pins the result header fields a reader needs to reproduce a scan
// (Doctrine #6: say what was not checked) and the one-definition rule — the
// two free-scan routes must import the grade, not re-derive it.
// =============================================================================
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const GRADE = require('../website/app/lib/scan-grade.js');
const { scoreToGrade } = require('../website/app/lib/health-score.js');

const FREE_SCAN_ROUTES = [
  'website/app/api/playground/scan/route.ts',
  'website/app/api/playground/scan/stream/route.ts',
];

const {
  computeScanGrade,
  normaliseCounts,
  describeScanScope,
  formatResultHeader,
  computeCoverage,
  coverageQualifier,
  formatDurationHeadline,
  NON_FAILING_SCORE,
  WARNING_PENALTY_CAP,
} = GRADE;
const { countBands } = require('../website/app/lib/severity-map.js');

/** The modules a free run reports: all ran. */
const RAN = [
  { name: 'syntax', status: 'passed' },
  { name: 'secrets', status: 'passed' },
  { name: 'codeQuality', status: 'failed' },
];

/** The grade from band counts (the severity map's answer), as both routes call it. */
function grade(counts, modules = RAN) {
  return computeScanGrade({ modules, counts });
}

/** The express shape: 71 findings, every one a warning, none blocking. */
const EXPRESS_LIKE = { blocking: 0, held: 0, warning: 71, info: 0 };

describe('free-scan grade — blocking findings set the grade', () => {
  it('control pair: 0 blocking + 71 warnings stays in the non-failing band; 1 blocking drops below it', () => {
    const warningsOnly = grade(EXPRESS_LIKE);
    assert.strictEqual(warningsOnly.blocking, 0, 'express-like results have no blocking findings');
    assert.strictEqual(warningsOnly.warnings, 71, 'all 71 findings are warnings');
    assert.ok(
      warningsOnly.score >= NON_FAILING_SCORE,
      `71 warnings must not fail: got ${warningsOnly.score}/100 (${warningsOnly.grade})`
    );
    assert.ok(
      ['A', 'B'].includes(warningsOnly.grade),
      `expected B or better with no blocking findings, got ${warningsOnly.grade}`
    );

    // The positive control: one blocking finding.
    const oneBlocking = grade({ blocking: 1, held: 0, warning: 0, info: 0 });
    assert.strictEqual(oneBlocking.blocking, 1);
    assert.ok(
      oneBlocking.score < NON_FAILING_SCORE,
      `1 blocking finding must fail: got ${oneBlocking.score}/100 (${oneBlocking.grade})`
    );
    assert.ok(
      warningsOnly.score > oneBlocking.score,
      'a warning-only result must never grade worse than a blocking one'
    );
  });

  it('control pair: a held error (shown, not enforced) never fails the grade; the same error enforced does', () => {
    const held = grade({ blocking: 0, held: 1, warning: 0, info: 0 });
    const enforced = grade({ blocking: 1, held: 0, warning: 0, info: 0 });
    assert.ok(held.score >= NON_FAILING_SCORE, `a held error must not fail: ${held.score}/100`);
    assert.ok(enforced.score < NON_FAILING_SCORE, `an enforced error must fail: ${enforced.score}/100`);
    assert.strictEqual(held.held, 1);
    assert.match(held.countLabel, /1 error not blocking/, 'the held error is named, never folded into "warnings"');
  });

  it('warnings alone can never reach the failing band, at any count', () => {
    for (const count of [1, 10, 71, 500, 100000]) {
      const v = grade({ blocking: 0, held: 0, warning: count, info: 0 });
      assert.strictEqual(v.blocking, 0, `${count} warnings produced a blocking count`);
      assert.ok(
        v.score >= 100 - WARNING_PENALTY_CAP,
        `${count} warnings cost more than the cap: ${v.score}/100`
      );
      assert.ok(v.score >= NON_FAILING_SCORE, `${count} warnings fell out of the non-failing band`);
    }
  });

  it('both numbers are always in the label a reader sees', () => {
    assert.strictEqual(grade(EXPRESS_LIKE).countLabel, '0 blocking · 71 warnings');
    assert.strictEqual(grade({ blocking: 1, held: 0, warning: 0, info: 0 }).countLabel, '1 blocking · 0 warnings');
    assert.strictEqual(grade({ blocking: 0, held: 0, warning: 2, info: 3 }).countLabel, '0 blocking · 2 warnings · 3 info');
  });

  it('severity is the severity map\'s, per finding — the grade keeps no table of module severities', () => {
    // Before 2026-10-15 this file exported `severityForModule` (codeQuality →
    // warning, secrets → error): one console.log was a warning on /playground,
    // info on the preview and an error in the CLI.
    assert.strictEqual(GRADE.severityForModule, undefined, 'the per-module severity table is gone');
    assert.strictEqual(GRADE.SEVERITY_BY_MODULE, undefined, 'the per-module severity table is gone');
    const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/scan-grade.js'), 'utf8');
    assert.doesNotMatch(src, /codeQuality:\s*'warning'|secrets:\s*'error'/, 'no module-name → severity literal');
    // The counts the grade reads come from countBands over engine findings.
    const counts = countBands([
      { severity: 'error', blocking: true },
      { severity: 'error', blocking: false },
      { severity: 'warning' },
      { severity: 'info' },
    ]);
    const v = grade(counts);
    assert.deepStrictEqual([v.blocking, v.held, v.warnings, v.info], [1, 1, 1, 1]);
  });

  it('skipped modules contribute nothing, and a scan with no module result is "not checked"', () => {
    const skipped = grade({ blocking: 0, held: 0, warning: 0, info: 0 }, [{ name: 'lint', status: 'skipped' }]);
    assert.strictEqual(skipped.notChecked, true, 'an all-skipped scan is the third state');
    assert.strictEqual(skipped.score, null, 'not-checked has no score');
    assert.notStrictEqual(skipped.grade, 'F', 'not checked must never print as F');
    assert.strictEqual(grade(EXPRESS_LIKE, []).notChecked, true);
    assert.strictEqual(computeScanGrade(undefined).notChecked, true, 'no input is not checked, never a crash');
  });

  it('the letter scale is health-score.js, not a second copy', () => {
    for (const warnings of [0, 3, 71, 900]) {
      for (const blocking of [0, 1, 4, 20]) {
        const v = grade({ blocking, held: 0, warning: warnings, info: 0 });
        assert.strictEqual(
          v.grade,
          scoreToGrade(v.score),
          `grade for ${blocking} blocking / ${warnings} warnings did not come from scoreToGrade`
        );
      }
    }
  });

  it('counts sum to the total findings reported', () => {
    const counts = normaliseCounts({ blocking: 2, held: 1, warning: 71, info: 4 });
    assert.strictEqual(counts.total, 78);
    assert.strictEqual(counts.blocking + counts.held + counts.warnings + counts.info, counts.total);
  });
});

describe('free-scan result header — a reader can reproduce the run', () => {
  it('names the repo, the 7-char sha, the scan time and the report id', () => {
    const header = formatResultHeader({
      repoSlug: 'expressjs/express',
      commitSha: '4f1e2ab9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3',
      branch: 'master',
      scannedAt: '2026-09-22T09:14:03.000Z',
      scanId: 'scn_0123456789abcdef01',
    });
    assert.match(header, /^expressjs\/express @ 4f1e2ab \(master\)/);
    assert.ok(header.includes('scanned 2026-09-22T09:14:03.000Z'), header);
    assert.ok(header.includes('report scn_0123456789abcdef01'), header);
    assert.ok(!header.includes('4f1e2ab9c8'), 'the sha is abbreviated to 7 chars');
  });

  it('says the sha was not resolved rather than inventing one', () => {
    const header = formatResultHeader({ repoSlug: 'owner/repo', commitSha: null, scannedAt: null, scanId: null });
    assert.ok(header.includes('commit not resolved'), header);
    assert.ok(header.includes('scan time not recorded'), header);
    assert.ok(header.includes('report id not issued'), header);
  });

  it('rejects a sha-shaped value that is not a sha', () => {
    const header = formatResultHeader({ repoSlug: 'owner/repo', commitSha: 'HEAD', scanId: 'scn_x' });
    assert.ok(header.includes('commit not resolved'), header);
  });
});

describe('free-scan scope label — the numbers say what actually ran', () => {
  it('names the file count, the read mechanism and both timings', () => {
    const label = describeScanScope({
      filesAnalysed: 50,
      filesInRepo: 1247,
      source: 'archive-anonymous',
      engineMs: 100,
      fetchMs: 1400,
    });
    assert.ok(label.includes('scanned 50 of 1,247 files'), label);
    assert.ok(label.includes('no clone'), label);
    assert.ok(label.includes('1.4s fetch'), label);
    assert.ok(label.includes('0.1s engine time'), label);
  });

  it('never lets a read read as a clone, for any source', () => {
    for (const source of ['archive', 'archive-anonymous', 'api', 'gitlab-archive', 'something-new']) {
      const label = describeScanScope({ filesAnalysed: 1, filesInRepo: 2, source, engineMs: 1, fetchMs: 1 });
      assert.ok(label.includes('(no clone)'), `${source}: ${label}`);
      // "(no clone)" is the only place the word may appear.
      assert.strictEqual(
        label.split('clone').length - 1,
        1,
        `${source} mentions a clone more than once: ${label}`
      );
    }
  });

  it('says when the file cap truncated the read', () => {
    const label = describeScanScope({ filesAnalysed: 50, filesInRepo: 4000, source: 'api', truncated: true });
    assert.ok(label.includes('file cap reached'), label);
  });
});

describe('one definition, imported (Doctrine #4)', () => {
  const ROUTES = [
    'website/app/api/playground/scan/route.ts',
    'website/app/api/playground/scan/stream/route.ts',
  ];

  it('neither free-scan route carries its own grade maths', () => {
    for (const rel of ROUTES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(
        /scan-grade/.test(src),
        `${rel} must import the shared grade`
      );
      assert.ok(
        !/function computeHealthScore/.test(src),
        `${rel} still defines its own score function`
      );
      assert.ok(
        !/grade = "B"|grade = 'B'/.test(src),
        `${rel} still carries an inline letter scale`
      );
    }
  });

  it('neither free-scan route carries its own severity map, or asks a module for one', () => {
    for (const rel of ROUTES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(!/const MODULE_SEVERITY\b/.test(src), `${rel} still defines a second severity map`);
      assert.ok(!/severityForModule/.test(src), `${rel} still stamps a per-module severity on findings`);
      assert.ok(/freeSuiteResultFindings\(/.test(src), `${rel} must shape findings through the one free-suite entry point`);
    }
  });

  it('the free-scan result carries the reproducibility fields', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website/app/api/playground/scan/stream/route.ts'), 'utf8');
    for (const field of ['scanId', 'scannedAt', 'commitSha', 'branch', 'resultHeader', 'scopeLabel', 'blockingCount', 'warningCount']) {
      assert.ok(new RegExp(`\\b${field}\\b`).test(src), `stream route does not emit ${field}`);
    }
  });

  it('both free-scan routes pass the sha resolver\'s reason through to the result header', () => {
    for (const rel of ROUTES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(/shaReason/.test(src), `${rel} does not pass shaReason to formatResultHeader`);
    }
  });
});

// =============================================================================
// N1/F2 — a sha that did not resolve says WHY, not just "not resolved"
// =============================================================================
// Tallrig re-walk 2026-09-22: three consecutive scans of a public repo all
// showed a bare "commit not resolved" — resolveBaseBranchSha (gluecron-client)
// swallowed every failure (rate-limited, 404, no token, timeout) into the same
// null with no reason attached, so there was nothing honest left to print.
// =============================================================================
describe('free-scan result header — the sha resolver\'s reason is never dropped (N1/F2)', () => {
  it('control pair: a resolved sha shows it; a resolver reason shows instead of a bare null', () => {
    const resolved = formatResultHeader({
      repoSlug: 'expressjs/express',
      commitSha: '4f1e2ab9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3',
      branch: 'main',
      scannedAt: '2026-09-22T09:00:00.000Z',
      scanId: 'scn_a',
    });
    assert.ok(resolved.includes('@ 4f1e2ab'), resolved);
    assert.ok(!resolved.includes('not resolved'), resolved);

    const rateLimited = formatResultHeader({
      repoSlug: 'expressjs/express',
      commitSha: null,
      shaReason: 'GitHub rate-limited or forbade the request (403)',
      branch: null,
      scannedAt: '2026-09-22T09:00:00.000Z',
      scanId: 'scn_b',
    });
    assert.ok(rateLimited.includes('commit not resolved'), rateLimited);
    assert.ok(
      rateLimited.includes('GitHub rate-limited or forbade the request (403)'),
      `expected the 403 reason in the header, got: ${rateLimited}`
    );
  });

  it('still says "commit not resolved" with no reason (back-compat with links minted before this fix)', () => {
    const header = formatResultHeader({ repoSlug: 'owner/repo', commitSha: null, scannedAt: null, scanId: null });
    assert.ok(header.includes('commit not resolved'), header);
    assert.ok(!header.includes('undefined') && !header.includes('null'), header);
  });
});

// =============================================================================
// N2 — the coverage fraction is ONE definition, and a partial read says so
// everywhere the result is read (Doctrine #1/#4/#6)
// =============================================================================
describe('coverage fraction — one definition, and the qualifier only appears when partial (N2)', () => {
  it('control pair: full coverage carries no qualifier; partial coverage always does', () => {
    const full = computeCoverage(214, 214);
    assert.strictEqual(full.partial, false);
    assert.strictEqual(coverageQualifier(full), '');

    const partial = computeCoverage(50, 214);
    assert.strictEqual(partial.partial, true);
    assert.strictEqual(coverageQualifier(partial), ' on 50 of 214 files');

    const summaryWithQualifier = 'Grade B — no blocking findings.' + coverageQualifier(partial);
    assert.ok(summaryWithQualifier.includes('on 50 of 214 files'), summaryWithQualifier);
    const summaryWithoutQualifier = 'Grade A — no findings from the modules that ran.' + coverageQualifier(full);
    assert.ok(!summaryWithoutQualifier.includes(' on '), summaryWithoutQualifier);
  });

  it('an unknown total is never called partial — that would be a guess', () => {
    const unknown = computeCoverage(50, 0);
    assert.strictEqual(unknown.partial, false, 'a zero/unknown total must not be read as 100% coverage');
    assert.strictEqual(coverageQualifier(unknown), '');
  });

  it('both free-scan routes call the shared computeCoverage/coverageQualifier and surface {scanned, total, partial}', () => {
    for (const rel of FREE_SCAN_ROUTES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(/computeCoverage/.test(src), `${rel} does not call the shared computeCoverage`);
      assert.ok(/coverageQualifier/.test(src), `${rel} does not call the shared coverageQualifier`);
      assert.ok(/scanned:\s*coverage\.scanned/.test(src), `${rel} does not emit coverage.scanned`);
      assert.ok(/total:\s*coverage\.total/.test(src), `${rel} does not emit coverage.total`);
      assert.ok(/partial:\s*coverage\.partial/.test(src), `${rel} does not emit coverage.partial`);
    }
  });

  it('the free-scan page marks the badge markdown and alt text "partial" when coverage is partial', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website/app/playground/page.tsx'), 'utf8');
    const idx = src.indexOf('Add a badge to your README');
    assert.ok(idx > 0, 'badge embed section is gone');
    const body = src.slice(idx, idx + 900);
    assert.ok(/coverage\?\.partial/.test(body), 'the badge markdown does not check coverage.partial');
    assert.ok(/partial coverage/i.test(body), 'the badge gives no partial-coverage wording');
  });
});

// =============================================================================
// N3/F3 — the headline duration is server time, not the engine-only half of
// the split read as if it were the whole request
// =============================================================================
describe('duration headline — server time leads, the split follows, and a missing wallMs says so (N3/F3)', () => {
  it('control pair: wallMs 8200 headlines "8.2s"; fetch/engine render as the split beneath it', () => {
    const t = formatDurationHeadline({ wallMs: 8200, fetchMs: 3100, engineMs: 900 });
    assert.strictEqual(t.headline, '8.2s');
    assert.strictEqual(t.headlineLabel, 'server time');
    assert.ok(t.split, 'expected a fetch/engine split beneath the headline');
    assert.ok(t.split.includes('3.1s fetch'), t.split);
    assert.ok(t.split.includes('0.9s engine time'), t.split);
  });

  it('control pair: no wallMs falls back to the split with an honest "engine time only" label', () => {
    const t = formatDurationHeadline({ engineMs: 900 });
    assert.strictEqual(t.headline, '0.9s');
    assert.strictEqual(t.headlineLabel, 'engine time only');
  });

  it('the free-scan page renders the server-time headline via the one shared definition', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website/app/playground/page.tsx'), 'utf8');
    assert.ok(/formatDurationHeadline/.test(src), 'the page does not call the shared formatDurationHeadline');
    assert.ok(
      !/\{\(result\.duration \/ 1000\)\.toFixed\(1\)\}s engine time · quick tier/.test(src),
      'the headline still prints the raw engine-only duration'
    );
  });

  // =============================================================================
  // Issue #662 — server time alone still isn't within 10% of an independent
  // stopwatch (TLS/proxy time before Node, transfer/render after it — no
  // server-side timer can see either). The fix shows both numbers, so the
  // browser one — which matches a customer's own stopwatch by construction —
  // is never hidden behind a server-only figure that reads low.
  // =============================================================================
  describe('duration headline — clientMs rides alongside wallMs (issue #662)', () => {
    it('control pair: wallMs + clientMs both present headlines "Scan took Ns on the server, Ms in your browser"', () => {
      const t = formatDurationHeadline({ wallMs: 12400, clientMs: 13100 });
      assert.strictEqual(t.headline, '12.4s');
      assert.strictEqual(t.headlineLabel, 'server time');
      assert.strictEqual(t.clientHeadline, '13.1s');
      assert.strictEqual(t.combined, 'Scan took 12.4s on the server, 13.1s in your browser');
    });

    it('control pair: wallMs with no clientMs (an old share link) shows only the "server time" label, no combined string', () => {
      const t = formatDurationHeadline({ wallMs: 12400 });
      assert.strictEqual(t.headline, '12.4s');
      assert.strictEqual(t.headlineLabel, 'server time');
      assert.strictEqual(t.clientHeadline, null);
      assert.strictEqual(t.combined, null);
    });

    it('an invalid clientMs (negative, NaN, non-number) is ignored, not surfaced as a bogus browser time', () => {
      for (const bad of [-5, NaN, 'oops', undefined]) {
        const t = formatDurationHeadline({ wallMs: 1000, clientMs: bad });
        assert.strictEqual(t.clientHeadline, null, `clientMs=${bad} should not produce a clientHeadline`);
        assert.strictEqual(t.combined, null, `clientMs=${bad} should not produce a combined headline`);
      }
    });

    it('clientMs with no wallMs never surfaces on its own — the headline still falls back to engine time', () => {
      const t = formatDurationHeadline({ engineMs: 900, clientMs: 1300 });
      assert.strictEqual(t.headlineLabel, 'engine time only');
      assert.strictEqual(t.clientHeadline, null);
      assert.strictEqual(t.combined, null);
    });

    it('the free-scan page type declares clientMs on the shared formatDurationHeadline signature', () => {
      const src = fs.readFileSync(path.join(ROOT, 'website/app/playground/page.tsx'), 'utf8');
      assert.ok(/clientMs/.test(src), 'the page never mentions clientMs');
      assert.ok(/combined:\s*string\s*\|\s*null/.test(src), 'the page type does not declare the combined headline field');
    });

    it('the free-scan page renders the combined "on the server, ... in your browser" copy, falling back to the label alone', () => {
      const src = fs.readFileSync(path.join(ROOT, 'website/app/playground/page.tsx'), 'utf8');
      assert.ok(
        /resultTiming\.combined\s*\?\?\s*`\$\{resultTiming\.headline\} \$\{resultTiming\.headlineLabel\}`/.test(src),
        'the page does not fall back from the combined headline to the plain server-time label'
      );
    });

    it('ScanResult carries clientMs so it is spread into the share payload like every other field', () => {
      const src = fs.readFileSync(path.join(ROOT, 'website/app/playground/page.tsx'), 'utf8');
      const idx = src.indexOf('interface ScanResult');
      assert.ok(idx > 0, 'ScanResult interface is gone');
      const body = src.slice(idx, src.indexOf('\n}', idx));
      assert.ok(/clientMs\?:\s*number \| null/.test(body), 'ScanResult does not declare an optional clientMs field');
    });

    it('the browser stopwatch starts at the scan click, not inside the fetch/response handling', () => {
      const src = fs.readFileSync(path.join(ROOT, 'website/app/playground/page.tsx'), 'utf8');
      const startIdx = src.indexOf('clientScanStartRef.current = performance.now()');
      assert.ok(startIdx > 0, 'no performance.now() stamp for the click-to-report browser stopwatch');
      const fetchIdx = src.indexOf('fetch("/api/playground/scan/stream"');
      assert.ok(fetchIdx > startIdx, 'the browser stopwatch starts after the fetch, not before it');
    });

    it('clientMs is computed once the "complete" event lands, before setResult/pushPermalink see the payload', () => {
      const src = fs.readFileSync(path.join(ROOT, 'website/app/playground/page.tsx'), 'utf8');
      const completeIdx = src.indexOf('event === "complete"');
      assert.ok(completeIdx > 0, 'no complete-event handler');
      const setResultIdx = src.indexOf('setResult(completed)');
      assert.ok(setResultIdx > completeIdx, 'setResult(completed) is not after the complete-event handler');
      const between = src.slice(completeIdx, setResultIdx);
      assert.ok(
        /clientScanStartRef\.current/.test(between) && /performance\.now\(\)/.test(between),
        'clientMs is not computed from the click-start ref between the complete event and setResult'
      );
    });
  });
});

describe('free scan grade is never green when a module did not run (control pair)', () => {
  const ran = { name: 'a', status: 'passed', checks: [{ passed: true }] };
  const skipped = { name: 'b', status: 'skipped', skipKind: 'not_checked', checks: [] };
  it('all ran: grade palette colour, no not-checked count', () => {
    const r = GRADE.computeScanGrade({ modules: [ran, { ...ran, name: 'c' }], counts: {} });
    assert.equal(r.notCheckedCount, 0);
    assert.equal(r.gradeColor, GRADE.GRADE_COLORS[r.grade]);
  });
  it('one not run: amber, "1 not checked"', () => {
    const r = GRADE.computeScanGrade({ modules: [ran, skipped], counts: {} });
    assert.equal(r.notCheckedCount, 1);
    assert.notEqual(r.gradeColor, GRADE.GRADE_COLORS[r.grade]);
    assert.match(r.summary, /^Passed, 1 not checked/);
  });
});
