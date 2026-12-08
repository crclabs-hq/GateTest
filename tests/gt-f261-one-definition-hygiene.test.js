'use strict';

// [GT-F.261] One-definition hygiene & hosted git isolation control-pair guard (KIs 197, 198):
//   1. Single-definition ratchet across src/, lib/, website/app/ for defaultFetchStripeObject,
//      classifyProviderReply, and HOSTED_UNSAFE_MODULES (fail-closed acorn AST for JS/CJS/MJS,
//      masked-source for TS/TSX/JSX, with planted-duplicate and parse-error negative controls).
//   2. Real git subprocess control pair for GIT_CONFIG_NOSYSTEM=1 & GIT_CONFIG_GLOBAL=/dev/null
//      proving hostedGitEnv blocks planted system/global fsmonitor & aliases while raw env runs them.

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
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { walkRepoFiles, getRegisteredWorktreePaths } = require('./helpers/worktree-skip');

const ROOT = path.join(__dirname, '..');
const SCAN_ROOTS = ['src', 'lib', 'website/app'];
const SOURCE_EXT_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
const JS_AST_EXT_RE = /\.[cm]?js$/;

function parseJsAst(source) {
  const opts = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true, locations: true };
  try {
    return { ast: acorn.parse(source, { ...opts, sourceType: 'module' }), error: null };
  } catch (moduleErr) {
    try {
      return { ast: acorn.parse(source, { ...opts, sourceType: 'script' }), error: null };
    } catch (scriptErr) {
      return { ast: null, error: scriptErr.message || moduleErr.message || 'acorn parse failed' };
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

const jsDefIndexCache = new Map();
const maskedSourceCache = new Map();

function memoizeByFileSource(cache, filePath, source, compute) {
  const cached = cache.get(filePath);
  if (cached && cached.source === source) return cached.value;
  const value = compute(source);
  cache.set(filePath, { source, value });
  return value;
}

function indexJsDefinitions(source) {
  const { ast, error } = parseJsAst(source);
  if (!ast) return { mode: 'parse_error', defsBySymbol: null, parseError: error };
  const defsBySymbol = new Map();
  const record = (name, line, kind) => {
    const list = defsBySymbol.get(name) || [];
    list.push({ line, kind });
    if (list.length === 1) defsBySymbol.set(name, list);
  };
  walkAst(ast, (node) => {
    if (node.type === 'FunctionDeclaration' && node.id && typeof node.id.name === 'string') {
      record(node.id.name, node.loc.start.line, 'FunctionDeclaration');
    } else if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier'
      && typeof node.id.name === 'string' && isDefinitionRhs(node.init)) {
      record(node.id.name, node.loc.start.line, `VariableDeclarator:${node.init.type}`);
    } else if (node.type === 'AssignmentExpression' && node.left && node.left.type === 'MemberExpression'
      && !node.left.computed && node.left.property && typeof node.left.property.name === 'string'
      && isDefinitionRhs(node.right)) {
      record(node.left.property.name, node.loc.start.line, `AssignmentExpression:${node.right.type}`);
    }
  });
  return { mode: 'ast', defsBySymbol, parseError: null };
}

// Find local definitions of `symbolName`: fail-closed acorn AST for JS/CJS/MJS, masked-source for TS/TSX/JSX.
function findSymbolDefinitions(source, symbolName, filePath = 'inline.js') {
  if (JS_AST_EXT_RE.test(filePath)) {
    const indexed = memoizeByFileSource(jsDefIndexCache, filePath, source, indexJsDefinitions);
    if (indexed.mode === 'parse_error') return { mode: 'parse_error', hits: [], parseError: indexed.parseError };
    const found = indexed.defsBySymbol.get(symbolName);
    return { mode: 'ast', hits: found ? found.map((h) => ({ line: h.line, kind: h.kind })) : [], parseError: null };
  }

  const hits = [];
  const masked = memoizeByFileSource(maskedSourceCache, filePath, source, stripStringsAndComments);
  if (!masked.includes(symbolName)) return { mode: 'masked', hits, parseError: null };
  const esc = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const arrowRhs = `(?:(?:async\\s*)?(?:<[^>]*>\\s*)?\\([^)]*\\)(?:\\s*:\\s*[^=;\\n]+?)?|(?:async\\s+)?[A-Za-z_$][\\w$]*)\\s*=>`;
  const defRhs = `(?:(?:async\\s+)?function\\b|${arrowRhs}|(?:Object\\.freeze\\s*\\(\\s*)?\\[)`;
  const patterns = [
    { kind: 'function', re: new RegExp(`\\b(?:async\\s+)?function\\s+${esc}\\s*(?:<[^>]*>\\s*)?\\(`, 'g') },
    { kind: 'variable', re: new RegExp(`\\b(?:const|let|var)\\s+${esc}\\s*(?::(?:[^=;\\n]|=>)+)?=(?!=|>)\\s*${defRhs}`, 'g') },
    { kind: 'assignment', re: new RegExp(`\\.\\s*${esc}\\s*=(?!=|>)\\s*${defRhs}`, 'g') },
  ];
  for (const { kind, re } of patterns) {
    let m;
    while ((m = re.exec(masked)) !== null) {
      hits.push({ line: lineAtOffset(source, m.index), kind });
    }
  }
  return { mode: 'masked', hits, parseError: null };
}

// Audit `{ relPath -> sourceText }` for single-definition compliance; fails closed on any JS parse failure.
function auditSingleDefinition(filesByRel, symbolName, canonicalFile, allowedMirrors = []) {
  const allowed = new Set([canonicalFile, ...allowedMirrors]);
  const definitions = [];
  const unexpected = [];
  const parseFailures = [];
  let astCount = 0;
  let maskedCount = 0;

  for (const [relPath, source] of filesByRel.entries()) {
    const res = findSymbolDefinitions(source, symbolName, relPath);
    if (res.mode === 'ast') astCount += 1;
    else if (res.mode === 'parse_error') parseFailures.push({ file: relPath, error: res.parseError });
    else maskedCount += 1;
    if (res.hits.length > 0) {
      definitions.push({ file: relPath, hits: res.hits });
      if (!allowed.has(relPath)) unexpected.push({ file: relPath, hits: res.hits });
    }
  }

  const canonicalEntry = definitions.find((d) => d.file === canonicalFile);
  const ok = Boolean(
    canonicalEntry
    && canonicalEntry.hits.length === 1
    && unexpected.length === 0
    && parseFailures.length === 0,
  );
  return { ok, definitions, unexpected, parseFailures, scanned: filesByRel.size, astCount, maskedCount };
}

function loadRepoSources() {
  const map = new Map();
  const worktreePaths = getRegisteredWorktreePaths(ROOT);
  for (const under of SCAN_ROOTS) {
    for (const rel of walkRepoFiles(ROOT, { under, exts: SOURCE_EXT_RE, skipDirs: ['build'], relative: true, worktreePaths })) {
      map.set(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    }
  }
  return map;
}

describe('[GT-F.261] One-definition ratchet across src/, lib/, and website/app/ (KI 198)', () => {
  const repoSources = loadRepoSources();

  it('scans a substantial JS/TS corpus via acorn AST + masked source with zero parse failures', () => {
    assert.ok(repoSources.size > 100, `expected >100 source files across ${SCAN_ROOTS.join(', ')}, got ${repoSources.size}`);
    const jsFileCount = [...repoSources.keys()].filter((rel) => JS_AST_EXT_RE.test(rel)).length;
    const probe = auditSingleDefinition(repoSources, 'defaultFetchStripeObject', 'website/app/lib/full-report-auth-core.js');
    assert.equal(probe.parseFailures.length, 0, `unexpected JS AST parse failures: ${JSON.stringify(probe.parseFailures)}`);
    assert.ok(probe.astCount > 100, `expected >100 files parsed via acorn AST, got ${probe.astCount}`);
    assert.equal(probe.astCount, jsFileCount, `expected every JS/CJS/MJS file (${jsFileCount}) to parse via acorn AST`);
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

  it('CONTROL PAIR: unparseable .js file fails the ratchet closed', () => {
    const broken = new Map(repoSources);
    broken.set('src/core/planted-syntax-error.js', 'function broken( { return ===;\n');
    const res = auditSingleDefinition(broken, 'defaultFetchStripeObject', 'website/app/lib/full-report-auth-core.js');
    assert.equal(res.ok, false, 'ratchet MUST fail closed on unparseable .js file');
    assert.equal(res.parseFailures.length, 1);
    assert.equal(res.parseFailures[0].file, 'src/core/planted-syntax-error.js');
    assert.ok(res.parseFailures[0].error, 'parse failure must record error detail');
  });

  it('CONTROL PAIR: planted second definitions FAIL the ratchet while JS/TS imports, comments, and strings stay quiet', () => {
    const plantedDuplicates = [
      ['defaultFetchStripeObject', 'website/app/lib/full-report-auth-core.js', 'website/app/lib/planted-dup-fn.js',
        'function defaultFetchStripeObject(p, k) { return Promise.resolve({ p, k }); }\n'],
      ['defaultFetchStripeObject', 'website/app/lib/full-report-auth-core.js', 'website/app/lib/planted-dup-arrow.ts',
        'export const defaultFetchStripeObject = (p: string): Promise<object> => Promise.resolve({ p });\n'],
      ['defaultFetchStripeObject', 'website/app/lib/full-report-auth-core.js', 'website/app/lib/planted-dup-typed-arrow.ts',
        'export const defaultFetchStripeObject: (p: string) => Promise<object> = (p) => Promise.resolve({ p });\n'],
      ['classifyProviderReply', 'website/app/lib/paid-checkout-lookup.js', 'website/app/lib/planted-classify.js',
        'function classifyProviderReply(body) { return { kind: "ok", body }; }\n'],
      ['classifyProviderReply', 'website/app/lib/paid-checkout-lookup.js', 'src/core/planted-classify-export.js',
        'exports.classifyProviderReply = (body) => ({ kind: "ok", body });\n'],
      ['classifyProviderReply', 'website/app/lib/paid-checkout-lookup.js', 'src/core/planted-classify-export.ts',
        'exports.classifyProviderReply = body => ({ kind: "ok", body });\n'],
      ['HOSTED_UNSAFE_MODULES', 'src/core/hosted-mode.js', 'src/core/planted-unsafe.js',
        "const HOSTED_UNSAFE_MODULES = Object.freeze(['lint', 'mutation']);\n"],
    ];

    for (const [symbol, canonical, file, code] of plantedDuplicates) {
      const augmented = new Map(repoSources);
      augmented.set(file, code);
      const mirrors = symbol === 'HOSTED_UNSAFE_MODULES' ? ['website/app/legal/_facts.js'] : [];
      const res = auditSingleDefinition(augmented, symbol, canonical, mirrors);
      assert.equal(res.ok, false, `ratchet MUST fail on planted duplicate ${symbol} in ${file}`);
      assert.deepEqual(res.unexpected.map((u) => u.file), [file]);
    }

    const jsNoiseFile = [
      '// function defaultFetchStripeObject() {}',
      '/* function classifyProviderReply() {} */',
      "const doc = 'const HOSTED_UNSAFE_MODULES = [\"lint\"];';",
      "const { defaultFetchStripeObject } = require('./full-report-auth-core');",
      "const { classifyProviderReply } = require('./paid-checkout-lookup');",
      "const { HOSTED_UNSAFE_MODULES } = require('../../../src/core/hosted-mode');",
      'module.exports = { doc, defaultFetchStripeObject, classifyProviderReply, HOSTED_UNSAFE_MODULES };',
    ].join('\n');

    const tsNoiseFile = [
      '// export const defaultFetchStripeObject: (p: string) => Promise<object> = (p) => Promise.resolve({ p });',
      '/* exports.classifyProviderReply = body => ({ kind: "ok", body }); */',
      "const doc: string = 'const HOSTED_UNSAFE_MODULES = [\"lint\"];';",
      "import { defaultFetchStripeObject as fetchFn } from './full-report-auth-core';",
      'export const defaultFetchStripeObject: (p: string) => Promise<object> = fetchFn;',
      "import { classifyProviderReply } from './paid-checkout-lookup';",
      "import { HOSTED_UNSAFE_MODULES } from '../../../src/core/hosted-mode';",
      'export { doc, classifyProviderReply, HOSTED_UNSAFE_MODULES };',
    ].join('\n');

    for (const sym of ['defaultFetchStripeObject', 'classifyProviderReply', 'HOSTED_UNSAFE_MODULES']) {
      const jsQuiet = findSymbolDefinitions(jsNoiseFile, sym, 'website/app/lib/clean-consumer.js');
      assert.equal(jsQuiet.mode, 'ast');
      assert.deepEqual(jsQuiet.hits, []);

      const tsQuiet = findSymbolDefinitions(tsNoiseFile, sym, 'website/app/lib/clean-consumer.ts');
      assert.equal(tsQuiet.mode, 'masked');
      assert.deepEqual(tsQuiet.hits, []);
    }

    // Mutating source for an already-cached path must invalidate the cache and re-parse freshly.
    assert.equal(findSymbolDefinitions('function classifyProviderReply() {}', 'classifyProviderReply', 'website/app/lib/clean-consumer.js').hits.length, 1);
    assert.equal(findSymbolDefinitions('function broken( {', 'classifyProviderReply', 'website/app/lib/clean-consumer.js').mode, 'parse_error');
    assert.equal(findSymbolDefinitions('export const classifyProviderReply = () => ({});', 'classifyProviderReply', 'website/app/lib/clean-consumer.ts').hits.length, 1);
  });
});

function envWithoutGitVars(baseEnv = process.env) {
  return Object.fromEntries(Object.entries(baseEnv).filter(([k]) => !/^git_/i.test(k)));
}

function makeHostileGitFixture() {
  const root = makeTempDir('gt-f261-hygiene-git-');
  try {
    const repo = path.join(root, 'repo');
    const fakeHome = path.join(root, 'home');
    const systemMarker = path.join(root, 'system-alias-ran');
    const globalMarker = path.join(root, 'global-alias-ran');
    const fsmonitorMarker = path.join(root, 'fsmonitor-ran');
    fs.mkdirSync(repo);
    fs.mkdirSync(fakeHome);

    const cleanInitEnv = hostedGitEnv({ ...envWithoutGitVars(process.env), HOME: fakeHome, XDG_CONFIG_HOME: fakeHome });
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
      `  fsmonitor = ${JSON.stringify(`"${fsmonitorHook}"`)}`,
      '[alias]',
      `  gtprobe = ${JSON.stringify(`!echo ran > "${systemMarker}"`)}`,
    ].join('\n') + '\n');

    const globalCfg = path.join(fakeHome, '.gitconfig');
    fs.writeFileSync(globalCfg, [
      '[gatetest]',
      '  globalleaked = yes',
      '[alias]',
      `  gtglobalprobe = ${JSON.stringify(`!echo ran > "${globalMarker}"`)}`,
    ].join('\n') + '\n');

    return { root, repo, fakeHome, systemCfg, globalCfg, systemMarker, globalMarker, fsmonitorMarker };
  } catch (err) {
    removeTempDir(root);
    throw err;
  }
}

describe('[GT-F.261] Hosted git GIT_CONFIG_NOSYSTEM & GIT_CONFIG_GLOBAL isolation control pair (KI 197)', () => {
  it('CONTROL PAIR: raw unscrubbed git reads planted system/global configs & runs fsmonitor/aliases; hostedGitEnv blocks all of them', () => {
    const {
      root, repo, fakeHome, systemCfg, globalCfg, systemMarker, globalMarker, fsmonitorMarker,
    } = makeHostileGitFixture();
    try {
      const rawHostileEnv = {
        ...envWithoutGitVars(process.env),
        HOME: fakeHome,
        XDG_CONFIG_HOME: fakeHome,
        GIT_CONFIG_SYSTEM: systemCfg,
        GIT_CONFIG_GLOBAL: globalCfg,
      };

      // Negative control (unscrubbed env): real git reads BOTH planted configs and executes fsmonitor + aliases.
      const rawCfg = execFileSync('git', ['config', '--list'], { cwd: repo, encoding: 'utf8', env: rawHostileEnv });
      assert.match(rawCfg, /gatetest\.systemleaked=yes/, 'negative control: raw git must read planted GIT_CONFIG_SYSTEM');
      assert.match(rawCfg, /gatetest\.globalleaked=yes/, 'negative control: raw git must read planted GIT_CONFIG_GLOBAL');

      execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8', env: rawHostileEnv });
      assert.equal(fs.existsSync(fsmonitorMarker), true, 'negative control: raw git executes planted core.fsmonitor');

      execFileSync('git', ['gtprobe'], { cwd: repo, encoding: 'utf8', env: rawHostileEnv });
      assert.equal(fs.existsSync(systemMarker), true, 'negative control: raw git executes planted system alias');

      execFileSync('git', ['gtglobalprobe'], { cwd: repo, encoding: 'utf8', env: rawHostileEnv });
      assert.equal(fs.existsSync(globalMarker), true, 'negative control: raw git executes planted global alias');

      // Reset markers before testing hardened paths.
      fs.rmSync(fsmonitorMarker, { force: true });
      fs.rmSync(systemMarker, { force: true });
      fs.rmSync(globalMarker, { force: true });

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

      // Real git with hostedGitEnv refuses both planted system and global aliases.
      const sysAliasRun = spawnSync('git', ['gtprobe'], { cwd: repo, encoding: 'utf8', env: hardened });
      assert.notEqual(sysAliasRun.status, 0, 'planted system alias must not exist under hostedGitEnv');
      assert.equal(fs.existsSync(systemMarker), false, 'planted system alias must never execute under hostedGitEnv');

      const globalAliasRun = spawnSync('git', ['gtglobalprobe'], { cwd: repo, encoding: 'utf8', env: hardened });
      assert.notEqual(globalAliasRun.status, 0, 'planted global alias must not exist under hostedGitEnv');
      assert.equal(fs.existsSync(globalMarker), false, 'planted global alias must never execute under hostedGitEnv');
    } finally {
      removeTempDir(root);
    }
  });

  it('every hosted git spawn environment path pins GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL', () => {
    const emptyHome = makeTempDir('gt-f261-empty-home-');
    try {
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
    } finally {
      removeTempDir(emptyHome);
    }
  });
});

module.exports = { findSymbolDefinitions, auditSingleDefinition };
