'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  SCORECARD_SCHEMA_VERSION,
  SCORECARD_CSP,
  escapeHtml,
  buildFleetScorecard,
  renderScorecardMarkdown,
  renderScorecardHtml,
  writeScorecardBundle,
} = require('../src/core/executive-scorecard');

const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';
const SHA_C = '3333333333333333333333333333333333333333';

describe('executive-scorecard — clean fleet (PASSED, Grade A)', () => {
  it('scores 100, Grade A, PASSED with 100% verified attestations and deterministic SHA-256 digest', () => {
    const entries = [
      {
        repo: 'acme/ledger-api',
        commitSha: SHA_A,
        verdict: 'PASSED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: [],
        attestationVerified: true,
        remediationHours: 0,
        tags: ['tier-1', 'payments'],
      },
      {
        repo: 'acme/checkout-web',
        commitSha: SHA_B,
        verdict: 'PASSED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: [],
        attestationVerified: true,
        remediationHours: 0,
        tags: ['tier-1'],
      },
    ];

    const sc = buildFleetScorecard(entries, { fleetName: 'Core Production Fleet', organization: 'Acme Holdings' });
    assert.equal(sc.schemaVersion, SCORECARD_SCHEMA_VERSION);
    assert.equal(sc.fleetVerdict, 'PASSED');
    assert.equal(sc.grade, 'A');
    assert.equal(sc.score, 100);
    assert.equal(sc.totals.totalRepos, 2);
    assert.equal(sc.totals.passedRepos, 2);
    assert.equal(sc.totals.blockedRepos, 0);
    assert.equal(sc.totals.advisoryRepos, 0);
    assert.equal(sc.totals.notCheckedRepos, 0);
    assert.equal(sc.totals.totalBlocking, 0);
    assert.equal(sc.totals.totalAdvisory, 0);
    assert.equal(sc.totals.verifiedAttestationPct, 100);
    assert.equal(sc.totals.totalRemediationHours, 0);
    assert.equal(sc.priorities.length, 0);
    assert.match(sc.digest, /^[0-9a-f]{64}$/);

    // Reversed input order must yield identical ranking and identical SHA-256 digest
    const reversed = buildFleetScorecard([...entries].reverse(), {
      fleetName: 'Core Production Fleet',
      organization: 'Acme Holdings',
    });
    assert.deepEqual(reversed, sc);
    assert.equal(reversed.digest, sc.digest);

    const md = renderScorecardMarkdown(sc);
    assert.match(md, /# Executive Fleet Risk Scorecard — PASSED/);
    assert.match(md, /Executive Grade:\*\* `A`/);
    assert.match(md, /100% \(2\/2\)/);
    assert.ok(md.includes(sc.digest));

    const html = renderScorecardHtml(sc);
    assert.ok(html.includes(`content="${SCORECARD_CSP}"`));
    assert.ok(html.includes('Grade: A'));
    assert.ok(html.includes('Score: 100/100'));
    assert.doesNotMatch(html, /https?:\/\//i);
  });
});

describe('executive-scorecard — blocked fleet (BLOCKED, grade capped & deterministic risk ranking)', () => {
  it('caps grade below A, marks fleetVerdict BLOCKED, and ranks highest-risk repo first', () => {
    const entries = [
      {
        repo: 'acme/clean-worker',
        commitSha: SHA_A,
        verdict: 'PASSED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: [],
        attestationVerified: true,
        remediationHours: 0,
        tags: ['worker'],
      },
      {
        repo: 'acme/legacy-billing',
        commitSha: SHA_B,
        verdict: 'BLOCKED',
        blockingCount: 3,
        advisoryCount: 4,
        notCheckedModules: [],
        attestationVerified: false,
        remediationHours: 14.5,
        tags: ['billing', 'pci'],
        message: 'SQL injection and unverified merge attestation',
      },
      {
        repo: 'acme/portal-ui',
        commitSha: SHA_C,
        verdict: 'ADVISORY',
        blockingCount: 0,
        advisoryCount: 2,
        notCheckedModules: [],
        attestationVerified: true,
        remediationHours: 2.5,
        tags: ['frontend'],
      },
    ];

    const sc = buildFleetScorecard(entries, { fleetName: 'M&A Target Portfolio' });
    assert.equal(sc.fleetVerdict, 'BLOCKED');
    assert.notEqual(sc.grade, 'A');
    assert.ok(['D', 'F'].includes(sc.grade), `blocked fleet grade must be D or F, got ${sc.grade}`);
    assert.ok(sc.score < 80);
    assert.equal(sc.totals.totalRepos, 3);
    assert.equal(sc.totals.passedRepos, 1);
    assert.equal(sc.totals.blockedRepos, 1);
    assert.equal(sc.totals.advisoryRepos, 1);
    assert.equal(sc.totals.notCheckedRepos, 0);
    assert.equal(sc.totals.totalBlocking, 3);
    assert.equal(sc.totals.totalAdvisory, 6);
    assert.equal(sc.totals.verifiedAttestationPct, 66.7);
    assert.equal(sc.totals.totalRemediationHours, 17);
    assert.equal(sc.repos[0].repo, 'acme/legacy-billing');
    assert.equal(sc.repos[0].riskRank, 1);
    assert.equal(sc.repos[1].repo, 'acme/portal-ui');
    assert.equal(sc.repos[2].repo, 'acme/clean-worker');
    assert.equal(sc.priorities[0].priority, 'P0');
    assert.equal(sc.priorities[0].repo, 'acme/legacy-billing');

    const md = renderScorecardMarkdown(sc);
    assert.match(md, /# Executive Fleet Risk Scorecard — BLOCKED/);
    assert.match(md, /\[P0\] `acme\/legacy-billing`/);
  });
});

describe('executive-scorecard — hard four-state honesty invariants', () => {
  it('never assigns Grade A and reports NOT CHECKED when even 1 repo is NOT CHECKED', () => {
    const sc = buildFleetScorecard([
      {
        repo: 'acme/service-one',
        commitSha: SHA_A,
        verdict: 'PASSED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: [],
        attestationVerified: true,
        remediationHours: 0,
      },
      {
        repo: 'acme/service-two',
        commitSha: SHA_B,
        verdict: 'NOT CHECKED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: ['ast-php', 'license-graph'],
        attestationVerified: true,
        remediationHours: 0,
      },
    ]);

    assert.equal(sc.fleetVerdict, 'NOT CHECKED');
    assert.notEqual(sc.grade, 'A');
    assert.ok(['C', 'D', 'F'].includes(sc.grade), `incomplete fleet grade must be capped, got ${sc.grade}`);
    assert.equal(sc.totals.notCheckedRepos, 1);
    assert.equal(sc.priorities[0].priority, 'P1');
    assert.ok(sc.priorities[0].action.includes('ast-php'));
  });

  it('never assigns Grade A when any repo has attestationVerified === false', () => {
    const sc = buildFleetScorecard([
      {
        repo: 'acme/attested',
        commitSha: SHA_A,
        verdict: 'PASSED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: [],
        attestationVerified: true,
        remediationHours: 0,
      },
      {
        repo: 'acme/unattested',
        commitSha: SHA_B,
        verdict: 'PASSED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: [],
        attestationVerified: false,
        remediationHours: 0,
      },
    ]);

    assert.equal(sc.fleetVerdict, 'PASSED');
    assert.notEqual(sc.grade, 'A');
    assert.equal(sc.grade, 'B');
    assert.equal(sc.totals.verifiedAttestationPct, 50);
  });

  it('returns NOT CHECKED, grade N/A, and score null for an empty fleet', () => {
    const sc = buildFleetScorecard([], { fleetName: 'Empty Portfolio' });
    assert.equal(sc.fleetVerdict, 'NOT CHECKED');
    assert.equal(sc.grade, 'N/A');
    assert.equal(sc.score, null);
    assert.equal(sc.totals.totalRepos, 0);
    assert.equal(sc.totals.verifiedAttestationPct, 0);
    assert.equal(sc.totals.totalRemediationHours, 0);
    assert.match(sc.digest, /^[0-9a-f]{64}$/);

    const md = renderScorecardMarkdown(sc);
    assert.match(md, /Posture Verdict:\*\* `NOT CHECKED`/);
    assert.match(md, /Executive Grade:\*\* `N\/A`/);
    assert.match(md, /Fleet Score:\*\* `N\/A`/);

    const html = renderScorecardHtml(sc);
    assert.ok(html.includes('Grade: N/A'));
    assert.ok(html.includes('Score: N/A'));
    assert.ok(html.includes('NOT CHECKED'));
  });
});

describe('executive-scorecard — XSS neutralization, CSP & zero-egress HTML guarantees', () => {
  it('neutralizes XSS payloads in repo name and message, includes strict CSP, and emits zero external script/link URLs', () => {
    const xssRepo = 'evil/<script>alert("xss")</script>`backtick`&corp';
    const xssMsg = '<img src="https://evil.example/x.png" onerror=alert(\'pwn\')> & `cmd`';

    assert.equal(escapeHtml('<script>`a`&"\'='), '&lt;script&gt;&#96;a&#96;&amp;&quot;&#39;&#61;');

    const sc = buildFleetScorecard(
      [
        {
          repo: xssRepo,
          commitSha: SHA_A,
          verdict: 'BLOCKED',
          blockingCount: 1,
          advisoryCount: 0,
          notCheckedModules: ['mod-<script>x</script>'],
          attestationVerified: false,
          remediationHours: 4,
          tags: ['tag"onerror=1'],
          message: xssMsg,
        },
      ],
      {
        fleetName: 'Board <script>bad()</script>',
        message: 'Note `exec` onerror=alert(1)',
      },
    );

    const html = renderScorecardHtml(sc);
    assert.ok(
      html.includes(`<meta http-equiv="Content-Security-Policy" content="${SCORECARD_CSP}">`),
      'exact strict CSP meta tag must be present',
    );
    assert.equal(html.includes('<script>'), false, 'raw <script> must never appear');
    assert.equal(html.includes('<img '), false, 'raw <img> must never appear');
    assert.doesNotMatch(html, /onerror\s*=/i, 'raw onerror= must never appear');
    assert.doesNotMatch(html, /<(?:script|link|iframe|object)\b/i, 'no external script/link tags allowed');
    assert.doesNotMatch(html, /<(?:script|link)[^>]+https?:\/\//i, 'no external http/https script or link URLs');
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&#96;backtick&#96;&amp;corp'));
    assert.ok(html.includes('onerror&#61;alert(&#39;pwn&#39;)'));
  });
});

describe('executive-scorecard — writeScorecardBundle atomic symlink-safe writer', () => {
  it('writes scorecard.json, scorecard.md, and scorecard.html atomically into a real directory', (t) => {
    const tmpDir = makeTempDir('gt-exec-scorecard-');
    t.after(() => removeTempDir(tmpDir));

    const outDir = path.join(tmpDir, 'boardroom-bundle');
    const sc = buildFleetScorecard([
      {
        repo: 'acme/core-api',
        commitSha: SHA_A,
        verdict: 'PASSED',
        blockingCount: 0,
        advisoryCount: 0,
        notCheckedModules: [],
        attestationVerified: true,
        remediationHours: 0,
      },
    ]);

    const res = writeScorecardBundle(outDir, sc);
    assert.equal(res.digest, sc.digest);
    assert.equal(res.fleetVerdict, 'PASSED');
    assert.equal(res.grade, 'A');

    const jsonText = fs.readFileSync(res.files.json, 'utf8');
    const mdText = fs.readFileSync(res.files.markdown, 'utf8');
    const htmlText = fs.readFileSync(res.files.html, 'utf8');

    assert.deepEqual(JSON.parse(jsonText), sc);
    assert.match(mdText, /# Executive Fleet Risk Scorecard — PASSED/);
    assert.ok(htmlText.includes(SCORECARD_CSP));

    // Re-writing over existing regular files succeeds cleanly with zero temp leftovers
    writeScorecardBundle(outDir, sc);
    const names = fs.readdirSync(outDir).sort();
    assert.deepEqual(names, ['scorecard.html', 'scorecard.json', 'scorecard.md']);
  });

  it('refuses symlink output directories and symlink target files via O_NOFOLLOW', (t) => {
    const tmpDir = makeTempDir('gt-exec-scorecard-sym-');
    t.after(() => removeTempDir(tmpDir));

    const realDir = path.join(tmpDir, 'real-dir');
    fs.mkdirSync(realDir, { recursive: true });
    const linkDir = path.join(tmpDir, 'link-dir');
    fs.symlinkSync(realDir, linkDir);

    const sc = buildFleetScorecard([]);
    assert.throws(
      () => writeScorecardBundle(linkDir, sc),
      (err) => err && err.code === 'ELOOP' && /O_NOFOLLOW/i.test(err.message),
      'symlink output directory must be refused with ELOOP',
    );

    const victimFile = path.join(tmpDir, 'victim.txt');
    fs.writeFileSync(victimFile, 'DO-NOT-OVERWRITE', 'utf8');
    const targetDir = path.join(tmpDir, 'target-dir');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.symlinkSync(victimFile, path.join(targetDir, 'scorecard.json'));

    assert.throws(
      () => writeScorecardBundle(targetDir, sc),
      (err) => err && err.code === 'ELOOP' && /O_NOFOLLOW/i.test(err.message),
      'symlink target file must be refused with ELOOP',
    );
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'DO-NOT-OVERWRITE');

    // Dangling symlink target file must also be refused
    const danglingDir = path.join(tmpDir, 'dangling-dir');
    fs.mkdirSync(danglingDir, { recursive: true });
    fs.symlinkSync(path.join(tmpDir, 'nonexistent.txt'), path.join(danglingDir, 'scorecard.html'));
    assert.throws(
      () => writeScorecardBundle(danglingDir, sc),
      (err) => err && err.code === 'ELOOP' && /O_NOFOLLOW/i.test(err.message),
      'dangling symlink target file must be refused with ELOOP',
    );
  });
});
