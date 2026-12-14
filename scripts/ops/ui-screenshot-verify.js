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
const DEFAULT_MANIFEST_PATH = path.join(REPO_ROOT, 'docs', 'design', 'reference-screenshots.json');
const NAV_TIMEOUT_MS = 30000;
const ACTION_TIMEOUT_MS = 15000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;
const ALLOWED_MANIFEST_STATUSES = new Set(['not_captured_in_ci', 'captured']);
const ALLOWED_SURFACES = new Set(['customer', 'admin']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const DEFAULT_VIEWPORTS = Object.freeze([
  Object.freeze({ name: 'desktop', width: 1440, height: 900 }),
  Object.freeze({ name: 'mobile', width: 390, height: 844 }),
]);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isPosInt = (n) => typeof n === 'number' && Number.isInteger(n) && n > 0;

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
    outDir: path.join(REPO_ROOT, 'artifacts', 'ui-screenshots'), referenceDir: null, manifest: null, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      i += 1;
      return argv[i];
    };
    const parseManifestVal = (val) => {
      if (!val || val.startsWith('-') || val.includes('\0')) throw new Error('Invalid or missing value for --manifest');
      return val;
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
    else if (a === '--manifest') opts.manifest = parseManifestVal(next());
    else if (a.startsWith('--manifest=')) opts.manifest = parseManifestVal(a.slice(11));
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

function readManifestRegularUtf8(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT') return { ok: false, reason: 'manifest_not_found' };
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, reason: 'manifest_symlink_refused' };
    return { ok: false, reason: code || 'manifest_unreadable' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'manifest_not_regular_file' };
    if (st.size > MAX_MANIFEST_BYTES) return { ok: false, reason: 'manifest_too_large' };
    return { ok: true, text: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: (err && err.code) || 'manifest_unreadable' };
  } finally {
    fs.closeSync(fd);
  }
}

function validateReferenceManifestSchema(data, repoRoot = REPO_ROOT) {
  const findings = [];
  const push = (code, message) => findings.push({ code, message });
  if (!isPlainObject(data)) return { valid: false, findings: [{ code: 'invalid_manifest_root', message: 'Manifest root must be a JSON object' }], viewports: [], routes: [] };
  if (data.schemaVersion !== 1) push('invalid_schema_version', 'schemaVersion must be 1');
  if (!ALLOWED_MANIFEST_STATUSES.has(data.status)) push('invalid_manifest_status', `status must be one of: ${[...ALLOWED_MANIFEST_STATUSES].join(', ')}`);
  const viewports = [];
  if (!Array.isArray(data.viewports) || data.viewports.length === 0) {
    push('missing_viewports', 'viewports must be a non-empty array');
  } else {
    const seenNames = new Set();
    const seenWidths = new Set();
    for (const vp of data.viewports) {
      if (!isPlainObject(vp) || typeof vp.name !== 'string' || !vp.name.trim() || !isPosInt(vp.width) || !isPosInt(vp.height)) {
        push('invalid_viewport', 'Each viewport must declare non-empty name and positive integer width/height');
        continue;
      }
      if (seenNames.has(vp.name) || seenWidths.has(vp.width)) push('duplicate_viewport', `Duplicate viewport "${vp.name}" (${vp.width})`);
      seenNames.add(vp.name);
      seenWidths.add(vp.width);
      viewports.push({ name: vp.name.trim(), width: vp.width, height: vp.height });
    }
    for (const reqVp of DEFAULT_VIEWPORTS) {
      if (!viewports.some((v) => v.width === reqVp.width && v.height === reqVp.height)) {
        push('missing_required_viewport', `Required viewport ${reqVp.width}x${reqVp.height} (${reqVp.name}) missing`);
      }
    }
  }
  const routes = [];
  if (!Array.isArray(data.routes) || data.routes.length === 0) {
    push('missing_routes', 'routes must be a non-empty array');
  } else {
    const seenRoutes = new Set();
    for (const entry of data.routes) {
      if (!isPlainObject(entry)) { push('invalid_route_entry', 'Each route entry must be an object'); continue; }
      const norm = normalizeRoute(entry.route);
      if (!norm || norm !== entry.route) push('invalid_route', `Route "${entry.route}" must be a normalized path starting with "/"`);
      else if (seenRoutes.has(norm)) push('duplicate_route', `Duplicate route "${norm}"`);
      else seenRoutes.add(norm);
      const expectedSlug = norm ? routeSlug(norm) : null;
      if (expectedSlug && entry.slug !== expectedSlug) push('invalid_slug', `Route "${norm}" slug "${entry.slug}" must equal "${expectedSlug}"`);
      if (!ALLOWED_SURFACES.has(entry.surface)) push('invalid_surface', `Route "${entry.route}" surface must be customer or admin`);
      if (!ALLOWED_MANIFEST_STATUSES.has(entry.status)) push('invalid_route_status', `Route "${entry.route}" has invalid status "${entry.status}"`);
      if (data.status === 'captured' && entry.status !== 'captured') push('manifest_status_inconsistent', `Top-level status is "captured" but route "${entry.route}" is "${entry.status}"`);
      if (!isPlainObject(entry.expectedCaptures)) {
        push('missing_expected_captures', `Route "${entry.route}" missing expectedCaptures map`);
      } else if (expectedSlug) {
        for (const vp of viewports) {
          const want = `${expectedSlug}-${vp.width}.png`;
          if (entry.expectedCaptures[vp.name] !== want) push('invalid_expected_capture', `Route "${entry.route}" expectedCaptures.${vp.name} must be "${want}"`);
        }
      }
      if (entry.designFrames !== undefined) {
        if (!isPlainObject(entry.designFrames)) {
          push('invalid_design_frames', `Route "${entry.route}" designFrames must be an object`);
        } else {
          for (const [k, rel] of Object.entries(entry.designFrames)) {
            if (typeof rel !== 'string' || !rel || rel.startsWith('/') || rel.includes('\\') || rel.split('/').includes('..')) {
              push('invalid_design_frame_path', `Route "${entry.route}" designFrames.${k} must be a safe relative path`);
            } else if (!fs.existsSync(path.join(repoRoot, rel))) {
              push('missing_design_frame', `Route "${entry.route}" designFrames.${k} does not exist: ${rel}`);
            }
          }
        }
      }
      if (norm) routes.push({ route: norm, slug: entry.slug, surface: entry.surface, status: entry.status, expectedCaptures: entry.expectedCaptures });
    }
  }
  return { valid: findings.length === 0, findings, viewports, routes };
}

