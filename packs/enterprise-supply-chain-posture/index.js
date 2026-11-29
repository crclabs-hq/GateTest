'use strict';
const path = require('node:path');
const { definePack } = require('../_sdk/pack-contract');
const { buildRollup, excludeSoc2 } = require('../../src/core/report-renderer');
const PACK_ID = 'enterprise-supply-chain-posture';
const PACK_VERSION = '1.0.0';
const WEB_CONFIGS = new Set('next.config.js next.config.mjs next.config.cjs next.config.ts vercel.json nginx.conf caddyfile .htaccess apache.conf httpd.conf web-headers.json'.split(' '));
const KNOWN_HEADERS = new Set([
  'strict-transport-security', 'content-security-policy', 'x-content-type-options', 'x-frame-options',
  'referrer-policy', 'permissions-policy', 'cache-control', 'access-control-allow-origin',
  'access-control-allow-credentials', 'server', 'x-powered-by', 'x-aspnet-version', 'set-cookie',
]);
const BASELINES = new Set(['staging-baseline.json', 'integrity-baseline.json']);
const RISKY_TASK_RE = /\b(?:curl|wget|powershell|pwsh|nc|ncat|bash\s+-c|sh\s+-c|base64\s+(?:-d|--decode)|certutil|bitsadmin)\b/i;
const HEADER_PATTERNS = [
  /\bkey\s*:\s*['"]([^'"]+)['"][\s\S]{0,120}?\bvalue\s*:\s*['"]([^'"]+)['"]/gi,
  /^\s*(?:add_header|header(?:\s+(?:always|onsuccess))?(?:\s+(?:set|append|add))?)\s+([A-Za-z0-9-]+)\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;\r\n]+))/gim,
];

