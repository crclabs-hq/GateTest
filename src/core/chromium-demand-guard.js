'use strict';

/**
 * GT-1.5: Chromium-on-demand diff classifier and workflow Chromium-cache auditor.
 * Fails closed to NOT CHECKED when diff inputs or workflow files are missing/unparseable.
 */

const BROWSER_MODULE_CANONICAL = new Map([
  ['e2e', 'e2e'], ['visual', 'visual'], ['visualregression', 'visualRegression'],
  ['accessibility', 'accessibility'], ['mobilerendering', 'mobileRendering'],
  ['crossbrowser', 'crossBrowser'], ['livecrawler', 'liveCrawler'],
  ['livecrawlerbrowserengine', 'liveCrawler'], ['explorer', 'explorer'], ['chaos', 'chaos'],
  ['runtimeerrors', 'runtimeErrors'], ['interactiveelements', 'interactiveElements'],
  ['performancebudget', 'performanceBudget'], ['formtesting', 'formTesting'],
  ['consoleerrors', 'consoleErrors'], ['designsystemcompliance', 'designSystemCompliance'],
  ['browser', 'browser'], ['playwright', 'playwright'], ['chromium', 'chromium'],
]);

const BROWSER_SUITES = new Set(['full', 'nuclear', 'e2e', 'visual', 'browser', 'live', 'playwright', 'chromium', 'ui']);

