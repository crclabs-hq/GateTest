'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const WATCH_URL = pathToFileURL(path.join(ROOT, 'scripts', 'ops', 'statute-watch.mjs')).href;
const ALERT_PATH = path.join(ROOT, 'scripts', 'ops', 'statute-watch-alert.mjs');
const ALERT_URL = pathToFileURL(ALERT_PATH).href;
const WORKFLOW_PATH = path.join(ROOT, '.gluecron', 'workflows', 'statute-watch-weekly.yml'); // retired-ok: workflow directory compatibility name

function makeMemoryClient() {
  const issues = []; const calls = { create: 0, update: 0, ensureLabel: 0, list: 0 };
  return {
    issues, calls,
    async listOpenIssues(label) { calls.list += 1; return issues.filter((i) => i.state === 'open' && (!label || i.labels.includes(label))); },
    async ensureLabel() { calls.ensureLabel += 1; return 'created'; },
    async createIssue({ title, body, labels }) { calls.create += 1; const i = { number: issues.length + 1, state: 'open', title, body, labels: [...labels] }; issues.push(i); return i; },
    async updateIssue(n, { title, body }) { calls.update += 1; const i = issues.find((x) => x.number === n); i.title = title; i.body = body; return i; },
  };
}

const makeReport = (results) => ({
  checkedAt: '2026-12-09T06:15:00.000Z', total: results.length,
  unchanged: results.filter((r) => r.status === 'UNCHANGED').length,
  changed: results.filter((r) => r.status === 'CHANGED').length,
  baselined: results.filter((r) => r.status === 'BASELINED').length,
  notChecked: results.filter((r) => r.status === 'NOT CHECKED').length,
  results,
});

const SAMPLE_OK = { id: 'uk-cra-2015', jurisdiction: 'UK', title: 'Consumer Rights Act 2015 (UK)', official: true, url: 'https://www.legislation.gov.uk/ukpga/2015/15/contents', status: 'UNCHANGED', baselineFingerprint: '8b60aec3dbbca63056ab9ae4', observedFingerprint: '8b60aec3dbbca63056ab9ae4', revisionDate: '2026-10-29' };
const SAMPLE_CHANGED = { id: 'nz-cga-1993', jurisdiction: 'NZ', title: 'Consumer Guarantees Act 1993 (NZ)', official: true, url: 'https://www.legislation.govt.nz/act/public/1993/0091/latest/whole.html', status: 'CHANGED', baselineFingerprint: '6f893525da0bfd1121dc13a2', observedFingerprint: 'aaaaaaaaaaaaaaaaaaaaaaaa', revisionDate: '10 December 2026' };
const SAMPLE_US_CHANGED = { id: 'us-cfaa-1030', jurisdiction: 'US', title: 'Computer Fraud and Abuse Act (18 U.S.C. § 1030)', official: false, url: 'https://www.law.cornell.edu/uscode/text/18/1030', status: 'CHANGED', baselineFingerprint: 'ca815982e0fa5ab3eff43509', observedFingerprint: 'bbbbbbbbbbbbbbbbbbbbbbbb', revisionDate: 'Wed, 09 Dec 2026 00:00:00 GMT' };
const SAMPLE_NC = { id: 'eu-gdpr-2016', jurisdiction: 'EU', title: 'General Data Protection Regulation (EU 2016/679)', official: true, url: 'https://eur-lex.europa.eu/eli/reg/2016/679/oj', status: 'NOT CHECKED', reason: 'http_503' };

