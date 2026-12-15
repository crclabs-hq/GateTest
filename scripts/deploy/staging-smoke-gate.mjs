#!/usr/bin/env node
/**
 * Fail-closed post-deploy staging smoke gate (zero external npm deps).
 * Exit codes: 0=PASSED, 1=BLOCKED, 2=NOT CHECKED.
 */
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GITHUB_APP_URL = 'https://github.com/apps/gatetest-app';
export const CORE_ROUTES = Object.freeze([
  '/', '/playground', '/wp', '/web', '/pricing', '/checkout', '/enterprise',
  '/packs', '/product/signed-reports', '/login', '/login/password/register',
  '/github/setup', '/status',
]);

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const TITLE_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i;
const USAGE = 'usage: node scripts/deploy/staging-smoke-gate.mjs --url <url> [--commit <sha>] [--basic-auth-env <ENV_VAR>] [--require-noindex=1] [--timeout-ms <ms>] [--json]';

export function extractTitle(html) {
  if (typeof html !== 'string') return null;
  const match = TITLE_RE.exec(html);
  if (!match) return null;
  const cleaned = match[1].replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

const hasNoindex = (headers) => {
  const raw = headers['x-robots-tag'];
  return /\bnoindex\b/i.test(Array.isArray(raw) ? raw.join(', ') : String(raw || ''));
};

function parseBool(raw, flag) {
  const v = String(raw).trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes') return { ok: true, value: true };
  if (v === '0' || v === 'false' || v === 'no') return { ok: true, value: false };
  return { ok: false, error: `Invalid boolean for ${flag}: "${raw}" (expected 1|0|true|false)` };
}

export function parseArgs(argv) {
  const opts = { url: null, commit: null, basicAuthEnv: null, requireNoindex: false, timeoutMs: DEFAULT_TIMEOUT_MS, json: false, help: false };
  const take = (i, flag) => {
    const v = argv[i + 1];
    return v && !v.startsWith('--') ? { ok: true, v } : { ok: false, error: `Missing value for ${flag}` };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--require-noindex') opts.requireNoindex = true;
    else if (a.startsWith('--require-noindex=')) {
      const p = parseBool(a.slice(18), '--require-noindex');
      if (!p.ok) return { error: p.error };
      opts.requireNoindex = p.value;
    } else if (a === '--url' || a === '--commit' || a === '--basic-auth-env' || a === '--timeout-ms') {
      const next = take(i, a);
      if (!next.ok) return { error: next.error };
      i += 1;
      if (a === '--url') opts.url = next.v;
      else if (a === '--commit') opts.commit = next.v;
      else if (a === '--basic-auth-env') opts.basicAuthEnv = next.v;
      else opts.timeoutMs = Number(next.v);
    } else if (a.startsWith('--url=')) opts.url = a.slice(6);
    else if (a.startsWith('--commit=')) opts.commit = a.slice(9);
    else if (a.startsWith('--basic-auth-env=')) opts.basicAuthEnv = a.slice(17);
    else if (a.startsWith('--timeout-ms=')) opts.timeoutMs = Number(a.slice(13));
    else return { error: `Unknown argument: ${a}` };
  }
  if (!opts.help) {
    if (!opts.url || !opts.url.trim()) return { error: 'Required flag --url <url> was not provided' };
    if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 100 || opts.timeoutMs > 120000) return { error: 'Invalid --timeout-ms (expected 100..120000)' };
  }
  return opts;
}

function buildAuthHeader(basicAuthEnv, env) {
  if (!basicAuthEnv) return { ok: true, header: null };
  const key = String(basicAuthEnv).trim();
  if (!key) return { ok: false, reason: 'basic-auth-env name is empty' };
  const raw = env && typeof env[key] === 'string' ? env[key] : '';
  if (!raw) return { ok: false, reason: `basic auth env var "${key}" is unset or empty` };
  const sep = raw.indexOf(':');
  if (sep <= 0 || sep === raw.length - 1) return { ok: false, reason: `basic auth env var "${key}" must use "user:password" format` };
  return { ok: true, header: `Basic ${Buffer.from(raw, 'utf8').toString('base64')}` };
}