const loadCore = (ctx, name) => (typeof ctx.loadOptionalCore === 'function' ? ctx.loadOptionalCore(name) : null);
const baseLower = (rel) => path.basename(String(rel || '')).toLowerCase();
const emptyDomains = () => ({ webPosture: 'NOT CHECKED', stagingIntegrity: 'NOT CHECKED', supplyChain: 'NOT CHECKED', ideExtension: 'NOT CHECKED' });
const emptyDomain = () => ({ status: 'NOT CHECKED', findings: [], corr: [], evaluated: 0 });
function requireCore(ctx, name, fn, domain, notChecked) {
  const mod = loadCore(ctx, name);
  if (mod && typeof mod[fn] === 'function') return mod;
  notChecked.push({ path: '.', domain, reason: `${name} core module unavailable` });
  return null;
}
function parseJsonSafe(content, relPath, domain, notChecked) {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    notChecked.push({ path: relPath, domain, reason: 'JSON artifact must be an object' });
  } catch (err) {
    notChecked.push({ path: relPath, domain, reason: `Invalid JSON: ${err.message}` });
  }
  return null;
}
// A rule blocks only with measured standing in website/app/data/rule-standing.json. None of this pack's rule ids has any,
// so every finding is advisory; add an id here only in the PR that adds its proven entry (pinned by the pack test).
const PROVEN_RULES = new Set();
// A header absent from repo config may still be set at the edge (CDN, proxy), so its absence is never proof.
const MISSING_HEADER_RE = /^security:posture-(?:hsts-missing|csp-missing|x-content-type-options-missing|clickjacking-protection-missing|referrer-policy-weak|permissions-policy-missing|auth-cache-control-missing-no-store)$/;
function makeFinding(ruleId, prover, file, line, blocking, basis, message, suggestion, extra) {
  const isBlock = blocking === true && PROVEN_RULES.has(ruleId);
  return {
    ruleId, prover: prover || PACK_ID, file: file || 'enterprise-posture.json',
    line: Number.isInteger(line) && line >= 1 ? line : 1, message, suggestion: suggestion || null,
    standing: isBlock ? 'blocking' : 'advisory', severity: isBlock ? 'error' : 'warning',
    decision: { effect: isBlock ? 'block' : 'warn', basis: basis || (isBlock ? 'pack-proven' : 'pack-advisory') },
    ...(extra || {}),
  };
}
function createCollector(ruleId, prover) {
  const findings = []; const corr = []; let evaluated = 0;
  return {
    tick: () => { evaluated += 1; },
    add(file, line, blocking, basis, message, suggestion, corrInfo, extra) {
      const f = makeFinding(ruleId, prover, file, line, blocking, basis, message, suggestion, extra);
      findings.push(f);
      const demoted = corrInfo && f.decision.effect !== 'block';
      if (corrInfo) corr.push({ file, line: Number.isInteger(line) && line >= 1 ? line : 1, message, tool: prover, ...corrInfo, ...(demoted ? { severity: 'low', standing: 'ADVISORY' } : {}) });
    },
    finish() {
      const hasBlock = findings.some((f) => f.decision.effect === 'block');
      return { status: hasBlock ? 'BLOCKED' : (evaluated === 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'ADVISORY' : 'PASSED')), findings, corr, evaluated };
    },
  };
}
function extractHeadersFromWebConfig(content, fileName) {
  const headers = {};
  const setHdr = (k, v) => {
    const key = String(k || '').trim().toLowerCase(); const val = String(v || '').trim();
    if (KNOWN_HEADERS.has(key) && val) headers[key] = val;
  };
  if (fileName === 'web-headers.json' || fileName === 'vercel.json') {
    try {
      const p = JSON.parse(content);
      if (p && typeof p === 'object') {
        if (Array.isArray(p.headers)) {
          for (const r of p.headers) for (const h of (r && Array.isArray(r.headers) ? r.headers : [])) setHdr(h && h.key, h && h.value);
        } else {
          for (const [k, v] of Object.entries(p.headers && typeof p.headers === 'object' ? p.headers : p)) setHdr(k, v);
        }
      }
      return { headers, parseError: null };
    } catch (err) { return { headers: null, parseError: err.message }; }
  }
  for (const re of HEADER_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(content)) !== null) setHdr(m[1], m[2] || m[3] || m[4]);
  }
  return { headers, parseError: null };
}
function collectVscodeFiles(ctx, targetDir, notChecked) {
  try {
    return ctx.collectRepoFiles(path.join(targetDir, '.vscode'), { extensions: ['.json'], notChecked })
      .map((f) => ({ ...f, relPath: `.vscode/${f.relPath}` }));
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return [];
    notChecked.push({ path: '.vscode', domain: 'ideExtension', reason: `Unable to read .vscode: ${err.message}` });
    return [];
  }
}
function classifyArtifacts(files, vscodeFiles) {
  const b = { postureSnapshots: [], webConfigs: [], wpConfigs: [], baselines: [], pkgManifests: [], pkgLockfiles: [], ideTasks: [], ideExtensionsJson: [], ideExtManifests: [] };
  for (const f of files) {
    const n = baseLower(f.relPath);
    if (n === 'posture-snapshot.json' || n.endsWith('.posture-snapshot.json')) b.postureSnapshots.push(f);
    else if (WEB_CONFIGS.has(n) || n.endsWith('.nginx.conf')) b.webConfigs.push(f);
    else if (n === 'wp-config.php') b.wpConfigs.push(f);
    else if (BASELINES.has(n) || n.endsWith('.integrity-baseline.json')) b.baselines.push(f);
    else if (n === 'package-lock.json') b.pkgLockfiles.push(f);
    else if (n === 'package.json' || n === 'composer.json' || n === 'pyproject.toml' || /^requirements(?:[-_].+)?\.txt$/.test(n)) {
      b.pkgManifests.push(f);
      if (n === 'package.json' && (f.content.includes('"vscode"') || f.content.includes('"activationEvents"'))) b.ideExtManifests.push(f);
    }
  }
  for (const f of vscodeFiles) {
    const n = baseLower(f.relPath);
    if (n === 'tasks.json') b.ideTasks.push(f);
    else if (n === 'extensions.json') b.ideExtensionsJson.push(f);
    else if (n === 'package.json') b.ideExtManifests.push(f);
  }
  return b;
}
function evaluateWebPosture(ctx, buckets, repoName, timestamp, notChecked) {
  if (buckets.postureSnapshots.length + buckets.webConfigs.length === 0) return emptyDomain();
  const mod = requireCore(ctx, 'web-posture-auditor', 'evaluateWebPosture', 'webPosture', notChecked);
  if (!mod) return emptyDomain();
  const col = createCollector('esp-web-posture-blocker', 'web-posture-auditor');
  const record = (relPath, res) => {
    if (res.verdict === 'NOT CHECKED') { notChecked.push({ path: relPath, domain: 'webPosture', reason: res.reason || 'uncheckable' }); return; }
    col.tick();
    for (const h of res.findings || []) {
      const missing = MISSING_HEADER_RE.test(h.ruleId);
      const blk = h.severity === 'BLOCKED' && !missing;
      const note = missing ? ' (may be set at the edge, outside this repository)' : '';
      col.add(relPath, 1, blk, blk ? 'web-posture-proven' : 'web-posture-advisory', `${h.title}: ${h.detail}${note}`, h.remediation,
        { ruleId: h.ruleId, severity: blk ? 'high' : 'low', standing: h.severity }, { originalRuleId: h.ruleId, controls: h.controls });
    }
  };
  for (const f of buckets.postureSnapshots) {
    const snap = parseJsonSafe(f.content, f.relPath, 'webPosture', notChecked);
    if (snap) record(f.relPath, mod.evaluateWebPosture(snap, { mode: 'offline-snapshot', ownershipVerified: snap.ownershipVerified !== false, now: timestamp || snap.now }));
  }
  for (const f of buckets.webConfigs) {
    const ext = extractHeadersFromWebConfig(f.content, baseLower(f.relPath));
    if (ext.parseError) { notChecked.push({ path: f.relPath, domain: 'webPosture', reason: `Invalid web config: ${ext.parseError}` }); continue; }
    const snap = { target: `${repoName}/${f.relPath}`, mode: 'offline-snapshot', ownershipVerified: true, headers: ext.headers, now: timestamp || undefined };
    record(f.relPath, mod.evaluateWebPosture(snap, { mode: 'offline-snapshot', ownershipVerified: true, now: timestamp || undefined }));
  }
  return col.finish();
}
function evaluateStaging(ctx, buckets, targetDir, opts, notChecked) {
  const hasOpt = Boolean(opts.stagingBaseline && typeof opts.stagingBaseline === 'object');
  if (buckets.wpConfigs.length + buckets.baselines.length === 0 && !hasOpt) return emptyDomain();
  const mod = requireCore(ctx, 'staging-integrity-verifier', 'auditWpConfigHardening', 'stagingIntegrity', notChecked);
  if (!mod) return emptyDomain();
  const col = createCollector('esp-staging-integrity-blocker', 'staging-integrity-verifier');
  for (const f of buckets.wpConfigs) {
    const res = mod.auditWpConfigHardening(f.content, { strict: opts.strictWpConfig === true });
    if (res.status === 'NOT CHECKED') { notChecked.push({ path: f.relPath, domain: 'stagingIntegrity', reason: res.reason || 'parse failed' }); continue; }
    col.tick();
    for (const h of res.findings || []) {
      const blk = h.status === 'BLOCKED';
      col.add(f.relPath, h.line || 1, blk, blk ? 'staging-ast-proven' : 'staging-ast-advisory', h.message,
        'Disable WP_DEBUG_DISPLAY, enforce DISALLOW_FILE_EDIT/FORCE_SSL_ADMIN, and rotate staging keys.',
        { ruleId: h.ruleId, severity: blk ? 'high' : 'medium', standing: h.status }, { originalRuleId: h.ruleId });
    }
  }
  const bases = buckets.baselines.map((f) => ({ relPath: f.relPath, obj: parseJsonSafe(f.content, f.relPath, 'stagingIntegrity', notChecked) })).filter((x) => x.obj);
  if (hasOpt) bases.push({ relPath: null, obj: opts.stagingBaseline });
  for (const item of bases) {
    const res = mod.verifyIntegrityBaseline(targetDir, item.obj);
    if (res.status === 'NOT CHECKED') { notChecked.push({ path: item.relPath || '.', domain: 'stagingIntegrity', reason: res.reason || 'incomplete' }); continue; }
    col.tick();
    for (const h of res.findings || []) {
      if (item.relPath && h.path === item.relPath && h.ruleId === 'staging-integrity:file-added') continue;
      col.add(h.path || item.relPath || '.', 1, h.status === 'BLOCKED', 'staging-baseline-proven', h.message,
        'Reconcile unauthorized file drift against the signed staging baseline.',
        { ruleId: h.ruleId, severity: 'high', standing: h.status }, { originalRuleId: h.ruleId });
    }
  }
  return col.finish();
}
function evaluateSupplyChain(ctx, buckets, notChecked) {
  if (buckets.pkgManifests.length + buckets.pkgLockfiles.length === 0) return emptyDomain();
  const mod = requireCore(ctx, 'pkg-supply-chain-prover', 'scanPackageManifest', 'supplyChain', notChecked);
  if (!mod) return emptyDomain();
  const col = createCollector('esp-supply-chain-blocker', 'pkg-supply-chain-prover');
  const scan = (f, isLock) => {
    const res = isLock ? mod.scanPackageLock(f.content, { filePath: f.relPath }) : mod.scanPackageManifest(f.content, { filePath: f.relPath });
    if (res.verdict === 'NOT CHECKED') { notChecked.push({ path: f.relPath, domain: 'supplyChain', reason: res.reason || 'parse failed' }); return; }
    col.tick();
    const isWeakHash = (h) => h.ruleId === 'pkg-lockfile-integrity-tamper' && /weak or malformed/.test(String(h.message));
    const weak = (res.findings || []).filter(isWeakHash);
    if (weak.length > 0) {
      col.add(f.relPath, weak[0].line || 1, false, 'supply-chain-advisory',
        `${weak.length} lockfile entr${weak.length === 1 ? 'y uses' : 'ies use'} a weak or malformed integrity hash such as sha1 (expected sha256/sha384/sha512); first: ${String(weak[0].message).split('"')[1] || 'unknown'}`,
        'Regenerate the lockfile with a current package manager so every entry carries a sha512 integrity hash.',
        { ruleId: 'pkg-lockfile-integrity-tamper', cwe: 'CWE-354', severity: 'low', standing: 'ADVISORY' }, { originalRuleId: 'pkg-lockfile-integrity-tamper', cwe: 'CWE-354', count: weak.length });
    }
    for (const h of (res.findings || []).filter((x) => !isWeakHash(x))) {
      const blk = h.verdict === 'BLOCKED';
      col.add(h.file || f.relPath, h.line || 1, blk, blk ? 'supply-chain-proven' : 'supply-chain-advisory', h.message,
        h.remediation || 'Pin dependencies to HTTPS versions with valid SRI hashes and clean install hooks.',
        { ruleId: h.ruleId, cwe: h.cwe, severity: blk ? 'critical' : 'medium', standing: h.verdict }, { originalRuleId: h.ruleId, cwe: h.cwe || 'CWE-829' });
    }
  };
  for (const f of buckets.pkgManifests) scan(f, false);
  for (const f of buckets.pkgLockfiles) scan(f, true);
  return col.finish();
}
function evaluateIde(ctx, buckets, targetDir, notChecked) {
  if (buckets.ideTasks.length + buckets.ideExtensionsJson.length + buckets.ideExtManifests.length === 0) return emptyDomain();
  const mod = loadCore(ctx, 'ide-extension-audit');
  const col = createCollector('esp-ide-extension-risk', 'ide-extension-audit');
  const addIde = (file, ruleId, msg, sug) => col.add(file, 1, false, 'ide-workspace-advisory', msg, sug,
    { ruleId, severity: 'medium', standing: 'ADVISORY' }, { originalRuleId: ruleId });
  for (const f of buckets.ideTasks) {
    const parsed = parseJsonSafe(f.content, f.relPath, 'ideExtension', notChecked);
    if (!parsed) continue;
    col.tick();
    for (const task of (Array.isArray(parsed.tasks) ? parsed.tasks : [])) {
      if (!task || typeof task !== 'object') continue;
      const cmd = [task.command || '', ...(Array.isArray(task.args) ? task.args : [])].join(' ');
      const autoRun = Boolean(task.runOptions && task.runOptions.runOn === 'folderOpen');
      const risky = RISKY_TASK_RE.test(cmd);
      if (autoRun || risky) {
        const why = [autoRun ? 'auto-runs on folderOpen' : '', risky ? 'invokes downloader/shell command' : ''].filter(Boolean).join(' and ');
        addIde(f.relPath, 'ide-ext:risky-workspace-task', `Workspace task "${task.label || 'unnamed'}" ${why} in ${f.relPath}.`,
          'Remove folderOpen auto-run and untrusted shell commands from .vscode/tasks.json.');
      }
    }
  }
  const known = new Set((mod && Array.isArray(mod.HIGH_VALUE_EXTENSIONS)) ? mod.HIGH_VALUE_EXTENSIONS : []);
  for (const f of buckets.ideExtensionsJson) {
    const parsed = parseJsonSafe(f.content, f.relPath, 'ideExtension', notChecked);
    if (!parsed) continue;
    col.tick();
    for (const rec of (Array.isArray(parsed.recommendations) ? parsed.recommendations : [])) {
      const id = String(rec || '').toLowerCase(); const parts = id.split('.');
      if (parts.length === 2 && !known.has(id) && [...known].some((k) => k.split('.')[1] === parts[1])) {
        addIde(f.relPath, 'ide-ext:unverified-recommendation', `Recommended IDE extension "${id}" mimics a verified extension.`,
          'Verify extension publisher before trusting workspace recommendations.');
      }
    }
  }
  if (mod && typeof mod.auditIdeExtensionDir === 'function') {
    for (const f of buckets.ideExtManifests) {
      const res = mod.auditIdeExtensionDir(path.resolve(targetDir, path.dirname(f.relPath)));
      if (!res || res.status === 'not-checked') continue;
      col.tick();
      for (const h of res.findings || []) addIde(f.relPath, h.rule, h.message, h.suggestion || 'Audit IDE extension provenance.');
    }
  }
  return col.finish();
}
function aggregateAndRender(ctx, p) {
  const corrMod = loadCore(ctx, 'compliance-correlator');
  const engMod = loadCore(ctx, 'compliance-engagement');
  const execMod = loadCore(ctx, 'executive-scorecard');
  const sources = {};
  if (p.postureCorr.length > 0) sources.postureFindings = p.postureCorr;
  if (p.otherCorr.length > 0) sources.gatetestFindings = p.otherCorr;
  const correlated = corrMod && typeof corrMod.correlateComplianceFindings === 'function' && Object.keys(sources).length > 0
    ? corrMod.correlateComplianceFindings(sources, { subject: p.repoName, generatedAt: p.timestamp || undefined }) : null;
  const ev = (s) => (s === 'NOT CHECKED' ? undefined : { status: s });
  const dossier = engMod && typeof engMod.buildComplianceReadinessDossier === 'function'
    ? engMod.buildComplianceReadinessDossier({
      webPosture: ev(p.domains.webPosture), stagingIntegrity: ev(p.domains.stagingIntegrity), sbomVex: ev(p.domains.supplyChain),
      staticAudit: p.domains.ideExtension !== 'NOT CHECKED' ? ev(p.domains.ideExtension) : ev(p.domains.supplyChain),
    }, { generatedAt: p.timestamp || undefined }) : null;
  const gaps = []; const frameworks = [];
  for (const fw of excludeSoc2(dossier && dossier.frameworks)) {
    const blockedControls = fw.controls.filter((c) => c.status === 'BLOCKED').map((c) => c.controlId);
    const advisoryControls = fw.controls.filter((c) => c.status === 'ADVISORY').map((c) => c.controlId);
    frameworks.push({ id: fw.id, name: fw.name, status: fw.status, blockedControls, advisoryControls, summary: fw.summary });
    const impacted = [...blockedControls, ...advisoryControls];
    const rollup = impacted.length > 0 ? buildRollup({
      ruleId: 'esp-compliance-posture-gap', prover: 'compliance-correlator', basis: 'compliance-control-mapping',
      message: `${fw.id} (${fw.name}) impacted controls: ${impacted.join(', ')}`,
      suggestion: `Remediate underlying findings mapped to ${fw.id}.`, extra: { frameworkId: fw.id, blockedControls, advisoryControls },
    }, p.baseFindings) : null;
    if (rollup) gaps.push(rollup);
  }
  const findings = [...p.baseFindings].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  const blockingCount = findings.filter((f) => f.decision.effect === 'block').length;
  const advisoryCount = findings.length - blockingCount;
  const verdict = blockingCount > 0 ? 'BLOCKED' : (p.evaluatedDomains === 0 || p.notChecked.length > 0 ? 'NOT CHECKED' : (advisoryCount > 0 ? 'ADVISORY' : 'PASSED'));
  const tags = Object.entries(p.domains).filter(([, s]) => s !== 'NOT CHECKED').map(([k]) => k);
  const fleetInput = p.evaluatedDomains === 0 ? [] : [{
    repo: p.repoName, commitSha: p.commitSha || 'unrecorded', verdict, blockingCount, advisoryCount,
    notCheckedModules: p.notChecked.map((n) => n.domain || n.path), attestationVerified: p.attestationVerified === true,
    remediationHours: blockingCount * 2 + advisoryCount * 0.5, tags,
  }];
  const fleet = execMod && typeof execMod.buildFleetScorecard === 'function'
    ? execMod.buildFleetScorecard(fleetInput, { fleetName: p.repoName, generatedAt: p.timestamp || undefined })
    : { fleetVerdict: verdict, grade: verdict === 'NOT CHECKED' ? 'N/A' : 'C', score: null, digest: null };
  const executiveScorecard = {
    ...fleet, frameworks,
    markdown: execMod && typeof execMod.renderScorecardMarkdown === 'function' ? execMod.renderScorecardMarkdown(fleet) : '',
    html: execMod && typeof execMod.renderScorecardHtml === 'function' ? execMod.renderScorecardHtml(fleet) : '',
  };
  const canonical = {
    packId: PACK_ID, packVersion: PACK_VERSION, verdict,
    summary: { dir: p.targetDir, filesScanned: p.filesScanned, artifactsEvaluated: p.artifactsEvaluated, totalFindings: findings.length, blockingCount, advisoryCount, notCheckedCount: p.notChecked.length },
    findings, rollups: gaps, notChecked: p.notChecked, domains: p.domains, executiveScorecard, complianceFrameworks: frameworks,
  };
  const reports = typeof ctx.renderReport === 'function' ? ctx.renderReport(canonical, ['md', 'html', 'json', 'sarif'], { audience: p.audience || 'dual' }) : {};
  return { ...canonical, filesScanned: p.filesScanned, correlated, complianceDossier: dossier, reports };
}
module.exports = definePack({
  id: PACK_ID, version: PACK_VERSION,
  run(context, targetDirArg, optsArg) {
    const ctx = context && typeof context === 'object' ? context : {};
    const targetDir = (typeof targetDirArg === 'string' && targetDirArg.trim()) || (typeof ctx.targetDir === 'string' && ctx.targetDir.trim()) || (typeof ctx.target === 'string' && ctx.target.trim()) || '';
    const opts = { ...(ctx.options && typeof ctx.options === 'object' ? ctx.options : {}), ...(optsArg && typeof optsArg === 'object' ? optsArg : {}) };
    if (!targetDir || typeof ctx.collectRepoFiles !== 'function') {
      return {
        packId: PACK_ID, packVersion: PACK_VERSION, verdict: 'NOT CHECKED', filesScanned: 0, findings: [],
        notChecked: [{ path: '.', domain: 'enterprisePosture', reason: 'Missing targetDir or CoreContext.collectRepoFiles' }],
        domains: emptyDomains(), executiveScorecard: null, complianceFrameworks: [], correlated: null, reports: {},
      };
    }
    const repoName = String(ctx.repo || opts.repo || path.basename(path.resolve(targetDir)) || 'target-repo');
    const timestamp = ctx.timestamp || opts.timestamp || null; const notChecked = [];
    const files = ctx.collectRepoFiles(targetDir, { notChecked });
    const vscodeFiles = collectVscodeFiles(ctx, targetDir, notChecked);
    const buckets = classifyArtifacts(files, vscodeFiles);
    const artifactsEvaluated = Object.values(buckets).reduce((sum, list) => sum + list.length, 0) + (opts.stagingBaseline ? 1 : 0);
    const shared = {
      targetDir, repoName, timestamp, commitSha: ctx.commitSha || opts.commitSha,
      attestationVerified: opts.attestationVerified, audience: opts.audience,
      filesScanned: files.length + vscodeFiles.length, artifactsEvaluated, notChecked,
    };
    if (artifactsEvaluated === 0) {
      notChecked.push({ path: '.', domain: 'enterprisePosture', reason: 'No scannable web, staging, supply-chain, or IDE artifacts found' });
      return aggregateAndRender(ctx, { ...shared, domains: emptyDomains(), baseFindings: [], postureCorr: [], otherCorr: [], evaluatedDomains: 0 });
    }
    const web = evaluateWebPosture(ctx, buckets, repoName, timestamp, notChecked);
    const staging = evaluateStaging(ctx, buckets, targetDir, opts, notChecked);
    const supply = evaluateSupplyChain(ctx, buckets, notChecked);
    const ide = evaluateIde(ctx, buckets, targetDir, notChecked);
    const domains = { webPosture: web.status, stagingIntegrity: staging.status, supplyChain: supply.status, ideExtension: ide.status };
    const evaluatedDomains = [web, staging, supply, ide].filter((d) => d.evaluated > 0).length;
    return aggregateAndRender(ctx, {
      ...shared, domains, evaluatedDomains,
      baseFindings: [...web.findings, ...staging.findings, ...supply.findings, ...ide.findings],
      postureCorr: web.corr, otherCorr: [...staging.corr, ...supply.corr, ...ide.corr],
    });
  },
});