const BROWSER_PATH_PATTERNS = [
  ['e2e path', /(?:^|\/)e2e(?:\/|$)/i],
  ['playwright spec', /\.spec\.[cm]?[jt]sx?$/i],
  ['playwright tooling', /(?:^|\/)[^/]*playwright/i],
  ['chromium tooling', /(?:^|\/)[^/]*chromium/i],
  ['browser helper or test', /(?:^|\/)[^/]*browser/i],
  ['visual or screenshot path', /(?:^|\/)[^/]*(?:visual|screenshot|mcp-eyes-tools)/i],
  ['mobile rendering path', /(?:^|\/)[^/]*(?:mobile-rendering|mobile-clipped-text)/i],
  ['cross-browser path', /(?:^|\/)[^/]*cross-browser/i],
  ['live crawler path', /(?:^|\/)[^/]*live-crawler/i],
  ['website app UI', /^website\/(?:app|components|public)\//i],
  ['website Playwright lockfile', /^website\/package(?:-lock)?\.json$/i],
];

const BROWSER_MODULE_FILE_RE = /^src\/modules\/([a-z0-9-]+)\.js$/i;
const BROWSER_JOB_NAME_RE = /(?:^|[-_\s])(e2e|browser|playwright|chromium|visual|ui|mobile|cross-browser)(?:$|[-_\s])/i;
const BROWSER_RUN_SIGNAL_RE = /\bGATETEST_REQUIRE_BROWSER=1\b|\bplaywright\s+test\b|website\/e2e\b|mcp-eyes-tools|mobile-clipped-text|INPUT_PROBE_ONLY/;
const CHROMIUM_INSTALL_RE = /playwright-chromium\.sh\s+install\b|(?:^|&&|\|\||;|\()\s*(?:npx\s+)?playwright\s+install\b/m;
const CHROMIUM_KEY_STEP_RE = /playwright-chromium\.sh\s+key\b/;
const CHROMIUM_CACHE_HINT_RE = /(?:^|\/)\.pw(?:\/|$)|ms-playwright|playwright|chromium|pw[-_]chromium|PW_CACHE_KEY/i;
const SHELL_DEMAND_GUARD_RE = /\bif\b[^\n]*(?:CHROMIUM|REQUIRE_BROWSER|NEED_CHROMIUM|BROWSER_REQUIRED)/i;

const normalizeModuleName = (name) => (typeof name === 'string' ? BROWSER_MODULE_CANONICAL.get(name.trim().toLowerCase().replace(/[-_\s]/g, '')) || null : null);

function matchChangedFile(rawPath) {
  const rel = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const modMatch = BROWSER_MODULE_FILE_RE.exec(rel);
  const mod = modMatch && normalizeModuleName(modMatch[1]);
  if (mod) return { reason: `browser module modified (${rel})`, moduleName: mod };
  for (const [label, re] of BROWSER_PATH_PATTERNS) {
    if (re.test(rel)) return { reason: `${label} modified (${rel})`, moduleName: null };
  }
  return null;
}

function doesChangeRequireChromium(input = {}) {
  const { changedFiles, requestedModules = [], suite = null } = input || {};
  const reasons = [];
  const matchedSet = new Set();
  if (Array.isArray(requestedModules)) {
    for (const mod of requestedModules) {
      const canonical = normalizeModuleName(mod);
      if (canonical) { matchedSet.add(canonical); reasons.push(`requested browser-dependent module "${canonical}"`); }
    }
  }
  if (typeof suite === 'string' && BROWSER_SUITES.has(suite.trim().toLowerCase())) {
    reasons.push(`suite "${suite.trim()}" includes browser-dependent modules`);
  }
  if (!Array.isArray(changedFiles) || changedFiles.some((f) => typeof f !== 'string' || !f.trim())) {
    reasons.unshift('changedFiles missing or invalid; failing closed so browser tests are not skipped');
    return { required: true, reasons: [...new Set(reasons)], browserModulesMatched: [...matchedSet], status: 'NOT CHECKED' };
  }
  for (const file of changedFiles) {
    const hit = matchChangedFile(file);
    if (!hit) continue;
    reasons.push(hit.reason);
    if (hit.moduleName) matchedSet.add(hit.moduleName);
  }
  return { required: reasons.length > 0, reasons: [...new Set(reasons)], browserModulesMatched: [...matchedSet], status: 'PASSED' };
}

function cleanScalar(raw) {
  const s = raw.trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) return s.slice(1, -1);
  return s.replace(/\s+#.*$/, '').trim();
}

function readValue(lines, idx, indent, rawRest) {
  const val = rawRest.trim();
  if (!/^[|>][+-]?$/.test(val)) return { value: cleanScalar(val), nextIdx: idx + 1 };
  const out = [];
  let i = idx + 1;
  while (i < lines.length) {
    if (!lines[i].trim()) { out.push(''); i += 1; continue; }
    if (lines[i].search(/\S/) <= indent) break;
    out.push(lines[i].slice(indent + 2));
    i += 1;
  }
  return { value: out.join('\n').trimEnd(), nextIdx: i };
}

const assignStepField = (step, key, val) => {
  if (key === 'name' || key === 'uses' || key === 'run') step[key] = val;
  else if (key === 'if') step.ifCond = val;
};

function parseSteps(lines, startIdx, stepsIndent) {
  const steps = [];
  let idx = startIdx;
  let cur = null;
  let withIndent = -1;
  while (idx < lines.length) {
    const raw = lines[idx];
    if (!raw.trim() || /^\s*#/.test(raw)) { idx += 1; continue; }
    const indent = raw.search(/\S/);
    if (indent <= stepsIndent) break;
    const trimmed = raw.trim();
    if (trimmed.startsWith('- ')) {
      cur = { name: null, uses: null, ifCond: null, run: '', with: {} };
      steps.push(cur);
      withIndent = -1;
      const first = /^-\s+([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed);
      if (!first) { idx += 1; continue; }
      const r = readValue(lines, idx, indent + 2, first[2]);
      assignStepField(cur, first[1], r.value);
      idx = r.nextIdx;
      continue;
    }
    const m = cur && /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(trimmed);
    if (!m) { idx += 1; continue; }
    if (withIndent >= 0 && indent > withIndent) {
      const r = readValue(lines, idx, indent, m[2]);
      cur.with[m[1]] = r.value;
      idx = r.nextIdx;
      continue;
    }
    withIndent = m[1] === 'with' ? indent : -1;
    if (withIndent >= 0) { idx += 1; continue; }
    const r = readValue(lines, idx, indent, m[2]);
    assignStepField(cur, m[1], r.value);
    idx = r.nextIdx;
  }
  return { steps, nextIdx: idx };
}

function parseWorkflowJobs(content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.some((l) => /^\t/.test(l))) return { ok: false, error: 'Tab indentation is invalid in workflow YAML' };
  const jobsLine = lines.findIndex((l) => /^jobs\s*:\s*(?:#.*)?$/.test(l));
  if (jobsLine < 0) return { ok: false, error: 'Workflow has no top-level jobs mapping' };
  const jobs = [];
  let idx = jobsLine + 1;
  let jobIndent = -1;
  let cur = null;
  while (idx < lines.length) {
    const raw = lines[idx];
    if (!raw.trim() || /^\s*#/.test(raw)) { idx += 1; continue; }
    const indent = raw.search(/\S/);
    if (indent === 0) break;
    const m = /^([A-Za-z0-9_-]+)\s*:(.*)$/.exec(raw.trim());
    if (!m) { idx += 1; continue; }
    if (jobIndent < 0 || indent === jobIndent) {
      jobIndent = indent;
      cur = { id: m[1], name: null, ifCond: null, steps: [] };
      jobs.push(cur);
    } else if (cur && m[1] === 'name') { cur.name = cleanScalar(m[2]); }
    else if (cur && m[1] === 'if') { cur.ifCond = cleanScalar(m[2]); }
    else if (cur && m[1] === 'steps') {
      const parsed = parseSteps(lines, idx + 1, indent);
      cur.steps = parsed.steps;
      idx = parsed.nextIdx;
      continue;
    }
    idx += 1;
  }
  return jobs.length ? { ok: true, jobs } : { ok: false, error: 'Workflow jobs mapping defines zero jobs' };
}

const makeViolation = (code, path, job, step, message) => ({ code, path, job, step, message });

function auditCacheStep(wfPath, jobId, step, hasKeyPreStep, exportedEnvVars) {
  const out = [];
  const label = step.name || step.uses || 'actions/cache';
  const cachePath = String((step.with && step.with.path) || '');
  const cacheKey = String((step.with && step.with.key) || '');
  const isChromium = CHROMIUM_CACHE_HINT_RE.test(`${label} ${cachePath} ${cacheKey}`);
  const hasShell = /\$\([^)]*\)|`[^`]*`|\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(cacheKey);
  const hasMalformed = /\$\{\{[^}]*$/.test(cacheKey) || /\$\{\{\s*\}\}/.test(cacheKey);
  const missingEnv = [...cacheKey.matchAll(/\$\{\{\s*env\.([A-Za-z0-9_]+)\s*\}\}/g)].map((m) => m[1]).find((v) => !exportedEnvVars.has(v));
  if (isChromium) {
    if (/\$\{\{/.test(cacheKey) || hasShell || hasMalformed) out.push(makeViolation('broken-cache-expression-key', wfPath, jobId, label, `Chromium actions/cache key "${cacheKey}" uses an expression or shell token that fails on save or exceeds the archive cap`));
    if (!hasKeyPreStep) out.push(makeViolation('missing-chromium-key-prestep', wfPath, jobId, label, 'Chromium actions/cache step lacks a preceding scripts/ops/playwright-chromium.sh key step'));
    if (step.with && (step.with['restore-keys'] || step.with.restoreKeys)) out.push(makeViolation('chromium-cache-restore-keys', wfPath, jobId, label, 'Chromium actions/cache must not set restore-keys (accumulates stale browser revisions)'));
    return out;
  }
  if (hasShell || hasMalformed || missingEnv) {
    const why = missingEnv ? `references env.${missingEnv} with no preceding GITHUB_ENV export` : 'contains unexpanded shell or malformed expression syntax';
    out.push(makeViolation('broken-cache-expression-key', wfPath, jobId, label, `actions/cache key "${cacheKey}" ${why}`));
  }
  return out;
}

function auditJob(wfPath, job) {
  const violations = [];
  const browserJob = BROWSER_JOB_NAME_RE.test(`${job.id} ${job.name || ''}`) || job.steps.some((s) => BROWSER_RUN_SIGNAL_RE.test(String(s.run || '')));
  let hasKeyPreStep = false;
  const exportedEnvVars = new Set();
  for (const step of job.steps) {
    const runText = String(step.run || '');
    if (CHROMIUM_KEY_STEP_RE.test(runText)) { hasKeyPreStep = true; exportedEnvVars.add('PW_CACHE_KEY'); }
    for (const line of runText.split('\n')) {
      const m = /GITHUB_ENV/.test(line) && /\b([A-Z][A-Z0-9_]*)=/.exec(line);
      if (m) exportedEnvVars.add(m[1]);
    }
    if (typeof step.uses === 'string' && /^actions\/cache(?:@|$)/i.test(step.uses.trim())) {
      violations.push(...auditCacheStep(wfPath, job.id, step, hasKeyPreStep, exportedEnvVars));
    }
    if (CHROMIUM_INSTALL_RE.test(runText) && !browserJob && !job.ifCond && !step.ifCond && !SHELL_DEMAND_GUARD_RE.test(runText)) {
      violations.push(makeViolation('unconditional-chromium-in-non-browser-job', wfPath, job.id, step.name || 'run', `Non-browser job "${job.id}" installs Chromium unconditionally without a browser test signal or demand guard`));
    }
  }
  return violations;
}

function auditWorkflowChromiumCache(workflowFiles) {
  if (!Array.isArray(workflowFiles) || workflowFiles.length === 0) {
    return { status: 'NOT CHECKED', violations: [makeViolation('no-workflows-provided', null, null, null, 'No workflow files provided to audit')], checkedWorkflows: 0 };
  }
  const violations = [];
  let checkedWorkflows = 0;
  let hasUnparsed = false;
  let hasPolicyViolation = false;
  for (const entry of workflowFiles) {
    const wfPath = entry && typeof entry.path === 'string' ? entry.path : null;
    if (!wfPath || typeof entry.content !== 'string' || !entry.content.trim()) {
      hasUnparsed = true;
      violations.push(makeViolation('unreadable-workflow', wfPath, null, null, 'Workflow entry missing path or non-empty YAML content'));
      continue;
    }
    const parsed = parseWorkflowJobs(entry.content);
    if (!parsed.ok) { hasUnparsed = true; violations.push(makeViolation('unparseable-workflow', wfPath, null, null, parsed.error)); continue; }
    checkedWorkflows += 1;
    for (const job of parsed.jobs) {
      const jobViolations = auditJob(wfPath, job);
      if (jobViolations.length > 0) hasPolicyViolation = true;
      violations.push(...jobViolations);
    }
  }
  const status = hasPolicyViolation ? 'BLOCKED' : (hasUnparsed || checkedWorkflows === 0 ? 'NOT CHECKED' : 'PASSED');
  return { status, violations, checkedWorkflows };
}

module.exports = { BROWSER_SUITES, doesChangeRequireChromium, auditWorkflowChromiumCache };
