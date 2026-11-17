'use strict';

// =============================================================================
// FLEET-CRAWL ESCALATION ON TWO HOSTS — scripts/ops/fleet-crawl-escalate.js
// =============================================================================
// The escalation now runs from .gluecron/workflows/fleet-crawl.yml as well as
// from GitHub Actions, so it speaks plain REST through `fetch` instead of `gh`
// (not on Gluecron's runner image; does not read GITHUB_API_URL). What must
// hold, with the control beside each rule (stub fetch; no network):
//   - GITHUB_API_URL set -> every call goes to that base; unset -> api.github.com;
//   - a missing token, a refused artifact list or an absent/expired/own-run
//     artifact is "NOT CHECKED" with the reason, and nothing is opened;
//   - both zip shapes are read: Gluecron's STORED member named after the
//     artifact, GitHub's DEFLATE member named after the file;
//   - the workflow files hand the token to the escalation step only, with
//     the least permissions, and docker-build fails loudly rather than skip.
// =============================================================================

const { describe, it } = require('node:test');
const { makeTempDir } = require('./helpers/tmp-dir');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const lib = require('../scripts/ops/fleet-crawl-lib');
const mod = require('../scripts/ops/fleet-crawl-escalate');

const ROOT = path.join(__dirname, '..');
const GLUECRON_API = 'https://gluecron.com/api/v3';
const GITHUB_API = 'https://api.github.com';
const REPO = 'ccantynz/gatetest';
const NOW = Date.parse('2026-10-05T06:00:00Z');