function requestUrl(targetUrl, { authHeader, timeoutMs }) {
  return new Promise((resolve) => {
    const client = targetUrl.protocol === 'https:' ? https : http;
    const headers = { 'user-agent': 'GateTest-Staging-Smoke-Gate/1.0', accept: 'text/html,application/json;q=0.9,*/*;q=0.8', connection: 'close' };
    if (authHeader) headers.authorization = authHeader;
    let settled = false;
    let deadlineTimer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      resolve(outcome);
    };
    const req = client.request(targetUrl, { method: 'GET', headers, timeout: timeoutMs }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        if (total < MAX_BODY_BYTES) chunks.push(chunk.length > MAX_BODY_BYTES - total ? chunk.subarray(0, MAX_BODY_BYTES - total) : chunk);
        total += chunk.length;
      });
      res.on('end', () => finish({ ok: true, statusCode: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (err) => finish({ ok: false, reason: `response stream error: ${err.code || err.message}` }));
    });
    deadlineTimer = setTimeout(() => {
      req.destroy(new Error(`request deadline exceeded after ${timeoutMs}ms`));
      finish({ ok: false, reason: `transport error: request deadline exceeded after ${timeoutMs}ms` });
    }, timeoutMs);
    req.on('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)));
    req.on('error', (err) => finish({ ok: false, reason: `transport error: ${err.code || err.message}` }));
    req.end();
  });
}

const makeNotChecked = (url, expectedCommit, requireNoindex, reason) => ({
  status: 'NOT CHECKED', exitCode: 2, url, expectedCommit: expectedCommit || null,
  requireNoindex: Boolean(requireNoindex), statusCheck: null, routes: [], failures: [],
  notCheckedReasons: [reason], checkedAt: new Date().toISOString(),
});

