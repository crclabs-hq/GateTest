import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AlertApiError,
  AlertNotCheckedError,
  LEGAL_REVIEW_LABEL,
  LEGAL_REVIEW_MARKER_PREFIX,
  NOT_CHECKED_LABEL,
  NOT_CHECKED_MARKER_PREFIX,
  applyStatuteAlert,
  createIssueClient,
  parseAlertArgs,
  planStatuteAlert,
  runCli,
  validateHttpsApiUrl,
  validateWatchReport,
} from '../../scripts/ops/statute-watch-alert.mjs';

function makeEntry(overrides = {}) {
  return {
    id: 'nz-privacy-act-2020',
    jurisdiction: 'NZ',
    title: 'Privacy Act 2020',
    official: true,
    url: 'https://www.legislation.govt.nz/act/public/2020/0031/latest/whole.html',
    status: 'UNCHANGED',
    ...overrides,
  };
}

function makeChangedEntry(overrides = {}) {
  return makeEntry({
    id: 'nz-privacy-act-2020',
    jurisdiction: 'NZ',
    title: 'Privacy Act 2020',
    official: true,
    status: 'CHANGED',
    baselineFingerprint: 'sha256:aaaa1111',
    observedFingerprint: 'sha256:bbbb2222',
    revisionDate: '2026-04-01',
    ...overrides,
  });
}

function makeNotCheckedEntry(overrides = {}) {
  return makeEntry({
    id: 'au-privacy-act-1988',
    jurisdiction: 'AU',
    title: 'Privacy Act 1988',
    official: false,
    url: 'https://www.legislation.gov.au/C2004A03712/latest/text',
    status: 'NOT CHECKED',
    reason: 'http_503',
    ...overrides,
  });
}

