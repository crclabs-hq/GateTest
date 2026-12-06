#!/usr/bin/env node
'use strict';
// GT-F.136: One-shot UI craft-rules + Playwright screenshot verifier (1440x900 & 390x844).
// Exit codes: 0 = PASSED, 1 = BLOCKED (taste/render/overflow violation), 2 = NOT CHECKED / usage.

const fs = require('node:fs');
const path = require('node:path');
const { UI_TASTE_RULES, checkUiFile, checkUiDirectory } = require('../../src/core/ui-taste-rules');
const { hasPngMagic, parsePngDimensions } = require('../../src/core/ide-extension-packaging');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_VIEWPORTS = Object.freeze([
  Object.freeze({ name: 'desktop', width: 1440, height: 900 }),
  Object.freeze({ name: 'mobile', width: 390, height: 844 }),
]);

const emptyByRule = () => Object.fromEntries(UI_TASTE_RULES.map((r) => [r.id, 0]));
const normalizeRoute = (r) => {
  const s = String(r || '').trim();
  if (!s) return null;
  const clean = s.startsWith('/') ? s : `/${s}`;
  return clean.length > 1 ? clean.replace(/\/+$/, '') : '/';
};
const routeSlug = (route) => (route === '/' ? 'home' : route.replace(/^\/+/, '').replace(/[^a-zA-Z0-9_-]+/g, '-'));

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
  if (opts.baseUrl && !/^https?:\/\//i.test(opts.baseUrl)) throw new Error(`Invalid --base-url (must be http/https): ${opts.baseUrl}`);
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

function defaultLoadPlaywright(repoRoot = REPO_ROOT) {
  for (const mod of [path.join(repoRoot, 'website', 'node_modules', 'playwright'), 'playwright']) {
    try { const pw = require(mod); if (pw && pw.chromium) return pw; } catch (err) { if (!err) break; }
  }
  return null;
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
  const nc = (reason) => ({ status: 'not_checked', checked: false, reason, captures: [], findings: [] });
  if (!Array.isArray(routes) || routes.length === 0) return nc('no_routes_specified');
  if (!baseUrl) return nc('no_base_url');
  const pw = loadPlaywrightFn();
  if (!pw || !pw.chromium) return nc('playwright_unavailable');
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await pw.chromium.launch({ headless: true });
  const captures = [];
  const findings = [];
  let hasNotChecked = false;
  try {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    for (const vp of viewports) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      try {
        const page = await ctx.newPage();
        for (const route of routes) {
          const fileName = `${routeSlug(route)}-${vp.width}.png`;
          const outPath = path.join(outDir, fileName);
          const url = `${cleanBase}${route}`;
          try {
            const resp = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
            const httpStatus = resp && typeof resp.status === 'function' ? resp.status() : 200;
            const overflow = Boolean(await page.evaluate('document.documentElement.scrollWidth > window.innerWidth'));
            await page.screenshot({ path: outPath, fullPage: true });
            const ref = referenceDir ? verifyReferencePng(referenceDir, fileName) : null;
            if (httpStatus >= 400) findings.push({ route, viewport: vp.width, code: 'http_error', message: `${url} returned HTTP ${httpStatus}` });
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
  const status = findings.length > 0 ? 'blocked' : (hasNotChecked ? 'not_checked' : 'passed');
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

module.exports = { DEFAULT_VIEWPORTS, parseArgs, routeSlug, resolveRoutesFromFiles, runTasteStage, verifyReferencePng, runScreenshotStage, runVerify, exitCodeFor, formatHuman, main };
