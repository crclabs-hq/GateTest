#!/usr/bin/env node
'use strict';

/**
 * GT-S.33 Sovereign Air-Gapped Appliance Offline Proof Verifier.
 * Proves zero-egress offline operation across:
 *   1. Committed `infra/appliance/` manifest hardening audit (`auditApplianceManifests`).
 *   2. Local Node zero-egress preload control pair (`fetch`/`net`/`tls`/`http`/`https`/`dns` trapped).
 *   3. Real hardened Docker `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges:true --user 1001:1001`
 *      container boot & offline scan (or honest `NOT CHECKED` if Docker/local image unavailable).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { enforceAirgapPolicy, auditApplianceManifests } = require('../../src/core/sovereign-appliance');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'gatetest.js');
const APPLIANCE_DIR = path.join(REPO_ROOT, 'infra', 'appliance');

const ZERO_EGRESS_PRELOAD_SOURCE = `'use strict';
const fs = require('node:fs'), net = require('node:net'), tls = require('node:tls');
const http = require('node:http'), https = require('node:https'), dns = require('node:dns');
const auditFile = process.env.GATETEST_EGRESS_AUDIT_FILE || '';
function block(kind, target) {
  if (auditFile) { try { fs.appendFileSync(auditFile, JSON.stringify({ kind, target: String(target || '') }) + '\\n', 'utf8'); } catch (e) { process.stderr.write(\`[airgap-audit] \${e.message}\\n\`); } }
  const err = new Error(\`Air-gap zero-egress policy blocked \${kind}: \${target}\`);
  err.code = 'ERR_AIRGAP_EGRESS_BLOCKED';
  throw err;
}
function isUnixSocket(args) {
  const first = args[0];
  return (typeof first === 'string' && (first.startsWith('/') || first.startsWith('\\\\\\\\.\\\\pipe\\\\')))
    || (first && typeof first === 'object' && typeof first.path === 'string');
}
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  if (isUnixSocket(args)) return origConnect.apply(this, args);
  const t = typeof args[0] === 'object' && args[0] ? \`\${args[0].host || 'unknown'}:\${args[0].port || ''}\` : String(args[0]);
  block('net.connect', t);
};
const urlOf = (u) => (typeof u === 'string' ? u : (u && (u.hostname || u.host || u.href)) || String(u));
tls.connect = (o) => block('tls.connect', typeof o === 'object' && o ? \`\${o.host || o.servername || 'unknown'}:\${o.port || ''}\` : String(o));
http.request = (u) => block('http.request', urlOf(u));
http.get = (u) => block('http.get', urlOf(u));
https.request = (u) => block('https.request', urlOf(u));
https.get = (u) => block('https.get', urlOf(u));
for (const fn of ['lookup', 'resolve', 'resolve4', 'resolve6']) dns[fn] = (h) => block(\`dns.\${fn}\`, h);
if (dns.promises) {
  dns.promises.lookup = async (h) => block('dns.promises.lookup', h);
  dns.promises.resolve = async (h) => block('dns.promises.resolve', h);
}
if (typeof globalThis.fetch === 'function') {
  globalThis.fetch = async (input) => block('fetch', typeof input === 'string' ? input : (input && input.url) || String(input));
}
`;

function parseGateTestJson(stdout) {
  const idx = String(stdout || '').indexOf('{"schemaVersion"');
  if (idx === -1) return null;
  try { return JSON.parse(stdout.slice(idx)); } catch { return null; }
}

function summarizeScan(run, json, { includeIssues = false, ...extra } = {}) {
  return {
    ...extra,
    exitCode: run.status,
    gateStatus: json ? json.gateStatus : null,
    counts: json ? json.counts : null,
    notChecked: json ? (json.notChecked || []).map((n) => n.module) : [],
    ...(includeIssues
      ? { sampleIssues: json ? (json.issues || []).slice(0, 6).map((i) => ({ module: i.module, ruleId: i.ruleId, severity: i.severity, file: i.file })) : [] }
      : {}),
  };
}

function writeFixtureFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function buildPlantedDefectFiles() {
  return {
    'package.json': JSON.stringify({ name: 'appliance-defect-fixture', version: '1.0.0', private: true }, null, 2) + '\n',
    'package-lock.json': JSON.stringify({ name: 'appliance-defect-fixture', version: '1.0.0', lockfileVersion: 3, packages: {} }, null, 2) + '\n',
    'migrations/001_drop.sql': 'DROP TABLE legacy_sessions;\n',
    'src/planted-defects.js': [
      "'use strict';",
      'function saveAll(items, persist) { items.forEach(async (item) => { await persist(item); }); }',
      'async function fetchTarget(req) { const url = req.query.webhook; return fetch(url); }',
      'module.exports = { saveAll, fetchTarget };',
      '',
    ].join('\n'),
    'src/unparseable.js': 'function broken( { return ;;;\n',
  };
}

function buildCleanControlFiles() {
  return {
    'package.json': JSON.stringify({ name: 'appliance-clean-fixture', version: '1.0.0', private: true }, null, 2) + '\n',
    'package-lock.json': JSON.stringify({ name: 'appliance-clean-fixture', version: '1.0.0', lockfileVersion: 3, packages: {} }, null, 2) + '\n',
    'src/math.js': "'use strict';\nfunction sum(values) { return values.reduce((acc, n) => acc + n, 0); }\nmodule.exports = { sum };\n",
  };
}

const writePlantedDefectFixture = (dir) => writeFixtureFiles(dir, buildPlantedDefectFiles());
const writeCleanControlFixture = (dir) => writeFixtureFiles(dir, buildCleanControlFiles());

function resolveRealThirdPartyNegativeControl() {
  for (const name of ['minimatch', 'acorn']) {
    try {
      const real = fs.realpathSync(path.join(REPO_ROOT, 'node_modules', name));
      if (fs.existsSync(path.join(real, 'package.json'))) return { name, dir: real };
    } catch { /* try next */ }
  }
  return null;
}