function makeReport(results) {
  const counts = { unchanged: 0, changed: 0, baselined: 0, notChecked: 0 };
  for (const r of results) {
    if (r.status === 'UNCHANGED') counts.unchanged += 1;
    else if (r.status === 'CHANGED') counts.changed += 1;
    else if (r.status === 'BASELINED') counts.baselined += 1;
    else if (r.status === 'NOT CHECKED') counts.notChecked += 1;
  }
  return { total: results.length, ...counts, results };
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

function createStubClient(overrides = {}) {
  const calls = {
    listOpenIssues: [],
    ensureLabel: [],
    createIssue: [],
    updateIssue: [],
  };
  const client = {
    calls,
    async listOpenIssues(label) {
      calls.listOpenIssues.push(label ?? null);
      if (overrides.listOpenIssues) return overrides.listOpenIssues(label);
      return [];
    },
    async ensureLabel(name, opts) {
      calls.ensureLabel.push({ name, opts });
      if (overrides.ensureLabel) return overrides.ensureLabel(name, opts);
      return 'created';
    },
    async createIssue(payload) {
      calls.createIssue.push(payload);
      if (overrides.createIssue) return overrides.createIssue(payload);
      return { number: 42, ...payload };
    },
    async updateIssue(number, payload) {
      calls.updateIssue.push({ number, ...payload });
      if (overrides.updateIssue) return overrides.updateIssue(number, payload);
      return { number, ...payload };
    },
  };
  return client;
}

const tempDirs = [];
function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statute-watch-alert-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('parseAlertArgs', () => {
  test('parses defaults and supported flags', () => {
    expect(parseAlertArgs([])).toEqual({ input: null, dryRun: false, json: false });
    expect(parseAlertArgs(['--dry-run', '--json', '--input=/tmp/report.json'])).toEqual({
      input: '/tmp/report.json',
      dryRun: true,
      json: true,
    });
  });

  test('rejects unknown flags and empty --input=', () => {
    expect(() => parseAlertArgs(['--input='])).toThrow('Unknown CLI argument "--input="');
    expect(() => parseAlertArgs(['--bogus'])).toThrow('Unknown CLI argument "--bogus"');
    expect(() => parseAlertArgs(['positional.json'])).toThrow('Unknown CLI argument "positional.json"');
  });
});

describe('validateWatchReport', () => {
  test('accepts a valid report covering all four statuses', () => {
    const report = makeReport([
      makeEntry({ id: 'a-unchanged', status: 'UNCHANGED' }),
      makeEntry({ id: 'b-baselined', status: 'BASELINED' }),
      makeChangedEntry({ id: 'c-changed' }),
      makeNotCheckedEntry({ id: 'd-not-checked' }),
    ]);
    expect(validateWatchReport(report)).toBe(report);
  });

  test('rejects malformed top-level shapes and mismatched totals/counts', () => {
    expect(() => validateWatchReport(null)).toThrow('must be a JSON object');
    expect(() => validateWatchReport([])).toThrow('must be a JSON object');
    expect(() => validateWatchReport({ total: 0, results: [] })).toThrow('non-empty array');

    const badTotal = makeReport([makeEntry()]);
    badTotal.total = 2;
    expect(() => validateWatchReport(badTotal)).toThrow('total does not match results.length');

    const badCount = makeReport([makeEntry()]);
    badCount.unchanged = 0;
    expect(() => validateWatchReport(badCount)).toThrow('count mismatch for "unchanged"');
  });

  test('rejects invalid entry fields, URLs, and status-specific requirements', () => {
    expect(() => validateWatchReport({ total: 1, unchanged: 1, changed: 0, baselined: 0, notChecked: 0, results: [null] }))
      .toThrow('result entry must be an object');

    expect(() => validateWatchReport(makeReport([makeEntry({ title: '   ' })])))
      .toThrow('missing "title"');

    expect(() => validateWatchReport(makeReport([makeEntry({ official: 'yes' })])))
      .toThrow('missing boolean official flag');

    expect(() => validateWatchReport(makeReport([makeEntry({ url: 'http://example.com/act' })])))
      .toThrow('invalid or non-HTTPS url');

    expect(() => validateWatchReport(makeReport([makeEntry({ url: 'https://user:pass@example.com/act' })])))
      .toThrow('invalid or non-HTTPS url');

    expect(() => validateWatchReport(makeReport([makeEntry({ status: 'UNKNOWN' })])))
      .toThrow('invalid status "UNKNOWN"');

    expect(() => validateWatchReport(makeReport([makeChangedEntry({ observedFingerprint: '' })])))
      .toThrow('missing fingerprint(s)');

    expect(() => validateWatchReport(makeReport([makeChangedEntry({ observedFingerprint: 'sha256:aaaa1111' })])))
      .toThrow('identical fingerprints');

    expect(() => validateWatchReport(makeReport([makeChangedEntry({ revisionDate: '' })])))
      .toThrow('missing revisionDate');

    expect(() => validateWatchReport(makeReport([makeNotCheckedEntry({ reason: '  ' })])))
      .toThrow('missing reason');
  });
});

describe('planStatuteAlert', () => {
  test('returns noop when all entries are UNCHANGED or BASELINED', () => {
    const report = makeReport([
      makeEntry({ id: 'act-1', status: 'UNCHANGED' }),
      makeEntry({ id: 'act-2', status: 'BASELINED' }),
    ]);
    expect(planStatuteAlert(report)).toEqual({ kind: 'unchanged', action: 'noop', issue: null });
  });

  test('plans a deterministic legal-review issue for CHANGED entries and includes NOT CHECKED section when present', () => {
    const changedA = makeChangedEntry({ id: 'uk-dpa-2018', jurisdiction: 'UK', title: 'Data Protection Act 2018' });
    const changedB = makeChangedEntry({ id: 'nz-privacy-act-2020', jurisdiction: 'NZ' });
    const unverified = makeNotCheckedEntry();
    const unchanged = makeEntry({ id: 'eu-gdpr', jurisdiction: 'EU', title: 'GDPR' });

    const plan1 = planStatuteAlert(makeReport([changedA, unverified, changedB, unchanged]));
    const plan2 = planStatuteAlert(makeReport([unchanged, changedB, changedA, unverified]));

    expect(plan1.kind).toBe('changed');
    expect(plan1.action).toBe('upsert-issue');
    expect(plan1.issue.label).toBe(LEGAL_REVIEW_LABEL);
    expect(plan1.issue.marker.startsWith(LEGAL_REVIEW_MARKER_PREFIX)).toBe(true);
    expect(plan1.issue.matchPrefix).toBe(plan1.issue.marker);
    expect(plan1.issue.title).toBe('[legal-review] Statute fingerprint changed: nz-privacy-act-2020, uk-dpa-2018 (NZ, UK)');
    expect(plan1.issue.body).toContain('## Confirmed Statute Fingerprint Changes');
    expect(plan1.issue.body).toContain('## Unverified Probes (NOT CHECKED — no change claimed)');
    expect(plan1.issue.body).toContain('Official government feed');
    expect(plan1.issue.body).toContain('Unofficial secondary source');
    expect(plan1.issue.body).toContain('Verified unchanged: 1/4.');
    expect(plan1.issue.marker).toBe(plan2.issue.marker);
    expect(plan1.issue.body).toBe(plan2.issue.body);
  });

  test('truncates issue title ID list when more than 3 statutes change', () => {
    const report = makeReport([
      makeChangedEntry({ id: 'd-statute', jurisdiction: 'NZ' }),
      makeChangedEntry({ id: 'b-statute', jurisdiction: 'NZ' }),
      makeChangedEntry({ id: 'a-statute', jurisdiction: 'NZ' }),
      makeChangedEntry({ id: 'c-statute', jurisdiction: 'NZ' }),
    ]);
    const plan = planStatuteAlert(report);
    expect(plan.issue.title).toBe('[legal-review] Statute fingerprint changed: a-statute, b-statute, c-statute (+1 more) (NZ)');
  });

  test('plans a NOT CHECKED issue with shared prefix matching and explicit no-change-claimed wording', () => {
    const report = makeReport([makeNotCheckedEntry(), makeEntry()]);
    const plan = planStatuteAlert(report);

    expect(plan.kind).toBe('not-checked');
    expect(plan.action).toBe('upsert-issue');
    expect(plan.issue.label).toBe(NOT_CHECKED_LABEL);
    expect(plan.issue.marker.startsWith(NOT_CHECKED_MARKER_PREFIX)).toBe(true);
    expect(plan.issue.matchPrefix).toBe(NOT_CHECKED_MARKER_PREFIX);
    expect(plan.issue.title).toBe('[statute-watch] Probe NOT CHECKED (no change claimed): au-privacy-act-1988');
    expect(plan.issue.body).toContain('**No statute change is claimed.**');
    expect(plan.issue.body).toContain('Verified unchanged: 1/2.');
  });
});

describe('validateHttpsApiUrl', () => {
  test('accepts HTTPS URLs and strips trailing slashes', () => {
    expect(validateHttpsApiUrl('https://api.github.com///')).toBe('https://api.github.com');
    expect(validateHttpsApiUrl('  https://git.internal.example/api/v1/  ')).toBe('https://git.internal.example/api/v1');
  });

  test('rejects empty, malformed, non-HTTPS, and credential-bearing URLs', () => {
    expect(() => validateHttpsApiUrl('')).toThrow(AlertApiError);
    expect(() => validateHttpsApiUrl('not a url')).toThrow(AlertApiError);
    expect(() => validateHttpsApiUrl('http://api.github.com')).toThrow('must use https://');
    expect(() => validateHttpsApiUrl('https://user:secret@api.github.com')).toThrow('must not embed credentials');
  });
});

describe('createIssueClient', () => {
  const baseEnv = {
    GITHUB_TOKEN: 'ghp_supersecret_token_999',
    GITHUB_REPOSITORY: 'acme/platform',
    GITHUB_API_URL: 'https://api.example.test',
  };

  test('throws AlertNotCheckedError when token is missing, placeholder, or repo is malformed', async () => {
    const fetchStub = async () => jsonResponse([]);

    const noToken = createIssueClient({ env: { GITHUB_REPOSITORY: 'acme/platform' }, fetchImpl: fetchStub });
    await expect(noToken.listOpenIssues()).rejects.toBeInstanceOf(AlertNotCheckedError);

    const placeholderToken = createIssueClient({
      env: { GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}', GITHUB_REPOSITORY: 'acme/platform' },
      fetchImpl: fetchStub,
    });
    await expect(placeholderToken.listOpenIssues()).rejects.toBeInstanceOf(AlertNotCheckedError);

    const badRepo = createIssueClient({
      env: { GH_TOKEN: 'valid-token', GITHUB_REPOSITORY: 'invalid-repo-name' },
      fetchImpl: fetchStub,
    });
    await expect(badRepo.listOpenIssues()).rejects.toBeInstanceOf(AlertNotCheckedError);
  });

  test('uses GH_TOKEN fallback, sends required headers/redirect mode, and paginates listOpenIssues', async () => {
    const requests = [];
    const page1 = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `Issue ${i + 1}`, body: '' }));
    const page2 = [{ number: 101, title: 'Issue 101', body: '' }];

    const client = createIssueClient({
      env: { GH_TOKEN: 'gh_fallback_tok', GITHUB_REPOSITORY: 'acme/platform', GITHUB_API_URL: 'https://api.example.test/' },
      fetchImpl: async (url, init) => {
        requests.push({ url, init });
        const parsed = new URL(url);
        return jsonResponse(parsed.searchParams.get('page') === '1' ? page1 : page2);
      },
    });

    const issues = await client.listOpenIssues(LEGAL_REVIEW_LABEL);
    expect(issues).toHaveLength(101);
    expect(requests).toHaveLength(2);
    expect(requests[0].init.redirect).toBe('error');
    expect(requests[0].init.headers.Authorization).toBe('Bearer gh_fallback_tok');
    expect(requests[0].init.headers['User-Agent']).toBe('GateTest-StatuteWatch/1.0');
    expect(new URL(requests[0].url).searchParams.get('labels')).toBe(LEGAL_REVIEW_LABEL);
  });

  test('refuses non-array list responses and pagination exceeding 1000 items', async () => {
    const nonArrayClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async () => jsonResponse({ message: 'unexpected object' }),
    });
    await expect(nonArrayClient.listOpenIssues()).rejects.toThrow('expected array response');

    const fullPage = Array.from({ length: 100 }, (_, i) => ({ number: i + 1 }));
    const endlessClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async () => jsonResponse(fullPage),
    });
    await expect(endlessClient.listOpenIssues()).rejects.toThrow('exceeded 1000 items');
  });

  test('ensureLabel skips creation if present and tolerates 409/422 race on create', async () => {
    let postCalls = 0;
    const existingClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async (url, init) => {
        if (init.method === 'GET') return jsonResponse([{ name: LEGAL_REVIEW_LABEL }]);
        postCalls += 1;
        return jsonResponse({}, 201);
      },
    });
    expect(await existingClient.ensureLabel(LEGAL_REVIEW_LABEL)).toBe('exists');
    expect(postCalls).toBe(0);

    const raceClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async (_url, init) => {
        if (init.method === 'GET') return jsonResponse([]);
        return jsonResponse({ message: 'already_exists' }, 422);
      },
    });
    expect(await raceClient.ensureLabel(LEGAL_REVIEW_LABEL, { color: 'D93F0B', description: 'desc' })).toBe('created');
  });

  test('createIssue validates integer issue number and updateIssue falls back to number on empty body', async () => {
    const badCreateClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async () => jsonResponse({ id: 1 }),
    });
    await expect(badCreateClient.createIssue({ title: 't', body: 'b', labels: [] }))
      .rejects.toThrow('no valid issue number');

    const patchClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async () => new Response('', { status: 204 }),
    });
    expect(await patchClient.updateIssue(77, { title: 't', body: 'b' })).toEqual({ number: 77 });
  });

  test('classifies 401/403, network errors, and timeouts as AlertNotCheckedError and redacts token', async () => {
    const authClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async () => jsonResponse({ message: `bad token ${baseEnv.GITHUB_TOKEN}` }, 403),
    });
    try {
      await authClient.listOpenIssues();
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(AlertNotCheckedError);
      expect(err.message).toContain('[redacted]');
      expect(err.message).not.toContain(baseEnv.GITHUB_TOKEN);
    }

    const netClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async () => {
        throw new Error(`ECONNREFUSED using ${baseEnv.GITHUB_TOKEN}`);
      },
    });
    try {
      await netClient.listOpenIssues();
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(AlertNotCheckedError);
      expect(err.message).toContain('[redacted]');
      expect(err.message).not.toContain(baseEnv.GITHUB_TOKEN);
    }

    const timeoutClient = createIssueClient({
      env: baseEnv,
      timeoutMs: 25,
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      }),
    });
    await expect(timeoutClient.listOpenIssues()).rejects.toThrow('timeout');
  });

  test('classifies HTTP 500 and oversized response bodies as AlertApiError', async () => {
    const serverErrClient = createIssueClient({
      env: baseEnv,
      fetchImpl: async () => jsonResponse({ message: 'internal failure' }, 500),
    });
    try {
      await serverErrClient.listOpenIssues();
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(AlertApiError);
      expect(err.status).toBe(500);
    }

    const hugePayload = JSON.stringify({ data: 'x'.repeat(512) });
    const boundedClient = createIssueClient({
      env: baseEnv,
      maxBytes: 64,
      fetchImpl: async () => jsonResponse(hugePayload, 200, { 'content-length': String(hugePayload.length) }),
    });
    await expect(boundedClient.listOpenIssues()).rejects.toBeInstanceOf(AlertApiError);
  });
});

