'use strict';

// This file plants a real blocking finding from a rule that has no judged evidence yet. Since the
// grace ended (2026-11-29) a hosted run reports such a rule as advisory, so the fixture pins standing
// OFF (=0, every error blocks) to keep exercising the blocking path it is about.
process.env.GATETEST_ENFORCE_STANDING = '0';

/**
 * AUDIT-1 follow-up: the free public PR comment is read by people who did not write the repository, so a
 * committed .gatetest.json (modules.<n>.severity, reportOnlyUntil, enabled:false, ...) must not soften it.
 * The job still runs the OWNER's trusted scan for the commit status; when config softened that run, the
 * same scan runs once more untrusted and the comment is built from that result.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const callback = require('../website/app/lib/github-callback.js');
const engineRunner = require('../website/app/lib/cli-engine-runner.js');

const SHA = 'd'.repeat(40);
const KEY = "'use strict';\nfunction run(input) { return eval(input); }\nmodule.exports = { run };\n";
const base = [
  { path: 'package.json', content: '{"name":"pc","version":"1.0.0"}\n' },
  { path: 'src/a.js', content: KEY },
];
const withConfig = (cfg) => [...base, { path: '.gatetest.json', content: JSON.stringify(cfg) }];

let scans = 0;
const tiers = [];
const runScanOf = (files) => async (_repoUrl, tier) => {
  scans += 1;
  tiers.push(tier);
  const res = await engineRunner.runFullEngine({ fileContents: files, suite: 'full', workspaceParent: makeTempDir('gt-pubcfg-') });
  const attributed = res.findings.map((f) => ({ ...f, inDiff: f.file === 'src/a.js', inChangedFile: f.file === 'src/a.js' }));
  return { ...res, status: 'complete', findings: attributed, changedFiles: 1 };
};

async function tick(visibility, files, tier) {
  const seen = [];
  const done = [];
  const qs = {
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => ({ id: 1, event_id: 'e', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/f', pull_request_number: 7, host: 'github', attempts: 1, metadata: { repoVisibility: visibility } }),
    markDone: async (_id, result) => { done.push(result); return { updated: true, stale: false }; },
    markFailed: async () => ({ updated: true, stale: false }),
  };
  await require('../website/app/lib/scan-worker.js').runWorkerTick({ sql: () => [], queueStore: qs, runScan: runScanOf(files), sendCallback: async (a) => { seen.push(a); }, ...(tier ? { tier } : {}) });
  return { callback: seen[0], stored: done[0] };
}
const plan = (a) => callback.planPublicPrComment('alice/webapp', SHA, a.scanResult, 'https://gatetest.io/scan/status', 'advisory');
const securityBlocking = (findings) => findings.filter((f) => f.module === 'security' && f.blocking === true).length;

describe('public comment: committed config cannot soften it', () => {
  for (const [label, cfg, key] of [
    ['modules.security.severity: info', { modules: { security: { severity: 'info' } } }, 'modules.security'],
    ['reportOnlyUntil', { reportOnlyUntil: '2099-12-31' }, 'reportOnlyUntil'],
  ]) {
    it(`${label}: the owner's gate keeps the softening, the public comment still lists the blocking eval and says why`, async () => {
      const before = scans;
      const pub = (await tick('public', withConfig(cfg))).callback;
      assert.equal(scans - before, 2, 'one trusted run plus one untrusted run for the public view');
      assert.equal(securityBlocking(pub.scanResult.findings), 0, 'the owner\'s commit status is the trusted run: softened');
      assert.equal(pub.scanResult.engineMeta.trust.mode, 'trusted');
      const p = plan(pub);
      assert.equal(p.action, 'post');
      assert.ok(p.findings.some((f) => f.module === 'security' && f.blocking === true), 'the eval finding is listed as blocking');
      assert.match(p.body, new RegExp(`Config not applied: ${key.replace(/\./g, '\\.')}`));
    });

    it(`${label}: a private job is the owner's scan, unchanged: one run, no public view`, async () => {
      const before = scans;
      const owner = (await tick('private', withConfig(cfg))).callback;
      assert.equal(scans - before, 1);
      assert.equal(owner.scanResult.engineMeta.trust.publicView, undefined);
    });
  }

  it('an inline marker alone (// gatetest-pattern-ok) also triggers the unsoftened run, and the comment lists the finding it hid', async () => {
    const marked = [base[0], { path: 'src/a.js', content: "'use strict';\nfunction run(input) { return eval(input); } // gatetest-pattern-ok\nmodule.exports = { run };\n" }];
    const before = scans;
    tiers.length = 0;
    const pub = (await tick('public', marked, 'full')).callback;
    assert.equal(scans - before, 2, 'one trusted run plus one untrusted run for the public view');
    assert.equal(tiers.length, 2);
    assert.equal(tiers[0], 'full', 'the owner\'s job is the full tier');
    assert.equal(tiers[1], 'deterministic', 'the public view\'s run is the deterministic tier: no model call, no spend');
    assert.equal(securityBlocking(pub.scanResult.findings), 0, 'the owner\'s gate honours their own marker');
    const p = plan(pub);
    assert.ok(p.findings.some((f) => f.module === 'security' && f.blocking === true));
    assert.match(p.body, /Inline suppressions not applied: gatetest-pattern-ok/);
  });

  it('the carried public view is capped and says so', async () => {
    const { withUnsoftenedConfigView, PUBLIC_VIEW_MAX_FINDINGS } = require('../src/core/trust-context');
    const many = Array.from({ length: PUBLIC_VIEW_MAX_FINDINGS + 5 }, (_, i) => ({ id: `f${i}`, module: 'security', blocking: false }));
    const trusted = { findings: [], engineMeta: { trust: { mode: 'trusted', configPresent: [{ id: 'configModules', key: 'modules.x' }], inlineMarkers: { honoured: [], notHonoured: [] } } } };
    const out = await withUnsoftenedConfigView(trusted, async () => ({ findings: many, engineMeta: { trust: { mode: 'untrusted', suppressed: [] } } }));
    assert.equal(out.engineMeta.trust.publicView.findings.length, PUBLIC_VIEW_MAX_FINDINGS);
    assert.equal(out.engineMeta.trust.publicView.truncated, true);
    assert.equal(out.engineMeta.trust.publicView.total, PUBLIC_VIEW_MAX_FINDINGS + 5);
  });

  it('control: a public repo with no config softening is one run and the public comment lists the eval finding', async () => {
    const before = scans;
    const pub = (await tick('public', base)).callback;
    assert.equal(scans - before, 1);
    assert.ok(plan(pub).findings.some((f) => f.module === 'security'));
  });

  it('a failed second run is "not checked", never a clean comment', async () => {
    const { withUnsoftenedConfigView } = require('../src/core/trust-context');
    const { publicView } = require('../lib/public-pr-comment');
    const trusted = { findings: [], engineMeta: { trust: { mode: 'trusted', configPresent: [{ id: 'configModules', key: 'modules.security' }], counts: {}, suppressed: [] } } };
    const out = await withUnsoftenedConfigView(trusted, async () => { throw new Error('boom'); });
    assert.equal(out.engineMeta.trust.publicView, undefined);
    const v = publicView(out.findings, out.engineMeta.trust, {});
    assert.equal(v.note.loud, true);
    assert.match(v.note.line, /Not checked: .*modules\.security/);
  });
});
