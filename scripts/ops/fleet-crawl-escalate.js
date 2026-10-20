#!/usr/bin/env node
'use strict';

// =============================================================================
// FLEET CRAWL ESCALATION — two misses in a row open ONE issue (docs/HANDOFF.md
// section 4: "two misses in a row escalates").
// =============================================================================
// A "miss" is a platform whose server probe got no answer, or a 5xx, in this
// run (lib.classifyProbe sets `miss`). When this run missed a platform, this
// script reads the PREVIOUS fleet-crawl run's artifact with the job's token.
// Only when that run missed the same platform does it act, and then:
//   * it lists the open issues first and looks for the exact title — found
//     means comment on it, never a second issue;
//   * if it cannot list them, it opens nothing (an unknown is not "no issue");
//   * the body carries the evidence in the shape docs/HANDOFF.md section 2
//     defines, so a session can relay it to the peer platform. This workflow
//     never posts to another repository.
// Anything it cannot establish is printed as NOT CHECKED. Always exits 0.
//
// TWO HOSTS, one script (.github/workflows/fleet-crawl.yml and
// .gluecron/workflows/fleet-crawl.yml). Plain REST through `fetch`, base
// `GITHUB_API_URL` (Gluecron exports <gluecron>/api/v3 into every step) else
// https://api.github.com; no `gh`, which is not on Gluecron's runner image and
// does not read GITHUB_API_URL. Only endpoints both hosts have:
//   GET  /repos/{r}/actions/artifacts?name=        the previous result
//   GET  /repos/{r}/actions/artifacts/{id}/zip     its bytes
//   GET  /repos/{r}/issues?state=open               the exact-title search
//   POST /repos/{r}/issues, POST .../{n}/comments   the escalation
// The previous run is "the newest unexpired artifact of another run that is
// at least 12 hours old": the artifact list carries no run event, so a manual
// re-run minutes after the scheduled one must not count as "the day before".
// (GitHub's version filtered runs by event=schedule; Gluecron's job token has
// no run-listing route.) The zip's single member is read by name, else as the
// only file: Gluecron names it after the artifact, GitHub after the file.
//
//   node scripts/ops/fleet-crawl-escalate.js [--current file]
//   node scripts/ops/fleet-crawl-escalate.js --dry-run --current a.json --previous b.json [--existing-issues c.json]
// =============================================================================

const fs = require('node:fs');
const zlib = require('node:zlib');
const lib = require('./fleet-crawl-lib');

const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'GateTest-Fleet-Crawl/1.0';
const MIN_GAP_HOURS = 12;
const ISSUE_PAGE_SIZE = 100;
const MAX_ISSUE_PAGES = 5;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;

function parseArgs(argv) {
  const out = { current: lib.RESULT_FILE, previous: null, existing: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--current') out.current = argv[++i];
    else if (argv[i] === '--previous') out.previous = argv[++i];
    else if (argv[i] === '--existing-issues') out.existing = argv[++i];
    else if (argv[i] === '--dry-run') out.dryRun = true;
  }
  return out;
}

/** The API base for this runner: GITHUB_API_URL when set, else api.github.com. */
function resolveApiBase(env = process.env) {
  const raw = String((env && env.GITHUB_API_URL) || '').trim();
  return (raw || GITHUB_API).replace(/\/+$/, '');
}

/** The job's token. A `${{ secrets.X }}` that was never substituted is text, not a token. */
function resolveToken(env = process.env) {
  const raw = String((env && (env.GITHUB_TOKEN || env.GH_TOKEN)) || '');
  return raw.startsWith('${{') ? '' : raw;
}

/**
 * The text of one file in a zip archive: `preferred` by name, else the only
 * file in it. Reads the central directory (GitHub's zips put sizes only
 * there), supports STORED (Gluecron's zips) and DEFLATE (GitHub's), refuses
 * anything else, and throws a plain Error the caller reports as NOT CHECKED.
 */