export async function runStagingSmokeGate(options = {}) {
  const rawUrl = typeof options.url === 'string' ? options.url.trim() : '';
  const expectedCommit = typeof options.commit === 'string' && options.commit.trim() ? options.commit.trim() : null;
  const requireNoindex = Boolean(options.requireNoindex);
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const routes = Array.isArray(options.routes) && options.routes.length > 0 ? options.routes : CORE_ROUTES;

  let baseUrl;
  try { baseUrl = new URL(rawUrl); } catch (err) {
    return makeNotChecked(rawUrl, expectedCommit, requireNoindex, `invalid --url "${rawUrl}": ${err.message}`);
  }
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    return makeNotChecked(rawUrl, expectedCommit, requireNoindex, `unsupported URL protocol "${baseUrl.protocol}"`);
  }
  const auth = buildAuthHeader(options.basicAuthEnv, options.env || process.env);
  if (!auth.ok) return makeNotChecked(baseUrl.origin, expectedCommit, requireNoindex, auth.reason);

  const statusRes = await requestUrl(new URL('/api/status', baseUrl), { authHeader: auth.header, timeoutMs });
  if (!statusRes.ok) return makeNotChecked(baseUrl.origin, expectedCommit, requireNoindex, `/api/status ${statusRes.reason}`);

  const failures = [];
  const notCheckedReasons = [];
  const statusNoindex = hasNoindex(statusRes.headers);
  let statusJson = null;
  let parseErr = null;
  try { statusJson = JSON.parse(statusRes.body); } catch (err) { parseErr = err.message; }

  const statusIssues = [];
  if (statusRes.statusCode !== 200) statusIssues.push(`expected HTTP 200, got ${statusRes.statusCode}`);
  if (requireNoindex && !statusNoindex) statusIssues.push('missing X-Robots-Tag noindex header');
  if (parseErr || !statusJson || typeof statusJson !== 'object') {
    statusIssues.push(`invalid JSON body (${parseErr || 'non-object'})`);
  } else {
    // Deploy-path invariant (tests/platform-status-healthy.test.js):
    // deploy gates check slot readiness (`ok` + `ready` + `commit`), NEVER platform `healthy`
    // (an honest monitor-level failure must never block deploying a fix).
    if (statusJson.ok !== true) statusIssues.push(`ok=${String(statusJson.ok)} (expected true)`);
    if (statusJson.ready !== true) statusIssues.push(`ready=${String(statusJson.ready)} (expected true)`);
    if (expectedCommit) {
      const actual = typeof statusJson.commit === 'string' ? statusJson.commit : '';
      if (!actual || !actual.toLowerCase().startsWith(expectedCommit.toLowerCase())) {
        statusIssues.push(`commit="${actual}" does not start with expected "${expectedCommit}"`);
      }
    }
  }
  for (const issue of statusIssues) failures.push(`/api/status: ${issue}`);
  const statusCheck = {
    path: '/api/status', statusCode: statusRes.statusCode, noindex: statusNoindex,
    ok: Boolean(statusJson && statusJson.ok === true), ready: Boolean(statusJson && statusJson.ready === true),
    commit: statusJson && typeof statusJson.commit === 'string' ? statusJson.commit : null,
    passed: statusIssues.length === 0, issues: statusIssues,
  };

  const routeResults = [];
  for (const route of routes) {
    let resolved;
    try { resolved = new URL(route, baseUrl); } catch (err) {
      const issue = `invalid route "${route}": ${err.message}`;
      failures.push(`${route}: ${issue}`);
      routeResults.push({ path: route, statusCode: null, title: null, noindex: false, passed: false, notChecked: false, issues: [issue] });
      continue;
    }
    if (resolved.origin !== baseUrl.origin) {
      const issue = `cross-origin route refused (${resolved.origin} !== ${baseUrl.origin})`;
      failures.push(`${route}: ${issue}`);
      routeResults.push({ path: route, statusCode: null, title: null, noindex: false, passed: false, notChecked: false, issues: [issue] });
      continue;
    }
    const res = await requestUrl(resolved, { authHeader: auth.header, timeoutMs });
    if (!res.ok) {
      notCheckedReasons.push(`${route}: ${res.reason}`);
      routeResults.push({ path: route, statusCode: null, title: null, noindex: false, passed: false, notChecked: true, issues: [res.reason] });
      continue;
    }
    const issues = [];
    const title = extractTitle(res.body);
    const noindex = hasNoindex(res.headers);
    if (res.statusCode !== 200) issues.push(`expected HTTP 200, got ${res.statusCode}`);
    if (!title) issues.push('missing non-empty <title>');
    if (requireNoindex && !noindex) issues.push('missing X-Robots-Tag noindex header');
    if (route === '/github/setup' && !res.body.includes(GITHUB_APP_URL)) {
      issues.push(`body missing expected GitHub App install URL (${GITHUB_APP_URL})`);
    }
    for (const issue of issues) failures.push(`${route}: ${issue}`);
    routeResults.push({ path: route, statusCode: res.statusCode, title, noindex, passed: issues.length === 0, notChecked: false, issues });
  }

  const status = failures.length > 0 ? 'BLOCKED' : notCheckedReasons.length > 0 ? 'NOT CHECKED' : 'PASSED';
  return {
    status, exitCode: status === 'PASSED' ? 0 : status === 'BLOCKED' ? 1 : 2,
    url: baseUrl.origin, expectedCommit, requireNoindex, statusCheck, routes: routeResults,
    failures, notCheckedReasons, checkedAt: new Date().toISOString(),
  };
}

function formatHuman(report) {
  const lines = [`STAGING SMOKE GATE: ${report.status} (${report.url})`];
  if (report.statusCheck) {
    const s = report.statusCheck;
    lines.push(`  /api/status: HTTP ${s.statusCode} ok=${s.ok} ready=${s.ready} commit=${s.commit || 'n/a'} noindex=${s.noindex}`);
  }
  lines.push(`  routes: ${report.routes.filter((r) => r.passed).length}/${report.routes.length} passed`);
  for (const f of report.failures) lines.push(`  [BLOCKED] ${f}`);
  for (const nc of report.notCheckedReasons) lines.push(`  [NOT CHECKED] ${nc}`);
  return `${lines.join('\n')}\n`;
}

export async function runCli(argv, env = process.env) {
  const opts = parseArgs(argv);
  if (opts.error) {
    const out = opts.json
      ? `${JSON.stringify(makeNotChecked('', null, false, opts.error), null, 2)}\n`
      : `STAGING SMOKE GATE: NOT CHECKED\n  ${opts.error}\n${USAGE}\n`;
    return { exitCode: 2, stdout: opts.json ? out : '', stderr: opts.json ? '' : out };
  }
  if (opts.help) return { exitCode: 0, stdout: `${USAGE}\n`, stderr: '' };
  const report = await runStagingSmokeGate({ ...opts, env });
  return { exitCode: report.exitCode, stdout: opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatHuman(report), stderr: '' };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const res = await runCli(process.argv.slice(2), process.env);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
}
