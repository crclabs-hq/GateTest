'use strict';

// =============================================================================
// FLEET CRAWL — the scheduled peer-testing workflow and its three scripts.
// =============================================================================
// Craig 2026-10-05: stand up the fleet crawl (docs/HANDOFF.md section 4) as a
// deterministic repo workflow. The contract worth pinning is the one that costs
// money when it breaks (CLAUDE.md, Usage Doctrine Meter 2): the job must end
// green whatever the peer platforms do, so a red scheduled run on main never
// summons the AI CI Fixer; platforms run one at a time with a time-box; and
// two misses in a row open exactly ONE issue, never a duplicate.
//
// Control pairs: every rule below has the line that must fire and the idiom
// beside it that must stay quiet (a 403 is not a miss; a recovered platform
// does not escalate; an existing open issue is commented on, not duplicated).
// =============================================================================

const { describe, it, after } = require('node:test');
const { makeTempDir: makeScratch, removeTempDir } = require('./helpers/tmp-dir');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Every scratch dir is removed when the file's tests end and, through makeTempDir, when the process exits: a cancelled file (the runner's
// file timeout) used to leave its fleet-* dirs behind.
const scratchDirs = [];
const makeTempDir = (prefix) => { const d = makeScratch(prefix); scratchDirs.push(d); return d; };
after(() => { for (const d of scratchDirs) removeTempDir(d); });
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const lib = require('../scripts/ops/fleet-crawl-lib');
const escalateMod = require('../scripts/ops/fleet-crawl-escalate');
const summaryMod = require('../scripts/ops/fleet-crawl-summary');

const yml = read('.github/workflows/fleet-crawl.yml').replace(/\r\n/g, '\n');
const cfg = lib.loadTargets();

/** Steps of the single job as { name, text } slices of the yaml. */
function steps(text) {
  const body = text.slice(text.indexOf('    steps:\n') + '    steps:\n'.length);
  return body.split(/\n(?=      - )/).map((chunk) => ({
    name: (chunk.match(/- name: (.+)/) || chunk.match(/- uses: (.+)/) || [])[1] || chunk.split('\n')[0],
    text: chunk,
  }));
}

const probeDoc = (checks) => ({ target: 'https://x.test', durationMs: 5, summary: 's', groups: [{ name: 'performance', checks }, { name: 'headers', checks: [] }] });
const ok = { name: 'performance.1', passed: true, severity: 'info', message: 'HTTP 200' };
const bad = (message, severity = 'error', name = 'performance.1') => ({ name, passed: false, severity, message });
const probeRun = (doc, extra = {}) => ({ status: 'ran', exitCode: 0, doc, durationMs: 9, target: 'https://x.test', ...extra });

