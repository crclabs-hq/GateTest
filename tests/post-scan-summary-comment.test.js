// =============================================================================
// POST-SCAN-SUMMARY-COMMENT TEST — scripts/post-scan-summary-comment.js
// =============================================================================
// Covers grade computation (must match the website's playground formula),
// top-findings extraction, and comment body rendering. The GitHub-API
// posting flow itself is a thin fetch wrapper already covered by the same
// pattern post-inline-suggestions.test.js exercises elsewhere — not
// duplicated here.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { computeGrade, topFindings, renderBody, renderOverridesSection } = require('../scripts/post-scan-summary-comment');

describe('computeGrade', () => {
  it('returns grade A for a clean scan with all modules passing', () => {
    const report = { summary: { modules: { total: 10, passed: 10 }, checks: { errors: 0, warnings: 0 } } };
    const g = computeGrade(report);
    assert.strictEqual(g.grade, 'A');
    assert.strictEqual(g.score, 100);
  });

  it('applies a 3-point penalty per error, capped at 50', () => {
    const report = { summary: { modules: { total: 10, passed: 10 }, checks: { errors: 20, warnings: 0 } } };
    const g = computeGrade(report);
    // base 100, penalty min(50, 60) = 50 -> score 50
    assert.strictEqual(g.score, 50);
    assert.strictEqual(g.grade, 'D');
  });

  it('returns F with score 0 when total modules is 0 (nothing ran)', () => {
    const report = { summary: { modules: { total: 0, passed: 0 }, checks: { errors: 0, warnings: 0 } } };
    const g = computeGrade(report);
    assert.strictEqual(g.grade, 'F');
    assert.strictEqual(g.score, 0);
  });

  it('grade boundaries match the website playground scale exactly', () => {
    const mk = (score) => {
      // base = passed/total*100, no errors -> score = base. Pick total=100 for exact scores.
      const report = { summary: { modules: { total: 100, passed: score }, checks: { errors: 0, warnings: 0 } } };
      return computeGrade(report).grade;
    };
    assert.strictEqual(mk(90), 'A');
    assert.strictEqual(mk(89), 'B');
    assert.strictEqual(mk(75), 'B');
    assert.strictEqual(mk(74), 'C');
    assert.strictEqual(mk(60), 'C');
    assert.strictEqual(mk(59), 'D');
    assert.strictEqual(mk(40), 'D');
    assert.strictEqual(mk(39), 'F');
  });

  it('handles missing summary/modules/checks gracefully (malformed report)', () => {
    const g = computeGrade({});
    assert.strictEqual(g.grade, 'F');
    assert.strictEqual(g.score, 0);
  });
});

describe('topFindings', () => {
  it('extracts only failed error/warning checks, skipping passed ones', () => {
    const report = {
      results: [
        {
          module: 'secrets',
          checks: [
            { severity: 'error', passed: false, name: 'secrets:hardcoded-key', details: { message: 'API key found' } },
            { severity: 'info', passed: true, name: 'secrets:summary', details: { message: 'ok' } },
            { severity: 'warning', passed: false, name: 'secrets:weak-hash', details: { message: 'MD5 used' } },
          ],
        },
      ],
    };
    const findings = topFindings(report);
    assert.strictEqual(findings.length, 2);
    assert.strictEqual(findings[0].severity, 'error');
    assert.strictEqual(findings[0].message, 'API key found');
    assert.strictEqual(findings[1].severity, 'warning');
  });

  it('respects the limit parameter across multiple modules', () => {
    const report = {
      results: [
        { module: 'a', checks: Array.from({ length: 5 }, (_, i) => ({ severity: 'error', passed: false, name: `a${i}`, details: { message: `msg${i}` } })) },
        { module: 'b', checks: Array.from({ length: 5 }, (_, i) => ({ severity: 'error', passed: false, name: `b${i}`, details: { message: `msg${i}` } })) },
      ],
    };
    const findings = topFindings(report, 3);
    assert.strictEqual(findings.length, 3);
  });

  it('returns an empty array for a clean report', () => {
    const report = { results: [{ module: 'secrets', checks: [{ severity: 'info', passed: true, name: 'ok', details: {} }] }] };
    assert.deepStrictEqual(topFindings(report), []);
  });

  // The Fifty, move 14 — verdictSource passthrough.
  it('defaults verdictSource to deterministic when the check carries none', () => {
    const report = {
      results: [{ module: 'secrets', checks: [
        { severity: 'error', passed: false, name: 'secrets:hardcoded-key', details: { message: 'API key found' } },
      ] }],
    };
    const [f] = topFindings(report);
    assert.strictEqual(f.verdictSource, 'deterministic');
  });

  it('carries an explicit model verdictSource through unchanged', () => {
    const report = {
      results: [{ module: 'aiReview', checks: [
        { severity: 'error', passed: false, name: 'aiReview:bug', verdictSource: 'model', details: { message: 'Likely race condition' } },
      ] }],
    };
    const [f] = topFindings(report);
    assert.strictEqual(f.verdictSource, 'model');
  });
});