function readAuditEntries(auditFile) {
  if (!fs.existsSync(auditFile)) return [];
  return fs.readFileSync(auditFile, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
}

function runManifestAudit() {
  const composePath = path.join(APPLIANCE_DIR, 'docker-compose.sovereign.yml');
  const systemdPath = path.join(APPLIANCE_DIR, 'gatetest-appliance.service');
  if (!fs.existsSync(composePath) || !fs.existsSync(systemdPath)) {
    return { status: 'NOT CHECKED', ok: false, findings: [{ target: 'manifest', rule: 'missing', message: 'appliance manifests missing' }] };
  }
  const res = auditApplianceManifests({
    composeYaml: fs.readFileSync(composePath, 'utf8'),
    systemdUnit: fs.readFileSync(systemdPath, 'utf8'),
  });
  return { status: res.ok ? 'PASSED' : 'BLOCKED', ok: res.ok, findings: res.findings };
}

function runLocalAirgapProof(opts = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s33-local-airgap-'));
  try {
    const preloadPath = path.join(tmp, 'zero-egress-preload.cjs');
    const auditScanFile = path.join(tmp, 'egress-scan.jsonl');
    const auditNegFile = path.join(tmp, 'egress-neg.jsonl');
    const defectDir = opts.defectDir || path.join(tmp, 'defect-fixture');
    const cleanDir = opts.cleanDir || path.join(tmp, 'clean-fixture');
    fs.writeFileSync(preloadPath, ZERO_EGRESS_PRELOAD_SOURCE, 'utf8');
    if (!opts.defectDir) writePlantedDefectFixture(defectDir);
    if (!opts.cleanDir) writeCleanControlFixture(cleanDir);

    const policy = enforceAirgapPolicy({
      PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp,
      GATETEST_NO_TELEMETRY: '1', GATETEST_ENFORCE_STANDING: '1',
    });
    if (!policy.ok) return { status: 'BLOCKED', ok: false, reason: `airgap policy violation: ${policy.violations.join('; ')}` };

    // 1. Negative egress-trap control: verify fetch, TCP connect, and DNS lookup all fail closed.
    const probeScript = [
      'const net = require("node:net"), dns = require("node:dns");',
      '(async () => { const r = {};',
      '  try { await fetch("https://1.1.1.1/"); r.fetch = "OPEN"; } catch (e) { r.fetch = e.code || e.message; }',
      '  try { net.connect({ host: "1.1.1.1", port: 443 }); r.tcp = "OPEN"; } catch (e) { r.tcp = e.code || e.message; }',
      '  try { dns.lookup("example.com", () => {}); r.dns = "OPEN"; } catch (e) { r.dns = e.code || e.message; }',
      '  console.log(JSON.stringify(r));',
      '})();',
    ].join('\n');
    const negRun = spawnSync(process.execPath, ['--require', preloadPath, '-e', probeScript], {
      env: { ...policy.effectiveEnv, GATETEST_EGRESS_AUDIT_FILE: auditNegFile }, encoding: 'utf8', timeout: 15000,
    });
    const negProbe = negRun.status === 0 ? JSON.parse((negRun.stdout || '{}').trim()) : null;
    const negAudit = readAuditEntries(auditNegFile);
    const trapVerified = Boolean(
      negProbe && negProbe.fetch === 'ERR_AIRGAP_EGRESS_BLOCKED' &&
      negProbe.tcp === 'ERR_AIRGAP_EGRESS_BLOCKED' && negProbe.dns === 'ERR_AIRGAP_EGRESS_BLOCKED' && negAudit.length === 3
    );

    const runScan = (projectDir, reportSub) => spawnSync(
      process.execPath,
      ['--require', preloadPath, BIN_PATH, '--project', projectDir, '--suite', 'quick', '--offline', '--report-dir', path.join(tmp, 'reports', reportSub), '--format', 'json'],
      { cwd: REPO_ROOT, env: { ...policy.effectiveEnv, GATETEST_EGRESS_AUDIT_FILE: auditScanFile }, encoding: 'utf8', timeout: 60000 }
    );

    const posRun = runScan(defectDir, 'pos');
    const posJson = parseGateTestJson(posRun.stdout);
    const thirdParty = opts.useSyntheticClean ? null : resolveRealThirdPartyNegativeControl();
    const cleanRun = runScan(thirdParty ? thirdParty.dir : cleanDir, 'clean');
    const cleanJson = parseGateTestJson(cleanRun.stdout);
    const scanEgressAttempts = readAuditEntries(auditScanFile);

    const ok = Boolean(
      trapVerified && scanEgressAttempts.length === 0 &&
      posJson && posJson.counts && (posJson.counts.errors > 0 || posJson.counts.blocking > 0) &&
      cleanJson && cleanJson.counts && cleanJson.counts.blocking === 0
    );
    return {
      status: ok ? 'PASSED' : 'BLOCKED',
      ok,
      egressTrapControl: { verified: trapVerified, probes: negProbe, blockedCount: negAudit.length },
      egressAttemptsDuringScans: scanEgressAttempts.length,
      positiveDefectScan: summarizeScan(posRun, posJson, { includeIssues: true }),
      cleanNegativeControl: summarizeScan(cleanRun, cleanJson, { target: thirdParty ? `third-party:${thirdParty.name}` : 'synthetic:clean-fixture' }),
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function findLocalNodeImage(preferred) {
  for (const img of preferred ? [preferred] : ['node:22-slim', 'node:22-bookworm-slim', 'node:22-alpine']) {
    const inspect = spawnSync('docker', ['image', 'inspect', img, '--format', '{{.Id}}'], { encoding: 'utf8', timeout: 10000 });
    if (inspect.status === 0 && inspect.stdout.trim()) return img;
  }
  return null;
}

function runDockerNetworkNoneProof(opts = {}) {
  const ver = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 10000 });
  if (ver.error || ver.status !== 0) {
    return { status: 'NOT CHECKED', ok: false, reason: 'docker daemon unavailable on build host', detail: (ver.stderr || (ver.error && ver.error.message) || '').trim() };
  }
  const serverVersion = ver.stdout.trim();
  const image = findLocalNodeImage(opts.image);
  if (!image) {
    return { status: 'NOT CHECKED', ok: false, reason: 'no local node:22 container image cached (offline proof never pulls from network)', serverVersion };
  }

  const nodeModulesReal = fs.realpathSync(path.join(REPO_ROOT, 'node_modules'));
  const thirdParty = resolveRealThirdPartyNegativeControl();
  const commonArgs = [
    'run', '--rm', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true', '--user', '1001:1001',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '-e', 'HOME=/tmp', '-e', 'GATETEST_AIRGAP=1', '-e', 'GATETEST_OFFLINE=1',
    '-e', 'GATETEST_NO_TELEMETRY=1', '-e', 'GATETEST_ENFORCE_STANDING=1',
    '-v', `${REPO_ROOT}:/app:ro`, '-v', `${nodeModulesReal}:/app/node_modules:ro`,
  ];

  // 1. Kernel namespace + read-only rootfs + non-root + egress refusal probe inside --network=none container.
  const kernelProbeCode = [
    'const fs = require("node:fs"), os = require("node:os"), net = require("node:net"), dns = require("node:dns");',
    '(async () => {',
    '  let rootfsWrite = "WRITABLE"; try { fs.writeFileSync("/app-ro-probe", "x"); } catch (e) { rootfsWrite = e.code || "BLOCKED"; }',
    '  const tcp = await new Promise((r) => { const s = net.connect({ host: "1.1.1.1", port: 443 }); s.setTimeout(2000, () => { s.destroy(); r("TIMEOUT"); }); s.on("connect", () => { s.destroy(); r("OPEN"); }); s.on("error", (e) => r(e.code || e.message)); });',
    '  const dnsRes = await new Promise((r) => dns.lookup("example.com", (e) => r(e ? (e.code || e.message) : "OPEN")));',
    '  console.log(JSON.stringify({ uid: process.getuid(), ifaces: Object.keys(os.networkInterfaces()), rootfsWrite, tcp, dns: dnsRes }));',
    '})();',
  ].join('\n');
  const probeRun = spawnSync('docker', [...commonArgs, image, 'node', '-e', kernelProbeCode], { encoding: 'utf8', timeout: 30000 });
  const kernelProbe = probeRun.status === 0 ? JSON.parse((probeRun.stdout || '{}').trim()) : null;
  const kernelIsolated = Boolean(
    kernelProbe && kernelProbe.uid === 1001 && Array.isArray(kernelProbe.ifaces) &&
    kernelProbe.ifaces.length === 1 && kernelProbe.ifaces[0] === 'lo' &&
    kernelProbe.rootfsWrite === 'EROFS' && kernelProbe.tcp !== 'OPEN' && kernelProbe.dns !== 'OPEN'
  );

  // 2. Stage fixture into /tmp tmpfs via stdin (portable across Colima/Docker Desktop/Linux) and run offline scan.
  const runStagedScan = (filesMap, targetDir, reportDir) => spawnSync('docker', [
    ...commonArgs, '-i', image, 'node', '-e', [
      'const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");',
      `const dir = ${JSON.stringify(targetDir)};`,
      'for (const [rel, content] of Object.entries(JSON.parse(fs.readFileSync(0, "utf8")))) {',
      '  const full = path.join(dir, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content, "utf8");',
      '}',
      `const r = spawnSync(process.execPath, ["/app/bin/gatetest.js", "--project", dir, "--suite", "quick", "--offline", "--report-dir", ${JSON.stringify(reportDir)}, "--format", "json"], { stdio: "inherit" });`,
      'process.exit(r.status === null ? 1 : r.status);',
    ].join('\n'),
  ], { input: JSON.stringify(filesMap), encoding: 'utf8', timeout: 90000 });

  const posRun = runStagedScan(buildPlantedDefectFiles(), '/tmp/defect-fixture', '/tmp/reports-pos');
  const posJson = parseGateTestJson(posRun.stdout);
  const cleanRun = thirdParty
    ? spawnSync('docker', [...commonArgs, image, 'node', '/app/bin/gatetest.js', '--project', `/app/node_modules/${thirdParty.name}`, '--suite', 'quick', '--offline', '--report-dir', '/tmp/reports-clean', '--format', 'json'], { encoding: 'utf8', timeout: 90000 })
    : runStagedScan(buildCleanControlFiles(), '/tmp/clean-fixture', '/tmp/reports-clean');
  const cleanJson = parseGateTestJson(cleanRun.stdout);

  const ok = Boolean(
    kernelIsolated &&
    posJson && posJson.counts && (posJson.counts.errors > 0 || posJson.counts.blocking > 0) &&
    cleanJson && cleanJson.counts && cleanJson.counts.blocking === 0
  );
  return {
    status: ok ? 'PASSED' : 'BLOCKED',
    ok,
    serverVersion,
    image,
    hardeningFlags: ['--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges:true', '--user 1001:1001'],
    kernelIsolation: { verified: kernelIsolated, probe: kernelProbe },
    positiveDefectScan: summarizeScan(posRun, posJson, { includeIssues: true }),
    cleanNegativeControl: summarizeScan(cleanRun, cleanJson, { target: thirdParty ? `third-party:${thirdParty.name}` : 'synthetic:clean-fixture' }),
  };
}

function runApplianceOfflineProof(opts = {}) {
  const manifestAudit = runManifestAudit();
  const localAirgap = runLocalAirgapProof(opts);
  const dockerNetworkNone = opts.skipDocker ? { status: 'NOT CHECKED', ok: false, reason: 'skipped by --skip-docker' } : runDockerNetworkNoneProof(opts);
  const statuses = [manifestAudit.status, localAirgap.status, dockerNetworkNone.status];
  let verdict = 'PASSED';
  let exitCode = 0;
  if (statuses.includes('BLOCKED')) {
    verdict = 'BLOCKED';
    exitCode = 1;
  } else if (statuses.some((s) => s !== 'PASSED')) {
    verdict = 'NOT CHECKED';
    exitCode = 2;
  }
  return { schemaVersion: 1, verifiedAt: new Date().toISOString(), verdict, exitCode, manifestAudit, localAirgap, dockerNetworkNone };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const imgIdx = argv.indexOf('--image');
  const report = runApplianceOfflineProof({
    skipDocker: argv.includes('--skip-docker'),
    requireDocker: argv.includes('--require-docker'),
    image: imgIdx !== -1 && argv[imgIdx + 1] ? argv[imgIdx + 1] : undefined,
  });
  process.stdout.write(argv.includes('--json')
    ? JSON.stringify(report, null, 2) + '\n'
    : [
        `Sovereign Appliance Offline Proof: ${report.verdict}`,
        `  Manifest Audit:        ${report.manifestAudit.status}`,
        `  Local Air-Gap Proof:   ${report.localAirgap.status} (egressAttempts=${report.localAirgap.egressAttemptsDuringScans}, trapVerified=${report.localAirgap.egressTrapControl && report.localAirgap.egressTrapControl.verified})`,
        `  Docker --network=none: ${report.dockerNetworkNone.status}${report.dockerNetworkNone.reason ? ` (${report.dockerNetworkNone.reason})` : ''}`,
        '',
      ].join('\n'));
  process.exit(report.exitCode);
}

module.exports = {
  ZERO_EGRESS_PRELOAD_SOURCE,
  parseGateTestJson,
  writePlantedDefectFixture,
  writeCleanControlFixture,
  runManifestAudit,
  runLocalAirgapProof,
  runDockerNetworkNoneProof,
  runApplianceOfflineProof,
};
