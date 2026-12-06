'use strict';

/**
 * ADR-013 dedicated CI runner (gatetest-ci-1) isolation and readiness auditor.
 * Enforces zero production credentials, hardened bootstrap, bounded thread limits,
 * and strict three-state honesty (PASSED / BLOCKED / NOT CHECKED).
 */

const fs = require('fs');
const path = require('path');

const STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const DEFAULT_RUNNER_USER = 'gatetest-ci';
const DEFAULT_ACCOUNT_OWNER = 'ccantynz';
const DEFAULT_MIN_THREADS = 1024;
const MAX_AUDIT_FILE_BYTES = 512 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const DEFAULT_FORBIDDEN_KEYS = Object.freeze([
  'PROD_DATABASE_URL', 'PGPASSWORD', 'ANTHROPIC_API_KEY', 'AI_PROVIDER_API_KEY',
  'CLOUDFLARE_API_TOKEN', 'SESSION_SECRET', 'JWT_SECRET', 'SIGNING_PRIVATE_KEY',
  'CRON_SECRET', 'VAULT_MASTER_KEY', 'DEPLOY_TOKEN', 'BILLING_SECRET_KEY',
  'PAYMENT_API_KEY', 'PAYMENT_SECRET_KEY',
]);
const DEFAULT_FORBIDDEN_PREFIXES = Object.freeze(['PRODUCTION_', 'PROD_', 'TALLRIG_', 'BILLING_', 'PAYMENT_']);
const PROD_PATH_MARKERS = Object.freeze(['.env.local', '.env.production', 'platform.env', '/opt/gatetest/', '/var/lib/gatetest/']);
const SECRET_ASSIGN_KEYS = Object.freeze(['PASSWORD', 'PASSWD', 'API_KEY', 'API_TOKEN', 'SECRET_KEY', 'ACCESS_TOKEN', 'PRIVATE_KEY', 'RUNNER_REGISTRATION_TOKEN']);
const TOKEN_PREFIXES = Object.freeze(['glrr_', 'ghp_', 'github_pat_', 'glpat-', 'sk-ant-', 'sk-proj-', 'xoxb-']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const parseActiveLines = (text) => text.split(/\r?\n/).map((l, i) => ({ lineNo: i + 1, text: l.trim() })).filter((l) => l.text && !l.text.startsWith('#'));
const parsePositiveInt = (token) => (/^[1-9]\d{0,9}$/.test(token) ? Number(token) : null);
const hasHexSha40 = (text) => /(?<![0-9a-fA-F])[0-9a-fA-F]{40}(?![0-9a-fA-F])/.test(text);

function isLoopbackDatabaseUrl(rawValue) {
  const val = rawValue.trim();
  if (val.startsWith('/')) return true;
  try { return LOOPBACK_HOSTS.has(new URL(val).hostname.toLowerCase()); } catch (err) { return Boolean(err) && false; }
}

function auditRunnerEnvIsolation(envMap, options = {}) {
  if (!isPlainObject(envMap)) {
    return { status: STATUS.NOT_CHECKED, reason: 'Environment map is missing or not an object', checkedKeys: 0, findings: [] };
  }
  const extraKeys = Array.isArray(options.forbiddenKeys) ? options.forbiddenKeys : [];
  const extraPrefixes = Array.isArray(options.forbiddenPrefixes) ? options.forbiddenPrefixes : [];
  const forbiddenKeys = new Set([...DEFAULT_FORBIDDEN_KEYS, ...extraKeys].map((k) => String(k).toUpperCase()));
  const forbiddenPrefixes = [...DEFAULT_FORBIDDEN_PREFIXES, ...extraPrefixes].map((p) => String(p).toUpperCase());
  const allowLocalDb = options.allowLocalDatabaseUrl !== false;
  const findings = [];
  const keys = Object.keys(envMap).sort();
  for (const key of keys) {
    const raw = envMap[key];
    if (raw === undefined || raw === null) continue;
    const val = String(raw).trim();
    if (!val) continue;
    const upper = key.toUpperCase();
    if (upper === 'DATABASE_URL') {
      if (!allowLocalDb || !isLoopbackDatabaseUrl(val)) {
        findings.push({ code: 'ENV_PROD_DATABASE_URL', key, message: 'DATABASE_URL points to a non-local database host' });
      }
      continue;
    }
    if (forbiddenKeys.has(upper) || upper.endsWith('_API_KEY') || forbiddenPrefixes.some((p) => upper.startsWith(p))) {
      findings.push({ code: 'ENV_FORBIDDEN_CREDENTIAL', key, message: `Forbidden production credential key present: ${key}` });
      continue;
    }
    if (PROD_PATH_MARKERS.some((m) => val.includes(m))) {
      findings.push({ code: 'ENV_PROD_PATH_REFERENCE', key, message: `Environment key ${key} references a production secret path` });
    }
  }
  return { status: findings.length ? STATUS.BLOCKED : STATUS.PASSED, checkedKeys: keys.length, findings };
}

function checkStrictBashMode(lines) {
  let hasE = false;
  let hasU = false;
  for (const { text } of lines) {
    const parts = text.split(/\s+/);
    if (parts[0] !== 'set') continue;
    if (parts.includes('+e')) return { ok: false, reason: 'Bootstrap disables errexit (set +e)' };
    if (parts.includes('xtrace') || parts.some((p) => p.startsWith('-') && !p.startsWith('--') && p.includes('x'))) {
      return { ok: false, reason: 'Bootstrap enables shell tracing (xtrace leaks tokens)' };
    }
    for (const flag of parts.slice(1)) {
      if (flag.startsWith('-') && !flag.startsWith('--')) {
        if (flag.includes('e')) hasE = true;
        if (flag.includes('u')) hasU = true;
      }
    }
  }
  return hasE && hasU ? { ok: true } : { ok: false, reason: 'Missing strict bash mode (require set -euo pipefail or set -e and set -u)' };
}

function checkNonRootRunner(scriptLines, unitLines, runnerUser) {
  const combined = [...scriptLines, ...unitLines];
  const runsRoot = combined.some(({ text }) => text === 'User=root' || text.startsWith('CI_USER=root')
    || text.startsWith('CI_USER="root"') || text.startsWith('RUNNER_USER=root') || text.startsWith('RUNNER_USER="root"'));
  if (runsRoot) return { ok: false, reason: 'Runner configured to execute as root' };
  const createsUser = scriptLines.some(({ text }) => (text.includes('useradd ') || text.includes('adduser ')) && (text.includes('nologin') || text.includes('--system')));
  const unitUser = unitLines.some(({ text }) => text.startsWith('User=') && text !== 'User=root');
  const namesUser = !runnerUser || combined.some(({ text }) => text.includes(runnerUser));
  return (createsUser || unitUser) && namesUser
    ? { ok: true }
    : { ok: false, reason: `Missing unprivileged nologin runner user (${runnerUser || 'non-root'})` };
}

function checkThreadLimit(combinedLines, minThreads) {
  let maxFound = 0;
  let sawUnbounded = false;
  for (const { text } of combinedLines) {
    for (const prefix of ['TasksMax=', 'LimitNPROC=']) {
      if (!text.startsWith(prefix)) continue;
      const val = text.slice(prefix.length).trim();
      if (val.toLowerCase() === 'infinity') sawUnbounded = true;
      const parsed = parsePositiveInt(val);
      if (parsed && parsed > maxFound) maxFound = parsed;
    }
    const tokens = text.split(/\s+/);
    for (let i = 0; i < tokens.length - 1; i += 1) {
      if (!((tokens[0] === 'ulimit' && (tokens[i] === '-u' || tokens[i] === '-T')) || tokens[i] === 'nproc')) continue;
      if (tokens[i + 1].toLowerCase() === 'unlimited') sawUnbounded = true;
      const parsed = parsePositiveInt(tokens[i + 1]);
      if (parsed && parsed > maxFound) maxFound = parsed;
    }
  }
  if (maxFound >= minThreads) return { ok: true, configuredLimit: maxFound };
  if (sawUnbounded) return { ok: false, reason: 'Thread/process limit is unbounded (require explicit numeric TasksMax/nproc)' };
  return { ok: false, reason: `Missing explicit thread/process limit >= ${minThreads} (TasksMax/LimitNPROC/ulimit -u/nproc)` };
}

function checkGitBuiltSource(scriptLines) {
  if (scriptLines.some(({ text }) => text.includes('| bash') || text.includes('| sh') || text.includes('| sudo bash') || text.includes('| sudo sh'))) {
    return { ok: false, reason: 'Bootstrap pipes remote download into a shell' };
  }
  const hasGit = scriptLines.some(({ text }) => text.includes('git clone') || text.includes('git checkout') || text.includes('git archive') || text.includes('git -C '));
  if (!hasGit) return { ok: false, reason: 'Bootstrap does not build runner source from git' };
  if (!scriptLines.some(({ text }) => hasHexSha40(text))) return { ok: false, reason: 'Bootstrap does not pin runner source to a 40-hex git commit SHA' };
  return { ok: true };
}

function findHardcodedSecrets(combinedLines) {
  const findings = [];
  for (const { lineNo, text } of combinedLines) {
    if (text.startsWith('InaccessiblePaths=')) continue;
    const hasToken = TOKEN_PREFIXES.some((p) => { const idx = text.indexOf(p); return idx !== -1 && text.slice(idx + p.length).trim().length >= 6; });
    if (hasToken || (text.includes('BEGIN ') && text.includes('PRIVATE KEY'))) {
      findings.push({ code: 'BOOTSTRAP_HARDCODED_SECRET', line: lineNo, message: `Hardcoded token or private key literal at line ${lineNo}` });
      continue;
    }
    if (PROD_PATH_MARKERS.some((m) => text.includes(m))) {
      findings.push({ code: 'BOOTSTRAP_PROD_CREDENTIAL_PATH', line: lineNo, message: `References production credential path at line ${lineNo}` });
      continue;
    }
    const normalized = text.startsWith('Environment=') ? text.slice(12).trim() : (text.startsWith('export ') ? text.slice(7).trim() : text);
    const eq = normalized.indexOf('=');
    if (eq <= 0) continue;
    const lhs = normalized.slice(0, eq).trim().toUpperCase();
    const rhs = normalized.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (rhs && !rhs.startsWith('$') && !rhs.startsWith('<') && SECRET_ASSIGN_KEYS.some((k) => lhs === k || lhs.endsWith(`_${k}`))) {
      findings.push({ code: 'BOOTSTRAP_HARDCODED_SECRET', line: lineNo, message: `Hardcoded credential assignment (${lhs}) at line ${lineNo}` });
    }
  }
  return findings;
}

function auditRunnerBootstrapScript(scriptText, options = {}) {
  if (typeof scriptText !== 'string' || !scriptText.trim()) {
    return { status: STATUS.NOT_CHECKED, reason: 'Bootstrap script text is missing or empty', checks: {}, findings: [] };
  }
  const owner = options.owner === undefined ? DEFAULT_ACCOUNT_OWNER : options.owner;
  const runnerUser = options.runnerUser === undefined ? DEFAULT_RUNNER_USER : options.runnerUser;
  const minThreads = Number.isInteger(options.minThreads) && options.minThreads > 0 ? options.minThreads : DEFAULT_MIN_THREADS;
  const scriptLines = parseActiveLines(scriptText);
  const unitLines = typeof options.unitText === 'string' ? parseActiveLines(options.unitText) : [];
  const combined = [...scriptLines, ...unitLines];
  const strict = checkStrictBashMode(scriptLines);
  const nonRoot = checkNonRootRunner(scriptLines, unitLines, runnerUser);
  const threads = checkThreadLimit(combined, minThreads);
  const gitSrc = checkGitBuiltSource(scriptLines);
  const secretHits = findHardcodedSecrets(combined);
  const hasOwner = !owner || combined.some(({ text }) => text.includes(`/${owner}/`) || text.includes(`=${owner}`) || text.includes(`"${owner}"`) || text.includes(`'${owner}'`) || text.split(/\s+/).includes(owner));
  const findings = [...secretHits];
  if (!strict.ok) findings.push({ code: 'BOOTSTRAP_MISSING_STRICT_MODE', message: strict.reason });
  if (!nonRoot.ok) findings.push({ code: 'BOOTSTRAP_ROOT_RUNNER_USER', message: nonRoot.reason });
  if (!threads.ok) findings.push({ code: 'BOOTSTRAP_MISSING_THREAD_LIMIT', message: threads.reason });
  if (!gitSrc.ok) findings.push({ code: 'BOOTSTRAP_UNPINNED_OR_UNSAFE_SOURCE', message: gitSrc.reason });
  if (!hasOwner) findings.push({ code: 'BOOTSTRAP_MISSING_ACCOUNT_SCOPE', message: `Missing expected account/org scope (${owner})` });
  const checks = { strictBashMode: strict.ok, nonRootRunnerUser: nonRoot.ok, threadProcessLimit: threads.ok, gitBuiltSource: gitSrc.ok, noHardcodedSecrets: secretHits.length === 0, accountScoping: hasOwner };
  return { status: findings.length ? STATUS.BLOCKED : STATUS.PASSED, checks, findings };
}

function readRegularFileSafe(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: `Not a regular file: ${path.basename(filePath)}` };
    if (stat.size > MAX_AUDIT_FILE_BYTES) return { ok: false, reason: `File exceeds size limit: ${path.basename(filePath)}` };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: `Unable to read ${path.basename(filePath)}: ${err && err.code ? err.code : 'IO_ERROR'}` };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function auditDedicatedCiRunnerRepo(repoRoot, options = {}) {
  const notChecked = (reason, runnerDir, filesChecked = []) => ({ status: STATUS.NOT_CHECKED, reason, runnerDir, filesChecked, findings: [] });
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return notChecked('Repository root path is missing or invalid', null);
  const resolvedRoot = path.resolve(repoRoot);
  const runnerDir = path.join(resolvedRoot, 'infra', 'ci-runner');
  try {
    const dirStat = fs.lstatSync(runnerDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return notChecked('infra/ci-runner is missing, symlinked, or not a directory', runnerDir);
  } catch (err) {
    return notChecked(`infra/ci-runner unavailable (${err && err.code ? err.code : 'IO_ERROR'})`, runnerDir);
  }
  const boot = readRegularFileSafe(path.join(runnerDir, 'bootstrap.sh'));
  if (!boot.ok) return notChecked(boot.reason, runnerDir);
  const filesChecked = ['infra/ci-runner/bootstrap.sh'];
  let unitText = '';
  const unitPath = path.join(runnerDir, 'gatetest-ci-runner.service');
  let hasUnit = false;
  try { fs.lstatSync(unitPath); hasUnit = true; } catch (err) {
    if (!err || err.code !== 'ENOENT') return notChecked(`Unable to stat service unit (${err && err.code ? err.code : 'IO_ERROR'})`, runnerDir, filesChecked);
  }
  if (hasUnit) {
    const unit = readRegularFileSafe(unitPath);
    if (!unit.ok) return notChecked(unit.reason, runnerDir, filesChecked);
    unitText = unit.content;
    filesChecked.push('infra/ci-runner/gatetest-ci-runner.service');
  }
  const unitEnv = {};
  for (const { text } of parseActiveLines(unitText)) {
    if (!text.startsWith('Environment=')) continue;
    const pair = text.slice(12).trim();
    const eq = pair.indexOf('=');
    if (eq > 0) unitEnv[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  const bootstrap = auditRunnerBootstrapScript(boot.content, { ...options, unitText });
  const envIsolation = auditRunnerEnvIsolation({ ...unitEnv, ...(isPlainObject(options.envMap) ? options.envMap : {}) }, options);
  const findings = [...bootstrap.findings, ...envIsolation.findings];
  const status = bootstrap.status === STATUS.NOT_CHECKED || envIsolation.status === STATUS.NOT_CHECKED
    ? STATUS.NOT_CHECKED : (findings.length ? STATUS.BLOCKED : STATUS.PASSED);
  return { status, repoRoot: resolvedRoot, runnerDir, filesChecked, bootstrap, envIsolation, findings };
}

module.exports = {
  STATUS, DEFAULT_RUNNER_USER, DEFAULT_ACCOUNT_OWNER, DEFAULT_MIN_THREADS,
  DEFAULT_FORBIDDEN_KEYS, DEFAULT_FORBIDDEN_PREFIXES,
  auditRunnerEnvIsolation, auditRunnerBootstrapScript, auditDedicatedCiRunnerRepo,
};
