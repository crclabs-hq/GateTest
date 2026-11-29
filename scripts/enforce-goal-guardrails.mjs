#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { evaluateProofGates, readFileSafe } from './goal-guardrails-proof.mjs';

const require = createRequire(import.meta.url);
const DEFAULT_BASE_REFS = ['gluecron/main', 'origin/main', 'main', 'HEAD~1']; // retired-ok: git remote compatibility name
const IMMUTABLE_FILES = new Set([
  'CODEOWNERS', '.githooks/pre-push', 'scripts/enforce-goal-guardrails.mjs',
  'scripts/build-goal-proof.mjs', 'scripts/goal-guardrails-proof.mjs',
  'scripts/adversarial-verify.sh', 'scripts/adversarial-probes.mjs',
  'docs/ops/goal-guardrails.md', 'eslint.config.mjs',
  'packs/_sdk/pack-contract.js', 'docs/MASTER_BUILD_PLAN.md',
]);
const ZERO_TOUCH_PATTERNS = [
  /(^|\/)(?:stripe|billing|checkout|subscription)[^/]*$/i,
  /^website\/app\/(?:pricing|legal)\//,
  /^docs\/legal\//,
  /^LICENSE$/,
  /^website\/.+\.(?:css|scss|sass|less)$/i,
  /^website\/tailwind\.config\./,
  /^infra\//,
  /^scripts\/deploy\//,
  /(^|\/)\.env\.production(?:\.|$)/,
];
// Files a Zero-Touch-Authorized trailer can never cover: they stay governed by G4 and the owner (AGENTS.md section 3).
const NEVER_AUTHORIZABLE = new Set([
  'scripts/enforce-goal-guardrails.mjs', 'scripts/build-goal-proof.mjs', 'packs/_sdk/pack-contract.js',
  '.githooks/pre-push', 'CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS',
  'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'docs/handoff/LEDGER.json',
]);
const ZERO_TOUCH_KEY = 'Zero-Touch-Authorized';
const IMMUTABLE_KEY = 'Immutable-Change-Authorized';
const trailerRes = (key) => ({
  keyRe: new RegExp(`^${key}:`, 'i'),
  fullRe: new RegExp(`^${key}:[ \\t]+Craig[ \\t]+(\\d{4}-\\d{2}-\\d{2})[ \\t]+"([^"]*)"[ \\t]+files=(\\S+)[ \\t]*$`),
});
// Stripe API use in code outside a zero-touch file name: new/renamed files are checked whole, modified files by their added lines.
// Text matching only: a concatenated hostname or an aliased client is not detected.
const STRIPE_SCOPE_RE = /^(?:website|src|lib|bin|packages|scripts)\/.+\.[cm]?[jt]sx?$/;
const STRIPE_CALL_RES = [
  /(?<![\w$.])stripe\.[A-Za-z]+\.[A-Za-z]+/, /(?<![\w$.])stripe\.[A-Za-z]+\s*\(/,
  /(?<![\w$.])Stripe\.[A-Za-z]+\.[A-Za-z]+\s*\(/, /\bnew\s+Stripe\s*\(/,
  /\brequire\(\s*['"]stripe['"]\s*\)/, /\bfrom\s+['"]stripe['"]/, /\bimport\(\s*['"]stripe['"]\s*\)/,
  /api\.stripe\.com/, /checkout\/sessions/, /\bSTRIPE_API_KEY\b/, /\bSTRIPE_[A-Z_]*SECRET/,
];
const TRAILER_LINE_RE = /^[A-Za-z][A-Za-z0-9-]*:[ \t]*\S/;
const MIN_QUOTE_WORDS = 3;
const DAY_MS = 86400000;
const FORBIDDEN_SAAS_DEPS = [
  /^@sentry\//, /^sentry$/, /^dd-trace$/, /^datadog-/, /^newrelic$/,
  /^@segment\//, /^posthog-/, /^mixpanel$/, /^@amplitude\//, /^amplitude/,
  /^@bugsnag\//, /^bugsnag/, /^rollbar$/, /^@honeycombio\//, /^logrocket$/,
  /^launchdarkly-/, /^@launchdarkly\//, /^intercom-/, /^stripe$/,
];
const DETECTION_ENGINE_RE = /^(?:src\/(?:core|modules)\/|packs\/|scripts\/(?:cve-diff-|real-world-precision|calibrate-sovereign|run-unseen-repo|build-goal-proof|enforce-goal-guardrails|goal-guardrails-proof))/;
const TEST_WEAKEN_RE = /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/;
const BROAD_PRAGMA_RE = /\/\*\s*eslint-disable\s*\*\/|@ts-nocheck\b|@ts-ignore\b/;
const WORKFLOW_FAIL_OPEN_RE = /\bcontinue-on-error\s*:\s*true\b/i;
const SHELL_SWALLOW_RE = /\|\|\s*true\b|;\s*true\b|\bset\s+\+e\b/;
const EMPTY_CATCH_RE = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/;
const ENV_BYPASS_RE = /process\.env\.(?:SKIP_GUARDRAILS|BYPASS_GUARDRAILS|NO_GUARDRAILS|DISABLE_GUARDRAILS)\b/;
const CONFLICT_MARKER_RE = /^(?:<<<<<<< |=======$|>>>>>>> )/m;
const SECRET_PATTERNS = [
  new RegExp('-----BEGIN (?:(?:RSA|EC|OPENSSH|DSA|PGP) )?PRIVATE ' + 'KEY-----'),
  new RegExp('\\bAK' + 'IA[0-9A-Z]{16}\\b'),
  new RegExp('\\bsk_' + 'live_[0-9A-Za-z]{16,}\\b'),
];
const RETIRED_PATTERNS = [
  new RegExp('\\b' + ['cront', 'ech'].join('') + '(?:\\.ai)?\\b', 'i'),
  new RegExp('\\b' + ['hetz', 'ner'].join('') + '\\b', 'i'),
  new RegExp(['glue', 'cron'].join(''), 'i'),
];
const AST_IMPORTS_RE = /parse-index|ParseIndex|acorn|ast-|cfg-|tokenizePhp/;
const REGEX_SEC_RE = /SECURITY_PATTERNS|VULN_REGEX|new\s+RegExp\s*\(/;
const TEMP_FILE_RE = /(?:^|\/)(?:\.DS_Store|apply-[^/]+\.js|[^/]+\.(?:log|bak|orig|tmp))$/;
const MAX_FILE_LINES = 500;
const MAX_DIFF_ADDED = 2500;
const MAX_BINARY_BYTES = 1536 * 1024;
const MAX_BINARY_TOTAL_BYTES = 6 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8192;
const TEXT_EXT_RE = /(?:^|\/)[^./]+$|\.(?:js|mjs|cjs|jsx|ts|tsx|mts|cts|json|md|mdx|yml|yaml|toml|sh|bash|zsh|ps1|py|rb|go|java|kt|rs|php|c|h|cpp|cs|swift|sql|css|scss|html|svg|xml|txt)$/i;
const MAX_CHANGED_FILES = 40;

function parseArgs(argv) {
  const opts = { mode: 'local', base: null, proof: 'artifacts/goal-proof.json', requireSubtraction: false, noProof: false, cwd: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--mode=')) opts.mode = a.slice(7);
    else if (a === '--mode' && argv[i + 1]) opts.mode = argv[++i];
    else if (a.startsWith('--base=')) opts.base = a.slice(7);
    else if (a === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (a.startsWith('--proof=')) opts.proof = a.slice(8);
    else if (a === '--proof' && argv[i + 1]) opts.proof = argv[++i];
    else if (a.startsWith('--cwd=')) opts.cwd = path.resolve(a.slice(6));
    else if (a === '--cwd' && argv[i + 1]) opts.cwd = path.resolve(argv[++i]);
    else if (a === '--require-subtraction') opts.requireSubtraction = true;
    else if (a === '--no-proof') opts.noProof = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (opts.mode !== 'local' && opts.mode !== 'ci') throw new Error(`Invalid --mode "${opts.mode}" (expected local|ci)`);
  return opts;
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tryGit(cwd, args) {
  try { return { ok: true, out: git(cwd, args) }; } catch (err) { return { ok: false, error: err && err.message ? err.message : String(err) }; }
}

function resolveBaseRef(cwd, explicitBase) {
  if (explicitBase) {
    if (!tryGit(cwd, ['rev-parse', '--verify', `${explicitBase}^{commit}`]).ok) {
      throw new Error(`Explicit --base ref "${explicitBase}" could not be resolved`);
    }
    return explicitBase;
  }
  for (const ref of DEFAULT_BASE_REFS) {
    if (tryGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]).ok) return ref;
  }
  throw new Error('Could not resolve a base ref (tried default remote/main/HEAD~1)');
}

function collectDiffLines(diffText, prefix, headerPrefix) {
  const byFile = new Map();
  let cur = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith(`${headerPrefix} `)) {
      const target = line.slice(headerPrefix.length + 1);
      cur = target === '/dev/null' ? null : target.replace(/^[ab]\//, '');
      if (cur && !byFile.has(cur)) byFile.set(cur, []);
      continue;
    }
    if (cur && line.startsWith(prefix) && !line.startsWith(headerPrefix)) byFile.get(cur).push(line.slice(1));
  }
  return byFile;
}

const isTestFile = (rel) => rel.startsWith('tests/') || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);

function readTextSafe(filePath) {
  const buf = readFileSafe(filePath);
  return buf ? buf.toString('utf8') : null;
}

const countLines = (text) => text.split(/\r?\n/).length;

/** Line count of a file at the base commit: { state: 'new' } when the path is not in base, { state: 'read', lines },
 *  or { state: 'unreadable' } (NOT CHECKED, which the caller treats as BLOCKED). A NUL in the first 8000 bytes is binary. */
function baseLineCount(cwd, baseSha, rel) {
  const exists = tryGit(cwd, ['cat-file', '-e', `${baseSha}:${rel}`]);
  if (!exists.ok) {
    const tree = tryGit(cwd, ['ls-tree', baseSha, '--', rel]);
    return tree.ok && !tree.out ? { state: 'new' } : { state: 'unreadable' };
  }
  try {
    const buf = execFileSync('git', ['show', `${baseSha}:${rel}`], { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
    // A base that was binary has no line count: the text file at head is judged as new.
    if (buf.subarray(0, 8000).includes(0)) return { state: 'new' };
    return { state: 'read', lines: countLines(buf.toString('utf8')) };
  } catch (err) { return { state: 'unreadable', error: err.message }; }
}

function callsStripe(src) {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split(/\r?\n/).filter((l) => !/^\s*(?:\/\/|\*)/.test(l)).join('\n');
  return STRIPE_CALL_RES.some((re) => re.test(code));
}

/** Owner sign-off trailers from the PR range. Only a line in the final paragraph of a commit message counts
 *  (mid-prose lines are ignored). A malformed trailer is an error, never skipped. */
function parseSignoffTrailers(cwd, baseSha, key, forbiddenFiles) {
  const { keyRe: TRAILER_KEY_RE, fullRe: TRAILER_RE } = trailerRes(key);
  const grants = new Map();
  const errors = [];
  const ignored = [];
  const log = tryGit(cwd, ['log', '--format=%H%x01%ct%x01%B%x00', `${baseSha}..HEAD`]);
  if (!log.ok) return { grants, errors: [`Cannot read the commit range for ${key} trailers: ${log.error}`] };
  for (const entry of log.out.split('\0')) {
    const [sha, ct, ...rest] = entry.split('\x01');
    if (!sha || !sha.trim()) continue;
    const paragraphs = rest.join('\x01').trim().split(/\r?\n[ \t]*\r?\n/);
    // The trailer block is the run of trailer-only paragraphs at the end (never the subject); prose ends it.
    let start = paragraphs.length;
    while (start > 1 && paragraphs[start - 1].split(/\r?\n/).every((l) => TRAILER_LINE_RE.test(l))) start -= 1;
    const blockLines = paragraphs.slice(start).join('\n').split(/\r?\n/);
    for (const line of paragraphs.slice(0, start).join('\n').split(/\r?\n/)) {
      if (TRAILER_KEY_RE.test(line)) ignored.push(`a ${key} line in ${sha.slice(0, 9)} was ignored: it must sit in the trailing trailer block`);
    }
    const committed = Number(ct) * 1000;
    for (const text of blockLines) {
      if (!TRAILER_KEY_RE.test(text)) continue;
      const bad = (why) => errors.push(`Malformed ${key} trailer (${why}): ${text.trim().slice(0, 120)}`);
      const m = TRAILER_RE.exec(text);
      if (!m) { bad('expected: Craig YYYY-MM-DD "<exact words>" files=<path>[,<path>...]'); continue; }
      const [, date, quote, list] = m;
      const parsed = new Date(`${date}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) { bad('invalid date'); continue; }
      if (!Number.isFinite(committed) || parsed.getTime() > committed + DAY_MS) { bad('date is after the commit date'); continue; }
      if (quote.trim().split(/\s+/).filter(Boolean).length < MIN_QUOTE_WORDS) { bad(`quote must be at least ${MIN_QUOTE_WORDS} words`); continue; }
      const files = list.split(',');
      const invalid = files.find((f) => !f || /[*?[\]{}]/.test(f) || f.endsWith('/') || f.startsWith('/') || f.includes('..')
        || (fs.existsSync(path.join(cwd, f)) && fs.statSync(path.join(cwd, f)).isDirectory()));
      if (invalid !== undefined) { bad(`files must be exact file paths, no globs or directories: "${invalid}"`); continue; }
      const forbidden = files.find((f) => forbiddenFiles.has(f));
      if (forbidden) { bad(`cannot authorise governance file ${forbidden}`); continue; }
      for (const f of files) grants.set(f, { date, quote });
    }
  }
  return { grants, errors, ignored };
}

function listUserPackIds(cwd) {
  const packsDirPath = path.resolve(cwd, 'packs');
  let entries = [];
  try {
    entries = fs.readdirSync(packsDirPath, { withFileTypes: true });
  } catch (err) {
    entries = err && err.code === 'ENOENT' ? [] : [];
  }
  return entries
    .filter((e) => !e.name.startsWith('.') && e.name !== '_sdk' && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => e.name);
}

function checkGuardrails(opts) {
  const cwd = opts.cwd;
  const results = [];
  const record = (id, status, reasons = []) => results.push({ id, status, reasons });

  const baseRef = resolveBaseRef(cwd, opts.base);
  const mb = tryGit(cwd, ['merge-base', baseRef, 'HEAD']);
  const baseSha = mb.ok && mb.out ? mb.out : baseRef;
  const headSha = git(cwd, ['rev-parse', 'HEAD']);
  const branchRes = tryGit(cwd, ['symbolic-ref', '--short', 'HEAD']);
  const branch = branchRes.ok ? branchRes.out : 'DETACHED';

  const proofFull = path.isAbsolute(opts.proof) ? opts.proof : path.join(cwd, opts.proof);
  const proofRel = (path.isAbsolute(opts.proof) ? path.relative(cwd, opts.proof) : opts.proof).split(path.sep).join('/');
  const changed = [];
  for (const row of git(cwd, ['diff', '--name-status', baseSha]).split(/\r?\n/).filter(Boolean)) {
    const parts = row.split('\t');
    const file = (parts[2] || parts[1] || '').split(path.sep).join('/');
    if (file && file !== proofRel) changed.push({ code: parts[0], file, baseFile: parts[0].startsWith('R') || parts[0].startsWith('C') ? parts[1] : file });
  }
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard'])
    .split(/\r?\n/).filter((f) => f && f !== proofRel && !f.startsWith('artifacts/'));
  const diffText = git(cwd, ['diff', '-U0', baseSha]);
  const addedByFile = collectDiffLines(diffText, '+', '+++');
  const removedByFile = collectDiffLines(diffText, '-', '---');
  const allFiles = [...new Set([...changed.map((c) => c.file), ...untracked])];
  const totalRemoved = [...removedByFile.values()].reduce((acc, arr) => acc + arr.length, 0);
  const totalAdded = [...addedByFile.values()].reduce((acc, arr) => acc + arr.length, 0);
  const netLocDelta = totalAdded - totalRemoved;
  const userPackIds = listUserPackIds(cwd);
  const hasUserPacks = userPackIds.length > 0;
  const touchedDetectionEngine = allFiles.some((f) => DETECTION_ENGINE_RE.test(f));

  const proofEval = evaluateProofGates({
    cwd, headSha, mode: opts.mode, noProof: opts.noProof, proofRel, proofPath: proofFull,
    netLocDelta, touchedDetectionEngine, hasUserPacks, userPackIds,
  });

  // G1:ZERO-TOUCH (a recorded owner sign-off trailer may authorise exact files; AGENTS.md section 3)
  const g1Named = allFiles.filter((f) => ZERO_TOUCH_PATTERNS.some((re) => re.test(f)));
  const wholeFile = new Set([...changed.filter((c) => c.code === 'A' || c.code.startsWith('R')).map((c) => c.file), ...untracked]);
  const g1Stripe = allFiles.filter((f) => !g1Named.includes(f) && !NEVER_AUTHORIZABLE.has(f) && STRIPE_SCOPE_RE.test(f) && !isTestFile(f)
    && callsStripe(wholeFile.has(f) ? readTextSafe(path.join(cwd, f)) || '' : (addedByFile.get(f) || []).join('\n')));
  const trailers = parseSignoffTrailers(cwd, baseSha, ZERO_TOUCH_KEY, NEVER_AUTHORIZABLE);
  const g1Blocked = [...trailers.errors];
  const g1Granted = [];
  for (const f of [...g1Named, ...g1Stripe]) {
    const grant = trailers.grants.get(f);
    if (grant) { g1Granted.push(`Owner-authorized (Craig ${grant.date}) ${f}: "${grant.quote}"`); continue; }
    g1Blocked.push(g1Stripe.includes(f) ? `New file or added lines call the Stripe API (zero-touch billing code): ${f}` : `Zero-touch zone modified: ${f}`);
  }
  if (g1Blocked.length) record('G1:ZERO-TOUCH', 'BLOCKED', [...g1Blocked, ...new Set(trailers.ignored)]);
  else record('G1:ZERO-TOUCH', g1Granted.length ? 'PASSED (owner-authorized)' : 'PASSED', g1Granted);

  // G2:SELF-SUFFICIENT
  const g2 = [];
  for (const f of allFiles.filter((p) => p === 'package.json' || p.endsWith('/package.json'))) {
    const raw = readTextSafe(path.join(cwd, f));
    if (raw === null) continue;
    let curPkg;
    try { curPkg = JSON.parse(raw); } catch (err) { g2.push(`${f}: invalid JSON (${err.message})`); continue; }
    let basePkg = {};
    const prev = tryGit(cwd, ['show', `${baseSha}:${f}`]);
    if (prev.ok && prev.out) { try { basePkg = JSON.parse(prev.out); } catch (err) { basePkg = err ? {} : {}; } }
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const prevDeps = new Set(Object.keys(basePkg[field] || {}));
      for (const dep of Object.keys(curPkg[field] || {})) {
        if (!prevDeps.has(dep) && FORBIDDEN_SAAS_DEPS.some((re) => re.test(dep))) {
          g2.push(`${f} (${field}): forbidden SaaS/telemetry dependency added "${dep}"`);
        }
      }
    }
  }
  record('G2:SELF-SUFFICIENT', g2.length ? 'BLOCKED' : 'PASSED', g2);

  // G3:EXTERNAL-ORACLE
  record('G3:EXTERNAL-ORACLE', proofEval.g3.status, proofEval.g3.reasons);

  // G4:IMMUTABLE
  // An Immutable-Change-Authorized trailer releases only the immutable files it lists by exact path;
  // the test-weakening and broad-pragma checks below are never releasable.
  const immutableSignoff = parseSignoffTrailers(cwd, baseSha, IMMUTABLE_KEY, new Set());
  const g4 = [...immutableSignoff.errors];
  const g4Granted = [];
  for (const f of allFiles.filter((p) => IMMUTABLE_FILES.has(p))) {
    const grant = immutableSignoff.grants.get(f);
    if (grant) { g4Granted.push(`Owner-authorized (Craig ${grant.date}) ${f}: "${grant.quote}"`); continue; }
    g4.push(`Immutable governance file modified: ${f}`);
  }
  for (const [f, lines] of addedByFile.entries()) {
    if (isTestFile(f)) {
      const hit = lines.find((l) => TEST_WEAKEN_RE.test(l));
      if (hit) g4.push(`${f}: test skip/only weakens verification ("${hit.trim().slice(0, 60)}")`);
    } else if (/\.[cm]?[jt]sx?$/.test(f)) {
      const hit = lines.find((l) => BROAD_PRAGMA_RE.test(l));
      if (hit) g4.push(`${f}: broad lint/type suppression pragma added ("${hit.trim().slice(0, 60)}")`);
    }
  }
  if (g4.length) record('G4:IMMUTABLE', 'BLOCKED', [...g4, ...new Set(immutableSignoff.ignored)]);
  else record('G4:IMMUTABLE', g4Granted.length ? 'PASSED (owner-authorized)' : 'PASSED', g4Granted);

  // G5:NO-REGEX-SECURITY
  const g5 = [];
  for (const c of changed) {
    if (c.code !== 'A' || !/^src\/(?:modules|core)\/[^/]+\.js$/.test(c.file)) continue;
    const src = readTextSafe(path.join(cwd, c.file));
    if (src === null) continue;
    if (REGEX_SEC_RE.test(src) && !AST_IMPORTS_RE.test(src)) {
      g5.push(`${c.file}: new security/core module introduces regex patterns without shared AST/CFG parser`);
    }
  }
  record('G5:NO-REGEX-SECURITY', g5.length ? 'BLOCKED' : 'PASSED', g5);

  // G6:RULE-STANDING
  const g6 = [];
  if (allFiles.includes('website/app/data/rule-standing.json')) {
    const raw = readTextSafe(path.join(cwd, 'website/app/data/rule-standing.json'));
    if (raw !== null) {
      try {
        const ledger = JSON.parse(raw);
        for (const r of ledger.rules || []) {
          if (r.standing !== 'proven') continue;
          const fpRate = r.n > 0 ? r.fp / r.n : 1;
          if (r.n < 20 || r.lowerBound < 0.95 || r.controlPair !== true || fpRate > 0.05) {
            g6.push(`Rule "${r.ruleId}" marked proven violates standing floor (n=${r.n}, fp=${r.fp}, lb=${r.lowerBound})`);
          }
        }
      } catch (err) { g6.push(`rule-standing.json invalid JSON: ${err.message}`); }
    }
  }
  record('G6:RULE-STANDING', g6.length ? 'BLOCKED' : 'PASSED', g6);

  // G7:SUBTRACTION
  const g7 = opts.requireSubtraction && totalRemoved === 0 ? ['--require-subtraction set but diff removes 0 lines'] : [];
  g7.push(...proofEval.g7Reasons);
  record('G7:SUBTRACTION', g7.length ? 'BLOCKED' : 'PASSED', g7);

  // G8:FAIL-CLOSED
  const g8 = [];
  for (const [f, lines] of addedByFile.entries()) {
    const isYaml = /\.ya?ml$/i.test(f);
    const isShell = /\.sh$/i.test(f) || f.startsWith('.githooks/');
    const isJs = /\.[cm]?[jt]sx?$/.test(f);
    for (const l of lines) {
      if (isYaml && WORKFLOW_FAIL_OPEN_RE.test(l)) { g8.push(`${f}: fail-open continue-on-error: true`); break; }
      if ((isShell || isYaml) && SHELL_SWALLOW_RE.test(l) && !/^\s*#/.test(l)) { g8.push(`${f}: shell error swallow ("${l.trim().slice(0, 60)}")`); break; }
      if (isJs && !isTestFile(f) && EMPTY_CATCH_RE.test(l)) { g8.push(`${f}: empty catch block swallows errors`); break; }
      if (isJs && ENV_BYPASS_RE.test(l)) { g8.push(`${f}: environment bypass for guardrails`); break; }
    }
  }
  record('G8:FAIL-CLOSED', g8.length ? 'BLOCKED' : 'PASSED', g8);

  // G9:ISOLATED-SCOPE
  const g9 = [];
  const topDomains = new Set(allFiles.map((f) => f.split('/')[0]).filter(Boolean));
  if (topDomains.size > 6) g9.push(`Change spans ${topDomains.size} top-level domains (${[...topDomains].join(', ')})`);
  for (const f of allFiles) { if (TEMP_FILE_RE.test(f)) g9.push(`Unrelated temp/scratch file in working tree: ${f}`); }
  record('G9:ISOLATED-SCOPE', g9.length ? 'BLOCKED' : 'PASSED', g9);

  // G10:DEAF-SCANNER, G10:PRECISION-GATE, G10:CVE-RECALL
  record('G10:DEAF-SCANNER', proofEval.g10Deaf.status, proofEval.g10Deaf.reasons);
  const g10 = [...proofEval.g10PrecisionReasons];
  const addedModules = changed.filter((c) => c.code === 'A' && /^src\/modules\/[^/]+\.js$/.test(c.file));
  if (addedModules.length > 0 && !allFiles.some((f) => f.startsWith('tests/'))) {
    g10.push(`Added module(s) [${addedModules.map((m) => m.file).join(', ')}] without control-pair tests in tests/`);
  }
  for (const l of addedByFile.get('src/core/rule-standing.js') || []) {
    const m = /const\s+PROVEN_BOUND\s*=\s*([0-9.]+)/.exec(l);
    if (m && Number(m[1]) < 0.95) g10.push(`PROVEN_BOUND lowered below 0.95 (${m[1]})`);
    const j = /const\s+MIN_JUDGED\s*=\s*(\d+)/.exec(l);
    if (j && Number(j[1]) < 20) g10.push(`MIN_JUDGED lowered below 20 (${j[1]})`);
  }
  record('G10:PRECISION-GATE', g10.length ? 'BLOCKED' : 'PASSED', g10);
  record('G10:CVE-RECALL', proofEval.g10Cve.status, proofEval.g10Cve.reasons);

  // G11:PR-SIZE
  const g11 = [];
  const g11Advisory = [];
  const changedBaseOf = new Map(changed.filter((c) => c.code !== 'A').map((c) => [c.file, c.baseFile]));
  const nonLockFiles = allFiles.filter((f) => !f.endsWith('package-lock.json'));
  if (nonLockFiles.length > MAX_CHANGED_FILES) g11.push(`Too many changed files (${nonLockFiles.length} > ${MAX_CHANGED_FILES})`);
  if (totalAdded > MAX_DIFF_ADDED) g11.push(`Diff too large (+${totalAdded} lines > ${MAX_DIFF_ADDED})`);
  const numstatBinary = new Set();
  const numstat = tryGit(cwd, ['diff', '--numstat', baseSha]);
  for (const row of numstat.ok ? numstat.out.split(/\r?\n/) : []) {
    const [add, del, ...rest] = row.split('\t');
    if (add === '-' && del === '-') numstatBinary.add(rest.join('\t').split(' => ').pop().replace(/[{}]/g, ''));
  }
  const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
  let binaryTotal = 0;
  for (const f of nonLockFiles) {
    const buf = readFileSafe(path.join(cwd, f));
    if (buf === null) continue;
    // A known text/source extension (or none) is never binary: a NUL byte there is itself a defect, so a
    // leading NUL cannot hide a long file from the line limit. Anything else is binary on numstat "-" or a NUL in the first 8 KB.
    if (TEXT_EXT_RE.test(f)) {
      if (buf.includes(0)) { g11.push(`${f}: NUL byte in a text/source file`); continue; }
    } else if (numstatBinary.has(f) || buf.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      binaryTotal += buf.length;
      if (buf.length > MAX_BINARY_BYTES) g11.push(`${f}: binary file is ${kb(buf.length)} (limit ${kb(MAX_BINARY_BYTES)})`);
      continue;
    }
    if (f.endsWith('.json')) continue;
    const lineCount = countLines(buf.toString('utf8'));
    if (lineCount <= MAX_FILE_LINES) continue;
    // Ratchet: a file over the limit blocks when new, grown, or newly over; a legacy file touched without growth is advisory.
    const base = changedBaseOf.has(f) ? baseLineCount(cwd, baseSha, changedBaseOf.get(f)) : { state: 'new' };
    if (base.state === 'new') g11.push(`${f} exceeds ${MAX_FILE_LINES} lines (${lineCount}): new file`);
    else if (base.state === 'unreadable') g11.push(`${f}: NOT CHECKED, base size unreadable (head ${lineCount} lines); failing closed`);
    else if (base.lines <= MAX_FILE_LINES) g11.push(`${f} crosses ${MAX_FILE_LINES} lines (base ${base.lines} -> head ${lineCount})`);
    else if (lineCount > base.lines) g11.push(`${f} is a legacy >${MAX_FILE_LINES}L file that grew (base ${base.lines} -> head ${lineCount})`);
    else g11Advisory.push(`legacy >${MAX_FILE_LINES}L file touched without growth: ${f} (base ${base.lines} -> head ${lineCount})`);
  }
  if (binaryTotal > MAX_BINARY_TOTAL_BYTES) g11.push(`Binary files total ${kb(binaryTotal)} (limit ${kb(MAX_BINARY_TOTAL_BYTES)})`);
  record('G11:PR-SIZE', g11.length ? 'BLOCKED' : 'PASSED', [...g11, ...g11Advisory.map((a) => `advisory: ${a}`)]);

  // G12:GIT-HYGIENE
  const g12 = [];
  if (opts.mode === 'local' && branch === 'main') g12.push('Refusing to operate directly on main branch');
  for (const f of allFiles) {
    if (f === 'node_modules' || /(^|\/)\.env$/.test(f)) g12.push(`Forbidden tracked artifact: ${f}`);
    const text = readTextSafe(path.join(cwd, f));
    if (text !== null && CONFLICT_MARKER_RE.test(text)) g12.push(`${f}: unresolved git conflict markers`);
  }
  for (const [f, lines] of addedByFile.entries()) {
    if (!isTestFile(f) && lines.some((l) => SECRET_PATTERNS.some((re) => re.test(l)))) g12.push(`${f}: potential secret literal in diff`);
  }
  record('G12:GIT-HYGIENE', g12.length ? 'BLOCKED' : 'PASSED', g12);

  // G13:PROOF-ARTIFACT
  record('G13:PROOF-ARTIFACT', proofEval.g13.status, proofEval.g13.reasons);

  // G14:CLEAN-CODE
  const g14 = [];
  for (const [f, lines] of addedByFile.entries()) {
    const checkCode = /\.[cm]?[jt]sx?$/.test(f) && !isTestFile(f);
    const checkLiving = !f.startsWith('tests/') && !f.startsWith('docs/HISTORY') && !f.startsWith('docs/proofs/') && !f.startsWith('config/');
    for (const l of lines) {
      if (checkCode && /^\s*debugger\s*;?\s*$/.test(l)) { g14.push(`${f}: debugger statement left in code`); break; }
      if (checkCode && /\/\/\s*(?:TODO|FIXME|XXX|HACK):/.test(l)) { g14.push(`${f}: unfinished marker left in code`); break; }
      if (checkLiving && !/retired-ok/i.test(l) && RETIRED_PATTERNS.some((re) => re.test(l))) {
        g14.push(`${f}: retired host/vendor name without retired-ok marker`); break;
      }
    }
  }
  record('G14:CLEAN-CODE', g14.length ? 'BLOCKED' : 'PASSED', g14);

  // G15:PACK-CONTRACT
  const g15 = [];
  const packContractPath = path.resolve(cwd, 'packs/_sdk/pack-contract.js');
  let packContractMod = null;
  try {
    packContractMod = require(packContractPath);
  } catch (err) {
    const isMissingContract = Boolean(
      err && err.code === 'MODULE_NOT_FOUND'
      && (!Array.isArray(err.requireStack) || err.requireStack[0] !== packContractPath),
    );
    if (!isMissingContract) {
      g15.push(`Failed to load packs/_sdk/pack-contract.js: ${err && err.message ? err.message : String(err)}`);
    }
  }
  if (packContractMod && typeof packContractMod.validateAllPacks === 'function') {
    const packAudit = packContractMod.validateAllPacks(cwd);
    if (!packAudit.ok) g15.push(...packAudit.violations);
  } else if (g15.length === 0 && hasUserPacks) {
    g15.push('packs/ contains revenue packs but packs/_sdk/pack-contract.js is missing');
  }
  g15.push(...proofEval.g15FreezeReasons);
  record('G15:PACK-CONTRACT', g15.length ? 'BLOCKED' : 'PASSED', g15);

  return { ok: results.every((r) => r.status !== 'BLOCKED'), mode: opts.mode, baseRef, changedCount: allFiles.length, results };
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`enforce-goal-guardrails: ${err.message}\n`); process.exit(2); }
  let report;
  try { report = checkGuardrails(opts); } catch (err) { process.stderr.write(`enforce-goal-guardrails: FATAL: ${err.message}\n`); process.exit(1); }
  for (const r of report.results) {
    process.stdout.write(`[${r.status === 'PASSED' ? 'PASS' : r.status}] ${r.id}\n`);
    for (const reason of r.reasons) process.stdout.write(`  - ${reason}\n`);
  }
  if (!report.ok) {
    const failedIds = report.results.filter((r) => r.status === 'BLOCKED').map((r) => r.id).join(', ');
    process.stderr.write(`Goal guardrails BLOCKED (${failedIds})\n`);
    process.exit(1);
  }
  process.stdout.write(`Goal guardrails PASSED (mode=${report.mode}, base=${report.baseRef}, files=${report.changedCount})\n`);
}

main();
