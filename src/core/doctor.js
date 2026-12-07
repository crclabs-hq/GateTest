'use strict';

/**
 * GateTest Doctor — runs every prerequisite check and reports back in
 * plain English what's working, what's broken, and exactly how to fix it.
 *
 * Designed for non-experts. The output uses tick / cross / warning symbols,
 * NEVER assumes the reader knows what "ANTHROPIC_API_KEY" means, and
 * gives the exact command to fix each missing piece.
 *
 * Run: `gatetest --doctor`
 *
 * Standard-practice contract: every time a new feature adds a prerequisite
 * (env var, CLI tool, file shape, etc.), a matching check goes here. That
 * way Craig — or any customer — has ONE command to run when something feels
 * off: "is everything I need set up correctly?"
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { describeUnknownKey } = require('./config-keys');
const { typescriptStatus } = require('./typescript-parser');
const { callModel } = require('./ai-gateway');
const { redactText } = require('./redact');
const { merjaxEnv, DEFAULT_GIT_HOST_URL, GIT_HOST_NAME } = require('./git-host-config');
const { isOffline } = require('./offline');
const { resolveTrust } = require('./trust-context');

// ANSI colour codes — terminal-only; html-aware viewers will see plain text.
const C = {
  reset: '\x1b[0m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  bold: '\x1b[1m',
};

function ok(msg) { return `${C.green}✓${C.reset} ${msg}`; }
function bad(msg) { return `${C.red}✗${C.reset} ${msg}`; }
function warn(msg) { return `${C.yellow}!${C.reset} ${msg}`; }
function info(msg) { return `${C.gray}·${C.reset} ${msg}`; }

/**
 * Quietly try a shell command. Returns { ok, output, error }.
 */
function trySh(cmd, opts = {}) {
  try {
    const output = execSync(cmd, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10_000,
      ...opts,
    });
    return { ok: true, output: output.trim() };
  } catch (err) {
    return { ok: false, error: err.message || String(err), output: err.stdout || '' };
  }
}

/**
 * Test an Anthropic API key by making a tiny request and observing the
 * status code. Costs about $0.0001 per check (one input token, one output).
 *
 * Returns:
 *   { ok: true, latencyMs }                — key works
 *   { ok: false, reason: '...' }           — key missing / invalid / rate-limited
 */
async function probeAnthropic(apiKey, timeoutMs = 8000, opts = {}) {
  if (!apiKey) {
    return { ok: false, reason: 'ANTHROPIC_API_KEY env var is not set' };
  }
  const started = Date.now();
  const res = await callModel({
    model: 'claude-sonnet-5',
    apiKey,
    keySource: 'cli',
    maxTokens: 1,
    timeoutMs,
    messages: [{ role: 'user', content: 'hi' }],
    fetchImpl: opts.fetchImpl,
  });
  const latencyMs = Date.now() - started;
  if (res.ok) return { ok: true, latencyMs };
  if (res.code === 'OFFLINE') return { ok: false, reason: 'skipped (GATETEST_OFFLINE=1)', latencyMs };
  if (res.code === 'TIMEOUT') return { ok: false, reason: 'timeout (network or DNS issue?)' };
  if (res.httpStatus === 401) return { ok: false, reason: 'key rejected (HTTP 401 — invalid or revoked)', latencyMs };
  if (res.httpStatus === 429) return { ok: false, reason: 'rate limit hit (HTTP 429 — try again in a moment)', latencyMs };
  if (res.httpStatus === 402) return { ok: false, reason: 'out of credit (HTTP 402 — top up at console.anthropic.com)', latencyMs };
  if (typeof res.httpStatus === 'number') return { ok: false, reason: `unexpected HTTP ${res.httpStatus}`, latencyMs };
  return { ok: false, reason: redactText(res.reason || res.code || 'probe failed') };
}

/**
 * Inspect the GateTest gate workflow file in the given repo. Returns shape
 * info so we can tell the customer whether their gate is current.
 */
