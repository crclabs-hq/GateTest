'use strict';

/**
 * Deterministic Offline Package Supply-Chain, Install-Hook & Typosquat Prover.
 * Audits npm (`package.json`, `package-lock.json`), Python (`requirements.txt`,
 * `pyproject.toml`), and PHP (`composer.json`) with zero network calls and zero
 * external dependencies. Verdicts: PASSED | BLOCKED | ADVISORY | NOT CHECKED.
 */

const fs = require('node:fs');
const path = require('node:path');
const { stripPythonStringsAndComments } = require('./source-strip');
const { isExcludedDirAt } = require('./walk-excludes');
const { parseJsonText } = require('./json-text');
const { readRegistryConfig, createHostJudge, isSafeGitPin, isCleartextGit, isGitRef, hostOf, isUnjudgedLockfile, withHostNotChecked } = require('./lockfile-resolved-judge');

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_FILES = 500;
const PKG_SUPPLY_CHAIN_RULES = Object.freeze([
  Object.freeze({ id: 'pkg-suspicious-install-script', cwe: 'CWE-829', verdict: 'BLOCKED', severity: 'error', title: 'Suspicious package install lifecycle script', description: 'Install/prepare hook fetches and executes remote payloads, decodes base64 to eval, reads host credentials, or runs network/exec inline code.' }),
  Object.freeze({ id: 'pkg-typosquat-candidate', cwe: 'CWE-829', verdict: 'ADVISORY', severity: 'warning', title: 'Potential dependency typosquatting candidate', description: 'Dependency name is edit-distance 1 or a delimiter-swap variant of a high-popularity registry package.' }),
  Object.freeze({ id: 'pkg-unpinned-vcs-or-http-dep', cwe: 'CWE-829', verdict: 'BLOCKED', severity: 'error', title: 'Unpinned VCS or cleartext HTTP dependency', description: 'Dependency uses cleartext http:// transport or references a VCS repository without a 40-hex commit SHA pin.' }),
  Object.freeze({ id: 'pkg-lockfile-integrity-tamper', cwe: 'CWE-354', verdict: 'BLOCKED', severity: 'error', title: 'Lockfile cleartext URL or missing/invalid integrity digest', description: 'Third-party lockfile entry resolves over cleartext http:// or lacks a valid sha256/sha384/sha512 integrity hash.' }),
  Object.freeze({ id: 'pkg-lockfile-weak-integrity-hash', cwe: 'CWE-328', verdict: 'ADVISORY', severity: 'warning', title: 'Lockfile entries carry only a sha1 integrity digest', description: 'npm wrote sha1 integrity for packages published before sha512; it is legitimate and not tampering, so it is reported once per lockfile as a weak-hash note and never blocks.' }),
  Object.freeze({ id: 'pkg-lockfile-offregistry-host', cwe: 'CWE-427', verdict: 'ADVISORY', severity: 'warning', title: 'Lockfile entry resolves from a host outside the declared registries', description: 'A resolved https host is not registry.npmjs.org, registry.yarnpkg.com or a registry declared in .npmrc/.yarnrc.yml, and the lockfile is not wholly on that host; confirm the mirror.' }),
  Object.freeze({ id: 'pkg-lockfile-unresolved-entry', cwe: 'CWE-354', verdict: 'ADVISORY', severity: 'warning', title: 'Lockfile entries carry neither a resolved URL nor an integrity digest', description: 'npm installs such an entry from the registry with no integrity check. Marked entries (link, inBundle, workspace, file:) are classified legitimate; dev-flagged entries are reported, since npm install and npm ci fetch them in CI; the residual is reported once per lockfile and never blocks.' }),
]);
const RULE_BY_ID = Object.freeze(Object.fromEntries(PKG_SUPPLY_CHAIN_RULES.map((r) => [r.id, r])));
const NPM_INSTALL_HOOKS = new Set(['preinstall', 'install', 'postinstall', 'prepare']);
const COMPOSER_INSTALL_HOOKS = new Set(['pre-install-cmd', 'post-install-cmd', 'pre-update-cmd', 'post-update-cmd']);
const NPM_DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const HEX40_RE = /^[0-9a-f]{40}$/i;
const SHA1_SRI_RE = /^sha1-[A-Za-z0-9+/]{27}=$/;
const STRONG_SRI_TOKEN_RE = /^(?:sha512|sha384|sha256)-[A-Za-z0-9+/]{32,}={0,2}$/;

