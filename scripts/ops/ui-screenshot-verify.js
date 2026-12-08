#!/usr/bin/env node
'use strict';
// GT-F.136: One-shot UI craft-rules + Playwright screenshot verifier (1440x900 & 390x844).
// Exit codes: 0 = PASSED, 1 = BLOCKED (taste/render/overflow violation), 2 = NOT CHECKED / usage.

const fs = require('node:fs');
const path = require('node:path');
const { UI_TASTE_RULES, checkUiFile, checkUiDirectory } = require('../../src/core/ui-taste-rules');
const { hasPngMagic, parsePngDimensions } = require('../../src/core/ide-extension-packaging');
const { withCallTimeout } = require('../lib/playwright-call-timeout');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const NAV_TIMEOUT_MS = 30000;
const ACTION_TIMEOUT_MS = 15000;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const DEFAULT_VIEWPORTS = Object.freeze([
  Object.freeze({ name: 'desktop', width: 1440, height: 900 }),
  Object.freeze({ name: 'mobile', width: 390, height: 844 }),
]);

const emptyByRule = () => Object.fromEntries(UI_TASTE_RULES.map((r) => [r.id, 0]));
const normalizeRoute = (r) => {
  const s = String(r || '').trim();
  if (!s) return null;
  const clean = s.startsWith('/') ? s : `/${s}`;
  return clean.replace(/\/+$/, '') || '/';
};
const routeSlug = (route) => (route === '/' ? 'home' : route.replace(/^\/+/, '').replace(/[^a-zA-Z0-9_-]+/g, '-'));

function validateBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, reason: 'invalid_base_url', message: 'Invalid --base-url: must be a non-empty loopback http(s) URL' };
  }
  let parsed;
  try { parsed = new URL(raw.trim()); } catch (err) {
    return { ok: false, reason: 'invalid_base_url', message: `Invalid --base-url (${err && err.message ? err.message : 'parse error'}): ${raw}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'invalid_base_url', message: `Invalid --base-url (scheme must be http or https): ${raw}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'invalid_base_url', message: `Invalid --base-url (embedded credentials disallowed): ${raw}` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: 'invalid_base_url', message: `Invalid --base-url (query/hash disallowed): ${raw}` };
  }
  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    return { ok: false, reason: 'invalid_base_url', message: `Invalid --base-url (non-root path disallowed): ${raw}` };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { ok: false, reason: 'non_loopback_base_url', message: `Invalid --base-url (loopback host required, got "${parsed.hostname}"): ${raw}` };
  }
  return { ok: true, origin: parsed.origin };
}

function parseArgs(argv) {
  const opts = {
    target: 'website/app/components', routes: [], changedFiles: [], baseUrl: null,
    outDir: path.join(REPO_ROOT, 'artifacts', 'ui-screenshots'), referenceDir: null, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      i += 1;
      return argv[i];
    };
    if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--target') opts.target = next();
    else if (a.startsWith('--target=')) opts.target = a.slice(9);
    else if (a === '--base-url') opts.baseUrl = next();
    else if (a.startsWith('--base-url=')) opts.baseUrl = a.slice(11);
    else if (a === '--out-dir') opts.outDir = path.resolve(next());
    else if (a.startsWith('--out-dir=')) opts.outDir = path.resolve(a.slice(10));
    else if (a === '--reference-dir') opts.referenceDir = path.resolve(next());
    else if (a.startsWith('--reference-dir=')) opts.referenceDir = path.resolve(a.slice(16));
    else if (a === '--route') { const r = normalizeRoute(next()); if (r) opts.routes.push(r); }
    else if (a.startsWith('--route=')) { const r = normalizeRoute(a.slice(8)); if (r) opts.routes.push(r); }
    else if (a === '--routes') opts.routes.push(...next().split(',').map(normalizeRoute).filter(Boolean));
    else if (a.startsWith('--routes=')) opts.routes.push(...a.slice(9).split(',').map(normalizeRoute).filter(Boolean));
    else if (a === '--changed-files') opts.changedFiles.push(...next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a.startsWith('--changed-files=')) opts.changedFiles.push(...a.slice(16).split(',').map((s) => s.trim()).filter(Boolean));
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.baseUrl !== null) {
    const check = validateBaseUrl(opts.baseUrl);
    if (!check.ok) throw new Error(check.message);
    opts.baseUrl = check.origin;
  }
  opts.routes = [...new Set(opts.routes)];
  return opts;
}