function inspectGateWorkflow(projectRoot) {
  const candidates = [
    '.github/workflows/gatetest-gate.yml',
    '.github/workflows/gatetest.yml',
  ];
  for (const rel of candidates) {
    const full = path.join(projectRoot, rel);
    if (!fs.existsSync(full)) continue;
    try {
      const body = fs.readFileSync(full, 'utf8');
      return {
        present: true,
        path: rel,
        hasAutoPrFlag: body.includes('--auto-pr'),
        hasLegacyFix: body.includes('--fix') && !body.includes('--auto-pr'),
        hasAnthropicCheck: body.includes('ANTHROPIC_API_KEY'),
        hasAutoFixVar: body.includes('GATETEST_AUTOFIX'),
        bytes: body.length,
      };
    } catch (err) {
      return { present: true, path: rel, error: err.message };
    }
  }
  return { present: false };
}

/**
 * Validate `.gatetest.json`: list every key this version ignores (the loader's
 * own report, config.js — one definition). The loader's stderr warning is
 * muted here because the doctor prints the same entries itself.
 */
function inspectConfig(projectRoot) {
  const { GateTestConfig } = require('./config');
  const original = console.error;
  const warned = [];
  console.error = (...args) => warned.push(args.join(' '));
  try {
    const cfg = new GateTestConfig(projectRoot);
    // Same precedence as the loader (config.js `_loadConfig`): the root
    // `.gatetest.json` wins, `.gatetest/config.json` is the legacy path.
    const file = ['.gatetest.json', path.join('.gatetest', 'config.json')]
      .find((f) => fs.existsSync(path.join(projectRoot, f))) || null;
    const present = Boolean(file);
    const parseError = warned.find((w) => /Failed to parse/.test(w)) || null;
    return { present, file, parseError, entries: cfg.unknownKeyEntries || [], config: cfg };
  } finally {
    console.error = original;
  }
}

/**
 * Run the full doctor sweep. Returns a structured result; the caller renders
 * to the terminal.
 *
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {boolean} opts.probeAnthropic  Set false to skip the live API ping
 */
