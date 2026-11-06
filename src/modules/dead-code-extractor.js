// Dead-code extractor helpers: export/import extraction and Phase 1B entry-surface analysis.

const fs = require('fs');
const path = require('path');
const { resolvePackageEntry, resolveAlias, stripJsoncLite, tsEquivalents, inlineComputedRequires } = require('../core/module-resolution');
const { logicalLines } = require('../core/python-imports');
const { stripStringsAndComments } = require('../core/source-strip');

const JS_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs']);
const PY_EXTS = new Set(['.py']);
const ALL_EXTS = new Set([...JS_EXTS, ...PY_EXTS]);


// ---------------------------------------------------------------------------
function resolveImportPath(fromFile, importPath, projectRoot, workspacePackages = null) {
  if (!importPath) return null;
  if (workspacePackages && !importPath.startsWith('.') && !importPath.startsWith('/')) {
    const pkgDir = workspacePackages.get(importPath)
      || (importPath.startsWith('@')
        ? workspacePackages.get(importPath.split('/').slice(0, 2).join('/'))
        : workspacePackages.get(importPath.split('/')[0]));
    if (pkgDir) return resolvePackageEntry(pkgDir, ALL_EXTS);
  }
  if (!importPath.startsWith('.') && !importPath.startsWith('/')) {
    const bases = resolveAlias(fromFile, importPath, projectRoot);
    if (!bases) return null;
    for (const b of bases) {
      const hit = resolveFromBase(b);
      if (hit) return hit;
    }
    return null;
  }
  const base = importPath.startsWith('/')
    ? path.join(projectRoot, importPath)
    : path.resolve(path.dirname(fromFile), importPath);
  return resolveFromBase(base);
}

/** The on-disk file a base path (without or with an extension) denotes, or null. */
function resolveFromBase(base) {
  // TypeScript's NodeNext/ESM convention writes the OUTPUT extension in the
  // specifier: `import … from "./external.js"` resolves to `external.ts` on
  // disk. Without this, the candidates for "./external.js" are `external.js`,
  // `external.js.ts` and `external.js/index.ts` — none of which exist — so
  // resolution fails on a file that is plainly there.
  //
  // Measured on colinhacks/zod @764ac59: its package entry re-exports with
  // `export * from "./v4/classic/external.js"`, the chain broke at the first
  // hop, and the package export surface came back with 414 names instead of
  // the full public API. Every export the surface missed was then reported as
  // "candidate dead code" — 1806 findings in packages/zod alone, on a library
  // whose exports exist precisely to be imported from outside the repo.
  const candidates = [
    base,
    ...tsEquivalents(base),
    ...Array.from(ALL_EXTS).map((e) => base + e),
    ...Array.from(ALL_EXTS).map((e) => path.join(base, 'index' + e)),
    ...Array.from(ALL_EXTS).map((e) => path.join(base, '__init__' + e)),
  ];
  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      if (st.isFile()) return path.normalize(c);
    } catch { continue; } // error-ok — not this candidate; the next spelling may exist
  }
  return null;
}

function extractJsExports(content) {
  const out = [];
  // Every shape is matched on the MASKED line (src/core/source-strip.js, the
  // one stripper: string, template, regex and comment bodies blanked, offsets
  // preserved), so an `export const x` inside a multi-line fixture string or a
  // block comment is not an export; every captured name is an identifier and
  // survives. Until 2026-09-05 only `module.exports = {…}` had a guard, blind to both.
  const lines = stripStringsAndComments(content).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;

    let m = line.match(/^\s*export\s+(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/);
    if (m) { out.push({ name: m[1], line: i + 1 }); continue; }

    m = line.match(/^\s*export\s+default\s+(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/);
    if (m) { out.push({ name: m[1], line: i + 1, isDefault: true }); continue; }

    m = line.match(/^\s*export\s*(?:type\s+)?\{\s*([^}]+)\s*\}/);
    if (m) {
      const names = m[1].split(',').map((s) => {
        const parts = s.trim().split(/\s+as\s+/);
        return (parts[1] || parts[0]).trim();
      }).filter(Boolean);
      for (const n of names) out.push({ name: n, line: i + 1 });
      continue;
    }

    m = line.match(/^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/);
    if (m) { out.push({ name: m[1], line: i + 1 }); continue; }

    // `module.exports = { a, b, c }` / `{ a, b: renamed }` — the shorthand
    // CommonJS export-object form. Skipped by the property-assignment regex
    // above (there's no `.name` after `exports`), which meant a whole class
    // of CJS files never had ANY export recognised — not just the shared
    // export missed, the file's exports list came back empty, so downstream
    // "unused export" AND "orphaned file" checks both silently no-op on it.
    m = line.match(/\bmodule\.exports\s*=\s*\{([^}]*)\}/);
    if (m) {
      for (const part of m[1].split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const key = trimmed.split(':')[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(key)) out.push({ name: key, line: i + 1 });
      }
      continue;
    }
  }
  return out;
}