function resolveRoutesFromFiles(files) {
  const routes = [];
  const skippedDynamic = [];
  for (const raw of files || []) {
    const norm = String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
    const m = /^website\/app\/(?:(.+)\/)?page\.(?:tsx|jsx|ts|js)$/.exec(norm);
    if (!m) continue;
    const segments = (m[1] || '').split('/').filter(Boolean).filter((seg) => !/^\(.+\)$/.test(seg));
    if (segments.some((seg) => seg.includes('['))) { skippedDynamic.push(norm); continue; }
    routes.push(segments.length ? `/${segments.join('/')}` : '/');
  }
  return { routes: [...new Set(routes)].sort(), skippedDynamic: [...new Set(skippedDynamic)].sort() };
}

function runTasteStage(targetArg, cwd = process.cwd()) {
  const resolved = path.resolve(cwd, targetArg);
  let stat;
  try { stat = fs.statSync(resolved); } catch (err) {
    return { status: 'not_checked', checked: false, reason: err && err.code ? err.code : 'unreadable_target', target: targetArg, summary: { filesScanned: 0, passed: 0, blocked: 0, notChecked: 1, totalFindings: 0, byRule: emptyByRule() }, findings: [] };
  }
  if (stat.isFile()) {
    const res = checkUiFile(resolved);
    const byRule = emptyByRule();
    for (const f of res.findings) byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1;
    return {
      status: res.status, checked: res.checked, reason: res.reason || null, target: targetArg,
      summary: { filesScanned: 1, passed: res.status === 'passed' ? 1 : 0, blocked: res.status === 'blocked' ? 1 : 0, notChecked: res.status === 'not_checked' ? 1 : 0, totalFindings: res.findings.length, byRule },
      findings: res.findings.map((f) => ({ file: path.basename(resolved), ...f })),
    };
  }
  const dir = checkUiDirectory(resolved);
  const toRel = (p) => (path.relative(resolved, p) || path.basename(p)).split(path.sep).join('/');
  return { status: dir.status, checked: dir.checked, reason: dir.reason || null, target: targetArg, summary: dir.summary, findings: dir.results.flatMap((r) => r.findings.map((f) => ({ file: toRel(r.filePath), ...f }))) };
}

function defaultLoadPlaywright(repoRoot = REPO_ROOT, requireFn = require) {
  for (const mod of [path.join(repoRoot, 'website', 'node_modules', 'playwright'), 'playwright']) {
    try {
      const pw = requireFn(mod);
      if (pw && pw.chromium) return { status: 'ok', pw, error: null };
    } catch (err) {
      const isMissing = Boolean(err && err.code === 'MODULE_NOT_FOUND' && String(err.message || '').includes(mod));
      if (isMissing) continue;
      return { status: 'error', pw: null, error: err && err.message ? err.message : String(err), module: mod };
    }
  }
  return { status: 'unavailable', pw: null, error: null };
}