describe('applyStatuteAlert', () => {
  test('returns noop for unchanged reports without calling the API client', async () => {
    const client = createStubClient();
    const res = await applyStatuteAlert(makeReport([makeEntry()]), { client });
    expect(res).toEqual({ ok: true, kind: 'unchanged', action: 'noop', issueNumber: null, dryRun: false });
    expect(client.calls.listOpenIssues).toHaveLength(0);
  });

  test('returns dry-run plan details without calling the API client', async () => {
    const client = createStubClient();
    const res = await applyStatuteAlert(makeReport([makeChangedEntry()]), { dryRun: true, client });
    expect(res.ok).toBe(true);
    expect(res.kind).toBe('changed');
    expect(res.action).toBe('dry-run');
    expect(res.dryRun).toBe(true);
    expect(res.label).toBe(LEGAL_REVIEW_LABEL);
    expect(res.marker.startsWith(LEGAL_REVIEW_MARKER_PREFIX)).toBe(true);
    expect(client.calls.listOpenIssues).toHaveLength(0);
  });

  test('creates a new issue and ignores pull requests containing the same marker', async () => {
    const report = makeReport([makeChangedEntry()]);
    const plan = planStatuteAlert(report);
    const client = createStubClient({
      listOpenIssues: () => [
        { number: 99, pull_request: { url: 'https://api.github.com/repos/a/b/pulls/99' }, title: plan.issue.title, body: plan.issue.body },
      ],
    });

    const res = await applyStatuteAlert(report, { client });
    expect(res).toEqual({
      ok: true,
      kind: 'changed',
      action: 'created',
      issueNumber: 42,
      marker: plan.issue.marker,
      dryRun: false,
    });
    expect(client.calls.ensureLabel).toHaveLength(1);
    expect(client.calls.createIssue).toHaveLength(1);
    expect(client.calls.createIssue[0].labels).toEqual([LEGAL_REVIEW_LABEL]);
  });

  test('deduplicates when an identical open issue already exists (even if label was removed)', async () => {
    const report = makeReport([makeChangedEntry()]);
    const plan = planStatuteAlert(report);
    const client = createStubClient({
      listOpenIssues: (label) => (label ? [] : [{ number: 15, title: plan.issue.title, body: `${plan.issue.body}\n` }]),
    });

    const res = await applyStatuteAlert(report, { client });
    expect(res).toEqual({
      ok: true,
      kind: 'changed',
      action: 'deduplicated',
      issueNumber: 15,
      marker: plan.issue.marker,
      dryRun: false,
    });
    expect(client.calls.listOpenIssues).toEqual([LEGAL_REVIEW_LABEL, null]);
    expect(client.calls.updateIssue).toHaveLength(0);
    expect(client.calls.createIssue).toHaveLength(0);
  });

  test('updates existing NOT CHECKED issue in place when failure reason changes', async () => {
    const report = makeReport([makeNotCheckedEntry({ reason: 'timeout' })]);
    const plan = planStatuteAlert(report);
    const client = createStubClient({
      listOpenIssues: () => [
        {
          number: 23,
          title: '[statute-watch] Probe NOT CHECKED (no change claimed): au-privacy-act-1988',
          body: `${NOT_CHECKED_MARKER_PREFIX}0000000000000000 -->\nold body`,
        },
      ],
    });

    const res = await applyStatuteAlert(report, { client });
    expect(res).toEqual({
      ok: true,
      kind: 'not-checked',
      action: 'updated',
      issueNumber: 23,
      marker: plan.issue.marker,
      dryRun: false,
    });
    expect(client.calls.updateIssue).toEqual([{
      number: 23,
      title: plan.issue.title,
      body: plan.issue.body,
    }]);
    expect(client.calls.createIssue).toHaveLength(0);
  });
});

describe('runCli', () => {
  test('reads report from --input file and runs alert pipeline', async () => {
    const dir = createTempDir();
    const inputPath = path.join(dir, 'report.json');
    fs.writeFileSync(inputPath, JSON.stringify(makeReport([makeChangedEntry()])), 'utf8');
    const client = createStubClient();

    const { opts, result } = await runCli([`--input=${inputPath}`, '--json'], { client });
    expect(opts).toEqual({ input: inputPath, dryRun: false, json: true });
    expect(result.action).toBe('created');
    expect(result.issueNumber).toBe(42);
  });

  test('rejects invalid JSON and oversized input files', async () => {
    const dir = createTempDir();
    const badJsonPath = path.join(dir, 'bad.json');
    fs.writeFileSync(badJsonPath, '{not valid json', 'utf8');
    await expect(runCli([`--input=${badJsonPath}`, '--dry-run'])).rejects.toThrow('Invalid statute-watch JSON');

    const hugePath = path.join(dir, 'huge.json');
    fs.writeFileSync(hugePath, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
    await expect(runCli([`--input=${hugePath}`, '--dry-run'])).rejects.toThrow('input file exceeds maximum size');
  });
});