describe('fleet-crawl.yml: schedule, overlap, sequence', () => {
  it('schedules daily near 06:00Z (a jittered minute) and can be dispatched by hand', () => {
    const m = yml.match(/- cron: '(\d+) (\d+) \* \* \*'/);
    assert.ok(m, 'a daily cron (minute hour * * *) is required');
    assert.ok(Number(m[2]) >= 5 && Number(m[2]) <= 6, 'near 06:00 UTC');
    assert.notEqual(m[1], '0', 'jittered minute, not on the hour (the hour boundary is the busiest queue)');
    assert.match(yml, /\n  workflow_dispatch:/);
  });

  it('holds a concurrency group that never cancels, so two scheduled runs cannot overlap', () => {
    assert.match(yml, /concurrency:\n  group: fleet-crawl\n  cancel-in-progress: false/);
  });

  it('is one job with no matrix and no fan-out: platforms run strictly in sequence', () => {
    const jobs = yml.slice(yml.indexOf('\njobs:\n') + 7).match(/^  [a-z][\w-]*:$/gm);
    assert.equal(jobs.length, 1, 'exactly one job');
    assert.doesNotMatch(yml, /matrix:|needs:|max-parallel/);
  });

  it('time-boxes the crawl step, and the per-child boxes fit inside it', () => {
    const crawl = steps(yml).find((s) => /id: crawl/.test(s.text));
    assert.ok(crawl, 'the crawl step has id: crawl');
    const minutes = Number(crawl.text.match(/timeout-minutes: (\d+)/)[1]);
    const worstSeconds = cfg.platforms.length * (cfg.probeTimeoutSeconds + cfg.crawlTimeoutSeconds);
    assert.ok(worstSeconds < minutes * 60, `${cfg.platforms.length} platforms x (${cfg.probeTimeoutSeconds}s + ${cfg.crawlTimeoutSeconds}s) must fit in ${minutes} min`);
    assert.match(yml, /\n    timeout-minutes: \d+\n/, 'the job itself has a ceiling too');
  });

  it('names no platform: the list lives once in fleet-targets.json (Doctrine #4)', () => {
    assert.ok(cfg.platforms.length >= 3);
    for (const p of cfg.platforms) assert.ok(!yml.includes(p.name), `${p.name} is hardcoded in the workflow`);
    assert.deepEqual(cfg.platforms.map((p) => p.name), ['gatetest.io', 'gluecron.com', 'tallrig.com']);
  });

  it('caps the crawl at 60 pages in the config and in the exact invocation', () => {
    assert.equal(cfg.crawlMaxPages, 60);
    const calls = lib.buildInvocations(cfg.platforms[0], cfg, '/tmp/r');
    assert.deepEqual(calls.probe, ['--server', 'https://gatetest.io', '--json']);
    assert.equal(calls.crawl[calls.crawl.indexOf('--crawl-max') + 1], '60');
    assert.equal(calls.crawl[0], '--crawl');
    assert.ok(calls.crawl.includes('--json') && calls.crawl.includes('--crawl-page-timeout'));
    assert.deepEqual(calls.crawl.slice(-2), ['--report-dir', '/tmp/r'], 'each crawl writes its own report dir');
    assert.ok(!calls.crawlRepro.includes('--report-dir'), 'the repro line a reader copies has no scratch dir');
  });
});

