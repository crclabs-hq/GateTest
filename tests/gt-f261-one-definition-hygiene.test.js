'use strict';

// =============================================================================
// [GT-F.261] One-definition hygiene & hosted git isolation control-pair guard
// (KIs 197, 198):
//   1. Single-definition ratchet across src/, lib/, and website/app/ for:
//        - defaultFetchStripeObject  (canonical: website/app/lib/full-report-auth-core.js)
//        - classifyProviderReply     (canonical: website/app/lib/paid-checkout-lookup.js)
//        - HOSTED_UNSAFE_MODULES     (canonical runtime: src/core/hosted-mode.js;
//                                     sole static mirror: website/app/legal/_facts.js)
//      Uses real acorn AST parsing for JS/CJS/MJS files and masked-source
//      scanning (src/core/source-strip.js) for TS/TSX/JSX files, with zero
//      silent skips and planted-duplicate negative controls proving a second
//      definition fails the guard.
//   2. Real git subprocess control pair for GIT_CONFIG_NOSYSTEM=1 and
//      GIT_CONFIG_GLOBAL=/dev/null proving hostedGitEnv isolates git from
//      planted GIT_CONFIG_SYSTEM / GIT_CONFIG_GLOBAL fsmonitor & alias configs
//      while raw unscrubbed env reads and executes them, plus verification of
//      every hosted git environment builder across src/ and website/app/.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const acorn = require('acorn');

const { stripStringsAndComments } = require('../src/core/source-strip');
const hostedMode = require('../src/core/hosted-mode');
const { hostedGitEnv, gitSync } = hostedMode;
const BaseModule = require('../src/modules/base-module');
const { sandboxGitEnv } = require('../src/core/suite-env');
const cliRunner = require('../website/app/lib/cli-engine-runner');
const cliParity = require('../src/core/cli-hosted-parity');
const legalFacts = require('../website/app/legal/_facts');
const scanGitHardening = require('../website/app/lib/scan-git-hardening');
const fullReportAuthCore = require('../website/app/lib/full-report-auth-core');
const paidCheckoutLookup = require('../website/app/lib/paid-checkout-lookup');
const { recordSpawns } = require('./helpers/hosted-git-probe');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const SCAN_ROOTS = ['src', 'lib', 'website/app'];
const SOURCE_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const JS_AST_EXT_RE = /\.[cm]?js$/;
const SKIP_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'coverage']);

function listSourceFiles(relRoot) {
  const absRoot = path.join(ROOT, relRoot);
  if (!fs.existsSync(absRoot)) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_EXT_RE.test(entry.name)) out.push(full);
    }
  };
  walk(absRoot);
  return out.sort();
}

function toPosixRel(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join('/');
}

function parseJsAst(source) {
  const opts = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true, locations: true };
  try {
    return acorn.parse(source, { ...opts, sourceType: 'module' });
  } catch {
    try {
      return acorn.parse(source, { ...opts, sourceType: 'script' });
    } catch {
      return null;
    }
  }
}

function isRequireExpression(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'MemberExpression') return isRequireExpression(node.object);
  return node.type === 'CallExpression' && Boolean(node.callee && node.callee.type === 'Identifier' && node.callee.name === 'require');
}

function isDefinitionRhs(node) {
  if (!node || typeof node !== 'object' || isRequireExpression(node)) return false;
  const isLiteralDef = node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression'
    || node.type === 'ArrayExpression';
  const isFrozenArray = node.type === 'CallExpression'
    && Boolean(node.callee && node.callee.type === 'MemberExpression'
      && node.callee.object && node.callee.object.name === 'Object'
      && node.callee.property && node.callee.property.name === 'freeze'
      && Array.isArray(node.arguments) && node.arguments[0] && node.arguments[0].type === 'ArrayExpression');
  return isLiteralDef || isFrozenArray;
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, visitor);
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

function lineAtOffset(source, index) {
  return source.slice(0, index).split('\n').length;
}