/** A one-file zip: STORED or DEFLATE, the sizes in the central directory as both hosts write them. */
function makeZip(files, { deflate = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const nm = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt16LE(nm.length, 26);
    locals.push(lh, nm, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nm);
    offset += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const platform = (name, miss) => lib.finalizePlatform({
  name, url: `https://${name}`,
  probe: { state: miss ? 'found' : 'clean', miss, exitCode: miss ? 1 : 0, command: `node bin/gatetest.js --server https://${name} --json`, startedAt: '2026-10-05T05:55:00Z', findings: miss ? [{ id: 'server-probe:performance.1', severity: 'error', message: 'Request failed — connect ETIMEDOUT' }] : [] },
  crawl: { state: 'clean', miss: false, findings: [] },
});
const result = (misses, runId, extra = {}) => ({
  schema: 1, generatedAt: '2026-10-05T05:55:00Z', runId, runUrl: `https://gluecron.com/${REPO}/actions/runs/${runId}`, sourceHost: 'runner-1 (linux)',
  platforms: ['gatetest.io', 'gluecron.com', 'tallrig.com'].map((n) => platform(n, misses.includes(n))), ...extra,
});
const art = (id, runId, createdAt, extra = {}) => ({ id, name: 'fleet-crawl-result', expired: false, created_at: createdAt, workflow_run: { id: runId }, ...extra });

/** A host stand-in: records every URL; the artifact list can be refused. */
function host({ previous = result(['tallrig.com'], 'run-100'), artifacts, listStatus = 200, zip } = {}) {
  const calls = [];
  const arts = artifacts || [art('a2', 'run-200', '2026-10-05T05:56:00Z'), art('a1', 'run-100', '2026-10-04T05:56:00Z')];
  const bytes = zip || makeZip([['fleet-crawl-result', JSON.stringify(previous)]]);
  const reply = (status, body) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push({ url, method, auth: init.headers && init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
    if (u.pathname.endsWith('/actions/artifacts')) return listStatus === 200 ? reply(200, { artifacts: arts }) : reply(listStatus, { message: 'Forbidden: this token may not read artifacts' });
    if (/\/zip$/.test(u.pathname)) return { status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    if (method === 'GET' && u.pathname.endsWith('/issues')) return reply(200, []);
    if (method === 'POST' && u.pathname.endsWith('/issues')) return reply(201, { number: 41, html_url: `${u.origin}/${REPO}/issues/41` });
    throw new Error(`unexpected ${method} ${url}`);
  };
  return { fetchImpl, calls };
}

function runMain(current, env, inject) {
  const dir = makeTempDir('fleet-host-');
  const file = path.join(dir, 'current.json');
  fs.writeFileSync(file, JSON.stringify(current));
  const orig = console.log;
  console.log = () => {};
  return mod.main(['--current', file], { GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: 'run-200', ...env }, { now: () => NOW, ...inject })
    .finally(() => { console.log = orig; });
}

describe('API base and token: GITHUB_API_URL else api.github.com', () => {
  it('resolveApiBase uses GITHUB_API_URL (trailing slash trimmed); control: unset/blank is api.github.com', () => {
    assert.equal(mod.resolveApiBase({ GITHUB_API_URL: `${GLUECRON_API}/` }), GLUECRON_API);
    assert.equal(mod.resolveApiBase({}), GITHUB_API);
    assert.equal(mod.resolveApiBase({ GITHUB_API_URL: ' ' }), GITHUB_API);
  });

  it('resolveToken takes GITHUB_TOKEN, then GH_TOKEN; an unsubstituted ${{ secrets.X }} is no token', () => {
    assert.equal(mod.resolveToken({ GITHUB_TOKEN: 'a', GH_TOKEN: 'b' }), 'a');
    assert.equal(mod.resolveToken({ GH_TOKEN: 'b' }), 'b');
    assert.equal(mod.resolveToken({ GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}' }), '');
    assert.equal(mod.resolveToken({}), '');
  });

  it('GITHUB_API_URL set: every call (artifact list, zip, issue list, issue create) goes to the Gluecron base', async () => {
    const h = host();
    const lines = await runMain(result(['tallrig.com'], 'run-200'), { GITHUB_API_URL: GLUECRON_API, GITHUB_TOKEN: 'gcwt_t' }, { fetchImpl: h.fetchImpl });
    assert.match(lines.join('\n'), /tallrig\.com -> opened #41/);
    assert.ok(h.calls.length >= 4);
    assert.ok(h.calls.every((c) => c.url.startsWith(`${GLUECRON_API}/repos/${REPO}/`)), h.calls.map((c) => c.url).join('\n'));
    assert.ok(h.calls.every((c) => c.auth === 'Bearer gcwt_t'));
  });

  it('control: GITHUB_API_URL unset uses api.github.com (and GH_TOKEN works, as in the GitHub workflow)', async () => {
    const h = host();
    await runMain(result(['tallrig.com'], 'run-200'), { GH_TOKEN: 'ghs_t' }, { fetchImpl: h.fetchImpl });
    assert.ok(h.calls.length >= 4);
    assert.ok(h.calls.every((c) => c.url.startsWith(`${GITHUB_API}/repos/${REPO}/`)));
  });
});

describe('not checked, never success', () => {
  it('a missing token prints NOT CHECKED, names the misses, and makes no call', async () => {
    for (const env of [{ GITHUB_API_URL: GLUECRON_API }, { GITHUB_API_URL: GLUECRON_API, GITHUB_TOKEN: '${{ secrets.GITHUB_TOKEN }}' }]) {
      const h = host();
      const out = (await runMain(result(['tallrig.com'], 'run-200'), env, { fetchImpl: h.fetchImpl })).join('\n');
      assert.match(out, /NOT CHECKED — no token/);
      assert.match(out, /tallrig\.com/);
      assert.equal(h.calls.length, 0);
    }
  });

  it('control: no platform missed -> no token needed and no call (the common day)', async () => {
    const h = host();
    const out = (await runMain(result([], 'run-200'), { GITHUB_API_URL: GLUECRON_API }, { fetchImpl: h.fetchImpl })).join('\n');
    assert.match(out, /no platform missed/);
    assert.equal(h.calls.length, 0);
  });

  it('a refused artifact list (the Gluecron job token\'s case today) says so with the status, and opens nothing', async () => {
    const h = host({ listStatus: 403 });
    const out = (await runMain(result(['tallrig.com'], 'run-200'), { GITHUB_API_URL: GLUECRON_API, GITHUB_TOKEN: 'gcwt_t' }, { fetchImpl: h.fetchImpl })).join('\n');
    assert.match(out, /NOT CHECKED — previous result unavailable \(the artifact list was refused \(HTTP 403: .*may not read artifacts.*\) — this token cannot read the previous run's artifact\)/);
    assert.equal(h.calls.filter((c) => c.method === 'POST').length, 0);
  });

  const unavailable = async (opts, current = result(['tallrig.com'], 'run-200')) => {
    const h = host(opts);
    const out = (await runMain(current, { GITHUB_API_URL: GLUECRON_API, GITHUB_TOKEN: 'gcwt_t' }, { fetchImpl: h.fetchImpl })).join('\n');
    assert.equal(h.calls.filter((c) => c.method === 'POST').length, 0, 'nothing opened');
    return out;
  };

  it('no artifact yet / only this run\'s own / only a manual re-run minutes ago / expired -> NOT CHECKED with the reason', async () => {
    assert.match(await unavailable({ artifacts: [] }), /no fleet-crawl-result artifact exists yet/);
    assert.match(await unavailable({ artifacts: [art('a2', 'run-200', '2026-10-05T05:56:00Z')] }), /the only fleet-crawl-result artifact is this run's own/);
    assert.match(await unavailable({ artifacts: [art('a2', 'run-200', '2026-10-05T05:56:00Z'), art('a3', 'run-199', '2026-10-05T05:30:00Z')] }), /under 12h old \(a manual re-run/);
    assert.match(await unavailable({ artifacts: [art('a1', 'run-100', '2026-10-04T05:56:00Z', { expired: true })] }), /has expired/);
  });

  it('control: the same shape with a day-old artifact of another run DOES open the issue', async () => {
    const h = host({ artifacts: [art('a2', 'run-200', '2026-10-05T05:56:00Z'), art('a1', 'run-100', '2026-10-04T05:56:00Z')] });
    const out = (await runMain(result(['tallrig.com'], 'run-200'), { GITHUB_API_URL: GLUECRON_API, GITHUB_TOKEN: 'gcwt_t' }, { fetchImpl: h.fetchImpl })).join('\n');
    assert.match(out, /opened #41/);
  });

  it('a downloaded result that is this run\'s own, or not a fleet-crawl result, is NOT CHECKED', async () => {
    const own = await unavailable({ zip: makeZip([['fleet-crawl-result', JSON.stringify(result(['tallrig.com'], 'run-200'))]]) });
    assert.match(own, /is this run's own result/);
    const junk = await unavailable({ zip: makeZip([['fleet-crawl-result', JSON.stringify({ hello: 1 })]]) });
    assert.match(junk, /not a fleet-crawl result/);
    const notZip = await unavailable({ zip: Buffer.from('definitely not a zip file at all') });
    assert.match(notZip, /not a zip archive/);
  });

  it('a recovered platform yesterday (control): previous run clean -> no issue', async () => {
    const out = await unavailable({ previous: result([], 'run-100') });
    assert.match(out, /none missed the previous run too/);
  });
});

describe('readZipMember: both hosts\' zips', () => {
  const body = JSON.stringify({ platforms: [] });
  it('Gluecron: a STORED member named after the artifact (not the file)', () => {
    assert.equal(mod.readZipMember(makeZip([['fleet-crawl-result', body]]), lib.RESULT_FILE), body);
  });
  it('GitHub: a DEFLATE member named after the file', () => {
    assert.equal(mod.readZipMember(makeZip([[lib.RESULT_FILE, body]], { deflate: true }), lib.RESULT_FILE), body);
  });
  it('picks the preferred name among several files; with none preferred and several files it refuses', () => {
    const many = makeZip([['other.txt', 'x'], [lib.RESULT_FILE, body]]);
    assert.equal(mod.readZipMember(many, lib.RESULT_FILE), body);
    assert.throws(() => mod.readZipMember(makeZip([['a', '1'], ['b', '2']]), lib.RESULT_FILE), /holds 2 files and none is/);
  });
  it('refuses a non-zip and a truncated zip with a plain error', () => {
    assert.throws(() => mod.readZipMember(Buffer.from('nope'), lib.RESULT_FILE), /not a zip archive/);
    const zip = makeZip([['fleet-crawl-result', body]]);
    assert.throws(() => mod.readZipMember(zip.subarray(0, zip.length - 30), lib.RESULT_FILE));
  });
});

describe('the evidence is host-neutral', () => {
  it('names no host: the runner is "CI runner" when the result carries none', () => {
    const cur = result(['tallrig.com'], 'run-200', { sourceHost: null });
    const p = cur.platforms.find((x) => x.name === 'tallrig.com');
    const text = mod.evidenceBody(p, p, { runUrl: null, generatedAt: 't', prevRunUrl: null });
    assert.match(text, /— CI runner/);
    assert.doesNotMatch(text, /GitHub/);
  });
});

// ---- the workflow files ------------------------------------------------------

/** The file with comment lines dropped: header comments name what the rules forbid. */
const code = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const stepsOf = (text) => text.slice(text.indexOf('    steps:\n') + '    steps:\n'.length).split(/\n(?=      - )/);

describe('.gluecron/workflows/fleet-crawl.yml: escalation wired with the least privilege', () => {
  const yml = code('.gluecron/workflows/fleet-crawl.yml');
  const steps = stepsOf(yml);
  const escalate = steps.find((s) => /fleet-crawl-escalate\.js/.test(s));
  const upload = steps.find((s) => /upload-artifact/.test(s));

  it('asks for contents:read, issues:write and actions:read — nothing wider', () => {
    assert.match(yml, /\npermissions:\n  contents: read\n  issues: write\n  actions: read\n/);
    assert.doesNotMatch(yml, /write-all|read-all|contents: write|pull-requests|packages/);
  });

  it('uploads this run\'s result and escalates after it, both under always()', () => {
    assert.ok(upload && escalate);
    assert.match(upload, /uses: actions\/upload-artifact@[0-9a-f]{40}/);
    assert.match(upload, /name: fleet-crawl-result\n\s+path: fleet-crawl-result\.json/);
    assert.match(upload, /if: always\(\)/);
    assert.match(escalate, /if: always\(\)/);
    assert.ok(steps.indexOf(upload) < steps.indexOf(escalate));
    assert.match(escalate, /--current fleet-crawl-result\.json/);
  });

  it('hands the job token to the escalation step\'s env only; no other step sees a secret', () => {
    assert.match(escalate, /env:\n\s+GITHUB_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
    for (const s of steps.filter((x) => x !== escalate)) assert.doesNotMatch(s, /secrets\./);
  });

  it('keeps the file\'s promise that the verdicts are data: no continue-on-error, the escalation never turns the run red', () => {
    assert.doesNotMatch(yml, /continue-on-error/);
    assert.match(fs.readFileSync(path.join(ROOT, 'scripts/ops/fleet-crawl-escalate.js'), 'utf8'), /process\.exitCode = 0/);
  });
});