// Regex-based fallback for when acorn is absent.
// Handles multi-line export { ... } blocks and export * from "path" re-exports.
function _parseExportsWithRegex(content) {
  const reExportPaths = [];

  // Strip block comments and line comments to avoid false positives.
  const stripped = content
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/.*/g, '');

  let m;
  const starRe = /export\s*\*\s*(?:as\s+[A-Za-z_$][\w$]*\s+)?from\s+['"]([^'"]+)['"]/g;
  while ((m = starRe.exec(stripped)) !== null) {
    reExportPaths.push(m[1]);
  }

  // Handles both single-line and multi-line export { ... } [from "path"].
  const braceExports = [];
  const braceRe = /export\s*\{([^}]*)\}(?:\s*from\s+['"]([^'"]+)['"])?/gs;
  while ((m = braceRe.exec(stripped)) !== null) {
    const lineNum = (stripped.slice(0, m.index).match(/\n/g) || []).length + 1;
    for (const part of m[1].split(',')) {
      const alias = part.trim().replace(/\n/g, ' ').split(/\s+as\s+/);
      const exported = (alias[1] || alias[0]).trim();
      if (exported && /^[A-Za-z_$][\w$]*$/.test(exported)) {
        braceExports.push({ name: exported, line: lineNum });
      }
    }
    if (m[2] && !reExportPaths.includes(m[2])) reExportPaths.push(m[2]);
  }

  // Line-by-line pass covers function/class/const/module.exports declarations.
  const lineExports = extractJsExports(content);
  const seenNames = new Set(lineExports.map((e) => e.name));
  const exports = [...lineExports];
  for (const e of braceExports) {
    if (!seenNames.has(e.name)) { exports.push(e); seenNames.add(e.name); }
  }

  return { exports, reExportPaths };
}

// AST-level export extraction — handles multi-line export blocks; falls back to regex on acorn-absent / parse errors.
function parseExportsWithAcorn(filePath) {
  let content;
  try { content = fs.readFileSync(filePath, 'utf-8'); }
  catch { return { exports: [], reExportPaths: [] }; }

  let acorn;
  try { acorn = require('acorn'); }
  catch { return _parseExportsWithRegex(content); }

  let ast;
  try {
    ast = acorn.parse(content, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true });
  } catch {
    return { exports: extractJsExports(content), reExportPaths: [] };
  }

  const exports = [];
  const reExportPaths = [];

  for (const node of ast.body) {
    if (node.type === 'ExportNamedDeclaration') {
      if (node.source?.value) reExportPaths.push(node.source.value);
      if (node.declaration) {
        const d = node.declaration;
        if (d.id) {
          exports.push({ name: d.id.name, line: d.id.loc.start.line });
        } else if (d.declarations) {
          for (const v of d.declarations) {
            if (v.id?.type === 'Identifier') exports.push({ name: v.id.name, line: v.id.loc.start.line });
          }
        }
      }
      for (const spec of node.specifiers || []) {
        const name = spec.exported?.name;
        if (name) exports.push({ name, line: node.loc.start.line });
      }
    } else if (node.type === 'ExportDefaultDeclaration') {
      const id = node.declaration?.id;
      if (id) exports.push({ name: id.name, line: id.loc.start.line, isDefault: true });
    } else if (node.type === 'ExportAllDeclaration') {
      if (node.source?.value) reExportPaths.push(node.source.value);
    } else if (node.type === 'ExpressionStatement' && node.expression.type === 'AssignmentExpression') {
      // CommonJS export forms. The ESM node types above never match plain
      // `module.exports = ...` / `exports.foo = ...` — they're just an
      // AssignmentExpression to acorn — so a whole file of CJS exports came
      // back with an EMPTY export list from this function, which meant
      // "unused export" and "orphaned file" downstream both had nothing to
      // check against.
      const { left, right } = node.expression;
      if (left.type === 'MemberExpression' && !left.computed && left.property.type === 'Identifier') {
        const onModuleExports = left.object.type === 'MemberExpression'
          && !left.object.computed
          && left.object.object.type === 'Identifier' && left.object.object.name === 'module'
          && left.object.property.type === 'Identifier' && left.object.property.name === 'exports';
        const onExports = left.object.type === 'Identifier' && left.object.name === 'exports';
        if (onModuleExports || onExports) {
          // `module.exports.foo = ...` / `exports.foo = ...`
          exports.push({ name: left.property.name, line: left.property.loc.start.line });
        } else if (
          left.object.type === 'Identifier' && left.object.name === 'module'
          && left.property.name === 'exports' && right.type === 'ObjectExpression'
        ) {
          // `module.exports = { a, b, c: renamed }`
          for (const prop of right.properties) {
            if (prop.type !== 'Property' || prop.computed) continue;
            let name = null;
            if (prop.key.type === 'Identifier') name = prop.key.name;
            else if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') name = prop.key.value;
            if (name) exports.push({ name, line: prop.loc.start.line });
          }
        }
      }
    }
  }

  return { exports, reExportPaths };
}