/**
 * Find every local definition of `symbolName` in `source`.
 * Parses plain JS/CJS/MJS with acorn AST; falls back to offset-preserving
 * masked-source matching (stripStringsAndComments) for TS/TSX/JSX.
 * Returns { mode: 'ast'|'masked', hits: Array<{ line: number, kind: string }> }.
 */
function findSymbolDefinitions(source, symbolName, filePath = 'inline.js') {
  const hits = [];
  if (JS_AST_EXT_RE.test(filePath)) {
    const ast = parseJsAst(source);
    if (ast) {
      walkAst(ast, (node) => {
        if (node.type === 'FunctionDeclaration' && node.id && node.id.name === symbolName) {
          hits.push({ line: node.loc.start.line, kind: 'FunctionDeclaration' });
        } else if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier'
          && node.id.name === symbolName && isDefinitionRhs(node.init)) {
          hits.push({ line: node.loc.start.line, kind: `VariableDeclarator:${node.init.type}` });
        } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'MemberExpression'
          && !node.left.computed && node.left.property && node.left.property.name === symbolName
          && isDefinitionRhs(node.right)) {
          hits.push({ line: node.loc.start.line, kind: `AssignmentExpression:${node.right.type}` });
        }
      });
      return { mode: 'ast', hits };
    }
  }

  const masked = stripStringsAndComments(source);
  const esc = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const arrowRhs = `(?:async\\s*)?(?:<[^>]*>\\s*)?\\([^)]*\\)(?:\\s*:\\s*[^=;\\n]+?)?\\s*=>`;
  const patterns = [
    { kind: 'function', re: new RegExp(`\\b(?:async\\s+)?function\\s+${esc}\\s*(?:<[^>]*>\\s*)?\\(`, 'g') },
    { kind: 'variable', re: new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::[^=]+)?=\\s*(?:(?:async\\s+)?function\\b|${arrowRhs}|(?:async\\s+)?[A-Za-z_$][\\w$]*\\s*=>|(?:Object\\.freeze\\s*\\(\\s*)?\\[)`, 'g') },
    { kind: 'assignment', re: new RegExp(`\\.\\s*${esc}\\s*=\\s*(?:(?:async\\s+)?function\\b|${arrowRhs}|(?:Object\\.freeze\\s*\\(\\s*)?\\[)`, 'g') },
  ];
  for (const { kind, re } of patterns) {
    let m;
    while ((m = re.exec(masked)) !== null) {
      hits.push({ line: lineAtOffset(source, m.index), kind });
    }
  }
  return { mode: 'masked', hits };
}

/**
 * Audit a map of `{ relPath -> sourceText }` for single-definition compliance.
 * Fails (ok: false) if the canonical file is missing its definition or if ANY
 * other non-allowlisted file defines `symbolName`.
 */
function auditSingleDefinition(filesByRel, symbolName, canonicalFile, allowedMirrors = []) {
  const allowed = new Set([canonicalFile, ...allowedMirrors]);
  const definitions = [];
  const unexpected = [];
  let astCount = 0;
  let maskedCount = 0;

  for (const [relPath, source] of filesByRel.entries()) {
    const res = findSymbolDefinitions(source, symbolName, relPath);
    if (res.mode === 'ast') astCount += 1;
    else maskedCount += 1;
    if (res.hits.length > 0) {
      definitions.push({ file: relPath, hits: res.hits });
      if (!allowed.has(relPath)) unexpected.push({ file: relPath, hits: res.hits });
    }
  }

  const canonicalEntry = definitions.find((d) => d.file === canonicalFile);
  const ok = Boolean(canonicalEntry && canonicalEntry.hits.length === 1 && unexpected.length === 0);
  return { ok, definitions, unexpected, scanned: filesByRel.size, astCount, maskedCount };
}

function loadRepoSources() {
  const map = new Map();
  for (const root of SCAN_ROOTS) {
    for (const abs of listSourceFiles(root)) {
      map.set(toPosixRel(abs), fs.readFileSync(abs, 'utf8'));
    }
  }
  return map;
}

describe('[GT-F.261] One-definition ratchet across src/, lib/, and website/app/ (KI 198)', () => {
  const repoSources = loadRepoSources();

  it('scans a substantial JS/TS corpus via acorn AST + masked source with zero empty scan', () => {
    assert.ok(repoSources.size > 100, `expected >100 source files across ${SCAN_ROOTS.join(', ')}, got ${repoSources.size}`);
    const probe = auditSingleDefinition(repoSources, 'defaultFetchStripeObject', 'website/app/lib/full-report-auth-core.js');
    assert.ok(probe.astCount > 100, `expected >100 files parsed via acorn AST, got ${probe.astCount}`);
    assert.equal(probe.astCount + probe.maskedCount, repoSources.size);
  });

  it('defaultFetchStripeObject has exactly ONE definition in website/app/lib/full-report-auth-core.js', () => {
    const res = auditSingleDefinition(repoSources, 'defaultFetchStripeObject', 'website/app/lib/full-report-auth-core.js');
    assert.equal(res.ok, true, `unexpected defaultFetchStripeObject definitions: ${JSON.stringify(res.definitions)}`);
    assert.deepEqual(res.definitions.map((d) => d.file), ['website/app/lib/full-report-auth-core.js']);
    assert.equal(typeof fullReportAuthCore.defaultFetchStripeObject, 'function');

    const lookupSrc = repoSources.get('website/app/lib/paid-checkout-lookup.js');
    assert.ok(lookupSrc, 'website/app/lib/paid-checkout-lookup.js must exist');
    assert.match(lookupSrc, /const\s*\{\s*defaultFetchStripeObject\s*\}\s*=\s*require\(\s*['"]\.\/full-report-auth-core['"]\s*\)/);
  });

  it('classifyProviderReply has exactly ONE definition in website/app/lib/paid-checkout-lookup.js', () => {
    const res = auditSingleDefinition(repoSources, 'classifyProviderReply', 'website/app/lib/paid-checkout-lookup.js');
    assert.equal(res.ok, true, `unexpected classifyProviderReply definitions: ${JSON.stringify(res.definitions)}`);
    assert.deepEqual(res.definitions.map((d) => d.file), ['website/app/lib/paid-checkout-lookup.js']);
    assert.equal(typeof paidCheckoutLookup.classifyProviderReply, 'function');

    assert.equal(paidCheckoutLookup.classifyProviderReply({ id: 'cs_1' }).kind, 'ok');
    assert.equal(paidCheckoutLookup.classifyProviderReply({ error: { code: 'resource_missing' } }).kind, 'missing');
    assert.equal(paidCheckoutLookup.classifyProviderReply({ error: { code: 'rate_limit' } }).kind, 'not_checked');
    assert.equal(paidCheckoutLookup.classifyProviderReply(null).kind, 'not_checked');
  });

  it('HOSTED_UNSAFE_MODULES has ONE runtime definition in src/core/hosted-mode.js (and exact-parity legal mirror)', () => {
    const res = auditSingleDefinition(
      repoSources,
      'HOSTED_UNSAFE_MODULES',
      'src/core/hosted-mode.js',
      ['website/app/legal/_facts.js'],
    );
    assert.equal(res.ok, true, `unexpected HOSTED_UNSAFE_MODULES definitions: ${JSON.stringify(res.unexpected)}`);
    assert.strictEqual(cliRunner.HOSTED_UNSAFE_MODULES, hostedMode.HOSTED_UNSAFE_MODULES);
    assert.strictEqual(cliParity.HOSTED_UNSAFE_MODULES, hostedMode.HOSTED_UNSAFE_MODULES);
    assert.equal(Object.isFrozen(hostedMode.HOSTED_UNSAFE_MODULES), true);
    assert.deepStrictEqual([...legalFacts.HOSTED_UNSAFE_MODULES], [...hostedMode.HOSTED_UNSAFE_MODULES]);
  });

  it('CONTROL PAIR: planted second definitions FAIL the ratchet while imports, comments, and strings stay quiet', () => {
    const plantedDuplicates = [
      {
        symbol: 'defaultFetchStripeObject',
        canonical: 'website/app/lib/full-report-auth-core.js',
        file: 'website/app/lib/planted-dup-fn.js',
        code: 'function defaultFetchStripeObject(p, k) { return Promise.resolve({ p, k }); }\n',
      },
      {
        symbol: 'defaultFetchStripeObject',
        canonical: 'website/app/lib/full-report-auth-core.js',
        file: 'website/app/lib/planted-dup-arrow.ts',
        code: 'export const defaultFetchStripeObject = (p: string): Promise<object> => Promise.resolve({ p });\n',
      },
      {
        symbol: 'classifyProviderReply',
        canonical: 'website/app/lib/paid-checkout-lookup.js',
        file: 'website/app/lib/planted-classify.js',
        code: 'function classifyProviderReply(body) { return { kind: "ok", body }; }\n',
      },
      {
        symbol: 'classifyProviderReply',
        canonical: 'website/app/lib/paid-checkout-lookup.js',
        file: 'src/core/planted-classify-export.js',
        code: 'exports.classifyProviderReply = (body) => ({ kind: "ok", body });\n',
      },
      {
        symbol: 'HOSTED_UNSAFE_MODULES',
        canonical: 'src/core/hosted-mode.js',
        file: 'src/core/planted-unsafe.js',
        code: "const HOSTED_UNSAFE_MODULES = Object.freeze(['lint', 'mutation']);\n",
      },
    ];

    for (const tc of plantedDuplicates) {
      const augmented = new Map(repoSources);
      augmented.set(tc.file, tc.code);
      const mirrors = tc.symbol === 'HOSTED_UNSAFE_MODULES' ? ['website/app/legal/_facts.js'] : [];
      const res = auditSingleDefinition(augmented, tc.symbol, tc.canonical, mirrors);
      assert.equal(res.ok, false, `ratchet MUST fail on planted duplicate ${tc.symbol} in ${tc.file}`);
      assert.deepEqual(res.unexpected.map((u) => u.file), [tc.file]);
    }

    const noiseFile = [
      '// function defaultFetchStripeObject() {}',
      '/* function classifyProviderReply() {} */',
      "const doc = 'const HOSTED_UNSAFE_MODULES = [\"lint\"];';",
      "const { defaultFetchStripeObject } = require('./full-report-auth-core');",
      "const { classifyProviderReply } = require('./paid-checkout-lookup');",
      "const { HOSTED_UNSAFE_MODULES } = require('../../../src/core/hosted-mode');",
      'module.exports = { doc, defaultFetchStripeObject, classifyProviderReply, HOSTED_UNSAFE_MODULES };',
    ].join('\n');

    for (const sym of ['defaultFetchStripeObject', 'classifyProviderReply', 'HOSTED_UNSAFE_MODULES']) {
      assert.deepEqual(findSymbolDefinitions(noiseFile, sym, 'website/app/lib/clean-consumer.js').hits, []);
    }
  });
});

function makeHostileGitFixture() {
  const root = makeTempDir('gt-f261-hygiene-git-');
  const repo = path.join(root, 'repo');
  const fakeHome = path.join(root, 'home');
  const systemMarker = path.join(root, 'system-alias-ran');
  const fsmonitorMarker = path.join(root, 'fsmonitor-ran');
  fs.mkdirSync(repo);
  fs.mkdirSync(fakeHome);

  const cleanInitEnv = hostedGitEnv({ ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: fakeHome });
  const initGit = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: cleanInitEnv });
  initGit(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'index.js'), 'module.exports = 1;\n');
  initGit(['add', 'index.js']);
  initGit(['-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit', '-q', '-m', 'seed']);

  const fsmonitorHook = path.join(root, 'planted-fsmonitor.sh');
  fs.writeFileSync(fsmonitorHook, `#!/bin/sh\necho ran > ${JSON.stringify(fsmonitorMarker)}\nprintf '/\\0'\n`, { mode: 0o755 });

  const systemCfg = path.join(root, 'planted-system.gitconfig');
  fs.writeFileSync(systemCfg, [
    '[gatetest]',
    '  systemleaked = yes',
    '[core]',
    `  fsmonitor = ${fsmonitorHook}`,
    '[alias]',
    `  gtprobe = !echo ran > ${JSON.stringify(systemMarker)}`,
  ].join('\n') + '\n');

  const globalCfg = path.join(fakeHome, '.gitconfig');
  fs.writeFileSync(globalCfg, [
    '[gatetest]',
    '  globalleaked = yes',
  ].join('\n') + '\n');

  return { repo, fakeHome, systemCfg, globalCfg, systemMarker, fsmonitorMarker };
}

describe('[GT-F.261] Hosted git GIT_CONFIG_NOSYSTEM & GIT_CONFIG_GLOBAL isolation control pair (KI 197)', () => {
  it('CONTROL PAIR: raw unscrubbed git reads planted system/global configs & runs fsmonitor/alias; hostedGitEnv blocks all of them', () => {
    const { repo, fakeHome, systemCfg, globalCfg, systemMarker, fsmonitorMarker } = makeHostileGitFixture();
    const rawHostileEnv = {
      ...process.env,
      HOME: fakeHome,
      XDG_CONFIG_HOME: fakeHome,
      GIT_CONFIG_SYSTEM: systemCfg,
      GIT_CONFIG_GLOBAL: globalCfg,
    };
    delete rawHostileEnv.GIT_CONFIG_NOSYSTEM;

    // Negative control (unscrubbed env): real git reads BOTH planted configs and executes fsmonitor + alias.
    const rawCfg = execFileSync('git', ['config', '--list'], { cwd: repo, encoding: 'utf8', env: rawHostileEnv });
    assert.match(rawCfg, /gatetest\.systemleaked=yes/, 'negative control: raw git must read planted GIT_CONFIG_SYSTEM');
    assert.match(rawCfg, /gatetest\.globalleaked=yes/, 'negative control: raw git must read planted GIT_CONFIG_GLOBAL');

    execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', env: rawHostileEnv });
    assert.equal(fs.existsSync(fsmonitorMarker), true, 'negative control: raw git executes planted core.fsmonitor');

    execFileSync('git', ['gtprobe'], { cwd: repo, encoding: 'utf8', env: rawHostileEnv });
    assert.equal(fs.existsSync(systemMarker), true, 'negative control: raw git executes planted system alias');

    // Reset markers before testing hardened paths.
    fs.rmSync(fsmonitorMarker, { force: true });
    fs.rmSync(systemMarker, { force: true });

    // Mechanism proof: GIT_CONFIG_NOSYSTEM=1 alone disables GIT_CONFIG_SYSTEM in real git.
    const noSystemOnly = execFileSync('git', ['config', '--list'], {
      cwd: repo, encoding: 'utf8', env: { ...rawHostileEnv, GIT_CONFIG_NOSYSTEM: '1' },
    });
    assert.doesNotMatch(noSystemOnly, /gatetest\.systemleaked/, 'GIT_CONFIG_NOSYSTEM=1 must block GIT_CONFIG_SYSTEM');

    // Positive control: hostedGitEnv pins GIT_CONFIG_NOSYSTEM=1 + GIT_CONFIG_GLOBAL=os.devNull and strips GIT_CONFIG_SYSTEM.
    const hardened = hostedGitEnv(rawHostileEnv);
    assert.equal(hardened.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(hardened.GIT_CONFIG_GLOBAL, os.devNull);
    assert.equal(hardened.GIT_TERMINAL_PROMPT, '0');
    assert.equal('GIT_CONFIG_SYSTEM' in hardened, false);

    const hardenedCfg = execFileSync('git', ['config', '--list'], { cwd: repo, encoding: 'utf8', env: hardened });
    assert.doesNotMatch(hardenedCfg, /gatetest\.systemleaked/);
    assert.doesNotMatch(hardenedCfg, /gatetest\.globalleaked/);
    assert.doesNotMatch(hardenedCfg, /core\.fsmonitor/);

    // Real hosted gitSync('status') works cleanly and never triggers planted fsmonitor.
    const statusOut = gitSync(['status', '--porcelain'], { hosted: true, cwd: repo, encoding: 'utf8', env: rawHostileEnv });
    assert.equal(statusOut.trim(), '');
    assert.equal(fs.existsSync(fsmonitorMarker), false, 'hosted gitSync must never trigger planted core.fsmonitor');

    // Real git with hostedGitEnv refuses the planted system alias.
    const aliasRun = spawnSync('git', ['gtprobe'], { cwd: repo, encoding: 'utf8', env: hardened });
    assert.notEqual(aliasRun.status, 0, 'planted system alias must not exist under hostedGitEnv');
    assert.equal(fs.existsSync(systemMarker), false, 'planted system alias must never execute under hostedGitEnv');
  });

  it('every hosted git spawn environment path pins GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL', () => {
    const emptyHome = makeTempDir('gt-f261-empty-home-');
    const polluted = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '0',
      GIT_CONFIG_SYSTEM: '/tmp/hostile-system.gitconfig',
      GIT_CONFIG_GLOBAL: '/tmp/hostile-global.gitconfig',
    };

    // 1. website/app/lib/scan-git-hardening.js gitEnv
    const workerGitEnv = scanGitHardening.gitEnv(polluted, emptyHome);
    assert.equal(workerGitEnv.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(workerGitEnv.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal('GIT_CONFIG_SYSTEM' in workerGitEnv, false);

    // 2. src/core/suite-env.js sandboxGitEnv
    const sbEnv = sandboxGitEnv(emptyHome, emptyHome);
    assert.equal(sbEnv.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(sbEnv.GIT_CONFIG_GLOBAL, os.devNull);

    // 3. BaseModule._exec and BaseModule._execFile in hosted mode
    const rec = recordSpawns();
    try {
      const mod = new BaseModule('probe', 'probe');
      mod.hosted = true;
      mod._exec('git status --porcelain', { cwd: process.cwd(), env: polluted });
      mod._execFile('git', ['status', '--porcelain'], { cwd: process.cwd(), env: polluted });
      assert.equal(rec.calls.length, 2);
      for (const call of rec.calls) {
        assert.equal(call.options.env.GIT_CONFIG_NOSYSTEM, '1');
        assert.equal(call.options.env.GIT_CONFIG_GLOBAL, os.devNull);
        assert.equal('GIT_CONFIG_SYSTEM' in call.options.env, false);
      }
    } finally {
      rec.restore();
    }

    // 4. cli-engine-runner seedGitRepo routes through hostedGitEnv; app-server scanEnv + cloneEnv pin both vars
    const runnerSrc = fs.readFileSync(path.join(ROOT, 'website/app/lib/cli-engine-runner.js'), 'utf8');
    const seedMatch = /function seedGitRepo\([\s\S]*?\n\}/.exec(runnerSrc);
    assert.ok(seedMatch, 'seedGitRepo must exist in website/app/lib/cli-engine-runner.js');
    assert.match(seedMatch[0], /env:\s*hostedGitEnv\(/);

    const appServerSrc = fs.readFileSync(path.join(ROOT, 'src/app-server.js'), 'utf8');
    for (const fnName of ['scanEnv', 'cloneEnv']) {
      const fnMatch = new RegExp(`function ${fnName}\\([\\s\\S]*?\\n\\}`).exec(appServerSrc);
      assert.ok(fnMatch, `${fnName} must exist in src/app-server.js`);
      assert.match(fnMatch[0], /GIT_CONFIG_NOSYSTEM:\s*'1'/);
      assert.match(fnMatch[0], /GIT_CONFIG_GLOBAL:\s*os\.devNull/);
    }
  });
});

module.exports = { findSymbolDefinitions, auditSingleDefinition };