describe('fleet-crawl.yml: the job always ends green, and cannot summon the AI CI Fixer', () => {
  it('uses continue-on-error only on the two network steps whose outcome is handled by name', () => {
    const withCoe = steps(yml).filter((s) => /continue-on-error: true/.test(s.text)).map((s) => s.name);
    assert.deepEqual(withCoe, ['Probe and crawl each platform in turn', 'Escalate two misses in a row']);
    for (const s of steps(yml)) {
      if (/continue-on-error: true/.test(s.text)) assert.doesNotMatch(s.text, /--suite|--strict|gate/i, `${s.name} is not a gate step`);
    }
  });

  it('records the crawl outcome and finishes the summary and artifact with if: always()', () => {
    const summary = steps(yml).find((s) => /fleet-crawl-summary\.js/.test(s.text));
    assert.match(summary.text, /if: always\(\)/);
    assert.match(summary.text, /CRAWL_STEP_OUTCOME: \$\{\{ steps\.crawl\.outcome \}\}/);
    const upload = steps(yml).find((s) => /upload-artifact/.test(s.text));
    assert.match(upload.text, /if: always\(\)/);
    assert.match(upload.text, /name: fleet-crawl-result/);
    const esc = steps(yml).find((s) => /fleet-crawl-escalate\.js/.test(s.text));
    assert.match(esc.text, /if: always\(\)/);
  });

  it('keeps our scheduled scans out of the flywheel and the ledger', () => {
    assert.match(yml, /\nenv:\n  GATETEST_NO_TELEMETRY: '1'/);
    assert.match(read('scripts/ops/fleet-crawl-run.js'), /GATETEST_NO_TELEMETRY: '1'/, 'the driver sets it on every child too');
  });

  it('needs no secret beyond the runner token and makes no model call', () => {
    assert.doesNotMatch(yml, /secrets\.(?!GITHUB_TOKEN)/);
    assert.doesNotMatch(yml, /ANTHROPIC|OPENAI|api[-_]?key/i);
    for (const f of ['lib', 'run', 'summary', 'escalate']) {
      assert.doesNotMatch(read(`scripts/ops/fleet-crawl-${f}.js`), /api\.anthropic\.com|api\.openai\.com|@anthropic-ai|ANTHROPIC_API_KEY|OPENAI_API_KEY|require\([^)]*(ai-client|anthropic|openai)/i, `fleet-crawl-${f}.js must be deterministic`);
    }
    assert.match(yml, /issues: write/);
    assert.doesNotMatch(yml, /contents: write|pull-requests: write/);
  });

  it('is not the workflow ai-ci-fixer.yml listens to (control: it does listen to ci.yml by name)', () => {
    const fixer = read('.github/workflows/ai-ci-fixer.yml');
    const listensTo = fixer.match(/workflows: \[([^\]]*)\]/)[1];
    const name = yml.match(/^name: (.+)$/m)[1].trim();
    // ci.yml's name is read, not typed: it was "CI" until 2026-11-19, when a reviewer on the git
    // host mistook the frozen GitHub mirror's workflow for the merge gate and it was renamed.
    const ciName = read('.github/workflows/ci.yml').match(/^name: (.+)$/m)[1].trim();
    assert.match(ciName, /not the merge gate/, 'the frozen GitHub workflow says in its name that it is not the merge gate');
    assert.notEqual(ciName, read('.gluecron/workflows/ci.yml').match(/^name: (.+)$/m)[1].trim());
    assert.ok(listensTo.includes(`"${ciName}"`), 'positive control: the fixer is wired to ci.yml by its exact name');
    assert.ok(!listensTo.includes(`"${name}"`), `the fixer must not listen to "${name}"`);
    assert.notEqual(name, ciName);
    assert.doesNotMatch(yml, /workflow_run/);
    assert.doesNotMatch(read('.github/workflows/ai-ci-fixer-remote.yml'), new RegExp(name), 'the remote fixer does not name it either');
  });
});