async function runDoctor(opts = {}) {
  const projectRoot = opts.projectRoot || process.cwd();
  const lines = [];
  // Three prerequisite states: ok, missing-required (bad), missing-optional
  // (optional: the feature is off, nothing is broken, the exit code is unaffected).
  const summary = { ok: 0, warn: 0, bad: 0, info: 0, optional: 0 };

  function record(kind, line, fix) {
    summary[kind] += 1;
    lines.push({ kind, line, fix });
  }

  // ── 1. Node + git environment ─────────────────────────────────────
  const nodeVersion = process.version;
  const major = parseInt(nodeVersion.replace(/^v/, ''), 10);
  if (major >= 20) {
    record('ok', `Node.js ${nodeVersion} (engine requires ≥20)`);
  } else {
    record('bad', `Node.js ${nodeVersion} is too old`, 'Install Node 20 or newer: https://nodejs.org');
  }

  const gitRepo = trySh('git rev-parse --git-dir', { cwd: projectRoot });
  if (gitRepo.ok) {
    const branch = trySh('git rev-parse --abbrev-ref HEAD', { cwd: projectRoot });
    record('ok', `git repo — on branch ${branch.output || '(detached)'}`);
  } else {
    record('warn', `not a git repository at ${projectRoot}`, 'cd to a git repo (auto-PR requires git)');
  }

  // ── 1b. .gatetest.json ────────────────────────────────────────────
  const cfgReport = inspectConfig(projectRoot);
  if (!cfgReport.present) {
    record('info', 'no config file found (.gatetest.json); defaults apply. "gatetest --init" writes one');
  } else if (cfgReport.parseError) {
    record('bad', `${cfgReport.file} could not be parsed: ${cfgReport.parseError}`, 'Fix the JSON; until then defaults apply');
  } else if (cfgReport.entries.length === 0) {
    record('ok', `${cfgReport.file}: every key is recognised`);
  } else {
    record('warn', `${cfgReport.file}: ${cfgReport.entries.length} key(s) not recognised and ignored`,
      cfgReport.entries.map(describeUnknownKey).join('\n'));
  }

  // ── 2. gh CLI ─────────────────────────────────────────────────────
  const ghVer = trySh('gh --version');
  if (ghVer.ok) {
    const ghAuth = trySh('gh auth status', { env: process.env });
    if (ghAuth.ok || /Logged in/.test(ghAuth.output + ghAuth.error)) {
      record('ok', `gh CLI installed and authenticated`);
    } else {
      record('warn', `gh CLI installed but not authenticated`, 'Run: gh auth login');
    }
  } else {
    record('warn', `gh CLI not installed — auto-PR will skip`, 'Install: https://cli.github.com/  (Mac: brew install gh)');
  }

  // ── 3. ANTHROPIC_API_KEY — the big one ────────────────────────────
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    // Optional: scanning needs no AI key; only AI auto-fix does.
    record('optional',
      'ANTHROPIC_API_KEY is not set — AI auto-fix is off (scanning works without it)',
      'To enable AI auto-fix:\nLocal: export ANTHROPIC_API_KEY=sk-ant-...\nIn CI: add it as a secret in your git host\'s CI settings\nGet a key: https://console.anthropic.com/');
  } else if (!apiKey.startsWith('sk-ant-')) {
    record('warn',
      'ANTHROPIC_API_KEY is set but does not start with sk-ant- (probably invalid)',
      'Verify the value at https://console.anthropic.com/settings/keys');
  } else if (opts.probeAnthropic !== false) {
    const probe = await probeAnthropic(apiKey);
    if (probe.ok) {
      record('ok', `ANTHROPIC_API_KEY works — responded in ${probe.latencyMs}ms`);
    } else {
      record('bad',
        `ANTHROPIC_API_KEY set but not working: ${probe.reason}`,
        'Check your key at https://console.anthropic.com/settings/keys');
    }
  } else {
    record('ok', `ANTHROPIC_API_KEY is set (skipped live check)`);
  }

  // ── 4. GateTest workflow file ─────────────────────────────────────
  const wf = inspectGateWorkflow(projectRoot);
  if (!wf.present) {
    record('warn',
      'GateTest workflow file not found in .github/workflows/',
      `Run: npx @gatetest/cli --ci-init github   (writes .github/workflows/gatetest.yml)`);
  } else if (wf.error) {
    record('warn', `workflow file present but unreadable: ${wf.error}`, '');
  } else if (wf.hasAutoPrFlag) {
    record('ok', `workflow at ${wf.path} — current version (supports --auto-pr)`);
  } else if (wf.hasLegacyFix) {
    record('warn',
      `workflow at ${wf.path} — legacy version (uses --fix not --auto-pr — only lint-fixers, no AI fixes)`,
      'Update: npx @gatetest/cli --ci-init github (after moving the old file aside)');
  } else {
    record('warn',
      `workflow at ${wf.path} — no auto-repair step at all (very old)`,
      'Update: npx @gatetest/cli --ci-init github (after moving the old file aside)');
  }

  // ── 5. GitHub token (for CI environments) ─────────────────────────
  const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (ghToken) {
    record('ok', `GITHUB_TOKEN / GH_TOKEN set in environment (CI mode)`);
  } else if (!ghVer.ok) {
    record('warn', `no GITHUB_TOKEN set AND no gh CLI — auto-PR has no way to authenticate`, 'Either set GH_TOKEN, or install gh CLI and run gh auth login');
  } else {
    record('info', `no GITHUB_TOKEN env var — relying on gh CLI auth instead (fine for local use)`);
  }

  // ── 6. Gluecron auth (optional — only if using dual-host) ─────────
  const hostToken = merjaxEnv('API_TOKEN');
  if (hostToken) {
    const tokenVar = process.env.MERJAX_API_TOKEN && process.env.MERJAX_API_TOKEN.trim() ? 'MERJAX_API_TOKEN' : 'GLUECRON_API_TOKEN';
    if (hostToken.startsWith('glc_')) {
      record('ok', `${tokenVar} set (length ${hostToken.length})`);
    } else {
      record('warn', `${tokenVar} set but doesn't start with glc_ — probably invalid`, `Generate a new PAT at ${DEFAULT_GIT_HOST_URL}/settings/tokens`);
    }
  } else {
    record('info', `MERJAX_API_TOKEN (alias GLUECRON_API_TOKEN) not set (only needed if using ${GIT_HOST_NAME} as your git host)`);
  }

  // ── 6b. Server-only variables ─────────────────────────────────────
  // NEXT_PUBLIC_BASE_URL and DATABASE_URL belong to a GateTest server
  // deployment, not to a repository being scanned: a customer repo never
  // needs them, so they are not checked here (they warned falsely).

  // ── 6c. Website dismissals reach the noise model (GT-F.44 part 2) ─────
  if (process.env.GATETEST_API_KEY) {
    let remote = null;
    try { remote = require('./noise-remote').resolveRemote(projectRoot); } catch { /* error-ok: reported below */ }
    if (remote) {
      record('ok', 'GATETEST_API_KEY set: your website dismissals soften the same module here (rule ids and counts only)');
    } else {
      record('warn',
        'GATETEST_API_KEY is set but website dismissals will not be fetched (telemetry is off, the key is malformed, or the API host is not the telemetry host)',
        'Enable telemetry (GATETEST_TELEMETRY=1) or unset GATETEST_NO_TELEMETRY to sync dismissals');
    }
  } else {
    record('info', 'GATETEST_API_KEY not set (optional: syncs your website dismissals into the noise model)');
  }

  // ── 6d. Patch SLA (GT-S.18, Doctrine 15): the Node runtime against its floor ──
  // The same pure verdict /api/platform-status serves (src/core/patch-sla.js). Postgres is the
  // server's to report (`server_version` in platform-status), so it is not read here.
  recordPatchSla(record);

  // ── 6e. TypeScript parser: without it every .ts/.tsx file is NOT CHECKED ──
  recordTypeScript(record);

  // ── 6f. Demote-only BYOK AI referee posture (GT-F.329) ────────────
  recordAiReferee(record, {
    config: cfgReport.config,
    env: opts.env || process.env,
    ...(opts.trust !== undefined ? { trust: opts.trust } : {}),
    ...(opts.offline !== undefined ? { offline: opts.offline } : {}),
    ...(typeof opts.aiReferee === 'boolean' ? { aiReferee: opts.aiReferee } : {}),
  });

  // ── 7. Disk space (lightweight check) ───────
  try {
    const diskCheck = trySh('df -h .', { cwd: projectRoot });
    if (diskCheck.ok) {
      record('info', `disk: ${diskCheck.output.split('\n').slice(-1)[0]}`);
    }
  } catch { /* error-ok — `df` is a nicety; the doctor report ships without the disk line */ }

  return { lines, summary, projectRoot };
}