function verifyReferencePng(referenceDir, fileName) {
  const refPath = path.join(referenceDir, fileName);
  if (!fs.existsSync(refPath)) return { status: 'not_checked', reason: 'reference_missing', path: refPath };
  let bytes;
  try { bytes = fs.readFileSync(refPath); } catch (err) { return { status: 'not_checked', reason: err && err.code ? err.code : 'reference_unreadable', path: refPath }; }
  if (!hasPngMagic(bytes)) return { status: 'blocked', reason: 'reference_invalid_png', path: refPath };
  const dims = parsePngDimensions(bytes);
  if (!dims || dims.width === 0 || dims.height === 0) return { status: 'blocked', reason: 'reference_corrupt_ihdr', path: refPath };
  return { status: 'passed', width: dims.width, height: dims.height, path: refPath };
}

async function runScreenshotStage({ baseUrl, routes, outDir, referenceDir = null, viewports = DEFAULT_VIEWPORTS, loadPlaywrightFn = defaultLoadPlaywright }) {
  const nc = (reason, extra = {}) => ({ status: 'not_checked', checked: false, reason, captures: [], findings: [], ...extra });
  if (!Array.isArray(routes) || routes.length === 0) return nc('no_routes_specified');
  if (!Array.isArray(viewports) || viewports.length === 0) return nc('no_viewports_specified');
  if (baseUrl === null || baseUrl === undefined) return nc('no_base_url');
  const urlCheck = validateBaseUrl(baseUrl);
  if (!urlCheck.ok) {
    return {
      status: 'blocked', checked: false, reason: urlCheck.reason, captures: [],
      findings: [{ route: null, viewport: null, code: urlCheck.reason, message: urlCheck.message }],
    };
  }
  let loaded;
  try { loaded = loadPlaywrightFn(); } catch (err) {
    return nc('playwright_load_error', { error: err && err.message ? err.message : String(err) });
  }
  if (loaded && loaded.status === 'error') return nc('playwright_load_error', { error: loaded.error });
  const pw = loaded && loaded.chromium ? loaded : (loaded && loaded.pw ? loaded.pw : null);
  if (!pw || !pw.chromium) return nc('playwright_unavailable');
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await pw.chromium.launch({ headless: true });
  const captures = [];
  const findings = [];
  let hasNotChecked = false;
  try {
    const cleanBase = urlCheck.origin;
    for (const vp of viewports) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      try {
        const page = await ctx.newPage();
        if (typeof page.setDefaultTimeout === 'function') page.setDefaultTimeout(ACTION_TIMEOUT_MS);
        for (const rawRoute of routes) {
          const route = normalizeRoute(rawRoute) || '/';
          const fileName = `${routeSlug(route)}-${vp.width}.png`;
          const outPath = path.join(outDir, fileName);
          const url = `${cleanBase}${route}`;
          try {
            const resp = await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
            const rawStatus = resp && typeof resp.status === 'function' ? resp.status() : null;
            const httpStatus = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : null;
            const overflow = Boolean(await withCallTimeout(
              page.evaluate('document.documentElement.scrollWidth > window.innerWidth'),
              ACTION_TIMEOUT_MS,
              `evaluate overflow on ${route}`,
            ));
            await page.screenshot({ path: outPath, fullPage: true, timeout: ACTION_TIMEOUT_MS });
            const ref = referenceDir ? verifyReferencePng(referenceDir, fileName) : null;
            if (httpStatus === null) findings.push({ route, viewport: vp.width, code: 'no_http_response', message: `${url} returned no HTTP response` });
            else if (httpStatus >= 400) findings.push({ route, viewport: vp.width, code: 'http_error', message: `${url} returned HTTP ${httpStatus}` });
            if (overflow) findings.push({ route, viewport: vp.width, code: 'horizontal_overflow', message: `${route} overflows horizontally at ${vp.width}px` });
            if (ref && ref.status === 'blocked') findings.push({ route, viewport: vp.width, code: ref.reason, message: `Invalid reference PNG: ${ref.path}` });
            if (ref && ref.status === 'not_checked') hasNotChecked = true;
            captures.push({ route, viewport: `${vp.width}x${vp.height}`, httpStatus, overflow, screenshotPath: outPath, reference: ref });
          } catch (err) {
            findings.push({ route, viewport: vp.width, code: 'capture_failed', message: err && err.message ? err.message : String(err) });
          }
        }
      } finally { await ctx.close(); }
    }
  } finally { await browser.close(); }
  const status = findings.length > 0 ? 'blocked' : ((hasNotChecked || captures.length === 0) ? 'not_checked' : 'passed');
  return { status, checked: captures.length > 0, reason: hasNotChecked && findings.length === 0 ? 'missing_reference_screenshots' : null, captures, findings };
}