describe('GT-C.30: weekly Statute-Watch schedule, deduplicated legal-review & three-state alerts', () => {
  it('forced fingerprint change opens exactly ONE deduplicated legal-review issue across repeated runs', async () => {
    const watchMod = await import(WATCH_URL);
    const alertMod = await import(ALERT_URL);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c30-'));
    try {
      const basePath = path.join(tmp, 'baseline.json');
      const ok200 = (u, body) => ({ status: 200, url: u, headers: new Headers(), text: async () => body });
      await watchMod.runWatch(['--jurisdiction=UK', '--write-baseline'], { baselinePath: basePath, fetchImpl: async (u) => ok200(u, '<dc:modified>2026-10-29</dc:modified>') });
      const forcedRun = () => watchMod.runWatch(['--jurisdiction=UK'], {
        baselinePath: basePath,
        fetchImpl: async (u) => ok200(u, u.includes('/2015/15/') ? '<dc:modified>2027-01-15</dc:modified>' : '<dc:modified>2026-10-29</dc:modified>'),
      });
      const r1 = await forcedRun();
      assert.equal(r1.exitCode, 2);
      const client = makeMemoryClient();
      const first = await alertMod.applyStatuteAlert(r1.summary, { client });
      assert.equal(first.action, 'created'); assert.equal(client.issues.length, 1);
      assert.match(client.issues[0].title, /^\[legal-review\] Statute fingerprint changed: uk-cra-2015 \(UK\)$/);
      assert.deepEqual(client.issues[0].labels, ['legal-review']);
      assert.match(client.issues[0].body, /Official government feed/);
      assert.match(client.issues[0].body, /2027-01-15/);
      assert.match(client.issues[0].body, /https:\/\/www\.legislation\.gov\.uk\/ukpga\/2015\/15\/contents/);

      // Second weekly run with identical forced change deduplicates (1 issue total, 0 extra writes).
      const second = await alertMod.applyStatuteAlert((await forcedRun()).summary, { client });
      assert.equal(second.action, 'deduplicated'); assert.equal(second.issueNumber, 1);
      assert.equal(client.issues.length, 1); assert.equal(client.calls.create, 1); assert.equal(client.calls.update, 0);

      // Control: unofficial secondary source provenance is labelled explicitly.
      const usPlan = alertMod.planStatuteAlert(makeReport([SAMPLE_US_CHANGED]));
      assert.match(usPlan.issue.body, /Unofficial secondary source/);
      assert.doesNotMatch(usPlan.issue.body, /Official government feed/);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('NOT CHECKED alerts WITHOUT claiming a change; mixed separates sections; UNCHANGED opens 0 issues', async () => {
    const alertMod = await import(ALERT_URL);
    const ncClient = makeMemoryClient();
    const ncRes = await alertMod.applyStatuteAlert(makeReport([SAMPLE_OK, SAMPLE_NC]), { client: ncClient });
    assert.equal(ncRes.action, 'created');
    assert.deepEqual(ncClient.issues[0].labels, ['statute-watch-alert']);
    assert.match(ncClient.issues[0].title, /^\[statute-watch\] Probe NOT CHECKED \(no change claimed\): eu-gdpr-2016$/);
    assert.match(ncClient.issues[0].body, /No statute change is claimed/);
    assert.doesNotMatch(ncClient.issues[0].body, /Statute fingerprint changed|legal-review/i);
    const ncUpd = await alertMod.applyStatuteAlert(makeReport([SAMPLE_OK, { ...SAMPLE_NC, reason: 'timeout' }]), { client: ncClient });
    assert.equal(ncUpd.action, 'updated');
    assert.equal(ncClient.issues.length, 1);

    // Mixed CHANGED + NOT CHECKED separates confirmed changes from unverified probes.
    const mixClient = makeMemoryClient();
    await alertMod.applyStatuteAlert(makeReport([SAMPLE_OK, SAMPLE_CHANGED, SAMPLE_NC]), { client: mixClient });
    const body = mixClient.issues[0].body;
    const cIdx = body.indexOf('## Confirmed Statute Fingerprint Changes');
    const nIdx = body.indexOf('## Unverified Probes (NOT CHECKED — no change claimed)');
    assert.ok(cIdx >= 0 && nIdx > cIdx);
    assert.ok(body.slice(cIdx, nIdx).includes('nz-cga-1993') && !body.slice(cIdx, nIdx).includes('eu-gdpr-2016'));
    assert.ok(body.slice(nIdx).includes('eu-gdpr-2016') && body.slice(nIdx).includes('http_503'));

    // Control: all UNCHANGED -> 0 issues, 0 API calls, works without token.
    const noopClient = makeMemoryClient();
    assert.equal((await alertMod.applyStatuteAlert(makeReport([SAMPLE_OK]), { client: noopClient })).action, 'noop');
    assert.equal(noopClient.issues.length, 0);
    assert.equal(noopClient.calls.list, 0);
    assert.equal((await alertMod.applyStatuteAlert(makeReport([SAMPLE_OK]), { env: {} })).action, 'noop');
  });

  it('fails closed on malformed input, non-HTTPS API URL, missing token, non-2xx API, oversized body & redacts token', async () => {
    const alertMod = await import(ALERT_URL);
    assert.throws(() => alertMod.validateWatchReport(null), /JSON object/);
    assert.throws(() => alertMod.validateWatchReport(makeReport([])), /non-empty array/);
    assert.throws(() => alertMod.validateWatchReport({ ...makeReport([SAMPLE_OK]), unchanged: 0 }), /count mismatch/);
    assert.throws(() => alertMod.validateWatchReport(makeReport([{ ...SAMPLE_CHANGED, observedFingerprint: SAMPLE_CHANGED.baselineFingerprint }])), /identical/);
    assert.throws(() => alertMod.validateWatchReport(makeReport([{ ...SAMPLE_NC, reason: '' }])), /missing reason/);
    assert.throws(() => alertMod.validateWatchReport(makeReport([{ ...SAMPLE_OK, url: 'http://example.com' }])), /non-HTTPS/);
    assert.throws(() => alertMod.validateHttpsApiUrl('http://api.example.com'), /must use https/);
    assert.throws(() => alertMod.validateHttpsApiUrl('https://user:pass@api.example.com'), /credentials/);

    let fetchCalls = 0;
    const countFetch = async () => { fetchCalls += 1; return { status: 200, headers: new Headers(), text: async () => '[]' }; };
    await assert.rejects(() => alertMod.applyStatuteAlert(makeReport([SAMPLE_CHANGED]), {
      env: { GITHUB_API_URL: 'https://merjax.com/api/v3', GITHUB_REPOSITORY: 'ccantynz/gatetest', GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}' },
      fetchImpl: countFetch,
    }), alertMod.AlertNotCheckedError);
    assert.equal(fetchCalls, 0);

    const secret = 'tok_super_secret_do_not_leak_12345';
    await assert.rejects(() => alertMod.applyStatuteAlert(makeReport([SAMPLE_CHANGED]), {
      env: { GITHUB_API_URL: 'https://merjax.com/api/v3', GITHUB_REPOSITORY: 'ccantynz/gatetest', GITHUB_TOKEN: secret },
      fetchImpl: async () => ({ status: 500, statusText: 'Internal', headers: new Headers(), text: async () => JSON.stringify({ message: `bad ${secret}` }) }),
    }), (err) => err instanceof alertMod.AlertApiError && !String(err.message).includes(secret) && String(err.message).includes('[redacted]'));

    const bigClient = alertMod.createIssueClient({
      env: { GITHUB_API_URL: 'https://merjax.com/api/v3', GITHUB_REPOSITORY: 'ccantynz/gatetest', GITHUB_TOKEN: secret },
      maxBytes: 64, fetchImpl: async () => ({ status: 200, headers: new Headers({ 'content-length': '9999' }), body: { cancel: async () => undefined } }),
    });
    await assert.rejects(() => bigClient.listOpenIssues(), /response_too_large/);

    const runCli = (args, input, env = {}) => spawnSync(process.execPath, [ALERT_PATH, ...args], {
      input, encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, timeout: 15000,
    });
    const dry = runCli(['--dry-run', '--json'], JSON.stringify(makeReport([SAMPLE_CHANGED])));
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).action, 'dry-run');
    assert.equal(runCli([], '{bad json').status, 1);
    assert.equal(runCli(['--bogus'], '{}').status, 1);
    assert.equal(runCli([], JSON.stringify(makeReport([SAMPLE_CHANGED])), { GITHUB_REPOSITORY: 'ccantynz/gatetest' }).status, 3);
  });

  it('weekly workflow YAML parses cleanly, scopes token & permissions, and references existing scripts', () => {
    const yaml = (() => { try { return require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { return require('js-yaml'); } })();
    const raw = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const doc = yaml.load(raw);
    const on = doc.on || doc[true];
    assert.ok(Array.isArray(on.schedule) && on.schedule.length === 1 && /^\d+\s+\d+\s+\*\s+\*\s+[0-6]$/.test(on.schedule[0].cron));
    assert.ok(Object.prototype.hasOwnProperty.call(on, 'workflow_dispatch'));
    assert.deepEqual(doc.permissions, { issues: 'write', contents: 'read' });
    const steps = doc.jobs['statute-watch'].steps;
    assert.equal(steps.length, 3);
    assert.ok(!/secrets\./.test(JSON.stringify(steps[0])), 'feed probe step must not receive secrets');
    assert.match(String(steps[1].env && steps[1].env.GITHUB_TOKEN), /secrets\.GITHUB_TOKEN/);
    assert.match(steps[0].run, /scripts\/ops\/statute-watch\.mjs --json/);
    assert.match(steps[1].run, /scripts\/ops\/statute-watch-alert\.mjs/);
    assert.ok(!/continue-on-error\s*:\s*true/i.test(raw) && !/git\s+(?:commit|push)/i.test(raw));
    assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'ops', 'statute-watch.mjs')), true);
    assert.equal(fs.existsSync(ALERT_PATH), true);
  });
});
