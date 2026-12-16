#!/usr/bin/env node
/**
 * Builds the compiled, minified proprietary `dist/` bundle for `@gatetest/cli`
 * (ADR-035 Stages 1-2 / GT-F.327).
 *
 * Uses exact-pinned `esbuild` with:
 *   - `bundle: true`, `minifyWhitespace: false`, `minifyIdentifiers: true`,
 *     `minifySyntax: true`, `sourcemap: false` (zero `.map` leaks; preserves
 *     line breaks so compiled security-rule bundles never emit 100KB+
 *     single-line obfuscated blobs while still mangling all identifiers)
 *   - `platform: 'node'`, `target: 'node22'`
 *   - `packages: 'external'` (runtime npm dependencies stay external;
 *     all first-party `src/`, `lib/`, `bin/`, `plugins/` code is bundled)
 *   - Static bundling plugin for dynamic entry-point dispatch tables
 *   - Post-build AST verification that zero unresolved relative requires
 *     escaped bundling and zero `.map` files exist in `dist/`.
 *
 * Usage:
 *   node scripts/build-dist.mjs [--out <dir>] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const acorn = require('acorn');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_OUT = path.join(ROOT, 'dist');

const CJS_BIN_ENTRIES = [
  { entry: 'bin/gatetest.js', out: 'gatetest.js' },
  { entry: 'bin/gatetest-audit.js', out: 'gatetest-audit.js' },
  { entry: 'bin/gatetest-lsp.js', out: 'gatetest-lsp.js' },
  { entry: 'bin/gatetest-sovereign.js', out: 'gatetest-sovereign.js' },
  { entry: 'bin/gatetest-reliability.js', out: 'gatetest-reliability.js' },
  { entry: 'plugins/adapters/install.js', out: 'gatetest-agent-hooks.js' },
];

const ESM_BIN_ENTRIES = [
  { entry: 'bin/gatetest-mcp.mjs', out: 'gatetest-mcp.mjs' },
];

const CJS_LIB_ENTRIES = [
  { entry: 'src/index.js', out: 'index.js' },
  { entry: 'src/core/worker-scan-entry.js', out: 'worker-scan-entry.js' },
  { entry: 'src/core/suite-guard.js', out: 'suite-guard.js' },
];

const EXTRA_EXTERNALS = [
  'playwright',
  'playwright-core',
  'typescript',
  '@babel/*',
  'pg',
  'esbuild',
];

function stripLeadingShebang(raw) {
  return raw.startsWith('#!') ? raw.replace(/^#![^\r\n]*\r?\n/, '') : raw;
}

function ensureShebangAndMode(filePath, executable) {
  if (!executable) return;
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.startsWith('#!/usr/bin/env node\n')) {
    const stripped = stripLeadingShebang(content);
    fs.writeFileSync(filePath, `#!/usr/bin/env node\n${stripped}`, 'utf8');
  }
  fs.chmodSync(filePath, 0o755);
}

/**
 * Rewrites the 3 dynamic require sites in `bin/` entrypoints into statically
 * analyzable lazy `() => require(...)` literals for esbuild without modifying
 * source files or losing lazy loading. Fails loudly if a pattern drifts.
 */