async function runVerify(opts, deps = {}) {
  const fromFiles = resolveRoutesFromFiles(opts.changedFiles);
  const routes = [...new Set([...(opts.routes || []), ...fromFiles.routes])];
  const taste = runTasteStage(opts.target, deps.cwd || process.cwd());
  const screenshots = await runScreenshotStage({
    baseUrl: opts.baseUrl, routes, outDir: opts.outDir, referenceDir: opts.referenceDir,
    viewports: deps.viewports || DEFAULT_VIEWPORTS, loadPlaywrightFn: deps.loadPlaywrightFn || defaultLoadPlaywright,
  });
  let status = 'passed';
  if (taste.status === 'blocked' || screenshots.status === 'blocked') status = 'blocked';
  else if (taste.status === 'not_checked' || screenshots.status === 'not_checked' || fromFiles.skippedDynamic.length > 0) status = 'not_checked';
  return { status, checked: taste.checked || screenshots.checked, routes, skippedDynamicRoutes: fromFiles.skippedDynamic, viewports: deps.viewports || DEFAULT_VIEWPORTS, taste, screenshots };
}

const exitCodeFor = (status) => (status === 'passed' ? 0 : (status === 'blocked' ? 1 : 2));

function formatHuman(report) {
  const tag = report.status === 'passed' ? 'PASS' : (report.status === 'blocked' ? 'BLOCKED' : 'NOT CHECKED');
  const lines = [
    `[${tag}] ui-screenshot-verify taste=${report.taste.status} screenshots=${report.screenshots.status} routes=${report.routes.length}`,
    `  taste: files=${report.taste.summary.filesScanned} findings=${report.taste.summary.totalFindings}${report.taste.reason ? ` reason=${report.taste.reason}` : ''}`,
    `  screenshots: captures=${report.screenshots.captures.length} findings=${report.screenshots.findings.length}${report.screenshots.reason ? ` reason=${report.screenshots.reason}` : ''}`,
  ];
  if (report.skippedDynamicRoutes.length > 0) lines.push(`  skipped dynamic routes (NOT CHECKED): ${report.skippedDynamicRoutes.join(', ')}`);
  for (const f of report.screenshots.findings) lines.push(`  - [${f.code}] ${f.route} (${f.viewport}px): ${f.message}`);
  return `${lines.join('\n')}\n`;
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`ui-screenshot-verify: ${err.message}\nUsage: node scripts/ops/ui-screenshot-verify.js [--target <path>] [--routes /,/docs] [--changed-files <csv>] [--base-url <url>] [--out-dir <dir>] [--reference-dir <dir>] [--json]\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write('Usage: node scripts/ops/ui-screenshot-verify.js [--target <path>] [--routes /,/docs] [--changed-files <csv>] [--base-url <url>] [--out-dir <dir>] [--reference-dir <dir>] [--json]\n');
    return 0;
  }
  const report = await runVerify(opts);
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatHuman(report));
  return exitCodeFor(report.status);
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => { process.stderr.write(`ui-screenshot-verify: ${err.message}\n`); process.exitCode = 2; });
}

module.exports = { DEFAULT_VIEWPORTS, validateBaseUrl, normalizeRoute, parseArgs, routeSlug, resolveRoutesFromFiles, runTasteStage, defaultLoadPlaywright, verifyReferencePng, runScreenshotStage, runVerify, exitCodeFor, formatHuman, main };
