#!/usr/bin/env node
'use strict';

// =============================================================================
// FLEET CRAWL ESCALATION — two misses in a row open ONE issue (docs/HANDOFF.md
// section 4: "two misses in a row escalates").
// =============================================================================
// A "miss" is a platform whose server probe got no answer, or a 5xx, in this
// run (lib.classifyProbe sets `miss`). When this run missed a platform, this
// script reads the PREVIOUS completed scheduled fleet-crawl run's artifact with
// the runner's GITHUB_TOKEN. Only when that run missed the same platform does
// it act, and then:
//   * it searches for an open issue with the exact title first — found means
//     comment on it, never a second issue;
//   * if it cannot search, it opens nothing (an unknown is not "no issue");
//   * the body carries the evidence in the shape docs/HANDOFF.md section 2
//     defines, so a session can relay it to the peer platform. This workflow
//     never posts to another repository.
// Anything it cannot establish is printed as NOT CHECKED. Always exits 0.
//
//   node scripts/ops/fleet-crawl-escalate.js [--current file]
//   node scripts/ops/fleet-crawl-escalate.js --dry-run --current a.json --previous b.json [--existing-issues c.json]
// =============================================================================

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const lib = require('./fleet-crawl-lib');

const WORKFLOW_FILE = 'fleet-crawl.yml';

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

/** Real `gh api <args>` runner: stdout as text, throws on a non-zero exit. */
function realGh(env) {
  return (args) => execFileSync('gh', ['api', ...args], { encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 });
}

/** Real artifact reader: the zip bytes through gh, unzipped for the one member. */
function realReadArtifact(repo, env) {
  return (artifactId) => {
    const zip = execFileSync('gh', ['api', `repos/${repo}/actions/artifacts/${artifactId}/zip`], { env, maxBuffer: 64 * 1024 * 1024 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-prev-'));
    const file = path.join(dir, 'artifact.zip');
    fs.writeFileSync(file, zip);
    return execFileSync('unzip', ['-p', file, lib.RESULT_FILE], { encoding: 'utf8' });
  };
}

/** The GitHub operations the escalation needs, over an injectable `gh api` runner. */
function makeGithub(gh, readArtifact, repo) {
  const json = (args) => JSON.parse(gh(args) || '{}');
  return {
    async previousResult(currentRunId) {
      const runs = json([`repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?status=completed&event=schedule&per_page=10`]).workflow_runs || [];
      const prev = runs.find((r) => String(r.id) !== String(currentRunId));
      if (!prev) return { state: 'not_checked', reason: 'no earlier completed scheduled fleet-crawl run exists yet' };
      const arts = json([`repos/${repo}/actions/runs/${prev.id}/artifacts?name=${lib.ARTIFACT_NAME}`]).artifacts || [];
      const art = arts.find((a) => a.name === lib.ARTIFACT_NAME && !a.expired);
      if (!art) return { state: 'not_checked', reason: `run ${prev.id} has no unexpired ${lib.ARTIFACT_NAME} artifact` };
      return { state: 'ok', run: prev, result: JSON.parse(readArtifact(art.id)) };
    },
    openIssueNumber(title) {
      const q = `repo:${repo} is:issue is:open in:title "${title}"`;
      const items = json(['-X', 'GET', 'search/issues', '-f', `q=${q}`]).items || [];
      const hit = items.find((i) => i.title === title && !i.pull_request);
      return hit ? hit.number : null;
    },
    createIssue(title, body) {
      const made = json(['-X', 'POST', `repos/${repo}/issues`, '-f', `title=${title}`, '-f', `body=${body}`]);
      return { number: made.number, url: made.html_url };
    },
    commentIssue(number, body) {
      json(['-X', 'POST', `repos/${repo}/issues/${number}/comments`, '-f', `body=${body}`]);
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
    bullet('URL or command, time, source host', `\`${probe.command}\` — ${probe.startedAt} — ${ctx.sourceHost || 'GitHub-hosted runner'}`),
    bullet('Expected', 'the origin answers the probe: a response below 500 on the first request, TLS handshake complete'),
    bullet('Observed', `probe verdict ${probe.state}, exit ${probe.exitCode}, miss=true; previous run: ${prevPlatform.probe.state}, miss=true`),
    bullet('Raw line', raw.length > 0 ? `\n  - \`${raw.slice(0, 5).join('`\n  - `')}\`` : 'none recorded'),
    bullet('Previous run raw line', prevRaw.length > 0 ? `\`${prevRaw[0]}\`` : 'none recorded'),
    bullet('Repro', `\`${probe.command}\` from any machine with this repository checked out`),
    bullet('Competitor measured against', 'not measured: an availability check has no incumbent comparison'),
    '',
    'Not checked by this issue: whether the platform is up from other networks (the probe runs from one GitHub-hosted runner), and the platform\'s own view of the outage.',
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

/** A recorder standing in for GitHub: reads fixtures, writes nothing. */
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
  if (missed.length === 0) {
    say('Escalation: no platform missed its server probe in this run; nothing to compare.');
  } else {
    const github = inject.github || (opts.dryRun
      ? dryRunGithub(opts, repo)
      : makeGithub(realGh(env), realReadArtifact(repo, env), repo));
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

module.exports = { main, escalate, makeGithub, evidenceBody, parseArgs, dryRunGithub };
