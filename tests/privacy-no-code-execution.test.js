// =============================================================================
// THE PRIVACY SENTENCE "THE HOSTED ENGINE DOES NOT EXECUTE YOUR CODE" (GT-3.6)
// =============================================================================
// website/app/legal/privacy/privacy-content-2.ts promises customers that the
// hosted engine does not execute their code. This test reads that sentence and
// the code that has to keep it true:
//
//   1. Every registry module whose SOURCE can run customer code (a raw
//      child_process call, or a require() of a path that is not the playwright
//      resolver) must be in HOSTED_UNSAFE_MODULES. Derived from the registry
//      and the module sources, never from a second typed list.
//   2. HOSTED_UNSAFE_MODULES names real registry modules (a typo would refuse
//      nothing) and the hosted runner passes it to runSuite and sets hosted.
//   3. Every other spawn goes through BaseModule._exec / _execFile, whose hosted
//      backstop refuses anything but allow-listed git and our own compiler.
//
// Behavioural proof (a planted workspace whose every vector writes a marker)
// lives in tests/hosted-no-workspace-exec.test.js; this file is the static
// tripwire that stops a NEW module from adding a spawn without the refusal.
// Doctrine #3: the classifier is shown a planted unlisted module and must flag it.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { BUILT_IN_MODULES } = require('../src/core/registry');
const { stripStringsAndComments } = require('../src/core/source-strip');
const { HOSTED_UNSAFE_MODULES } = require('../website/app/lib/cli-engine-runner');
const { vmRunsCode } = require('./helpers/vm-run-vectors');

const SENTENCE = 'the hosted engine does not execute your code';
const PRIVACY = path.join(ROOT, 'website/app/legal/privacy/privacy-content-2.ts');