// Recursively follow re-export chains to discover all files + names reachable from a package entry (Phase 1B).
function buildPackageExportSurface(entryFile, pkgDir, seen = new Set()) {
  const normEntry = path.normalize(entryFile);
  if (seen.has(normEntry)) return { reachableFiles: new Set(), exportedNames: new Set() };
  seen.add(normEntry);

  const reachableFiles = new Set([normEntry]);
  const exportedNames = new Set();

  const ext = path.extname(entryFile).toLowerCase();
  const needsLineHeuristic = ['.ts', '.tsx', '.mts', '.cts', '.jsx'].includes(ext);

  let exports;
  let reExportPaths;

  if (needsLineHeuristic) {
    let content;
    try { content = fs.readFileSync(entryFile, 'utf-8'); }
    catch { return { reachableFiles, exportedNames }; }
    exports = extractJsExports(content);
    reExportPaths = [];
    for (const m of content.matchAll(/^\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*from\s+['"]([^'"]+)['"]/gm)) {
      reExportPaths.push(m[1]);
    }
  } else {
    ({ exports, reExportPaths } = parseExportsWithAcorn(entryFile));
  }

  for (const exp of exports) exportedNames.add(exp.name);

  for (const rePath of reExportPaths) {
    const resolved = resolveImportPath(entryFile, rePath, pkgDir);
    if (!resolved) continue;
    try {
      const sub = buildPackageExportSurface(resolved, pkgDir, seen);
      for (const f of sub.reachableFiles) reachableFiles.add(f);
      for (const n of sub.exportedNames) exportedNames.add(n);
    } catch { /* error-ok — a workspace package that fails to resolve keeps the blanket suppression below */ }
  }

  return { reachableFiles, exportedNames };
}

// Merge a workspace package's entry surface into the global index sets (Phase 1B precision suppression).
// File reachability is the import graphs' job (src/core/import-graph.js,
// src/core/python-imports.js); this merges only the NAMES the package exports.
function populatePackageSurface(pkgDir, pkgName, importedNames, workspacePackagesWithSurface) {
  const entryFile = resolvePackageEntry(pkgDir, ALL_EXTS);
  if (!entryFile) return;
  try {
    const { exportedNames } = buildPackageExportSurface(entryFile, pkgDir);
    for (const n of exportedNames) importedNames.add(n);
    workspacePackagesWithSurface.add(pkgName);
  } catch { /* error-ok — non-blocking — blanket suppression fallback stays in effect */ }
}

/**
 * @param {string} content
 * @param {string} [fromFile] absolute path — lets `require(path.join(__dirname, …))`
 *   resolve (module-resolution.js `inlineComputedRequires`); without it only
 *   literal specifiers are read.
 * @param {string} [projectRoot]
 */
