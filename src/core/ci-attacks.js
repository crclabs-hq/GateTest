'use strict';
/**
 * CI poisoning attacks on GitHub-syntax workflows (GitHub Actions and Gluecron,
 * which share the grammar). Pure functions over a workflow's lines.
 *
 *  - cache poisoning: a cache RESTORE in a `pull_request_target` job, or in a
 *    job that publishes / releases / deploys (Cacheract; Angular dev-infra
 *    chain). `actions/cache/save` alone never restores, so it stays quiet.
 *  - artifact poisoning: a `workflow_run` workflow that downloads another
 *    run's artifact and then executes it or writes it into GITHUB_ENV /
 *    GITHUB_OUTPUT / GITHUB_PATH (GHSL-2024-178, RSSHub).
 *
 * Not covered: GitLab / CircleCI / Azure / Bitbucket / Buildkite caches and
 * artifacts (different sharing model), `cache:` inputs of setup-* actions,
 * and artifact content that reaches a sink through a step output.
 */

const indentOf = (l) => l.length - l.trimStart().length;
const isLive = (l) => l.trim() && !l.trim().startsWith('#');

/** Jobs of a workflow: [{ id, start, end }] (0-based, end exclusive). */
function jobsOf(lines) {
  const at = lines.findIndex((l) => /^jobs\s*:\s*(?:#.*)?$/.test(l));
  if (at < 0) return [];
  const jobs = [];
  let jobIndent = -1;
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i += 1) {
    if (!isLive(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (ind === 0) { end = i; break; }
    if (jobIndent < 0) jobIndent = ind;
    const m = ind === jobIndent ? /^\s*["']?([\w-]+)["']?\s*:/.exec(lines[i]) : null;
    if (m) jobs.push({ id: m[1], start: i, end: lines.length });
  }
  jobs.forEach((j, k) => { j.end = k + 1 < jobs.length ? jobs[k + 1].start : end; });
  return jobs;
}

/** Steps of a job: [{ start, end }], split at the `- ` lines of the `steps:` list. */
function stepsOf(lines, job) {
  const at = lines.findIndex((l, i) => i >= job.start && i < job.end && /^\s*steps\s*:\s*(?:#.*)?$/.test(l));
  if (at < 0) return [];
  const steps = [];
  let stepIndent = -1;
  for (let i = at + 1; i < job.end; i += 1) {
    if (!isLive(lines[i])) continue;
    const ind = indentOf(lines[i]);
    if (ind <= indentOf(lines[at])) break;
    if (stepIndent < 0) stepIndent = ind;
    if (ind === stepIndent && lines[i].trim().startsWith('-')) steps.push({ start: i, end: job.end });
  }
  steps.forEach((s, k) => { if (k + 1 < steps.length) s.end = steps[k + 1].start; });
  return steps;
}

const CACHE_RESTORE_RE = /^\s*-?\s*uses\s*:\s*['"]?actions\/cache(?:\/restore)?@/;
const PUBLISH_RE = new RegExp([
  String.raw`\b(?:npm|yarn|pnpm|bun)\s+publish\b`, String.raw`\bchangeset\s+publish\b`, String.raw`\btwine\s+upload\b`,
  String.raw`\bcargo\s+publish\b`, String.raw`\bgem\s+push\b`, String.raw`\bdotnet\s+nuget\s+push\b`,
  String.raw`\bdocker\s+push\b`, String.raw`\bgh\s+release\s+(?:create|upload)\b`, String.raw`\bgoreleaser\s+(?:release|r)\b`,
  String.raw`\b(?:vercel|netlify|firebase|wrangler|flyctl|fly|serverless|cdk)\s+(?:deploy|publish)\b`,
  String.raw`\bkubectl\s+apply\b`, String.raw`\bhelm\s+(?:upgrade|install)\b`, String.raw`\bterraform\s+apply\b`,
  String.raw`uses\s*:\s*['"]?(?:softprops\/action-gh-release|pypa\/gh-action-pypi-publish|JS-DevTools\/npm-publish|changesets\/action|goreleaser\/goreleaser-action|ncipollo\/release-action|actions\/create-release|actions\/deploy-pages|peaceiris\/actions-gh-pages|cloudflare\/wrangler-action|azure\/webapps-deploy)\b`,
].join('|'), 'i');
const PR_HEAD_RE = /github\.event\.pull_request\.head\.(?:sha|ref)|github\.head_ref/;

function cachePoisoning(lines, triggers) {
  const out = [];
  const prTarget = triggers.has('pull_request_target');
  for (const job of jobsOf(lines)) {
    const body = lines.slice(job.start, job.end);
    const cacheAt = body.findIndex((l) => CACHE_RESTORE_RE.test(l));
    if (cacheAt < 0) continue;
    const live = body.filter((l) => isLive(l)).join('\n');
    const line = job.start + cacheAt + 1;
    if (prTarget) {
      const pwn = PR_HEAD_RE.test(live);
      out.push({
        rule: 'cache-poisoning', line, severity: pwn ? 'error' : 'warning',
        message: `Job "${job.id}" restores a cache under \`pull_request_target\`${pwn ? ' and runs the PR head' : ''} — code from a fork can write the base-branch cache that later trusted jobs restore (Cacheract)`,
        suggestion: 'Drop the cache from `pull_request_target` jobs, or use `actions/cache/restore` with a key a fork cannot reach, and never save a cache from a job that runs PR code.',
      });
    } else if (PUBLISH_RE.test(live)) {
      out.push({
        rule: 'cache-poisoning', line, severity: 'warning',
        message: `Job "${job.id}" restores a cache and also publishes, releases or deploys — a poisoned cache entry runs inside the release job with its credentials (Angular dev-infra chain)`,
        suggestion: 'Build and cache in an unprivileged job; do the release in a separate job that restores nothing, or build clean there.',
      });
    }
  }
  return out;
}

const ARTIFACT_DL_RE = /\bgh\s+run\s+download\b|\bgh\s+api\b[^\n]*\/artifacts|uses\s*:\s*['"]?dawidd6\/action-download-artifact@/i;
const SINK_RE = /(?:>>?|\btee\s+-a)\s*["']?\$\{?(?:GITHUB_ENV|GITHUB_OUTPUT|GITHUB_PATH)\b/;
const READ_RE = /\b(?:cat|jq|head|tail)\b|(?<!<)<(?!<)\s*[^\s<(]|\$\(\s*</;
const VALIDATOR_RE = /=~|\bgrep\b[^\n]*['"]\^[^\n]*\$['"]/;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function pathPattern(p) {
  const norm = p.replace(/^["']|["']$/g, '').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!norm || norm === '.') return null;
  const env = esc(norm).replace(esc('${{ runner.temp }}'), String.raw`\$\{?RUNNER_TEMP\}?`);
  return `(?:${esc(norm)}|${env})`;
}

function downloadOf(lines, step) {
  for (let i = step.start; i < step.end; i += 1) {
    const l = lines[i];
    if (!isLive(l)) continue;
    const isAction = /uses\s*:\s*['"]?actions\/download-artifact@/.test(l);
    if (isAction) {
      // Without run-id the action fetches THIS run's artifacts, which a workflow_run job produced itself.
      const withBlock = lines.slice(step.start, step.end).join('\n');
      if (!/\brun-id\s*:/.test(withBlock)) return null;
    } else if (!ARTIFACT_DL_RE.test(l)) continue;
    const text = lines.slice(step.start, step.end).join('\n');
    const dir = /^\s*path\s*:\s*(\S+)/m.exec(text) || /(?:-D|--dir)\s+(\S+)/.exec(text);
    return { line: i + 1, pattern: dir ? pathPattern(dir[1]) : null };
  }
  return null;
}

function runLinesOf(lines, step, after) {
  const out = [];
  let inRun = false;
  let runIndent = -1;
  for (let i = step.start; i < step.end; i += 1) {
    const raw = lines[i];
    if (!isLive(raw)) continue;
    const ind = indentOf(raw);
    const runKey = /^\s*(?:-\s*)?run\s*:\s*(.*)$/.exec(raw);
    if (runKey) {
      const val = runKey[1].trim();
      runIndent = ind + (/^\s*-\s*/.test(raw) ? raw.match(/^\s*-\s*/)[0].length - ind : 0);
      inRun = /^[|>]/.test(val);
      if (!inRun && val && i >= after) out.push({ text: val, idx: i });
      continue;
    }
    if (inRun) {
      if (ind <= runIndent) { inRun = false; continue; }
      if (i >= after) out.push({ text: raw, idx: i });
    }
  }
  return out;
}

function artifactPoisoning(lines, triggers) {
  if (!triggers.has('workflow_run')) return [];
  const out = [];
  for (const job of jobsOf(lines)) {
    const steps = stepsOf(lines, job);
    const dlStepAt = steps.findIndex((s) => downloadOf(lines, s));
    if (dlStepAt < 0) continue;
    const dl = downloadOf(lines, steps[dlStepAt]);
    const execRe = dl.pattern ? new RegExp(String.raw`(?:^|[\s;&|(])(?:bash|sh|zsh|source|\.|node|python3?|ruby|perl|pwsh|php)\s+(?:-[\w-]+\s+)*["']?(?:\.\/)?${dl.pattern}|(?:^|[\s;&|(])\.\/${dl.pattern}|\bcd\s+${dl.pattern}\b[^\n]*\b(?:make|npm|yarn|pnpm|pip|cargo)\b|\b(?:npm|pnpm)\s+--prefix\s+${dl.pattern}`) : null;
    for (let s = dlStepAt; s < steps.length; s += 1) {
      const tainted = new Set();
      for (const { text, idx } of runLinesOf(lines, steps[s], s === dlStepAt ? dl.line - 1 : 0)) {
        const asg = /^\s*(?:-\s*)?(?:export\s+)?([A-Za-z_]\w*)=\$\(\s*(?:(?:cat|jq|head|tail)\b|<)|^\s*read\s+(?:-r\s+)?([A-Za-z_]\w*)\s*</.exec(text);
        if (asg) tainted.add(asg[1] || asg[2]);
        if (VALIDATOR_RE.test(text) || /^\s*case\b/.test(text)) {
          for (const v of [...tainted]) if (new RegExp(String.raw`\$\{?${v}\b`).test(text)) tainted.delete(v);
        }
        let why = null;
        if (SINK_RE.test(text)) {
          const direct = READ_RE.test(text) && !VALIDATOR_RE.test(text);
          const viaVar = [...tainted].some((v) => new RegExp(String.raw`\$\{?${v}\b`).test(text));
          if (direct || viaVar) why = 'writes artifact content into the workflow environment (GITHUB_ENV / GITHUB_OUTPUT / GITHUB_PATH)';
        }
        if (!why && execRe && execRe.test(text)) why = 'executes content from the downloaded artifact';
        if (why) {
          out.push({
            rule: 'artifact-poisoning', line: idx + 1, severity: 'error',
            message: `Job "${job.id}" runs on \`workflow_run\`, downloads another run's artifact (line ${dl.line}) and ${why} — the artifact is attacker-controlled when the upstream run handled a fork PR (GHSL-2024-178)`,
            suggestion: 'Extract to `${{ runner.temp }}`, validate the value (e.g. `[[ "$n" =~ ^[0-9]+$ ]] || exit 1`) before use, and never source, execute or append artifact text to GITHUB_ENV / GITHUB_PATH.',
          });
        }
      }
    }
  }
  return out;
}

/** Findings for one GitHub-syntax workflow: [{ rule, line, severity, message, suggestion }]. */
function scanWorkflowAttacks(lines, triggers) {
  return [...cachePoisoning(lines, triggers), ...artifactPoisoning(lines, triggers)];
}

module.exports = { scanWorkflowAttacks, jobsOf, stepsOf };