function preprocessEntrySource(relEntry, rawSource) {
  let src = rawSource;
  if (relEntry === 'bin/gatetest.js') {
    const delegatedRe = /const DELEGATED = \{([^}]+)\};/;
    const callRe = /if \(Object\.hasOwn\(DELEGATED, first\)\) process\.exit\(\(await require\(DELEGATED\[first\]\)\.main\(rawArgs\.slice\(1\)\)\) \|\| 0\);/;
    const m = delegatedRe.exec(src);
    if (!m || !callRe.test(src)) {
      throw new Error('build-dist: bin/gatetest.js DELEGATED dispatch pattern changed; update preprocessEntrySource');
    }
    const rewrittenBody = m[1].replace(/:\s*(['"])([^'"]+)\1/g, ': () => require($1$2$1)');
    src = src
      .replace(delegatedRe, `const DELEGATED = {${rewrittenBody}};`)
      .replace(callRe, 'if (Object.hasOwn(DELEGATED, first)) process.exit((await DELEGATED[first]().main(rawArgs.slice(1))) || 0);');
  } else if (relEntry === 'bin/gatetest-reliability.js') {
    const dynReq = 'require(path.join(ROOT, "src/core/reliability/cli-runner.js"))';
    if (!src.includes(dynReq)) {
      throw new Error('build-dist: bin/gatetest-reliability.js cli-runner require pattern changed; update preprocessEntrySource');
    }
    src = src
      .replace(dynReq, 'require("../src/core/reliability/cli-runner.js")')
      .replace(
        'gatetestBin: path.join(ROOT, "bin/gatetest.js"),',
        'gatetestBin: require("node:fs").existsSync(path.join(ROOT, "dist/gatetest.js")) ? path.join(ROOT, "dist/gatetest.js") : path.join(ROOT, "bin/gatetest.js"),',
      );
  } else if (relEntry === 'plugins/adapters/install.js') {
    const dynCfg = 'return require(`./${agent}/config`);';
    const dynProto = 'require(`./${opts.agent}/protocol`)';
    if (!src.includes(dynCfg) || !src.includes(dynProto)) {
      throw new Error('build-dist: plugins/adapters/install.js dynamic require pattern changed; update preprocessEntrySource');
    }
    src = src
      .replace(
        dynCfg,
        'return ({ cursor: () => require("./cursor/config"), codex: () => require("./codex/config"), gemini: () => require("./gemini/config"), windsurf: () => require("./windsurf/config") })[agent]();',
      )
      .replace(
        dynProto,
        '({ cursor: () => require("./cursor/protocol"), codex: () => require("./codex/protocol"), gemini: () => require("./gemini/protocol"), windsurf: () => require("./windsurf/protocol") })[opts.agent]()',
      );
  } else if (relEntry === 'bin/gatetest-mcp.mjs') {
    const shadowReq = 'const require = createRequire(import.meta.url);';
    if (!src.includes(shadowReq)) {
      throw new Error('build-dist: bin/gatetest-mcp.mjs createRequire shadow pattern changed; update preprocessEntrySource');
    }
    src = stripLeadingShebang(src).replace(shadowReq, '/* esbuild-bundled: require provided via ESM banner */');
  }
  return src;
}

function copyShippedRules(stageDir) {
  const srcDir = path.join(ROOT, 'src', 'shipped-rules');
  if (!fs.existsSync(srcDir)) return 0;
  const destDir = path.join(stageDir, 'shipped-rules');
  fs.mkdirSync(destDir, { recursive: true });
  let count = 0;
  for (const name of fs.readdirSync(srcDir).sort()) {
    if (!name.endsWith('.json')) continue;
    fs.copyFileSync(path.join(srcDir, name), path.join(destDir, name));
    count += 1;
  }
  return count;
}

function collectFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full, rel));
    else out.push({ path: rel, bytes: fs.statSync(full).size });
  }
  return out;
}

function parseBundleAst(src, file) {
  const opts = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true };
  if (file.endsWith('.mjs')) return acorn.parse(src, { ...opts, sourceType: 'module' });
  try { return acorn.parse(src, { ...opts, sourceType: 'script' }); }
  catch (err) { void err; return acorn.parse(src, { ...opts, sourceType: 'module' }); }
}

const ESBUILD_DYN_REQ_MARKER_RE = /(?:Module not found in bundle:|Dynamic require of )/;

function subtreeContainsMarker(node, re) {
  let hit = false;
  const walk = (n) => {
    if (hit || !n || typeof n.type !== 'string') return;
    if (n.type === 'Literal' && typeof n.value === 'string' && re.test(n.value)) { hit = true; return; }
    if (n.type === 'TemplateElement' && n.value && re.test(String(n.value.cooked || n.value.raw || ''))) { hit = true; return; }
    for (const k of Object.keys(n)) {
      const v = n[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v.type === 'string') walk(v);
    }
  };
  walk(node);
  return hit;
}

/**
 * Identify minified esbuild dynamic-require wrappers in an AST (e.g.
 * `var g=t=>e=>{...throw new Error("Module not found in bundle: "+e)}; var H=g({});`
 * or `var __require=...("Dynamic require of ")...`).
 */
function collectRequireCalleeNames(ast) {
  const factories = new Set();
  const callees = new Set(['require', '__require']);
  const walk = (node) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type === 'FunctionDeclaration' && node.id && node.id.name && subtreeContainsMarker(node.body, ESBUILD_DYN_REQ_MARKER_RE)) {
      factories.add(node.id.name);
      callees.add(node.id.name);
    } else if (node.type === 'VariableDeclarator' && node.id && node.id.type === 'Identifier' && node.init) {
      if (subtreeContainsMarker(node.init, ESBUILD_DYN_REQ_MARKER_RE)) {
        factories.add(node.id.name);
        callees.add(node.id.name);
      } else if (node.init.type === 'CallExpression' && node.init.callee && node.init.callee.type === 'Identifier' && factories.has(node.init.callee.name)) {
        callees.add(node.id.name);
      }
    }
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v.type === 'string') walk(v);
    }
  };
  walk(ast);
  return callees;
}