/** TypeScript parser line: resolves (ok) or the stated gap with the fix; `resolve` is injectable for tests. */
function recordTypeScript(record, resolve) {
  const ts = typescriptStatus(resolve);
  if (ts.available) record('ok', 'typescript resolves: .ts/.tsx/.mts files are analysed');
  else record('warn', `typescript is not installed: ${ts.reason}`, 'Install: npm i -D typescript  (an optional peer; without it every TypeScript file is reported NOT CHECKED)');
}

/** Demote-only BYOK AI referee posture (GT-F.329): silent when off; active (ok) or fail-closed warn when opted in. */
function recordAiReferee(record, opts = {}) {
  const { resolveAiRefereeConfig } = require('./runner-ai-referee');
  const { resolveRefereeKey } = require('./ai-referee');
  const env = opts.env || process.env;
  const options = typeof opts.aiReferee === 'boolean' ? { aiReferee: opts.aiReferee } : (opts.options || {});
  const trust = opts.trust && typeof opts.trust === 'object' ? opts.trust : resolveTrust(opts, env);
  const cfg = resolveAiRefereeConfig({ config: opts.config, options, trust, env });
  if (!cfg.enabled) return;
  if (Boolean(opts.offline) || isOffline(env)) {
    record(
      'warn',
      `ai-referee opted in (${cfg.source}) but offline mode is active (GATETEST_OFFLINE / --offline) — fail-closed not_refereed (blockers remain BLOCKED)`,
      'Unset GATETEST_OFFLINE or omit --offline to allow BYOK referee calls',
    );
    return;
  }
  const keyInfo = resolveRefereeKey({ env });
  if (keyInfo.apiKey) {
    record('ok', `ai-referee opted in (${cfg.source}): demote-only BYOK referee active (${keyInfo.keySource})`);
  } else {
    const extra = env && env.ANTHROPIC_API_KEY
      ? ' (ANTHROPIC_API_KEY alone is not used by the BYOK referee)'
      : '';
    record(
      'warn',
      `ai-referee opted in (${cfg.source}) but GATETEST_BYOK_API_KEY is not set — fail-closed not_refereed (blockers remain BLOCKED)`,
      `Set a BYOK key: export GATETEST_BYOK_API_KEY=sk-ant-...${extra}`,
    );
  }
}