function extractJsImports(content, fromFile, projectRoot) {
  if (fromFile) content = inlineComputedRequires(content, fromFile, projectRoot);
  const names = new Set();
  const paths = new Set();
  // Paths imported as a WHOLE module (namespace / default / bare require, or a
  // dynamic import) — the importer can reach any export via member access
  // (`M.foo`) or a later destructure (`const { foo } = M`), which we can't
  // track statically. A file imported this way must NOT have its exports
  // flagged as unused. Only files imported EXCLUSIVELY by name are analysable.
  const namespacePaths = new Set();
  // Paths reached by at least one NAMED import (import { x } / { x } = require).
  const namedPaths = new Set();

  // The optional `type` after `import` handles TS type-only imports:
  //   import type { Foo } from './x'   /   import type Foo from './x'
  const importRe = /import\s+(?:type\s+)?(?:(\*\s+as\s+[A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*)|(\{[^}]*\})|(\{[^}]*\}\s*,\s*[A-Za-z_$][\w$]*)|([A-Za-z_$][\w$]*\s*,\s*\{[^}]*\}))?\s*(?:from\s+)?["']([^"']+)["']/g;
  let m;
  while ((m = importRe.exec(content)) !== null) {
    const p = m[6];
    paths.add(p);
    const spec = m[1] || m[2] || m[3] || m[4] || m[5] || '';
    // `import * as M`, `import M from`, and side-effect `import 'x'` bring the
    // whole module into reach; a spec containing `{...}` is a named import.
    if (m[1] || m[2] || m[5] || !spec) namespacePaths.add(p);
    if (spec) {
      const braces = spec.match(/\{([^}]*)\}/);
      if (braces) {
        namedPaths.add(p);
        for (const part of braces[1].split(',')) {
          let trimmed = part.trim();
          if (!trimmed) continue;
          // Strip a leading inline `type ` modifier (import { type Foo }).
          trimmed = trimmed.replace(/^type\s+/, '');
          const alias = trimmed.split(/\s+as\s+/);
          names.add(alias[0].trim());
        }
      }
      const bare = spec.match(/^([A-Za-z_$][\w$]*)/);
      if (bare) names.add(bare[1]);
    }
  }

  // Named CJS destructure: `const { a, b } = require('path')`.
  // The opening `{` must genuinely belong to the destructuring assignment —
  // anchored on a preceding const/let/var (or a statement boundary) — and the
  // capture excludes `{`, `}`, and `;` so it can never swallow an unrelated
  // earlier brace (e.g. a function body several lines up) or run past the end
  // of the statement. Newlines ARE allowed in the capture — prettier-wrapped
  // multi-line destructure lists are common and must still match.
  const destructRe = /(?<=^|[;{}\n]|\bconst|\blet|\bvar)[ \t]*\{\s*([^{};]+?)\s*\}\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = destructRe.exec(content)) !== null) {
    namedPaths.add(m[2]);
    for (const part of m[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const alias = trimmed.split(/\s*:\s*/);
      names.add(alias[0].trim());
    }
  }

  // Every remaining require('path') that wasn't the named-destructure form is a
  // whole-module require (`const M = require('path')`, `foo(require('path'))`,
  // or a bare side-effect require).
  const requireRe = /require\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = requireRe.exec(content)) !== null) {
    paths.add(m[1]);
    if (!namedPaths.has(m[1])) namespacePaths.add(m[1]);
  }

  const dynamicImportRe = /import\s*\(\s*["']([^"']+)["']\s*\)/g;
  while ((m = dynamicImportRe.exec(content)) !== null) {
    paths.add(m[1]);
    namespacePaths.add(m[1]); // dynamic import — whole module in reach
  }

  // Re-exports (barrel files). `export * from './x'` re-exports the whole
  // module — every export of './x' is now part of THIS module's surface, so
  // treat it as a namespace reference. `export { a, b } from './x'` re-exports
  // specific names. Without this, an index.ts barrel makes the underlying
  // files' exports look unused.
  const starReExportRe = /export\s*(?:type\s+)?\*\s*(?:as\s+[A-Za-z_$][\w$]*\s+)?from\s*["']([^"']+)["']/g;
  while ((m = starReExportRe.exec(content)) !== null) {
    paths.add(m[1]);
    namespacePaths.add(m[1]);
  }
  const namedReExportRe = /export\s*(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  while ((m = namedReExportRe.exec(content)) !== null) {
    paths.add(m[2]);
    for (let part of m[1].split(',')) {
      part = part.trim();
      if (!part) continue;
      part = part.replace(/^type\s+/, '');
      names.add(part.split(/\s+as\s+/)[0].trim());
    }
  }

  return { names, paths, namespacePaths };
}