function extractRelativeArg(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string' && /^\.{1,2}\//.test(node.value)) {
    return { kind: 'literal', spec: node.value };
  }
  if (node.type === 'TemplateLiteral' && Array.isArray(node.quasis) && node.quasis.length > 0) {
    const head = String(node.quasis[0].value.cooked ?? node.quasis[0].value.raw ?? '');
    if (/^\.{1,2}\//.test(head)) {
      const display = node.quasis.map((q) => String(q.value.raw ?? '')).join('${...}');
      return { kind: node.expressions && node.expressions.length > 0 ? 'template' : 'literal', spec: display };
    }
  }
  return null;
}

function isRequireCall(node, callees) {
  if (!node || node.type !== 'CallExpression' || !node.callee) return false;
  if (node.callee.type === 'Identifier' && callees.has(node.callee.name)) return true;
  if (node.callee.type === 'MemberExpression' && !node.callee.computed
    && node.callee.object && node.callee.object.type === 'Identifier' && callees.has(node.callee.object.name)
    && node.callee.property && node.callee.property.type === 'Identifier' && node.callee.property.name === 'resolve') {
    return true;
  }
  return false;
}

/** Fail-closed AST check: zero unbundled relative requires (static, template, or minified __require) may remain in dist/. */
export function findUnbundledRelativeRequires(stageDir, stagedFiles) {
  const allowedTargets = new Set([
    'package.json',
    ...stagedFiles.map((f) => `dist/${f.path}`),
  ]);
  const bad = [];
  for (const f of stagedFiles) {
    if (!/\.(?:[cm]?js)$/.test(f.path)) continue;
    const src = fs.readFileSync(path.join(stageDir, f.path), 'utf8');
    const ast = parseBundleAst(src, f.path);
    const callees = collectRequireCalleeNames(ast);
    const visit = (node) => {
      if (!node || typeof node.type !== 'string') return;
      let hit = null;
      if (isRequireCall(node, callees)) {
        hit = extractRelativeArg(node.arguments[0]);
      } else if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration'
        || node.type === 'ExportNamedDeclaration' || node.type === 'ImportExpression') {
        hit = extractRelativeArg(node.source);
      }
      if (hit) {
        if (hit.kind === 'template') {
          bad.push(`dist/${f.path} -> ${hit.spec} (dynamic template require)`);
        } else {
          const resolved = path.posix.normalize(path.posix.join('dist', path.posix.dirname(f.path), hit.spec));
          const candidates = [resolved, `${resolved}.js`, `${resolved}.mjs`, `${resolved}.cjs`, `${resolved}.json`];
          if (!candidates.some((c) => allowedTargets.has(c))) {
            bad.push(`dist/${f.path} -> ${hit.spec}`);
          }
        }
      }
      for (const key of Object.keys(node)) {
        const val = node[key];
        if (Array.isArray(val)) val.forEach(visit);
        else if (val && typeof val.type === 'string') visit(val);
      }
    };
    visit(ast);
  }
  return bad;
}

function createMultilineJsonPlugin() {
  return {
    name: 'gatetest-multiline-json',
    setup(build) {
      build.onLoad({ filter: /\.json$/ }, (args) => {
        const raw = fs.readFileSync(args.path, 'utf8');
        if (raw.length <= 4096) return null;
        return { contents: JSON.stringify(JSON.parse(raw), null, 2), loader: 'json' };
      });
    },
  };
}

function createAgentHooksPlugin() {
  return {
    name: 'gatetest-agent-hooks-static',
    setup(build) {
      build.onLoad({ filter: /plugins[\\/]adapters[\\/][^\\/]+[\\/]protocol\.js$/ }, (args) => {
        const agent = path.basename(path.dirname(args.path));
        let contents = fs.readFileSync(args.path, 'utf8');
        contents = contents.replace(
          "require(path.join(__dirname, '..', '..', 'claude-code', 'lib', 'hook-io'))",
          "require('../../claude-code/lib/hook-io')",
        );
        contents = contents.replace(
          "path.join(__dirname, 'hook.js')",
          `path.resolve(__dirname, '..', 'plugins', 'adapters', ${JSON.stringify(agent)}, 'hook.js')`,
        );
        return { contents, loader: 'js', resolveDir: path.dirname(args.path) };
      });
    },
  };
}