/** Patch SLA line: ok / behind / breach, or the three-state "not checked" with the reason. */
function recordPatchSla(record, opts = {}) {
  const { computePatchBlock } = require('./patch-sla');
  const { node } = computePatchBlock(opts);
  if (node.state === 'ok') {
    record('ok', `Node.js ${node.running} is at the patch floor ${node.floor}`);
  } else if (node.state === 'not_checked') {
    record('info', `patch SLA not checked for Node.js (${node.reason}); the floors file ships with the repo, not the npm package`);
  } else {
    // A warning either way: the exit code is the customer's prerequisites, not our patch clock.
    record('warn', `Node.js ${node.running} is ${node.daysBehind} day(s) behind ${node.floor} (patch clock ${node.slaDays} days: ${node.state})`, `Install Node.js ${node.floor} or newer: https://nodejs.org`);
  }
}

/**
 * Render the doctor result to the terminal.
 */
function renderDoctor(result) {
  const out = [];
  out.push('');
  out.push(`${C.bold}${C.cyan}GATETEST DOCTOR${C.reset} — environment audit`);
  out.push(`${C.gray}─────────────────────────────────────${C.reset}`);
  out.push(`${C.gray}Project root:${C.reset} ${result.projectRoot}`);
  out.push('');

  for (const { kind, line, fix } of result.lines) {
    if (kind === 'ok') out.push('  ' + ok(line));
    else if (kind === 'warn') out.push('  ' + warn(line));
    else if (kind === 'bad') out.push('  ' + bad(line));
    else if (kind === 'info') out.push('  ' + info(line));
    else if (kind === 'optional') out.push('  ' + info(`${line} [optional]`));
    if (fix && (kind === 'bad' || kind === 'warn' || kind === 'optional')) {
      const fixLines = fix.split('\n');
      for (const f of fixLines) {
        out.push(`     ${C.gray}└─ Fix:${C.reset} ${f}`);
      }
    }
  }

  out.push('');
  const { ok: passCount, warn: warnCount, bad: badCount } = result.summary;
  if (badCount > 0) {
    out.push(`  ${C.red}${C.bold}${badCount} error(s)${C.reset}, ${C.yellow}${warnCount} warning(s)${C.reset}, ${C.green}${passCount} OK${C.reset}`);
    out.push(`  ${C.red}Action needed.${C.reset} See "Fix:" lines above — each is the exact command or steps.`);
  } else if (warnCount > 0) {
    out.push(`  ${C.yellow}${warnCount} warning(s)${C.reset}, ${C.green}${passCount} OK${C.reset}`);
    out.push(`  ${C.yellow}Auto-fix may work but some features are degraded.${C.reset} Address warnings above when convenient.`);
  } else {
    out.push(`  ${C.green}${C.bold}Everything looks good${C.reset} — ${passCount} checks passed, no issues found.`);
    out.push(`  Auto-fix should fire on the next failing gate run.`);
  }
  out.push('');

  return out.join('\n');
}

module.exports = { runDoctor, renderDoctor, probeAnthropic, inspectGateWorkflow, inspectConfig, recordPatchSla, recordTypeScript, recordAiReferee };