describe('renderBody', () => {
  it('carries the ONE shared marker (lib/pr-comment.js), grade, and counts', () => {
    const { PR_COMMENT_MARKER } = require('../lib/pr-comment');
    const body = renderBody({
      grade: { grade: 'B', score: 78, passed: 8, total: 10, errors: 2, warnings: 1, findings: [] },
      runUrl: 'https://github.com/o/r/actions/runs/123',
    });
    assert.ok(body.includes(PR_COMMENT_MARKER), 'the same marker the App writes');
    assert.doesNotMatch(body, /<!-- gatetest-scan-summary -->/, 'the old Action-only marker is matched, never written');
    assert.match(body, /Grade B \(78\/100\)/);
    assert.match(body, /8\/10.*modules passed/);
    assert.match(body, /2.*error/);
    assert.match(body, /https:\/\/github\.com\/o\/r\/actions\/runs\/123/);
  });

  it('omits the findings section when there are no findings', () => {
    const body = renderBody({
      grade: { grade: 'A', score: 100, passed: 10, total: 10, errors: 0, warnings: 0, findings: [] },
      runUrl: 'https://example.com',
    });
    assert.doesNotMatch(body, /<details>/);
    assert.doesNotMatch(body, /What matters/);
  });

  it('lists each finding inline — mark, word and module — never inside a collapsed block', () => {
    const body = renderBody({
      grade: {
        grade: 'C', score: 65, passed: 6, total: 10, errors: 3, warnings: 1,
        findings: [{ module: 'secrets', severity: 'error', message: 'API key found' }],
      },
      runUrl: 'https://example.com',
    });
    assert.match(body, /### What matters \(1 of 1, blocking first\)/);
    assert.match(body, /^- ◆ \*\*error, not blocking\*\* `secrets` — API key found$/m);
    assert.doesNotMatch(body, /<details>/);
  });

  // The Fifty, move 14 — a model-judged finding is labelled so a reviewer
  // does not weigh an AI opinion the same as a deterministic rule firing.
  it('labels a model-judged finding, and leaves a deterministic one unlabelled', () => {
    const body = renderBody({
      grade: {
        grade: 'C', score: 65, passed: 6, total: 10, errors: 2, warnings: 0,
        findings: [
          { module: 'aiReview', severity: 'error', message: 'Likely race condition', verdictSource: 'model' },
          { module: 'secrets', severity: 'error', message: 'API key found', verdictSource: 'deterministic' },
        ],
      },
      runUrl: 'https://example.com',
    });
    assert.match(body, /`aiReview` _\(model-judged\)_ — Likely race condition/);
    assert.match(body, /`secrets` — API key found/);
    assert.doesNotMatch(body, /`secrets` _\(model-judged\)_/);
  });
});

// Accepted risks (move 3, docs/LAUNCH_BOARD.md) — the PR comment is the one
// place a reviewer sees the verdict, so an override that applied this run
// must be listed here too, never only in the raw JSON report.
describe('renderOverridesSection', () => {
  it('returns nothing when there are no overrides', () => {
    assert.deepEqual(renderOverridesSection([]), []);
    assert.deepEqual(renderOverridesSection(undefined), []);
  });

  it('lists id, reason, by and until for an active override', () => {
    const lines = renderOverridesSection([
      { id: 'secrets:apiKey', reason: 'rotated, low blast radius', by: 'craig', until: '2026-12-31', expired: false },
    ]).join('\n');
    assert.match(lines, /Accepted risks \(1\)/);
    assert.match(lines, /`secrets:apiKey`/);
    assert.match(lines, /by craig/);
    assert.match(lines, /until 2026-12-31/);
    assert.match(lines, /rotated, low blast radius/);
  });

  it('marks an expired override as now blocking, distinct from an active one', () => {
    const lines = renderOverridesSection([
      { id: 'secrets:apiKey', reason: 'was fine', by: 'craig', until: '2020-01-01', expired: true },
    ]).join('\n');
    assert.match(lines, /expired 2020-01-01 — now blocking/);
  });
});

describe('renderBody — accepted risks section', () => {
  it('includes the Accepted risks details block when overrides are present', () => {
    const body = renderBody({
      grade: { grade: 'B', score: 80, passed: 8, total: 10, errors: 1, warnings: 0, findings: [] },
      runUrl: 'https://example.com',
      overrides: [{ id: 'secrets:apiKey', reason: 'accepted for now', by: 'craig', until: '2026-12-31', expired: false }],
    });
    assert.match(body, /Accepted risks \(1\)/);
    assert.match(body, /secrets:apiKey/);
  });

  it('omits the Accepted risks block when there are none', () => {
    const body = renderBody({
      grade: { grade: 'A', score: 100, passed: 10, total: 10, errors: 0, warnings: 0, findings: [] },
      runUrl: 'https://example.com',
      overrides: [],
    });
    assert.doesNotMatch(body, /Accepted risks/);
  });
});

// ── The headline follows the GATE, never the grade ───────────────────────────
// Review of move 7 (2026-10-16): the real Action script, run on a report whose
// quick scan BLOCKED on three findings (a live key among them), headlined
// "## ● GateTest — Grade B (86/100)" — the passed mark directly above
// "■ Blocking" items, because gradeMark() read the grade alone. A failure
// must never render as success (docs/DOCTRINE.md §1). These run the script
// itself, as action.yml does, with fetch faked at the network edge.
describe('the headline mark comes from the gate outcome, not the grade', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const SCRIPT = path.join(__dirname, '..', 'scripts', 'post-scan-summary-comment.js');

  /** Runs the script on `report`; returns the body it POSTed (null if none). */
  function postedBody(report) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-summary-'));
    try {
      fs.mkdirSync(path.join(dir, '.gatetest', 'reports'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json'), JSON.stringify(report));
      fs.writeFileSync(path.join(dir, 'event.json'), JSON.stringify({ pull_request: { number: 7 } }));
      const record = path.join(dir, 'requests.jsonl');
      const preload = path.join(dir, 'fake-fetch.js');
      fs.writeFileSync(preload, `
        const fs = require('fs');
        globalThis.fetch = async (url, init = {}) => {
          const method = init.method || 'GET';
          fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ method, url, body: init.body || null }) + String.fromCharCode(10));
          const reply = (status, data) => ({ status, text: async () => JSON.stringify(data) });
          if (method === 'GET') return reply(200, []);
          if (method === 'POST') return reply(201, { id: 1 });
          return reply(404, null);
        };
      `);
      const env = {
        ...process.env,
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_TOKEN: 'test-token-not-a-secret', // gluecron:allow-secret
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_EVENT_PATH: path.join(dir, 'event.json'),
        GITHUB_WORKSPACE: dir,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '42',
      };
      const r = spawnSync(process.execPath, ['--require', preload, SCRIPT], { env, encoding: 'utf8', timeout: 30000 });
      assert.strictEqual(r.status, 0, r.stderr);
      if (!fs.existsSync(record)) return null;
      const post = fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((c) => c.method === 'POST');
      return post ? JSON.parse(post.body).body : null;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const blockingFinding = (i) => ({
    id: `secrets:key:${i}`, module: 'secrets', rule: 'secrets:live-key', severity: 'error', confidence: 1,
    blocking: true, file: `src/k${i}.js`, line: 1, message: `live key ${i}`,
  });
  const report = (over = {}) => ({
    gatetest: { gateStatus: 'PASSED' },
    summary: { modules: { total: 50, passed: 47 }, checks: { errors: 0, warnings: 0, blockingErrors: 0 }, enforcing: true },
    findings: [],
    ...over,
  });
  const headline = (body) => body.split('\n').find((l) => l.startsWith('## '));

  it('a BLOCKED gate with a B grade is headlined with the failed mark and the word', () => {
    const body = postedBody(report({
      gatetest: { gateStatus: 'BLOCKED' },
      summary: { modules: { total: 50, passed: 47 }, checks: { errors: 3, warnings: 0, blockingErrors: 3 }, enforcing: true },
      findings: [1, 2, 3].map(blockingFinding),
    }));
    assert.ok(body, 'the script posted a comment');
    assert.match(headline(body), /Grade B/, 'the fixture really is a B');
    assert.match(headline(body), /^## ■ GateTest — Blocked/);
    assert.doesNotMatch(headline(body), /●/, 'the passed mark never heads a blocked gate');
  });

  it('control: a PASSED gate with a good grade keeps the passed mark', () => {
    const body = postedBody(report());
    assert.match(headline(body), /^## ● GateTest — Passed · Grade A/);
  });

  it('a PASSED gate with a low grade is advisory, never the failed mark', () => {
    const body = postedBody(report({ summary: { modules: { total: 10, passed: 3 }, checks: { errors: 2, warnings: 0, blockingErrors: 0 }, enforcing: true } }));
    assert.match(headline(body), /^## ◐ GateTest — Passed · Grade F/);
  });

  it('a report with no gate status, or an empty checkout, cannot tell — it never says passed', () => {
    const unknown = postedBody(report({ gatetest: {} }));
    assert.match(headline(unknown), /^## ◌ GateTest — Cannot tell/);
    const empty = postedBody(report({ summary: { modules: { total: 50, passed: 50 }, checks: { errors: 0, warnings: 0, blockingErrors: 0 }, enforcing: true, nothingChecked: true } }));
    assert.match(headline(empty), /^## ◌ GateTest — Cannot tell/);
  });
});