function extractPyExports(content) {
  const out = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let m = line.match(/^(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
    if (m) {
      // A decorated def is REGISTERED by its decorator — route handlers
      // (@app.get), fixtures (@pytest.fixture), CLI commands (@cli.command),
      // celery tasks. Zero in-file references and zero imports is its normal,
      // healthy state, so it can never be a dead-code signal. Walk up through
      // the decorator block: blank lines, stacked decorators, and the
      // argument/continuation lines of a multi-line decorator call (tracked
      // by unbalanced parens on the walk up — a line that closes more parens
      // than it opens is the tail of a call started above it).
      let decorated = false;
      let openDebt = 0; // parens the lines below still owe to lines above
      for (let j = i - 1; j >= 0; j -= 1) {
        const t = lines[j].trim();
        const opens = (t.match(/\(/g) || []).length;
        const closes = (t.match(/\)/g) || []).length;
        if (t === '') continue;
        if (/^@/.test(t)) {
          if (closes + openDebt <= opens) { decorated = true; break; }
          openDebt -= (opens - closes);
          continue; // a stacked decorator above may still open the debt
        }
        if (closes > opens || openDebt > 0) {
          // continuation/tail of a multi-line call — keep walking up
          openDebt += (closes - opens);
          continue;
        }
        break; // an ordinary statement — no decorator block here
      }
      if (!m[1].startsWith('_') && !decorated) out.push({ name: m[1], line: i + 1 });
      continue;
    }
    m = line.match(/^class\s+([A-Za-z_][\w]*)/);
    if (m) {
      if (!m[1].startsWith('_')) out.push({ name: m[1], line: i + 1 });
      continue;
    }
    // NOTE: module-level UPPER_CASE assignments (REPO = ..., TASK_ID = ...) are
    // deliberately NOT treated as exports. In Python these are in-module config
    // constants used within the same file (or the script's own runtime state);
    // no other file "imports" them, so flagging them flooded the report with
    // false positives (300+ on one runner script). Only def/class — reusable
    // code units — are meaningful "unused export" signals.
  }
  // Drop any def/class that is REFERENCED elsewhere in its own file — a
  // dispatch table, registry, or internal call means it's used (and not safe
  // to delete), so it isn't dead even if no other file imports it. Common in
  // Python runner scripts: `def tool_x(): ...` then `if name == "x": tool_x()`.
  return out.filter((exp) => {
    const re = new RegExp(`\\b${exp.name}\\b`, 'g');
    const hits = (content.match(re) || []).length;
    return hits <= 1; // only the definition itself → genuinely unreferenced
  });
}

function extractPyImports(content) {
  const names = new Set();
  const paths = new Set();
  // Statement continuations (backslash, parenthesised import list) are joined
  // into logical lines first — one definition, src/core/python-imports.js.
  // Without it every name after the `(` in `from x import (\n  a,\n  b,\n)`
  // was invisible (2026-08-18 audit residue: python deadCode multi-line imports).
  const lines = logicalLines(content);
  for (const line of lines) {
    let m = line.match(/^\s*from\s+([.\w]+)\s+import\s+(.+?)(?:\s*#.*)?$/);
    if (m) {
      paths.add(m[1]);
      for (const part of m[2].split(',')) {
        const trimmed = part.trim();
        if (!trimmed || trimmed === '*') continue;
        const alias = trimmed.split(/\s+as\s+/);
        names.add(alias[0].trim());
      }
      continue;
    }
    m = line.match(/^\s*import\s+(.+?)(?:\s*#.*)?$/);
    if (m) {
      for (const part of m[1].split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const alias = trimmed.split(/\s+as\s+/);
        const first = alias[0].trim().split('.')[0];
        names.add(alias[1] ? alias[1].trim() : first);
        paths.add(alias[0].trim());
      }
    }
  }
  return { names, paths };
}

module.exports = {
  ALL_EXTS, JS_EXTS, PY_EXTS,
  resolvePackageEntry, resolveImportPath, resolveAlias, stripJsoncLite,
  extractJsExports, parseExportsWithAcorn,
  buildPackageExportSurface, populatePackageSurface,
  extractJsImports, extractPyExports, extractPyImports,
};