const SUSPICIOUS_SCRIPT_PATTERNS = [
  { signal: 'remote-pipe-to-shell', re: /\b(?:curl|wget)\b[^|;&\n]*\|\s*(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|ksh|node|python3?|perl|php)\b/i },
  { signal: 'remote-subshell-exec', re: /\b(?:eval|sh\s+-c|bash\s+-c)\b[^;\n]*(?:\$\(|`)\s*(?:curl|wget)\b/i },
  { signal: 'remote-download-and-exec', re: /\b(?:curl|wget)\b[^&\n]*&&\s*(?:chmod\s+\+x|sh\b|bash\b|node\b|\.\s*\/)/i },
  { signal: 'base64-decode-exec', re: /\b(?:base64\s+(?:-d|--decode)|openssl\s+(?:enc\s+)?base64\s+-d)\b[^|;&\n]*\|\s*(?:sh|bash|zsh|node|python3?|perl|php|eval)\b/i },
  { signal: 'base64-eval', re: /\beval\b[^;\n]*\bbase64(?:_decode)?\b|\bBuffer\.from\([^)]*['"]base64['"][^)]*\)[\s\S]{0,80}\b(?:eval|Function|execSync|exec|spawnSync|spawn)\b/i },
  { signal: 'credential-path-access', re: /(?:~\/|\$HOME\/|\$\{HOME\}\/|\/root\/)(?:\.ssh|\.aws|\.kube\/config|\.netrc|\.pypirc)\b|(?:^|[\s'"`(/=])(?:\.npmrc|\/etc\/passwd|\/etc\/shadow)\b/i },
  { signal: 'inline-node-net-or-exec', re: /\bnode\b[^;&|\n]*\s(?:-e|--eval)\b[\s\S]*\b(?:https?|fetch|child_process|execSync|spawnSync|net\.connect)\b/i },
  { signal: 'inline-php-net-or-exec', re: /\bphp\b[^;&|\n]*\s-r\b[\s\S]*\b(?:shell_exec|passthru|system|proc_open|base64_decode|file_get_contents\s*\(\s*['"]https?:)/i },
];

const POPULAR_NPM_PACKAGES = Object.freeze(
  'lodash express axios react react-dom next typescript zod webpack eslint prettier jest vitest mocha chalk commander yargs dotenv cors helmet morgan multer jsonwebtoken bcryptjs passport mongoose sequelize prisma typeorm drizzle-orm mysql2 redis ioredis graphql socket.io nodemon ts-node esbuild rollup vite tailwindcss postcss autoprefixer styled-components framer-motion redux zustand dayjs moment date-fns uuid nanoid semver minimist glob rimraf mkdirp chokidar execa node-fetch undici cheerio puppeteer playwright sharp handlebars marked js-yaml pino winston debug inquirer ramda underscore immer rxjs fastify svelte nuxt angular astro remix electron three chart.js'.split(' '),
);
const POPULAR_PYPI_PACKAGES = Object.freeze(
  'requests numpy pandas scipy matplotlib django flask fastapi uvicorn gunicorn pydantic sqlalchemy alembic celery redis psycopg2 pymysql pymongo boto3 botocore urllib3 certifi charset-normalizer idna httpx aiohttp tornado twisted beautifulsoup4 lxml scrapy selenium playwright pytest mypy ruff black flake8 isort pylint coverage setuptools wheel poetry virtualenv cryptography pyjwt bcrypt passlib pillow opencv-python scikit-learn torch tensorflow keras transformers jinja2 pyyaml toml click typer rich tqdm colorama loguru structlog python-dotenv python-dateutil pytz packaging attrs marshmallow networkx sympy ipython jupyter'.split(' '),
);

const normalizePypiName = (name) => String(name || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
const POPULAR_NPM_SET = new Set(POPULAR_NPM_PACKAGES);
const POPULAR_PYPI_SET = new Set(POPULAR_PYPI_PACKAGES.map(normalizePypiName));
const LEGITIMATE_DISTINCT_NPM = new Set('preact bcrypt mysql tslint prism yaml chai less sass rest test core blob ping uid nano day redox regex metro lambda timer there shard server marker next-auth lodash-es vite-node vitest nuxt next zod svelte-kit'.split(' '));
const LEGITIMATE_DISTINCT_PYPI = new Set('tomli psycopg urllib pycrypto dotenv dateutil yaml jwt httplib2 blackd pytest-cov pyyaml types-requests click-plugins'.split(' '));

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const isInsideRoot = (realRoot, targetReal) => targetReal === realRoot || targetReal.startsWith(realRoot + path.sep);

function damerauLevenshtein(a, b) {
  const s = String(a || ''); const t = String(b || '');
  const m = s.length; const n = t.length;
  if (!m) return n;
  if (!n) return m;
  if (s === t) return 0;
  const maxDist = m + n;
  const d = Array.from({ length: m + 2 }, () => new Array(n + 2).fill(0));
  d[0][0] = maxDist;
  for (let i = 0; i <= m; i += 1) { d[i + 1][0] = maxDist; d[i + 1][1] = i; }
  for (let j = 0; j <= n; j += 1) { d[0][j + 1] = maxDist; d[1][j + 1] = j; }
  const lastRow = new Map();
  for (let i = 1; i <= m; i += 1) {
    let db = 0;
    for (let j = 1; j <= n; j += 1) {
      const i1 = lastRow.get(t[j - 1]) || 0; const j1 = db;
      const cost = s[i - 1] === t[j - 1] ? (db = j, 0) : 1;
      d[i + 1][j + 1] = Math.min(d[i][j] + cost, d[i + 1][j] + 1, d[i][j + 1] + 1, d[i1][j1] + (i - i1 - 1) + 1 + (j - j1 - 1));
    }
    lastRow.set(s[i - 1], i);
  }
  return d[m + 1][n + 1];
}
const makeFinding = (ruleId, detail) => {
  const meta = RULE_BY_ID[ruleId];
  return { ruleId: meta.id, rule: meta.id, cwe: meta.cwe, verdict: meta.verdict, severity: meta.severity, ...detail };
};
function summarizeReport(findings, extra) {
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  const verdict = blocked > 0 ? 'BLOCKED' : advisory > 0 ? 'ADVISORY' : 'PASSED';
  const { summaryExtra, ...rest } = extra || {};
  return { verdict, status: verdict, ok: verdict === 'PASSED', ...rest, findings, summary: { total: findings.length, blocked, advisory, ...(summaryExtra || {}) } };
}
function notCheckedReport(reason, extra = {}) {
  const { summaryExtra, ...rest } = extra || {};
  return { verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false, reason, ...rest, findings: [], summary: { total: 0, blocked: 0, advisory: 0, ...(summaryExtra || {}) } };
}

function findJsonKeyLine(rawText, key) {
  if (typeof rawText !== 'string' || !rawText) return 1;
  const escaped = JSON.stringify(String(key));
  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const idx = lines[i].indexOf(escaped);
    if (idx !== -1 && /^\s*:/.test(lines[i].slice(idx + escaped.length))) return i + 1;
  }
  return 1;
}

const detectSuspiciousInstallSignals = (cmd) => (typeof cmd !== 'string' || !cmd.trim() ? [] : SUSPICIOUS_SCRIPT_PATTERNS.filter(({ re }) => re.test(cmd)).map(({ signal }) => signal));

function findTyposquatMatch(pkgName, ecosystem) {
  const raw = String(pkgName || '').trim();
  if (!raw || raw.startsWith('@')) return null;
  if (ecosystem === 'npm') {
    const low = raw.toLowerCase();
    if (POPULAR_NPM_SET.has(low) || LEGITIMATE_DISTINCT_NPM.has(low)) return null;
    const normLow = low.replace(/[_.-]+/g, '-');
    for (const target of POPULAR_NPM_PACKAGES) {
      if (target.length < 4) continue;
      if (normLow === target.replace(/[_.-]+/g, '-') && low !== target) return { target, distance: 1, reason: 'delimiter-swap' };
      if (Math.abs(low.length - target.length) <= 1 && damerauLevenshtein(low, target) === 1) return { target, distance: 1, reason: 'edit-distance-1' };
    }
    return null;
  }
  if (ecosystem === 'pypi') {
    const norm = normalizePypiName(raw);
    if (!norm || POPULAR_PYPI_SET.has(norm) || LEGITIMATE_DISTINCT_PYPI.has(norm)) return null;
    for (const target of POPULAR_PYPI_PACKAGES) {
      const normTarget = normalizePypiName(target);
      if (normTarget.length >= 4 && Math.abs(norm.length - normTarget.length) <= 1 && damerauLevenshtein(norm, normTarget) === 1) {
        return { target, distance: 1, reason: 'edit-distance-1' };
      }
    }
  }
  return null;
}

function checkDepSpecPinning(spec, ecosystem) {
  const raw = String(spec || '').trim();
  if (!raw) return null;
  if (/(?:^|[\s@])(?:git\+)?http:\/\//i.test(raw)) return { kind: 'cleartext-http', spec: raw };
  const isVcs = /^(?:git\+(?:https?|ssh):\/\/|git:\/\/|(?:github|gitlab|bitbucket):)/i.test(raw) || /^https:\/\/[^\s#]+\.git(?:[#@].*)?$/i.test(raw);
  if (!isVcs) return null;
  if (ecosystem === 'pypi') {
    const atM = raw.match(/@([0-9a-f]{40})(?:$|[#?&])/i);
    const hashM = raw.match(/#([0-9a-f]{40})(?:$|[&])/i);
    return (atM && HEX40_RE.test(atM[1])) || (hashM && HEX40_RE.test(hashM[1])) ? null : { kind: 'unpinned-vcs', spec: raw };
  }
  const hashIdx = raw.lastIndexOf('#');
  const ref = hashIdx === -1 ? '' : raw.slice(hashIdx + 1).replace(/^commit:/i, '').trim();
  return HEX40_RE.test(ref) ? null : { kind: 'unpinned-vcs', spec: raw };
}

const pushScriptFinding = (findings, ecosystem, file, line, hook, command, signals) => findings.push(makeFinding('pkg-suspicious-install-script', {
  ecosystem, file, line, script: hook, evidence: { hook, command, signals },
  message: `Install lifecycle script "${hook}" in ${file} executes suspicious command pattern (${signals.join(', ')})`,
  remediation: 'Remove remote shell execution, base64 eval, credential access, or inline network/exec code from install hooks.',
}));
const pushTypoFinding = (findings, ecosystem, file, line, pkg, typo) => findings.push(makeFinding('pkg-typosquat-candidate', {
  ecosystem, file, line, package: pkg, evidence: { package: pkg, similarTo: typo.target, distance: typo.distance, matchKind: typo.reason },
  message: `Dependency "${pkg}" closely resembles popular ${ecosystem} package "${typo.target}" (${typo.reason})`,
  remediation: `Verify "${pkg}" is intentional and not a typo of "${typo.target}".`,
}));
const pushPinFinding = (findings, ecosystem, file, line, pkg, pin, section) => findings.push(makeFinding('pkg-unpinned-vcs-or-http-dep', {
  ecosystem, file, line, package: pkg, evidence: section ? { package: pkg, section, ...pin } : { package: pkg, ...pin },
  message: `Dependency "${pkg}" uses an unpinned VCS or cleartext HTTP reference (${pin.kind}): ${pin.spec}`,
  remediation: 'Use an HTTPS registry version or pin VCS dependencies to a full 40-char commit SHA over HTTPS.',
}));

function scanScripts(scripts, hooks, ecosystem, rawText, filePath, findings) {
  if (!isPlainObject(scripts)) return;
  for (const [hook, val] of Object.entries(scripts)) {
    if (!hooks.has(hook)) continue;
    for (const cmd of (Array.isArray(val) ? val : [val])) {
      const signals = detectSuspiciousInstallSignals(cmd);
      if (signals.length > 0) pushScriptFinding(findings, ecosystem, filePath, findJsonKeyLine(rawText, hook), hook, cmd, signals);
    }
  }
}
function scanNpmPackageJson(obj, rawText, filePath, findings) {
  scanScripts(obj.scripts, NPM_INSTALL_HOOKS, 'npm', rawText, filePath, findings);
  const seenDeps = new Set();
  for (const section of NPM_DEP_SECTIONS) {
    if (!isPlainObject(obj[section])) continue;
    for (const [name, spec] of Object.entries(obj[section])) {
      const line = findJsonKeyLine(rawText, name);
      if (!seenDeps.has(name)) {
        seenDeps.add(name);
        const typo = findTyposquatMatch(name, 'npm');
        if (typo) pushTypoFinding(findings, 'npm', filePath, line, name, typo);
      }
      const pin = typeof spec === 'string' ? checkDepSpecPinning(spec, 'npm') : null;
      if (pin) pushPinFinding(findings, 'npm', filePath, line, name, pin, section);
    }
  }
}
function scanComposerJson(obj, rawText, filePath, findings) {
  scanScripts(obj.scripts, COMPOSER_INSTALL_HOOKS, 'composer', rawText, filePath, findings);
  for (const section of ['require', 'require-dev']) {
    if (!isPlainObject(obj[section])) continue;
    for (const [name, spec] of Object.entries(obj[section])) {
      const pin = typeof spec === 'string' ? checkDepSpecPinning(spec, 'composer') : null;
      if (pin) pushPinFinding(findings, 'composer', filePath, findJsonKeyLine(rawText, name), name, pin, section);
    }
  }
  const repos = Array.isArray(obj.repositories) ? obj.repositories : (isPlainObject(obj.repositories) ? Object.values(obj.repositories) : []);
  for (const repo of repos) {
    if (isPlainObject(repo) && typeof repo.url === 'string' && /^http:\/\//i.test(repo.url.trim())) {
      const url = repo.url.trim();
      pushPinFinding(findings, 'composer', filePath, findJsonKeyLine(rawText, 'repositories'), url, { kind: 'cleartext-http', spec: url });
    }
  }
}
function inspectPythonSpec(rawSpec, filePath, line, findings, seenDeps) {
  const cleaned = String(rawSpec || '').trim();
  if (!cleaned) return;
  const direct = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*@\s*(\S+)/);
  let pkgName = null; let urlPart = null;
  if (direct) { pkgName = direct[1]; urlPart = direct[2].replace(/;.*$/, ''); }
  else if (/^(?:git\+|git:\/\/|https?:\/\/|github:|gitlab:|bitbucket:)/i.test(cleaned)) {
    urlPart = cleaned.split(/\s+/)[0];
    const egg = urlPart.match(/#egg=([A-Za-z0-9._-]+)/);
    if (egg) pkgName = egg[1];
  } else {
    const m = cleaned.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/);
    if (m) pkgName = m[1];
  }
  if (pkgName && !seenDeps.has(pkgName.toLowerCase())) {
    seenDeps.add(pkgName.toLowerCase());
    const typo = findTyposquatMatch(pkgName, 'pypi');
    if (typo) pushTypoFinding(findings, 'pypi', filePath, line, pkgName, typo);
  }
  const pin = urlPart ? checkDepSpecPinning(urlPart, 'pypi') : null;
  if (pin) pushPinFinding(findings, 'pypi', filePath, line, pkgName || urlPart, pin);
}
function scanRequirementsTxt(text, filePath, findings) {
  const lines = String(text || '').split(/\r?\n/); const seenDeps = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const stripped = lines[i].replace(/(?:^|\s)#.*$/, '').replace(/\\$/, '').trim();
    if (!stripped) continue;
    if (/^(?:-e|--editable)\s+/.test(stripped)) inspectPythonSpec(stripped.replace(/^(?:-e|--editable)\s+/, '').trim(), filePath, i + 1, findings, seenDeps);
    else if (!stripped.startsWith('-')) inspectPythonSpec(stripped, filePath, i + 1, findings, seenDeps);
  }
}
function stripTomlComment(line) {
  const masked = stripPythonStringsAndComments(line);
  const trimmed = masked.trimEnd();
  if (trimmed.length === line.trimEnd().length) return line;
  const hashIdx = line.indexOf('#', trimmed.length);
  return hashIdx >= 0 ? line.slice(0, hashIdx) : line;
}

function scanPyprojectToml(text, filePath, findings) {
  const lines = String(text || '').split(/\r?\n/); const seenDeps = new Set();
  let section = ''; let inPep621Array = false;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1; const clean = stripTomlComment(lines[i]).trim();
    if (!clean) continue;
    const secMatch = clean.match(/^\[([^\]]+)\]$/);
    if (secMatch) { section = secMatch[1].trim(); inPep621Array = false; continue; }
    if (section === 'project' || section === 'project.optional-dependencies') {
      const starts = (section === 'project' && /^dependencies\s*=\s*\[/.test(clean)) || (section === 'project.optional-dependencies' && /^[A-Za-z0-9._-]+\s*=\s*\[/.test(clean));
      if (starts || inPep621Array) {
        const body = starts ? clean.slice(clean.indexOf('[') + 1) : clean;
        for (const m of body.matchAll(/["']([^"']+)["']/g)) inspectPythonSpec(m[1], filePath, lineNo, findings, seenDeps);
        inPep621Array = !body.includes(']');
      }
    } else if (section === 'tool.poetry.dependencies' || section === 'tool.poetry.dev-dependencies' || /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section)) {
      const kv = clean.match(/^([A-Za-z0-9._-]+)\s*=\s*(.+)$/);
      if (!kv || kv[1].toLowerCase() === 'python') continue;
      const pkg = kv[1]; const rhs = kv[2].trim();
      inspectPythonSpec(pkg, filePath, lineNo, findings, seenDeps);
      const gitM = rhs.match(/\bgit\s*=\s*["']([^"']+)["']/); const urlM = rhs.match(/\burl\s*=\s*["']([^"']+)["']/); const revM = rhs.match(/\brev\s*=\s*["']([^"']+)["']/);
      if (urlM && /^http:\/\//i.test(urlM[1])) pushPinFinding(findings, 'pypi', filePath, lineNo, pkg, { kind: 'cleartext-http', spec: urlM[1] });
      else if (gitM && (/^http:\/\//i.test(gitM[1]) || !(revM && HEX40_RE.test(revM[1].trim())))) {
        pushPinFinding(findings, 'pypi', filePath, lineNo, pkg, { kind: /^http:\/\//i.test(gitM[1]) ? 'cleartext-http' : 'unpinned-vcs', spec: gitM[1] });
      }
    }
  }
}

function inferManifestKind(filePath, input) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  if (base === 'package.json' || base === 'composer.json' || base === 'pyproject.toml') return base;
  if (/^requirements(?:[-_].+)?\.txt$/.test(base) || base.endsWith('.txt')) return 'requirements.txt';
  if (isPlainObject(input)) return (hasOwn(input, 'require') || hasOwn(input, 'require-dev')) && !hasOwn(input, 'dependencies') ? 'composer.json' : 'package.json';
  const s = String(input || '').trim();
  return s.startsWith('{') ? 'package.json' : (/^\[(?:project|tool\.poetry)/m.test(s) ? 'pyproject.toml' : 'requirements.txt');
}

function parseJsonInput(input, filePath) {
  if (typeof input !== 'string') return isPlainObject(input) ? { parsed: input, rawText: '' } : { error: `Expected JSON object in ${filePath}` };
  try {
    const parsed = parseJsonText(input);
    return isPlainObject(parsed) ? { parsed, rawText: input } : { error: `Expected JSON object in ${filePath}` };
  } catch (err) {
    return { error: `Invalid JSON in ${filePath}: ${err.message}` };
  }
}

function scanPackageManifest(input, opts = {}) {
  const options = typeof opts === 'string' ? { filePath: opts } : (isPlainObject(opts) ? opts : {});
  const filePath = options.filePath || options.filename || '<manifest>';
  if (input === null || input === undefined || (typeof input !== 'string' && !isPlainObject(input))) return notCheckedReport('Manifest content is missing or unsupported', { filePath, kind: null });
  const kind = options.kind || inferManifestKind(filePath, input);
  const findings = [];
  if (kind === 'package.json' || kind === 'composer.json') {
    const res = parseJsonInput(input, filePath);
    if (res.error) return notCheckedReport(res.error, { filePath, kind });
    if (kind === 'composer.json') scanComposerJson(res.parsed, res.rawText, filePath, findings);
    else scanNpmPackageJson(res.parsed, res.rawText, filePath, findings);
    return summarizeReport(findings, { filePath, kind });
  }
  if (typeof input !== 'string') return notCheckedReport(`Expected string content for ${kind}`, { filePath, kind });
  if (kind === 'pyproject.toml') scanPyprojectToml(input, filePath, findings);
  else scanRequirementsTxt(input, filePath, findings);
  return summarizeReport(findings, { filePath, kind });
}

function classifyIntegrity(integrity) {
  const tokens = integrity.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => STRONG_SRI_TOKEN_RE.test(t) || SHA1_SRI_RE.test(t))) return 'invalid';
  return tokens.some((t) => STRONG_SRI_TOKEN_RE.test(t)) ? 'ok' : 'sha1-only';
}

function weakHashFinding(weakEntries, filePath) {
  const sample = weakEntries.slice(0, 5).map((e) => e.pkgKey);
  return makeFinding('pkg-lockfile-weak-integrity-hash', {
    ecosystem: 'npm', file: filePath, line: weakEntries[0].line, evidence: { count: weakEntries.length, sample },
    message: `${weakEntries.length} lockfile entries carry only a sha1 integrity digest (published before sha512; not tampering): ${sample.join(', ')}${weakEntries.length > sample.length ? ', ...' : ''}`,
    remediation: 'Optional: refresh the lockfile where a newer release of those packages carries sha512.',
  });
}

function bareEntryFinding(bare, filePath) {
  const ordered = [...bare.filter((e) => !e.dev), ...bare.filter((e) => e.dev)];
  const sample = ordered.slice(0, 5).map((e) => e.pkgKey);
  const dev = bare.filter((e) => e.dev).length;
  const split = `${bare.length - dev} runtime, ${dev} dev-only`;
  return makeFinding('pkg-lockfile-unresolved-entry', {
    ecosystem: 'npm', file: filePath, line: ordered[0].line, evidence: { count: bare.length, runtime: bare.length - dev, dev, sample },
    message: `${bare.length} lockfile entries (${split}) have no resolved URL and no integrity digest (not link, bundled, workspace or file:); npm install and npm ci fetch dev entries in CI too: ${sample.join(', ')}${bare.length > sample.length ? ', ...' : ''}`,
    remediation: 'Regenerate package-lock.json so each registry package carries resolved and a sha512 integrity.',
  });
}

function auditLockEntry(pkgKey, entry, rawText, filePath, findings, weakEntries, hostJudge) {
  if (!isPlainObject(entry) || entry.link === true || entry.inBundle === true || entry.bundled === true) return false;
  const resolved = typeof entry.resolved === 'string' ? entry.resolved.trim() : '';
  if (resolved.startsWith('file:')) return false;
  const line = findJsonKeyLine(rawText, pkgKey);
  if (resolved && /^http:\/\//i.test(resolved)) {
    findings.push(makeFinding('pkg-lockfile-integrity-tamper', {
      ecosystem: 'npm', file: filePath, line, package: pkgKey, evidence: { entry: pkgKey, issue: 'cleartext-http-resolved', resolved },
      message: `Lockfile entry "${pkgKey}" resolves over cleartext HTTP: ${resolved}`, remediation: 'Regenerate package-lock.json against an HTTPS registry and verify tarball digests.',
    }));
  }
  const gitRef = resolved || (typeof entry.version === 'string' ? entry.version.trim() : '');
  if (isCleartextGit(gitRef)) {
    findings.push(makeFinding('pkg-lockfile-integrity-tamper', {
      ecosystem: 'npm', file: filePath, line, package: pkgKey, evidence: { entry: pkgKey, issue: 'cleartext-git-transport', resolved: gitRef },
      message: `Lockfile entry "${pkgKey}" is pinned over cleartext git transport (${gitRef}); a commit pin over http:// or git:// can be rewritten in transit`, remediation: 'Pin the dependency over git+https or git+ssh.',
    }));
    return true;
  }
  const hostVerdict = hostJudge.judge(pkgKey.replace(/^.*node_modules\//, ''), resolved);
  if (hostVerdict) {
    const blocked = hostVerdict.standing === 'BLOCKED';
    findings.push(makeFinding(blocked ? 'pkg-lockfile-integrity-tamper' : 'pkg-lockfile-offregistry-host', {
      ecosystem: 'npm', file: filePath, line, package: pkgKey, evidence: { entry: pkgKey, issue: 'off-registry-resolved-host', host: hostVerdict.host, resolved },
      message: `Lockfile entry "${pkgKey}" resolves from ${hostVerdict.host}, which is not a declared registry${blocked ? ' while the rest of the lockfile uses the public registry (dependency confusion or lockfile injection)' : ''}`,
      remediation: 'Declare the registry in .npmrc/.yarnrc.yml if it is intended, otherwise regenerate the lockfile from the public registry.',
    }));
  }
  const integrity = typeof entry.integrity === 'string' ? entry.integrity.trim() : '';
  const kind = classifyIntegrity(integrity);
  if (kind === 'sha1-only') { weakEntries.push({ pkgKey, line }); return true; }
  if (kind === 'ok' || (!integrity && isSafeGitPin(gitRef))) return true;
  // Only a registry tarball (http/https resolved) or a git ref should carry integrity; no resolved URL means the lockfile has no evidence either way.
  if (!integrity && !hostOf(resolved) && !isGitRef(gitRef)) { hostJudge.unresolved.push(pkgKey); hostJudge.bare.push({ pkgKey, line, dev: entry.dev === true }); return false; }
  findings.push(makeFinding('pkg-lockfile-integrity-tamper', {
    ecosystem: 'npm', file: filePath, line, package: pkgKey, evidence: { entry: pkgKey, issue: integrity ? 'invalid-integrity-hash' : 'missing-integrity-hash', integrity: integrity || null },
    message: `Lockfile entry "${pkgKey}" is ${integrity ? 'using a malformed' : 'missing an'} integrity hash (expected sha256/sha384/sha512)`,
    remediation: 'Regenerate package-lock.json so every third-party package carries a sha512 integrity digest.',
  }));
  return true;
}

function scanPackageLock(input, opts = {}) {
  const options = typeof opts === 'string' ? { filePath: opts } : (isPlainObject(opts) ? opts : {});
  const filePath = options.filePath || options.filename || 'package-lock.json';
  const res = parseJsonInput(input, filePath);
  if (res.error) return notCheckedReport(res.error, { filePath, checkedEntries: 0 });
  const { parsed, rawText } = res;
  const findings = []; const weakEntries = []; let checkedEntries = 0;
  const hostJudge = createHostJudge(parsed, options.registryConfig || null);
  if (isPlainObject(parsed.packages)) {
    for (const [key, entry] of Object.entries(parsed.packages)) {
      if (/(?:^|\/)node_modules\//.test(key) && auditLockEntry(key, entry, rawText, filePath, findings, weakEntries, hostJudge)) checkedEntries += 1;
    }
  } else if (isPlainObject(parsed.dependencies)) {
    const walkV1 = (deps) => {
      for (const [name, entry] of Object.entries(deps)) {
        if (!isPlainObject(entry) || (typeof entry.version === 'string' && entry.version.startsWith('file:'))) continue;
        if (auditLockEntry(`node_modules/${name}`, entry, rawText, filePath, findings, weakEntries, hostJudge)) checkedEntries += 1;
        if (isPlainObject(entry.dependencies)) walkV1(entry.dependencies);
      }
    };
    walkV1(parsed.dependencies);
  } else {
    return notCheckedReport(`Lockfile ${filePath} has neither "packages" nor "dependencies"`, { filePath, checkedEntries: 0 });
  }
  if (weakEntries.length > 0) findings.push(weakHashFinding(weakEntries, filePath));
  if (hostJudge.bare.length > 0) findings.push(bareEntryFinding(hostJudge.bare, filePath));
  const report = summarizeReport(findings, { filePath, checkedEntries });
  report.summary.unresolvedEntries = hostJudge.unresolved.length;
  if (hostJudge.unjudged.length === 0) return report;
  const hostNotChecked = { check: 'lockfile-resolved-host', reason: (options.registryConfig && options.registryConfig.reason) || 'no registry config supplied', unjudged: hostJudge.unjudged.length };
  if (report.verdict !== 'PASSED') return { ...report, hostNotChecked };
  return { ...notCheckedReport(`Resolved host not judged: ${hostNotChecked.reason}`, { filePath, checkedEntries }), hostNotChecked };
}

function readFileNoFollowContained(filePath, realRoot, maxBytes) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'not-a-regular-file' };
    if (stat.size > maxBytes) return { error: `exceeds-${maxBytes}-bytes` };
    if (!isInsideRoot(realRoot, fs.realpathSync(filePath))) return { error: 'path-escapes-root' };
    return { content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { error: err && err.code === 'ELOOP' ? 'symlink-refused' : (err && err.code) || 'read-error' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}
const classifyTargetFile = (name) => {
  const low = name.toLowerCase();
  if (isUnjudgedLockfile(low)) return 'unjudged-lock';
  if (low === 'package-lock.json') return 'lockfile';
  return (low === 'package.json' || low === 'composer.json' || low === 'pyproject.toml' || /^requirements(?:[-_].+)?\.txt$/.test(low)) ? 'manifest' : null;
};
function scanSupplyChainDirectory(rootDir, opts = {}) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) return notCheckedReport('Invalid or empty root directory', { scannedFiles: [], skippedFiles: [] });
  let realRoot;
  try { realRoot = fs.realpathSync(rootDir); } catch (err) { return notCheckedReport(`Unreadable root directory (${err && err.code ? err.code : 'error'})`, { scannedFiles: [], skippedFiles: [] }); }
  const maxBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : DEFAULT_MAX_FILES;
  const scannedFiles = []; const skippedFiles = []; const findings = [];
  let manifestsScanned = 0; let lockfilesScanned = 0; const hostNotChecked = []; let unresolvedEntries = 0;
  const visitedDirs = new Set([realRoot]);
  const queue = [{ dir: realRoot, ancestors: [], depth: 0 }];
  while (queue.length > 0 && scannedFiles.length < maxFiles) {
    const { dir, ancestors, depth } = queue.shift();
    if (depth > maxDepth) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { skippedFiles.push({ file: ancestors.join('/') || '.', reason: (err && err.code) || 'readdir-error' }); continue; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (scannedFiles.length >= maxFiles) break;
      const full = path.join(dir, entry.name); const rel = [...ancestors, entry.name].join('/');
      if (entry.isSymbolicLink()) {
        if (classifyTargetFile(entry.name) || !isExcludedDirAt(ancestors, entry.name)) skippedFiles.push({ file: rel, reason: 'symlink-refused' });
        continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        let realSub;
        try { realSub = fs.realpathSync(full); } catch (err) { skippedFiles.push({ file: rel, reason: (err && err.code) || 'realpath-error' }); continue; }
        if (!isInsideRoot(realRoot, realSub)) { skippedFiles.push({ file: rel, reason: 'path-escapes-root' }); continue; }
        if (!visitedDirs.has(realSub)) { visitedDirs.add(realSub); queue.push({ dir: full, ancestors: [...ancestors, entry.name], depth: depth + 1 }); }
        continue;
      }
      const kind = entry.isFile() ? classifyTargetFile(entry.name) : null;
      if (!kind) continue;
      if (kind === 'unjudged-lock') { hostNotChecked.push({ check: 'lockfile-resolved-host', file: rel, reason: `${entry.name} resolved hosts are not parsed by this prover` }); continue; }
      const readRes = readFileNoFollowContained(full, realRoot, maxBytes);
      if (readRes.error) { skippedFiles.push({ file: rel, reason: readRes.error }); continue; }
      const report = kind === 'lockfile' ? scanPackageLock(readRes.content, { filePath: rel, registryConfig: readRegistryConfig(path.dirname(full), realRoot) }) : scanPackageManifest(readRes.content, { filePath: rel });
      if (report.verdict === 'NOT CHECKED') { skippedFiles.push({ file: rel, reason: report.reason || 'unparseable' }); continue; }
      scannedFiles.push(rel);
      if (kind === 'lockfile') lockfilesScanned += 1; else manifestsScanned += 1;
      findings.push(...report.findings); unresolvedEntries += report.summary.unresolvedEntries || 0;
    }
  }
  if (manifestsScanned === 0 && lockfilesScanned === 0) {
    return notCheckedReport('No supported package manifests or lockfiles found', { scannedFiles, skippedFiles, summaryExtra: { manifestsScanned: 0, lockfilesScanned: 0, skipped: skippedFiles.length } });
  }
  return withHostNotChecked(summarizeReport(findings, { scannedFiles, skippedFiles, summaryExtra: { manifestsScanned, lockfilesScanned, unresolvedEntries, skipped: skippedFiles.length } }), hostNotChecked);
}
module.exports = { PKG_SUPPLY_CHAIN_RULES, damerauLevenshtein, scanPackageManifest, scanPackageLock, scanSupplyChainDirectory };