// Spawns that bypass BaseModule's guarded helpers.
const RAW_SPAWN = /\b(?:execSync|execFileSync|spawnSync|spawn|execFile|fork)\s*\(/;
const CP_NAMES = new Set(['child_process', 'node:child_process']);
const WORKER_NAMES = new Set(['worker_threads', 'node:worker_threads']);
const VM_NAMES = new Set(['vm', 'node:vm']);
// Running code through vm is judged on the AST by tests/helpers/vm-run-vectors.js: quiet only for a const
// `new vm.Script('<literal>')` receiver (compiling a fixed string runs nothing of the project's).
const NEW_WORKER = /\bnew\s+Worker\s*\(/;
// `$$eval` / `page.$eval` are Playwright DOM queries, not eval.
const EVAL_LIKE = /\bnew\s+Function\s*\(|(?<![\w$])eval\s*\(/;

/** Module specifiers named by literal require()/import()/from, read from the real source at the masked offsets. */
function literalSpecifiers(source, masked) {
  const out = new Set();
  const re = /(?:\b(?:require|import)\s*\(\s*|\bfrom\s+)(['"`])/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const start = m.index + m[0].length;
    const end = source.indexOf(m[1], start);
    if (end > start) out.add(source.slice(start, end));
  }
  return out;
}

// A require()/import() whose argument is not a plain string literal. Runs on
// the masked source (comments and string bodies blanked, offsets preserved);
// a template string with a hole is a computed path and counts.
function hasDynamicLoad(source, masked) {
  const re = /\b(?:require|import)\s*\(\s*/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    const at = m.index + m[0].length;
    const c = masked[at];
    if (c === ')' || c === "'" || c === '"') continue;
    if (c === '`') {
      const end = source.indexOf('`', at + 1);
      if (!source.slice(at, end < 0 ? undefined : end).includes('${')) continue;
    }
    return true;
  }
  return false;
}
// The one dynamic load allowed: GateTest's OWN playwright, resolved from the
// engine checkout (`require.resolve('playwright', { paths })`), never from the project.
const OWN_PLAYWRIGHT = /require\.resolve\(\s*['"]playwright['"]\s*,\s*\{\s*paths:/;

/**
 * Why `source` can run customer code on a hosted scan, or [] when it cannot.
 * Pure: takes a string, so the test can plant a violation without a file.
 */
function executionVectors(source) {
  const masked = stripStringsAndComments(source);
  const specs = literalSpecifiers(source, masked);
  const has = (names) => [...specs].some((x) => names.has(x));
  const vectors = [];
  if (RAW_SPAWN.test(masked)) vectors.push('raw spawn (bypasses _exec/_execFile)');
  if (has(CP_NAMES)) vectors.push('imports child_process directly');
  if (has(WORKER_NAMES) || NEW_WORKER.test(masked)) vectors.push('worker_threads');
  if (vmRunsCode(source)) vectors.push('vm runs code');
  if (EVAL_LIKE.test(masked)) vectors.push('eval / new Function');
  if (hasDynamicLoad(source, masked) && !OWN_PLAYWRIGHT.test(source)) vectors.push('loads a non-literal path');
  return vectors;
}

/** Registry module keys whose source has a vector and are not in `unsafe`. */
function unlistedExecutors(sources, unsafe) {
  return Object.keys(sources).filter((key) => executionVectors(sources[key]).length > 0 && !unsafe.includes(key));
}

/** Local files (`./x`, `../core/x`) a source requires, resolved against `file`. */
function localRequires(source, file) {
  const out = [];
  const re = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const base = path.resolve(path.dirname(file), m[1]);
    for (const c of [base, base + '.js', path.join(base, 'index.js')]) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) { out.push(c); break; }
    }
  }
  return out;
}

// The guard itself, which names child programs on purpose.
const GUARD_FILES = new Set(['hosted-mode.js', 'base-module.js']);

/** Helper files (transitively, under src/) that `file` pulls in and that carry a vector: { relPath: [vectors] }. */
function helperVectors(file, { root = ROOT, srcRoot = path.join(root, 'src') } = {}) {
  const seen = new Set([file]);
  const queue = [file];
  const hits = {};
  while (queue.length) {
    const cur = queue.pop();
    for (const dep of localRequires(fs.readFileSync(cur, 'utf8'), cur)) {
      if (seen.has(dep) || !dep.startsWith(srcRoot) || GUARD_FILES.has(path.basename(dep))) continue;
      seen.add(dep);
      const v = executionVectors(fs.readFileSync(dep, 'utf8'));
      if (v.length) hits[path.relative(root, dep)] = v;
      queue.push(dep);
    }
  }
  return hits;
}

function registrySources() {
  const out = {};
  for (const [key, rel] of Object.entries(BUILT_IN_MODULES)) {
    out[key] = fs.readFileSync(path.join(ROOT, 'src/core', rel), 'utf8');
  }
  return out;
}

describe('privacy: "the hosted engine does not execute your code"', () => {
  it('the sentence is still in the privacy content (else this test guards nothing)', () => {
    const text = fs.readFileSync(PRIVACY, 'utf8');
    assert.ok(text.includes(SENTENCE), `privacy-content-2.ts no longer contains "${SENTENCE}": update this test with the new wording`);
  });

  it('HOSTED_UNSAFE_MODULES names real registry modules only', () => {
    assert.ok(HOSTED_UNSAFE_MODULES.length > 0);
    for (const m of HOSTED_UNSAFE_MODULES) assert.ok(BUILT_IN_MODULES[m], `${m} is not a registry module, so skipping it refuses nothing`);
  });

  it('every registry module that can run customer code is in HOSTED_UNSAFE_MODULES', () => {
    const sources = registrySources();
    assert.ok(Object.keys(sources).length > 100, 'the registry was read');
    const missing = unlistedExecutors(sources, HOSTED_UNSAFE_MODULES);
    assert.deepEqual(missing, [], `these modules can execute project code but are not refused when hosted: ${missing.map((k) => `${k} (${executionVectors(sources[k]).join(', ')})`).join('; ')}`);
  });

  it('positive control: the listed executors really are detected (the detector is not blind)', () => {
    const sources = registrySources();
    const detected = Object.keys(sources).filter((k) => executionVectors(sources[k]).length > 0);
    assert.ok(detected.includes('unitTests'), `unitTests uses a raw spawn; detected: ${detected}`);
    for (const k of detected) assert.ok(HOSTED_UNSAFE_MODULES.includes(k), `${k} detected but not listed`);
  });

  it('planted control: every execution shape in an unlisted module is flagged', () => {
    const shapes = {
      requireCp: "const { execFileSync } = require('child_process');\nexecFileSync('sh', ['./x.sh']);\n",
      requireNodeCp: "const cp = require('node:child_process');\ncp.execFile('sh', ['./x.sh']);\n",
      importCp: "async function f() { const cp = await import('child_process'); cp.execFile('sh', []); }\n",
      importNodeCp: "async function f() { const cp = await import('node:child_process'); return cp; }\n",
      fromCp: "import { execFile } from 'node:child_process';\n",
      newFunction: "const f = new Function('a', readProjectFile());\n",
      evalCall: "eval(readProjectFile());\n",
      vmRun: "const vm = require('vm');\nvm.runInNewContext(src);\n",
      vmThis: "require('node:vm').runInThisContext(src);\n",
      vmScript: "const s = new vm.Script(src).runInThisContext();\n",
      worker: "const { Worker } = require('worker_threads');\nnew Worker('./x.js');\n",
      templateRequire: 'const t = require(`${root}/x.js`);\n',
      concatRequire: "const t = require(root + '/x.js');\n",
      pathRequire: "const t = require(path.join(p, 'plugin.js'));\n",
    };
    for (const [name, src] of Object.entries(shapes)) {
      assert.ok(executionVectors(src).length > 0, `${name} must be flagged`);
      assert.deepEqual(unlistedExecutors({ fake: src }, HOSTED_UNSAFE_MODULES), ['fake'], `${name}: unlisted must fail`);
      assert.deepEqual(unlistedExecutors({ fake: src }, ['fake']), [], `${name}: listed must pass`);
    }
  });

  it('quiet control: the guarded idiom, a plain template require and mentions in comments or strings are not flagged', () => {
    const quiet = [
      "class M { run() { this._execFile('git', ['status']); this._exec('git log'); } }\n",
      "// execFileSync('x'); require('node:child_process'); eval(x); new Function('a')\nconst s = \"spawn('x') require('child_process') new Worker('x')\";\n",
      "/* await import('node:child_process') vm.runInNewContext */\nconst m = require(`fs`);\nconst n = require('node:path');\n",
      "const re = /eval\\(/;\nconst o = { evaluate() {} };\nconst l = await page.$$eval('a', (a) => a.length);\n",
      "const vm = require('vm');\nnew vm.Script(src); // compile only: a syntax check, never run\n",
    ];
    for (const src of quiet) assert.deepEqual(executionVectors(src), [], src);
  });

  it('vm detector: the fixed-literal script idiom is quiet, every shape that can run text is flagged', () => {
    const HEAD = "const vm = require('vm');\n";
    const FIXED = HEAD + "const ctx = vm.createContext({ job: null });\nconst script = new vm.Script('job()');\nmodule.exports = (f) => { ctx.job = f; return script.runInContext(ctx, { timeout: 5 }); };\n";
    assert.deepEqual(executionVectors(FIXED), [], 'control: exactly the env-exfil-parse shape');
    const flagged = {
      variableSource: HEAD + 'const s = new vm.Script(src);\ns.runInContext(ctx);\n',
      template: HEAD + 'const s = new vm.Script(`job()`);\ns.runInContext(ctx);\n',
      concat: HEAD + "const s = new vm.Script('job' + x);\ns.runInContext(ctx);\n",
      letReassigned: HEAD + "let s = new vm.Script('job()');\ns = new vm.Script(src);\ns.runInContext(ctx);\n",
      constAssigned: HEAD + "const s = new vm.Script('job()');\n[s] = [other];\ns.runInContext(ctx);\n",
      twoScripts: HEAD + "const a = new vm.Script('job()');\nconst b = new vm.Script(src);\na.runInContext(ctx);\nb.runInContext(ctx);\n",
      shadowed: HEAD + "const s = new vm.Script('job()');\nfunction f(s) { return s.runInContext(ctx); }\n",
      direct: HEAD + 'vm.runInContext(code, ctx);\n',
      destructured: HEAD + 'const { runInContext } = vm;\nrunInContext(code, ctx);\n',
      computed: HEAD + "vm['runInContext'](code, ctx);\n",
      computedScript: HEAD + "const s = new vm.Script('job()');\ns['run' + 'InContext'](ctx);\n",
      alias: HEAD + 'const v = vm;\nv.runInContext(code, ctx);\n',
      compileFunction: HEAD + 'vm.compileFunction(src)();\n',
      compileFunctionDestructured: "const { compileFunction } = require('vm');\ncompileFunction(src)();\n",
      sourceTextModule: HEAD + 'const m = new vm.SourceTextModule(src);\n',
      inline: HEAD + 'new vm.Script(src).runInThisContext();\n',
      scriptOptions: HEAD + "const s = new vm.Script('job()', { importModuleDynamically: loader });\ns.runInContext(ctx);\n",
      literalEval: HEAD + "const s = new vm.Script('eval(job)');\ns.runInContext(vm.createContext({ job: src }));\n",
      literalFunctionCall: HEAD + "const s = new vm.Script('Function(job)()');\ns.runInThisContext();\n",
      literalRequire: HEAD + "const s = new vm.Script('require(job)');\ns.runInThisContext();\n",
      literalNewFunction: HEAD + "new vm.Script('new Function(job)()').runInThisContext();\n",
      literalCtorChain: HEAD + "const s = new vm.Script('job.constructor.constructor(job)()');\ns.runInThisContext();\n",
      literalThisCtor: HEAD + "const s = new vm.Script('this.constructor.constructor(\"return process\")()');\ns.runInThisContext();\n",
      literalBareEval: HEAD + "const s = new vm.Script('eval()');\ns.runInThisContext();\n",
      callRebind: HEAD + "const s = new vm.Script('job()');\nconst o = new vm.Script(src);\ns.runInContext.call(o, ctx);\n",
      reflectApply: HEAD + "const s = new vm.Script('job()');\nconst o = new vm.Script(src);\nReflect.apply(s.runInContext, o, [ctx]);\n",
      destructuredMethod: HEAD + "const s = new vm.Script('job()');\nconst { runInContext } = s;\nrunInContext(ctx);\n",
      bracketRequire: "require('vm')['runInNewContext'](src);\n",
      computedUntrustedVar: HEAD + "const s = new vm.Script(src);\ns['run' + 'InThisContext']();\n",
      computedUntrustedChain: HEAD + "new vm.Script(src)['run' + 'InThisContext']();\n",
      scriptPrototypeCall: HEAD + "const s = new vm.Script(src);\nvm.Script.prototype['run' + 'InThisContext'].call(s);\n",
      scriptAliasRequire: "const S = require('vm').Script;\nconst s = new S(src);\ns['run' + 'InThisContext']();\n",
      fixedScriptConstructor: HEAD + "const s = new vm.Script('job()');\nconst bad = new s.constructor(src);\nbad['run' + 'InThisContext']();\n",
      fixedScriptProto: HEAD + "const s = new vm.Script('job()');\nconst S = Object.getPrototypeOf(s).constructor;\nnew S(src)['run' + 'InThisContext']();\n",
      fixedScriptDestructure: HEAD + "const s = new vm.Script('job()');\nconst { constructor: S } = s;\nnew S(src)['run' + 'InThisContext']();\n",
      templateRequireVm: "const v = require(`vm`);\nv['run' + 'InNewContext'](src);\n",
      templateRequireNodeVm: "const S = require(`node:vm`).Script;\nconst s = new S(src);\ns['run' + 'InThisContext']();\n",
      moduleRequireVm: "const v = module.require('vm');\nv['run' + 'InNewContext'](src);\n",
      builtinModuleVm: "const v = process.getBuiltinModule('vm');\nv['run' + 'InNewContext'](src);\n",
      unparseable: HEAD + "const s = new vm.Script('job()');\ns.runInContext(ctx) @@@\n",
    };
    for (const [name, src] of Object.entries(flagged)) assert.ok(executionVectors(src).includes('vm runs code'), `${name} must be flagged`);
    assert.ok(executionVectors(FIXED + "eval(readProjectFile());\n").length > 0, 'a literal script in a file that also evals is still flagged');
  });

  it('the parser passes scanned text as data: hostile text sets no global and throws nothing on the plain, stripped and compiler paths', () => {
    const { parseEnvSource } = require('../src/core/env-exfil-parse');
    const { loadTypeScript } = require('../src/core/js-parser-loader');
    const mark = "globalThis.__GT_RAN = (globalThis.__GT_RAN || 0) + 1; throw new Error('scanned text ran');";
    const texts = { plain: mark, stripped: `const n: number = 1;\n${mark}`, compiler: `const C = (): JSX.Element => <b>{n}</b>;\n@dec class A {}\n${mark}` };
    delete globalThis.__GT_RAN;
    for (const [path_, text] of Object.entries(texts)) {
      if (path_ === 'compiler' && !loadTypeScript()) continue;
      assert.equal(parseEnvSource(text).ok, true, `${path_} parses`);
      assert.equal(globalThis.__GT_RAN, undefined, `${path_}: the text did not run`);
    }
  });

  it('helpers a module pulls in from src/ (transitively) carry no execution vector either', () => {
    const offenders = {};
    for (const [key, rel] of Object.entries(BUILT_IN_MODULES)) {
      if (HOSTED_UNSAFE_MODULES.includes(key)) continue;
      const hits = helperVectors(path.join(ROOT, 'src/core', rel));
      if (Object.keys(hits).length) offenders[key] = hits;
    }
    assert.deepEqual(offenders, {}, 'a registry module reaches a helper that can spawn or load project code (e.g. src/core/universal-checker.js was audited and spawns nothing)');
  });

  it('helper control: a helper that imports node:child_process is found through a module that requires it', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-privacy-probe-'));
    const dir = path.join(tmpRoot, 'src');
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, 'helper.js'), "const cp = require('node:child_process');\nmodule.exports = () => cp.execFile('sh', []);\n");
      fs.writeFileSync(path.join(dir, 'mod.js'), "const h = require('./helper');\nmodule.exports = h;\n");
      fs.writeFileSync(path.join(dir, 'clean.js'), "const p = require('path');\nmodule.exports = p;\n");
      assert.ok(Object.keys(helperVectors(path.join(dir, 'mod.js'), { root: tmpRoot })).length > 0);
      assert.deepEqual(helperVectors(path.join(dir, 'clean.js'), { root: tmpRoot }), {});
    } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
  });

  it('the hosted runner runs the engine hosted and cannot drop the refusal list', () => {
    const runner = fs.readFileSync(path.join(ROOT, 'website/app/lib/cli-engine-runner.js'), 'utf8');
    assert.match(runner, /hosted:\s*true/, 'runFullEngine must construct the engine with hosted: true');
    assert.match(runner, /skipModules:\s*\[\.\.\.new Set\(\[\.\.\.HOSTED_UNSAFE_MODULES/, 'runSuite must always receive HOSTED_UNSAFE_MODULES');
  });

  it('the backstop: a hosted module refuses to run anything that is not allow-listed git, node --check or our compiler', () => {
    const BaseModule = require('../src/modules/base-module');
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    for (const cmd of ['npm test', 'npx eslint .', 'node ./evil.js', 'sh ./x.sh', 'pytest']) {
      assert.throws(() => mod._exec(cmd), /hosted/i, `_exec(${cmd}) must be refused`);
    }
    assert.throws(() => mod._execFile('node', ['./evil.js']), /hosted/i);
    assert.throws(() => mod._execFile('./node_modules/.bin/jest', []), /hosted/i);
    // Control: the same module not hosted is not refused by the guard (the program is simply run).
    const plain = new BaseModule('probe', 'probe');
    const r = plain._execFile(process.execPath, ['-e', '0']);
    assert.equal(r.exitCode, 0);
  });
});