describe('verdicts are three-state: clean, found, not checked', () => {
  it('a probe with no error/warning is clean; warnings are found but not a miss', () => {
    assert.equal(lib.classifyProbe(probeRun(probeDoc([ok]))).state, 'clean');
    const warn = lib.classifyProbe(probeRun(probeDoc([ok, bad('Missing X header', 'warning', 'headers.2')])));
    assert.equal(warn.state, 'found');
    assert.equal(warn.miss, false);
  });

  it('only "no answer" and 5xx are misses; a 403 is a finding but not a miss (control pair)', () => {
    assert.equal(lib.classifyProbe(probeRun(probeDoc([bad('Request failed — connect ECONNREFUSED')]))).miss, true);
    assert.equal(lib.classifyProbe(probeRun(probeDoc([bad('HTTP 503')]))).miss, true);
    const forbidden = lib.classifyProbe(probeRun(probeDoc([bad('HTTP 403')])));
    assert.equal(forbidden.state, 'found');
    assert.equal(forbidden.miss, false, 'a CDN challenge to a datacenter IP must not open an unreachable ticket');
  });

  it('a timed-out, unparsable or empty probe is NOT CHECKED, never clean', () => {
    for (const run of [{ status: 'timeout' }, { status: 'ran', exitCode: 1, doc: null }, { status: 'spawn_error', error: 'ENOENT' }, probeRun({ groups: [] })]) {
      const v = lib.classifyProbe(run, 120);
      assert.equal(v.state, 'not_checked');
      assert.equal(v.miss, false);
      assert.ok(v.reason.length > 10);
    }
  });

  it('a crawl that reached zero pages and reported nothing is not checked; pages and no findings is clean', () => {
    const crawl = (doc, exitCode = 0) => lib.classifyCrawl({ status: 'ran', exitCode, doc, target: 'https://x.test' }, 600);
    assert.equal(crawl({ pagesScanned: 0, findings: [] }).state, 'not_checked');
    assert.equal(crawl({ pagesScanned: 12, findings: [], result: 'CLEAN' }).state, 'clean');
    const found = crawl({ pagesScanned: 12, findings: [{ type: 'broken-link', severity: 'error', message: '404', url: 'https://x.test/a' }, { type: 'x', severity: 'info', message: 'n' }] }, 1);
    assert.equal(found.state, 'found');
    assert.equal(found.findings.length, 1, 'info findings are not counted');
    assert.equal(crawl({ pagesScanned: 0, findings: [{ type: 'fetch-error', severity: 'error', message: 'down', url: 'u' }] }, 1).state, 'found');
  });

  it('found beats not checked beats clean', () => {
    const s = (state) => ({ state });
    assert.equal(lib.combineVerdict(s('clean'), s('clean')), 'clean');
    assert.equal(lib.combineVerdict(s('clean'), s('not_checked')), 'not_checked');
    assert.equal(lib.combineVerdict(s('found'), s('not_checked')), 'found');
  });

  it('a step cut off by its time-box leaves "pending" entries that resolve to not checked with the reason', () => {
    const half = { platforms: [lib.finalizePlatform({ ...lib.newPlatform({ name: 'a', url: 'https://a' }), probe: { state: 'clean', miss: false, findings: [] } })] };
    const out = lib.resolvePending(half, 'cancelled');
    assert.equal(out.platforms[0].probe.state, 'clean', 'a finished check is kept');
    assert.equal(out.platforms[0].crawl.state, 'not_checked');
    assert.match(out.platforms[0].crawl.reason, /cancelled/);
    assert.equal(out.platforms[0].verdict, 'not_checked');
  });

  it('the summary always lists the authenticated journey and the head-to-head number as NOT CHECKED, with the reason', () => {
    const result = lib.resolvePending({ ...JSON.parse(JSON.stringify({ platforms: cfg.platforms.map(lib.newPlatform) })), notChecked: cfg.notChecked, generatedAt: 't' }, 'success');
    const md = summaryMod.renderSummary(result);
    assert.match(md, /authenticated journey\*\* — NOT CHECKED: .*storage-state/);
    assert.match(md, /head-to-head number\*\* — NOT CHECKED: .*head-to-head\.yml/);
    assert.match(md, /NOT CHECKED/);
    assert.doesNotMatch(md, /\| \*\*CLEAN\*\* \|/, 'nothing ran, so nothing may read clean');
  });
});

// ---- escalation ------------------------------------------------------------

const REPO = 'crclabs-hq/GateTest';
const platformResult = (name, miss) => lib.finalizePlatform({
  name, url: `https://${name}`,
  probe: {
    state: miss ? 'found' : 'clean', miss, exitCode: miss ? 1 : 0, command: `node bin/gatetest.js --server https://${name} --json`,
    startedAt: '2026-10-05T05:55:00Z', findings: miss ? [{ id: 'server-probe:performance.1', severity: 'error', message: 'Request failed — connect ETIMEDOUT' }] : [],
  },
  crawl: { state: 'clean', miss: false, findings: [] },
});
const runResult = (misses, extra = {}) => ({
  schema: 1, generatedAt: '2026-10-05T05:55:00Z', runId: '200', runUrl: `https://github.com/${REPO}/actions/runs/200`, sourceHost: 'GitHub Actions runner test',
  platforms: ['gatetest.io', 'gluecron.com', 'tallrig.com'].map((n) => platformResult(n, misses.includes(n))), ...extra,
});