export async function buildDist({ outDir = DEFAULT_OUT } = {}) {
  const started = Date.now();
  const absOut = path.resolve(outDir);
  const stageDir = `${absOut}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(stageDir, { recursive: true });

  const multilineJsonPlugin = createMultilineJsonPlugin();
  const common = {
    bundle: true,
    minifyWhitespace: false,
    minifyIdentifiers: true,
    minifySyntax: true,
    sourcemap: false,
    platform: 'node',
    target: 'node22',
    packages: 'external',
    external: EXTRA_EXTERNALS,
    plugins: [multilineJsonPlugin],
    logLevel: 'silent',
    legalComments: 'none',
    absWorkingDir: ROOT,
  };

  try {
    // 1. CJS CLI binaries
    for (const item of CJS_BIN_ENTRIES) {
      const entryAbs = path.join(ROOT, item.entry);
      const outfile = path.join(stageDir, item.out);
      const contents = preprocessEntrySource(item.entry, fs.readFileSync(entryAbs, 'utf8'));
      await esbuild.build({
        ...common,
        plugins: item.entry === 'plugins/adapters/install.js'
          ? [multilineJsonPlugin, createAgentHooksPlugin()]
          : [multilineJsonPlugin],
        stdin: {
          contents,
          resolveDir: path.dirname(entryAbs),
          sourcefile: entryAbs,
          loader: 'js',
        },
        format: 'cjs',
        outfile,
      });
      ensureShebangAndMode(outfile, true);
    }

    // 2. ESM MCP binary — banner supplies Node `require` for external packages
    // after esbuild statically bundles all first-party `../src/` and `../lib/` modules.
    for (const item of ESM_BIN_ENTRIES) {
      const entryAbs = path.join(ROOT, item.entry);
      const outfile = path.join(stageDir, item.out);
      const contents = preprocessEntrySource(item.entry, fs.readFileSync(entryAbs, 'utf8'));
      await esbuild.build({
        ...common,
        stdin: {
          contents,
          resolveDir: path.dirname(entryAbs),
          sourcefile: entryAbs,
          loader: 'js',
        },
        format: 'esm',
        outfile,
        banner: {
          js: [
            '#!/usr/bin/env node',
            "import { createRequire as __gtCreateRequire } from 'node:module';",
            "import { fileURLToPath as __gtFileURLToPath } from 'node:url';",
            "import { dirname as __gtDirname } from 'node:path';",
            'const __filename = __gtFileURLToPath(import.meta.url);',
            'const __dirname = __gtDirname(__filename);',
            'const require = __gtCreateRequire(import.meta.url);',
          ].join('\n'),
        },
      });
      ensureShebangAndMode(outfile, true);
    }

    // 3. Programmatic library & worker entrypoints
    for (const item of CJS_LIB_ENTRIES) {
      const outfile = path.join(stageDir, item.out);
      await esbuild.build({
        ...common,
        entryPoints: [path.join(ROOT, item.entry)],
        format: 'cjs',
        outfile,
      });
    }

    // 4. Runtime shipped-rule JSON definitions
    const shippedRulesCount = copyShippedRules(stageDir);

    // 5. Fail-closed verification: zero source maps, zero unbundled relative requires
    const stagedFiles = collectFiles(stageDir);
    const mapFiles = stagedFiles.filter((f) => /\.map$/i.test(f.path));
    if (mapFiles.length > 0) {
      throw new Error(`build-dist refused output containing source maps: ${mapFiles.map((f) => f.path).join(', ')}`);
    }
    const unbundled = findUnbundledRelativeRequires(stageDir, stagedFiles);
    if (unbundled.length > 0) {
      throw new Error(`build-dist refused output with unbundled relative requires:\n  ${unbundled.join('\n  ')}`);
    }

    // 6. Atomic directory swap (no existsSync TOCTOU checks)
    const backupDir = `${absOut}.old-${process.pid}-${Date.now()}`;
    let movedOld = false;
    try {
      fs.renameSync(absOut, backupDir);
      movedOld = true;
    } catch (err) {
      if (err && err.code !== 'ENOENT') throw err;
    }
    try {
      fs.renameSync(stageDir, absOut);
    } catch (err) {
      if (movedOld) {
        try {
          fs.renameSync(backupDir, absOut);
        } catch (restoreErr) {
          if (restoreErr && restoreErr.code !== 'ENOENT') throw restoreErr;
        }
      }
      throw err;
    }
    if (movedOld) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }

    const totalBytes = stagedFiles.reduce((acc, f) => acc + f.bytes, 0);
    return {
      ok: true,
      outDir: absOut,
      durationMs: Date.now() - started,
      fileCount: stagedFiles.length,
      shippedRulesCount,
      totalBytes,
      files: stagedFiles,
    };
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

function parseArgs(argv) {
  let outDir = DEFAULT_OUT;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) outDir = argv[++i];
    else if (argv[i] === '--json') json = true;
  }
  return { outDir, json };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { outDir, json } = parseArgs(process.argv.slice(2));
  buildDist({ outDir })
    .then((res) => {
      if (json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        const mb = (res.totalBytes / (1024 * 1024)).toFixed(2);
        process.stdout.write(`build:dist ok — ${res.fileCount} files (${mb} MB) in ${res.durationMs}ms -> ${res.outDir}\n`);
      }
    })
    .catch((err) => {
      process.stderr.write(`build:dist FAILED: ${err && err.stack ? err.stack : String(err)}\n`);
      process.exit(1);
    });
}