function loadReferenceManifest(manifestPath = DEFAULT_MANIFEST_PATH, repoRoot = REPO_ROOT) {
  const resolved = path.resolve(manifestPath);
  const read = readManifestRegularUtf8(resolved);
  if (!read.ok) {
    return { status: 'not_checked', schemaValid: false, manifestStatus: null, reason: read.reason, manifestPath: resolved, viewports: [], routes: [], findings: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch (err) {
    return {
      status: 'blocked', schemaValid: false, manifestStatus: null, reason: 'invalid_manifest_json', manifestPath: resolved, viewports: [], routes: [],
      findings: [{ code: 'invalid_manifest_json', message: `Malformed manifest JSON: ${err.message}` }],
    };
  }
  const check = validateReferenceManifestSchema(parsed, repoRoot);
  if (!check.valid) {
    return {
      status: 'blocked', schemaValid: false, manifestStatus: parsed.status || null, reason: 'invalid_manifest_schema', manifestPath: resolved,
      viewports: check.viewports, routes: check.routes, findings: check.findings,
    };
  }
  const anyUncaptured = parsed.status !== 'captured' || check.routes.some((r) => r.status !== 'captured');
  return {
    status: anyUncaptured ? 'not_checked' : 'passed',
    schemaValid: true,
    manifestStatus: parsed.status,
    reason: anyUncaptured ? 'not_captured_in_ci' : null,
    manifestPath: resolved,
    viewports: check.viewports,
    routes: check.routes,
    findings: [],
  };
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
  const cwd = deps.cwd || process.cwd();
  const fromFiles = resolveRoutesFromFiles(opts.changedFiles);
  const explicitRoutes = [...new Set([...(opts.routes || []), ...fromFiles.routes])];
  const useManifest = Boolean(opts.manifest) || explicitRoutes.length === 0;
  let manifest = null;
  if (useManifest) {
    const manifestPath = opts.manifest ? path.resolve(cwd, opts.manifest) : DEFAULT_MANIFEST_PATH;
    manifest = loadReferenceManifest(manifestPath, deps.repoRoot || REPO_ROOT);
  }
  const routes = explicitRoutes.length > 0 ? explicitRoutes : (manifest && manifest.schemaValid ? manifest.routes.map((r) => r.route) : []);
  const viewports = deps.viewports || (manifest && manifest.schemaValid && manifest.viewports.length > 0 ? manifest.viewports : DEFAULT_VIEWPORTS);
  const taste = runTasteStage(opts.target, cwd);
  const screenshots = await runScreenshotStage({
    baseUrl: opts.baseUrl, routes, outDir: opts.outDir, referenceDir: opts.referenceDir,
    viewports, loadPlaywrightFn: deps.loadPlaywrightFn || defaultLoadPlaywright,
  });
  let status = 'passed';
  if (taste.status === 'blocked' || screenshots.status === 'blocked' || (manifest && manifest.status === 'blocked')) status = 'blocked';
  else if (taste.status === 'not_checked' || screenshots.status === 'not_checked' || fromFiles.skippedDynamic.length > 0 || (manifest && (!manifest.schemaValid || (manifest.status === 'not_checked' && screenshots.status !== 'passed')))) status = 'not_checked';
  const manifestSummary = manifest ? {
    path: manifest.manifestPath,
    status: manifest.status,
    schemaValid: manifest.schemaValid,
    manifestStatus: manifest.manifestStatus,
    reason: manifest.reason,
    routeCount: manifest.routes.length,
    viewportCount: manifest.viewports.length,
    findings: manifest.findings,
  } : null;
  return { status, checked: taste.checked || screenshots.checked, routes, skippedDynamicRoutes: fromFiles.skippedDynamic, viewports, manifest: manifestSummary, taste, screenshots };
}

const exitCodeFor = (status) => (status === 'passed' ? 0 : (status === 'blocked' ? 1 : 2));

function formatHuman(report) {
  const tag = report.status === 'passed' ? 'PASS' : (report.status === 'blocked' ? 'BLOCKED' : 'NOT CHECKED');
  const lines = [
    `[${tag}] ui-screenshot-verify taste=${report.taste.status} screenshots=${report.screenshots.status} routes=${report.routes.length}`,
    `  taste: files=${report.taste.summary.filesScanned} findings=${report.taste.summary.totalFindings}${report.taste.reason ? ` reason=${report.taste.reason}` : ''}`,
    `  screenshots: captures=${report.screenshots.captures.length} findings=${report.screenshots.findings.length}${report.screenshots.reason ? ` reason=${report.screenshots.reason}` : ''}`,
  ];
  if (report.manifest) {
    lines.push(`  manifest: schemaValid=${report.manifest.schemaValid} status=${report.manifest.manifestStatus || report.manifest.status} routes=${report.manifest.routeCount}${report.manifest.reason ? ` reason=${report.manifest.reason}` : ''}`);
    for (const mf of report.manifest.findings) lines.push(`  - [${mf.code}] ${mf.message}`);
  }
  if (report.skippedDynamicRoutes.length > 0) lines.push(`  skipped dynamic routes (NOT CHECKED): ${report.skippedDynamicRoutes.join(', ')}`);
  for (const f of report.screenshots.findings) lines.push(`  - [${f.code}] ${f.route} (${f.viewport}px): ${f.message}`);
  return `${lines.join('\n')}\n`;
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`ui-screenshot-verify: ${err.message}\nUsage: node scripts/ops/ui-screenshot-verify.js [--target <path>] [--manifest <file>] [--routes /,/docs] [--changed-files <csv>] [--base-url <url>] [--out-dir <dir>] [--reference-dir <dir>] [--json]\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write('Usage: node scripts/ops/ui-screenshot-verify.js [--target <path>] [--manifest <file>] [--routes /,/docs] [--changed-files <csv>] [--base-url <url>] [--out-dir <dir>] [--reference-dir <dir>] [--json]\n');
    return 0;
  }
  const report = await runVerify(opts);
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatHuman(report));
  return exitCodeFor(report.status);
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => { process.stderr.write(`ui-screenshot-verify: ${err.message}\n`); process.exitCode = 2; });
}

module.exports = { DEFAULT_MANIFEST_PATH, DEFAULT_VIEWPORTS, validateBaseUrl, normalizeRoute, parseArgs, routeSlug, resolveRoutesFromFiles, runTasteStage, defaultLoadPlaywright, validateReferenceManifestSchema, loadReferenceManifest, verifyReferencePng, runScreenshotStage, runVerify, exitCodeFor, formatHuman, main };