/** A STORED zip holding one file (the shape Gluecron serves; escalate-host tests cover DEFLATE). */
function storedZip(name, text) {
  const data = Buffer.from(text, 'utf8');
  const nm = Buffer.from(name, 'utf8');
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nm.length, 26);
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nm.length, 28);
  const cdOff = 30 + nm.length + data.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + nm.length, 12); end.writeUInt32LE(cdOff, 16);
  return Buffer.concat([lh, nm, data, ch, nm, end]);
}

const NOW = Date.parse('2026-10-05T06:00:00Z');
const art = (id, runId, createdAt, extra = {}) => ({ id, name: 'fleet-crawl-result', expired: false, created_at: createdAt, workflow_run: { id: runId }, ...extra });

/**
 * The host (GitHub or Gluecron) as a `fetch` stand-in, answering by endpoint
 * and recording every call. The previous result it serves is run 100's.
 */
function stubHost({ previous, existing = [], listFails = false, artifacts = [art(9, 100, '2026-10-04T05:56:00Z'), art(10, 200, '2026-10-05T05:56:00Z')] }) {
  const calls = [];
  const reply = (status, body) => ({ status, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    calls.push({ method, path: u.pathname, search: u.search, body: init.body ? JSON.parse(init.body) : null });
    if (method === 'GET' && u.pathname === `/repos/${REPO}/actions/artifacts`) return reply(200, { total_count: artifacts.length, artifacts });
    if (method === 'GET' && /\/actions\/artifacts\/\d+\/zip$/.test(u.pathname)) {
      const zip = storedZip('fleet-crawl-result', JSON.stringify({ ...previous, runId: '100' }));
      return { status: 200, arrayBuffer: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) };
    }
    if (method === 'GET' && u.pathname === `/repos/${REPO}/issues`) return listFails ? reply(500, { message: 'boom' }) : reply(200, existing);
    if (method === 'POST' && u.pathname === `/repos/${REPO}/issues`) return reply(201, { number: 501, html_url: `https://example.test/${REPO}/issues/501` });
    if (method === 'POST' && /\/issues\/\d+\/comments$/.test(u.pathname)) return reply(201, {});
    throw new Error(`unexpected call ${method} ${url}`);
  };
  const github = escalateMod.makeGithub({ api: 'https://api.github.com', token: 't', repo: REPO, fetchImpl, now: () => NOW });
  const creates = () => calls.filter((c) => c.method === 'POST' && c.path === `/repos/${REPO}/issues`);
  const comments = () => calls.filter((c) => c.method === 'POST' && /\/comments$/.test(c.path));
  return { github, calls, creates, comments };
}

async function runMain(current, stub, extraArgs = []) {
  const dir = makeTempDir('fleet-esc-');
  const file = path.join(dir, 'current.json');
  fs.writeFileSync(file, JSON.stringify(current));
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  try {
    await escalateMod.main(['--current', file, ...extraArgs], { GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: '200' }, { github: stub.github });
  } finally { console.log = orig; removeTempDir(dir); }
  return lines.join('\n');
}