function readZipMember(buf, preferred) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const nameLen = buf.readUInt16LE(off + 28);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (!name.endsWith('/')) {
      files.push({
        name, flags: buf.readUInt16LE(off + 8), method: buf.readUInt16LE(off + 10),
        csize: buf.readUInt32LE(off + 20), local: buf.readUInt32LE(off + 42),
      });
    }
    off += 46 + nameLen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
  }
  const pick = files.find((f) => f.name === preferred) || (files.length === 1 ? files[0] : null);
  if (!pick) throw new Error(`the zip holds ${files.length} files and none is ${preferred}`);
  if (pick.flags & 1) throw new Error('the zip member is encrypted');
  if (buf.readUInt32LE(pick.local) !== 0x04034b50) throw new Error('corrupt zip local header');
  const start = pick.local + 30 + buf.readUInt16LE(pick.local + 26) + buf.readUInt16LE(pick.local + 28);
  const data = buf.subarray(start, start + pick.csize);
  if (pick.method === 0) return data.toString('utf8');
  if (pick.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_RESULT_BYTES }).toString('utf8');
  throw new Error(`unsupported zip compression method ${pick.method}`);
}

/** "HTTP 403: first words of the body" (the body is read once). */
async function statusLine(res) {
  let detail = '';
  try { detail = String(await res.text()).replace(/\s+/g, ' ').slice(0, 160); } catch { /* error-ok — the body is optional */ }
  return `HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
}

/**
 * The host operations the escalation needs, over an injectable `fetch`.
 * `previousResult` never throws (a failure is a `not_checked` record); the
 * issue operations throw an Error naming the HTTP status, which `escalate`
 * turns into a not_checked decision.
 */
function makeGithub({ api = GITHUB_API, token, repo, fetchImpl = globalThis.fetch, serverUrl = 'https://github.com', now = () => Date.now() }) {
  const call = (method, p, body) => fetchImpl(`${api}${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const refused = async (what, res) => new Error(`${what} refused (${await statusLine(res)})`);
  const unavailable = (reason) => ({ state: 'not_checked', reason });

  return {
    async previousResult(currentRunId) {
      try {
        const list = await call('GET', `/repos/${repo}/actions/artifacts?name=${encodeURIComponent(lib.ARTIFACT_NAME)}&per_page=30`);
        if (list.status !== 200) {
          return unavailable(`the artifact list was refused (${await statusLine(list)}) — this token cannot read the previous run's artifact`);
        }
        const body = await list.json().catch(() => null);
        const named = body && Array.isArray(body.artifacts) ? body.artifacts.filter((a) => a && a.name === lib.ARTIFACT_NAME) : null;
        if (!named) return unavailable('the artifact list was not JSON');
        if (named.length === 0) return unavailable(`no ${lib.ARTIFACT_NAME} artifact exists yet`);
        const live = named.filter((a) => !a.expired);
        if (live.length === 0) return unavailable(`every ${lib.ARTIFACT_NAME} artifact has expired`);
        const others = live.filter((a) => String(a.workflow_run && a.workflow_run.id) !== String(currentRunId));
        if (others.length === 0) return unavailable(`the only ${lib.ARTIFACT_NAME} artifact is this run's own`);
        const cutoff = now() - MIN_GAP_HOURS * 3600 * 1000;
        const earlier = others
          .filter((a) => Date.parse(a.created_at) <= cutoff)
          .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
        if (earlier.length === 0) return unavailable(`the other ${lib.ARTIFACT_NAME} artifacts are under ${MIN_GAP_HOURS}h old (a manual re-run, not the previous day's run)`);
        const art = earlier[0];
        const zip = await call('GET', `/repos/${repo}/actions/artifacts/${encodeURIComponent(art.id)}/zip`);
        if (zip.status !== 200) return unavailable(`artifact ${art.id} could not be downloaded (HTTP ${zip.status})`);
        const result = JSON.parse(readZipMember(Buffer.from(await zip.arrayBuffer()), lib.RESULT_FILE));
        if (!result || !Array.isArray(result.platforms)) return unavailable(`artifact ${art.id} is not a fleet-crawl result (no platforms list)`);
        if (currentRunId && String(result.runId) === String(currentRunId)) return unavailable(`artifact ${art.id} is this run's own result`);
        const runId = art.workflow_run && art.workflow_run.id;
        return { state: 'ok', run: { html_url: runId ? `${serverUrl}/${repo}/actions/runs/${runId}` : null }, result };
      } catch (err) {
        return unavailable(`lookup failed: ${err && err.message ? err.message : err}`);
      }
    },
    async openIssueNumber(title) {
      for (let page = 1; page <= MAX_ISSUE_PAGES; page++) {
        const res = await call('GET', `/repos/${repo}/issues?state=open&per_page=${ISSUE_PAGE_SIZE}&page=${page}`);
        if (res.status !== 200) throw await refused('issue list', res);
        const items = await res.json().catch(() => null);
        if (!Array.isArray(items)) throw new Error('issue list was not JSON');
        const hit = items.find((i) => i && i.title === title && !i.pull_request);
        if (hit) return hit.number;
        if (items.length < ISSUE_PAGE_SIZE) return null;
      }
      throw new Error(`more than ${MAX_ISSUE_PAGES * ISSUE_PAGE_SIZE} open issues; cannot prove none carries this title`);
    },
    async createIssue(title, body) {
      const res = await call('POST', `/repos/${repo}/issues`, { title, body });
      if (res.status !== 201) throw await refused('issue create', res);
      const made = await res.json().catch(() => ({}));
      return { number: made.number, url: made.html_url };
    },
    async commentIssue(number, body) {
      const res = await call('POST', `/repos/${repo}/issues/${number}/comments`, { body });
      if (res.status < 200 || res.status >= 300) throw await refused('issue comment', res);
    },
  };
}

const bullet = (label, value) => `- **${label}:** ${value}`;

/** The evidence for one missed platform, in docs/HANDOFF.md section 2 order. */
function evidenceBody(platform, prevPlatform, ctx) {
  const probe = platform.probe;
  const raw = (probe.findings || []).map((f) => `${f.id} ${f.severity}: ${f.message}`);
  const first = (probe.findings || [])[0] || { id: 'server-probe', severity: 'error', message: '(no itemised finding)' };
  const prevRaw = (prevPlatform.probe.findings || []).map((f) => `${f.id} ${f.severity}: ${f.message}`);
  return [
    `Platform **${platform.name}** (${platform.url}) missed the fleet-crawl server probe in this run and in the previous scheduled run.`,
    '',
    `This run: ${ctx.runUrl || 'run url unavailable'} (${ctx.generatedAt}). Previous: ${ctx.prevRunUrl || 'run url unavailable'} (${ctx.prevGeneratedAt || 'time unavailable'}).`,
    '',
    '## Evidence (docs/HANDOFF.md section 2 shape)',
    '',
    bullet('id + severity', `fleet-crawl:${platform.name}:${first.id} — ${first.severity}`),
    bullet('URL or command, time, source host', `\`${probe.command}\` — ${probe.startedAt} — ${ctx.sourceHost || 'CI runner'}`),
    bullet('Expected', 'the origin answers the probe: a response below 500 on the first request, TLS handshake complete'),
    bullet('Observed', `probe verdict ${probe.state}, exit ${probe.exitCode}, miss=true; previous run: ${prevPlatform.probe.state}, miss=true`),
    bullet('Raw line', raw.length > 0 ? `\n  - \`${raw.slice(0, 5).join('`\n  - `')}\`` : 'none recorded'),
    bullet('Previous run raw line', prevRaw.length > 0 ? `\`${prevRaw[0]}\`` : 'none recorded'),
    bullet('Repro', `\`${probe.command}\` from any machine with this repository checked out`),
    bullet('Competitor measured against', 'not measured: an availability check has no incumbent comparison'),
    '',
    'Not checked by this issue: whether the platform is up from other networks (the probe runs from one CI runner), and the platform\'s own view of the outage.',
    '',
    '_Opened by `scripts/ops/fleet-crawl-escalate.js`. This issue is the ledger entry: a session relays it to the platform. The workflow never posts to another repository._',
  ].join('\n');
}

/**
 * Decide and act. `github` is the operations object above; returns one record
 * per decision so the caller can print it and the tests can assert on it.
 */
async function escalate({ current, previous, github, ctx }) {
  const names = lib.consecutiveMisses(current, previous);
  const decisions = [];
  for (const name of names) {
    const platform = current.platforms.find((p) => p.name === name);
    const prevPlatform = previous.platforms.find((p) => p.name === name);
    const title = lib.escalationTitle(name);
    const body = evidenceBody(platform, prevPlatform, ctx);
    let existing;
    try {
      existing = await github.openIssueNumber(title);
    } catch (err) {
      decisions.push({ platform: name, action: 'not_checked', reason: `could not search for an existing issue (${err.message}); opened nothing` });
      continue;
    }
    try {
      if (existing) {
        await github.commentIssue(existing, body);
        decisions.push({ platform: name, action: 'commented', issue: existing });
      } else {
        const made = await github.createIssue(title, body);
        decisions.push({ platform: name, action: 'opened', issue: made.number, url: made.url });
      }
    } catch (err) {
      decisions.push({ platform: name, action: 'not_checked', reason: `issue write failed (${err.message})` });
    }
  }
  return decisions;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** A recorder standing in for the host: reads fixtures, writes nothing. */
function dryRunGithub(opts, repo) {
  const existing = opts.existing ? readJson(opts.existing) : [];
  return {
    previousResult: async () => ({ state: 'ok', run: { html_url: 'dry-run:previous' }, result: readJson(opts.previous) }),
    openIssueNumber: (title) => (existing.find((i) => i.title === title) || {}).number || null,
    createIssue: (title) => { console.log(`DRY RUN: would open an issue on ${repo}: ${title}`); return { number: 0, url: 'dry-run' }; },
    commentIssue: (n, body) => { console.log(`DRY RUN: would comment on ${repo}#${n} (${body.length} chars)`); },
  };
}

async function main(argv = process.argv.slice(2), env = process.env, inject = {}) {
  const opts = parseArgs(argv);
  const repo = env.GITHUB_REPOSITORY || 'crclabs-hq/GateTest';
  const current = readJson(opts.current);
  const lines = [];
  const say = (s) => { lines.push(s); console.log(s); };

  const missed = current.platforms.filter((p) => p.miss === true).map((p) => p.name);
  const token = resolveToken(env);
  if (missed.length === 0) {
    say('Escalation: no platform missed its server probe in this run; nothing to compare.');
  } else if (!inject.github && !opts.dryRun && !token) {
    say(`Escalation: NOT CHECKED — no token (GITHUB_TOKEN or GH_TOKEN) reached this step, so the previous result cannot be read; missed this run: ${missed.join(', ')}. No issue opened.`);
  } else {
    const github = inject.github || (opts.dryRun
      ? dryRunGithub(opts, repo)
      : makeGithub({ api: resolveApiBase(env), token, repo, fetchImpl: inject.fetchImpl || globalThis.fetch, serverUrl: env.GITHUB_SERVER_URL || 'https://github.com', now: inject.now }));
    let prev;
    try {
      prev = await github.previousResult(current.runId || env.GITHUB_RUN_ID);
    } catch (err) {
      prev = { state: 'not_checked', reason: `lookup failed: ${err.message}` };
    }
    if (prev.state !== 'ok') {
      say(`Escalation: NOT CHECKED — previous result unavailable (${prev.reason}); missed this run: ${missed.join(', ')}. No issue opened.`);
    } else {
      const ctx = {
        runUrl: current.runUrl, generatedAt: current.generatedAt, sourceHost: current.sourceHost,
        prevRunUrl: prev.run.html_url, prevGeneratedAt: prev.result.generatedAt,
      };
      const decisions = await escalate({ current, previous: prev.result, github, ctx });
      say(decisions.length === 0
        ? `Escalation: missed this run: ${missed.join(', ')}; none missed the previous run too. No issue opened.`
        : `${opts.dryRun ? 'DRY RUN ' : ''}Escalation: ${decisions.map((d) => `${d.platform} -> ${d.action}${d.issue ? ` #${d.issue}` : ''}${d.reason ? ` (${d.reason})` : ''}`).join('; ')}`);
    }
  }
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `\n### Escalation\n\n${lines.join('\n')}\n`);
  return lines;
}

if (require.main === module) {
  main().catch((err) => console.error(`fleet-crawl-escalate: NOT CHECKED — ${err.message}`)).finally(() => { process.exitCode = 0; });
}

module.exports = { main, escalate, makeGithub, evidenceBody, parseArgs, dryRunGithub, resolveApiBase, resolveToken, readZipMember, MIN_GAP_HOURS };