describe('fleet-crawl-escalate: two misses in a row open ONE issue', () => {
  it('positive control: failed twice -> exactly one issue call, with the exact title and the evidence shape', async () => {
    const stub = stubHost({ previous: runResult(['tallrig.com'], { generatedAt: '2026-10-04T05:55:00Z' }) });
    const out = await runMain(runResult(['tallrig.com']), stub);
    assert.equal(stub.creates().length, 1, 'exactly one issue-create call');
    assert.equal(stub.comments().length, 0);
    const { title, body } = stub.creates()[0].body;
    assert.equal(title, 'fleet-crawl: tallrig.com unreachable two days running');
    for (const field of ['id + severity', 'URL or command, time, source host', 'Expected', 'Observed', 'Raw line', 'Repro', 'Competitor measured against']) {
      assert.ok(body.includes(`**${field}:**`), `evidence field missing: ${field}`);
    }
    assert.ok(body.includes('node bin/gatetest.js --server https://tallrig.com --json'));
    assert.ok(body.includes('Request failed — connect ETIMEDOUT'));
    assert.match(out, /tallrig\.com -> opened #501/);
  });

  it('negative control: failed then recovered -> no issue call and no comment', async () => {
    const stub = stubHost({ previous: runResult(['tallrig.com']) });
    const out = await runMain(runResult([]), stub);
    assert.equal(stub.creates().length + stub.comments().length, 0);
    assert.equal(stub.calls.length, 0, 'a clean run makes no API call at all');
    assert.match(out, /no platform missed/);
  });

  it('negative control: recovered yesterday, missed today -> no issue (one miss is not two)', async () => {
    const stub = stubHost({ previous: runResult([]) });
    const out = await runMain(runResult(['gluecron.com']), stub);
    assert.equal(stub.creates().length + stub.comments().length, 0);
    assert.match(out, /none missed the previous run too/);
  });

  it('a third day of misses comments on the existing open issue and never opens a second', async () => {
    const title = lib.escalationTitle('tallrig.com');
    const stub = stubHost({ previous: runResult(['tallrig.com']), existing: [{ number: 78, title: `${title} (copy)` }, { number: 77, title }, { number: 79, title, pull_request: {} }] });
    const out = await runMain(runResult(['tallrig.com']), stub);
    assert.equal(stub.creates().length, 0, 'dedupe: no second issue');
    assert.equal(stub.comments().length, 1);
    assert.equal(stub.comments()[0].path, `/repos/${REPO}/issues/77/comments`, 'the real issue, not the same-title pull request or the near-title copy');
    assert.match(out, /commented #77/);
  });

  it('two platforms down for two days open two issues, one each', async () => {
    const stub = stubHost({ previous: runResult(['gluecron.com', 'tallrig.com']) });
    await runMain(runResult(['gluecron.com', 'tallrig.com']), stub);
    assert.equal(stub.creates().length, 2);
  });

  it('an unknown is not "no issue": a failed search opens nothing', async () => {
    const stub = stubHost({ previous: runResult(['tallrig.com']), listFails: true });
    const out = await runMain(runResult(['tallrig.com']), stub);
    assert.equal(stub.creates().length + stub.comments().length, 0);
    assert.match(out, /not_checked/);
  });

  it('a missing previous artifact says NOT CHECKED and opens nothing', async () => {
    const stub = stubHost({ previous: runResult(['tallrig.com']), artifacts: [art(9, 100, '2026-10-04T05:56:00Z', { expired: true })] });
    const out = await runMain(runResult(['tallrig.com']), stub);
    assert.equal(stub.creates().length, 0);
    assert.match(out, /NOT CHECKED — previous result unavailable \(every fleet-crawl-result artifact has expired\)/);
  });

  it('the previous run is the newest artifact of ANOTHER run that is at least 12h old', async () => {
    const stub = stubHost({
      previous: runResult([]),
      artifacts: [art(12, 200, '2026-10-05T05:56:00Z'), art(11, 150, '2026-10-05T04:00:00Z'), art(9, 100, '2026-10-04T05:56:00Z'), art(8, 90, '2026-10-03T05:56:00Z')],
    });
    await runMain(runResult(['tallrig.com']), stub);
    assert.match(stub.calls[0].search, /name=fleet-crawl-result/);
    const zipped = stub.calls.filter((c) => /\/zip$/.test(c.path));
    assert.equal(zipped.length, 1);
    assert.match(zipped[0].path, /\/artifacts\/9\/zip$/, 'not 12 (this run), not 11 (a manual re-run 2h before), not 8 (older)');
  });

  it('--dry-run reads fixtures, prints the plan and exits 0 without touching GitHub', () => {
    const dir = makeTempDir('fleet-dry-');
    const cur = path.join(dir, 'cur.json'); const prev = path.join(dir, 'prev.json'); const existing = path.join(dir, 'existing.json');
    fs.writeFileSync(cur, JSON.stringify(runResult(['tallrig.com', 'gluecron.com'])));
    fs.writeFileSync(prev, JSON.stringify(runResult(['tallrig.com', 'gluecron.com'])));
    fs.writeFileSync(existing, JSON.stringify([{ number: 31, title: lib.escalationTitle('gluecron.com') }]));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ops/fleet-crawl-escalate.js'), '--dry-run', '--current', cur, '--previous', prev, '--existing-issues', existing], { encoding: 'utf8', env: { ...process.env, GH_TOKEN: '' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /DRY RUN: would open an issue on .*: fleet-crawl: tallrig\.com unreachable two days running/);
    assert.match(r.stdout, /DRY RUN: would comment on .*#31/);
    assert.doesNotMatch(r.stdout, /would open an issue.*gluecron/);
  });
});

// ---- the driver, end to end on loopback -------------------------------------

describe('fleet-crawl-run: sequential, time-boxed, always exits 0', () => {
  const driver = path.join(ROOT, 'scripts/ops/fleet-crawl-run.js');
  const runDriver = (targets, extra = []) => {
    const dir = makeTempDir('fleet-run-');
    const t = path.join(dir, 'targets.json'); const out = path.join(dir, 'out.json');
    fs.writeFileSync(t, JSON.stringify({ crawlMaxPages: 3, crawlPageTimeoutMs: 3000, probeTimeoutSeconds: 60, crawlTimeoutSeconds: 60, notChecked: [], ...targets }));
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [driver, '--targets', t, '--out', out, ...extra], { env: { ...process.env, GATETEST_TELEMETRY: '1' } });
      let stdout = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.on('close', (code) => resolve({ code, stdout, result: JSON.parse(fs.readFileSync(out, 'utf8')) }));
    });
  };

  it('records a reachable origin as found/not a miss and a refused port as a MISS, exit 0, in order', async () => {
    const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<html><head><title>t</title></head><body>hello world, this page has text</body></html>'); });
    await new Promise((res) => srv.listen(0, '127.0.0.1', res));
    try {
      const up = `http://127.0.0.1:${srv.address().port}`;
      const { code, stdout, result } = await runDriver({ platforms: [{ name: 'up', url: up }, { name: 'down', url: 'http://127.0.0.1:1' }] });
      assert.equal(code, 0, 'the driver ends green whatever the platforms do');
      assert.deepEqual(result.platforms.map((p) => p.name), ['up', 'down']);
      assert.ok(stdout.indexOf('up:') < stdout.indexOf('down:'), 'one platform at a time, in config order');
      assert.equal(result.platforms[0].probe.miss, false);
      assert.ok(result.platforms[0].crawl.pagesScanned >= 1);
      assert.equal(result.platforms[1].probe.miss, true, 'positive control: a refused connection is a miss');
      assert.equal(result.platforms[1].verdict, 'found');
      assert.match(result.platforms[0].probe.command, /^node bin\/gatetest\.js --server http:\/\/127\.0\.0\.1:\d+ --json$/);
    } finally { srv.close(); }
  });

  it('kills a hung child at its time-box and records NOT CHECKED, still exit 0', async () => {
    const hang = path.join(makeTempDir('fleet-hang-'), 'hang.js');
    fs.writeFileSync(hang, 'setInterval(() => {}, 1000);\n');
    const { code, result } = await runDriver({ platforms: [{ name: 'hung', url: 'http://127.0.0.1:1' }], probeTimeoutSeconds: 1, crawlTimeoutSeconds: 1 }, ['--bin', hang]);
    assert.equal(code, 0);
    const p = result.platforms[0];
    assert.equal(p.probe.state, 'not_checked');
    assert.match(p.probe.reason, /time-box/);
    assert.equal(p.crawl.state, 'not_checked');
    assert.equal(p.verdict, 'not_checked');
    assert.equal(p.miss, false, 'our own time-box is not evidence the platform is down');
  });
});
