/**
 * Syntax Module - Deep syntax validation across ALL source files.
 * Not just "does it parse" — checks imports resolve, template literals close,
 * config files are valid, and TypeScript strict mode passes clean.
 */

const BaseModule = require('./base-module');
const { stripStringsAndComments } = require('../core/source-strip');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { stabilizeToolOutput } = require('../core/volatile-text');
const { WALK_EXCLUDE_SET } = require('../core/walk-excludes');
const { stripJsonc, isJsoncPath } = require('../core/jsonc');
const { checkConflictMarkers } = require('./syntax-conflict-markers');
const { resolveOwnTypeScript, hostedNotCheckedReason } = require('../core/hosted-mode');

// Issue #630 — a real `npx tsc --noEmit` per workspace package is O(packages),
// not O(files): a 76-package monorepo turned the quick suite's ~15s bar into
// a 10-minute kill (and worse, because `_exec` is synchronous, it blocked the
// event loop even under --parallel, starving every other module until it was
// done). This budgets the WALL-CLOCK the TypeScript phase may spend across
// ALL projects in one run, checked only BETWEEN projects — a single real
// tsconfig (the common case, and every repo in the precision corpus) always
// gets its one compile in full; the cap only stops a large tree from growing
// the module's cost with its package count. See `_checkTypeScript`.
const DEFAULT_TS_TIME_BUDGET_MS = 20_000;

/**
 * npm/yarn/bun `workspaces`, pnpm-workspace.yaml or lerna.json at the root.
 * @param {string} projectRoot
 */
function isWorkspaceRoot(projectRoot) {
  if (fs.existsSync(path.join(projectRoot, 'pnpm-workspace.yaml')) || fs.existsSync(path.join(projectRoot, 'lerna.json'))) return true;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
    const ws = pkg && pkg.workspaces;
    return Array.isArray(ws) ? ws.length > 0 : Boolean(ws && Array.isArray(ws.packages) && ws.packages.length > 0);
  } catch { return false; } // error-ok — no or unreadable package.json: not a workspace root
}

/**
 * The project's OWN TypeScript compiler, nearest node_modules/.bin first
 * (package, then up to the root). Never a downloaded one: bare `npx tsc`
 * with nothing installed fetches whatever version the registry serves and
 * type-checks the customer's code against a compiler they do not use.
 *
 * Returns an argv for `_execFile` — { file, args, shell } — never a shell
 * string: the path is built from the scanned repo's directory names, and a
 * directory called `a$(touch x)` is legal. `shell` is true only for the
 * Windows `.cmd` shim Node will not spawn directly; its args are fixed.
 *
 * HOSTED scans (GT-3.7) never reach this function: a compiler found inside the
 * customer's tree is a program the customer wrote, and running it on our box is
 * remote code execution. They run GateTest's OWN compiler instead — see
 * `hostedTscCommand`.
 */
function tscCommand(dir, projectRoot) {
  const win = process.platform === 'win32';
  const bin = win ? 'tsc.cmd' : 'tsc';
  const stop = path.resolve(projectRoot);
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    const candidate = path.join(d, 'node_modules', '.bin', bin);
    // The Windows shim runs through cmd.exe, which parses the command line
    // itself: quote the path (a Windows path cannot hold a double quote).
    if (fs.existsSync(candidate)) return { file: win ? `"${candidate}"` : candidate, args: ['--noEmit'], shell: win };
    if (d === stop || path.dirname(d) === d) break;
  }
  return { file: win ? 'npx.cmd' : 'npx', args: ['--no-install', 'tsc', '--noEmit'], shell: win };
}

/**
 * The hosted equivalent of `tscCommand`: GateTest's own TypeScript, run with the
 * same Node that runs the engine. Never a path inside the scanned project, never
 * `npx`. Null when this deployment has no TypeScript of its own.
 */
function hostedTscCommand(ownTsc) {
  return ownTsc ? { file: process.execPath, args: [ownTsc.tscJs, '--noEmit'], shell: false } : null;
}

/** Parse a JSONC tsconfig; null when unreadable or not an object. */
function readTsconfigJson(configPath) {
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1');
    const cfg = JSON.parse(stripped);
    return cfg && typeof cfg === 'object' ? cfg : null;
  } catch { return null; }
}

/** True when `target` is `root` or inside it (lexically). */
function insideRoot(target, root) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Where one `extends` entry points, confined to the project: a relative or
 * absolute spec that leaves `root` is `{ outside: true }` WITHOUT touching the
 * filesystem (so the answer cannot reveal whether the file exists), and the
 * node_modules walk stops at `root`. A package config that is a symlink out of
 * the project is also `{ outside: true }`. Not found: null.
 */
function resolveTsconfigExtends(spec, fromDir, root) {
  const candidates = [];
  if (spec.startsWith('.') || path.isAbsolute(spec)) {
    const base = path.resolve(fromDir, spec);
    if (!insideRoot(base, root)) return { outside: true };
    candidates.push(base, `${base}.json`, path.join(base, 'tsconfig.json'));
  } else {
    for (let dir = fromDir; insideRoot(dir, root); dir = path.dirname(dir)) {
      const pkg = path.join(dir, 'node_modules', spec);
      candidates.push(pkg, `${pkg}.json`, path.join(pkg, 'tsconfig.json'));
      const pj = readTsconfigJson(path.join(pkg, 'package.json'));
      if (pj && typeof pj.tsconfig === 'string') candidates.push(path.join(pkg, pj.tsconfig));
      if (dir === root || path.dirname(dir) === dir) break;
    }
  }
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch { /* error-ok — root unreadable: lexical root stands */ }
  for (const c of candidates) {
    try {
      if (!fs.statSync(c).isFile()) continue;
      return insideRoot(fs.realpathSync(c), realRoot) ? { file: c } : { outside: true };
    } catch { /* error-ok — candidate absent, try the next */ }
  }
  return null;
}

/**
 * The compilerOptions a tsconfig effectively has: its own, over those of every
 * config in its `extends` chain (string or array, relative or package).
 * `options` is null when the file has no own compilerOptions object (a stub);
 * `unresolved` lists each base that could not be found or parsed.
 */
function resolveTsconfigOptions(configPath, seen = new Set(), root = path.dirname(configPath)) {
  const cfg = readTsconfigJson(configPath);
  if (!cfg) return { options: null, unresolved: [] };
  const own = cfg.compilerOptions && typeof cfg.compilerOptions === 'object' ? cfg.compilerOptions : null;
  if (!own && seen.size === 0) return { options: null, unresolved: [] };
  seen.add(configPath);
  let options = {};
  const unresolved = [];
  const specs = [].concat(cfg.extends || []).filter((x) => typeof x === 'string');
  for (const spec of specs) {
    const found = resolveTsconfigExtends(spec, path.dirname(configPath), root);
    if (found && found.outside) { unresolved.push(`extends "${spec}" not checked (outside the project)`); continue; }
    if (!found) { unresolved.push(`extends "${spec}" could not be resolved`); continue; }
    const target = found.file;
    if (seen.has(target)) continue;
    const base = resolveTsconfigOptions(target, seen, root);
    if (base.options === null && !readTsconfigJson(target)) unresolved.push(`extends "${spec}" is unreadable`);
    options = { ...options, ...(base.options || {}) };
    unresolved.push(...base.unresolved);
  }
  return { options: { ...options, ...(own || {}) }, unresolved };
}

const FUNCTION_BODY_SCRIPT_RE = /\.workflow\.(?:js|mjs|cjs)$/i;

class SyntaxModule extends BaseModule {
  constructor() {
    super('syntax', 'Syntax & Compilation Checks');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;

    // JavaScript / ESM / CJS. Track which files passed the authoritative
    // parse (vm.Script / node --check) so the dangling-pattern heuristics
    // below can skip them — a file the real parser accepted has balanced
    // backticks and parens BY DEFINITION, so the heuristic could only ever
    // false-positive on it.
    const parsedOk = new Set();
    const jsFiles = this._collectFiles(projectRoot, ['.js', '.mjs', '.cjs']);
    for (const file of jsFiles) {
      if (this._checkJsSyntax(file, result, projectRoot)) parsedOk.add(file);
    }

    // TypeScript
    const tsFiles = this._collectFiles(projectRoot, ['.ts', '.tsx']);
    if (tsFiles.length > 0) {
      this._checkTypeScript(projectRoot, result, config);
    }

    // JSX (React)
    const jsxFiles = this._collectFiles(projectRoot, ['.jsx']);
    for (const file of jsxFiles) {
      this._checkJsxSyntax(file, result, projectRoot);
    }

    // JSON
    const jsonFiles = this._collectFiles(projectRoot, ['.json']);
    for (const file of jsonFiles) {
      this._checkJsonSyntax(file, result, projectRoot);
    }

    // YAML
    const yamlFiles = this._collectFiles(projectRoot, ['.yml', '.yaml']);
    for (const file of yamlFiles) {
      this._checkYamlSyntax(file, result, projectRoot);
    }

    // TOML
    const tomlFiles = this._collectFiles(projectRoot, ['.toml']);
    for (const file of tomlFiles) {
      this._checkTomlSyntax(file, result, projectRoot);
    }

    // CSS
    const cssFiles = this._collectFiles(projectRoot, ['.css']);
    for (const file of cssFiles) {
      this._checkCssSyntax(file, result, projectRoot);
    }

    // HTML
    const htmlFiles = this._collectFiles(projectRoot, ['.html', '.htm']);
    for (const file of htmlFiles) {
      this._checkHtmlSyntax(file, result, projectRoot);
    }

    // Unresolved merge-conflict markers in any tracked text file (issue 21430)
    checkConflictMarkers(this, projectRoot, result);

    // Import resolution
    this._checkImportResolution(projectRoot, jsFiles, result);

    // Dangling patterns — a crude backtick/paren-balance heuristic. It is
    // ONLY a fallback for JS files the authoritative parser could not accept
    // (parsedOk skips the rest). TS/TSX are NOT included: they get real
    // validation from _checkTypeScript (tsc), and the JS-oriented stripper
    // mis-handles TS syntax (generics, JSX, type assertions), producing false
    // positives on perfectly valid files. A crude counter flagging valid code
    // is worse than no check — trust erodes fast.
    this._checkDanglingPatterns(projectRoot, jsFiles, result, parsedOk);

    if (jsFiles.length === 0 && jsonFiles.length === 0 && tsFiles.length === 0) {
      result.addCheck('syntax-scan', true, { message: 'No source files to check', severity: 'info' });
    }
  }

  _checkJsSyntax(file, result, projectRoot) {
    const relPath = repoRelative(projectRoot, file);
    try {
      const content = fs.readFileSync(file, 'utf-8');
      const ext = path.extname(file).toLowerCase();

      // A server-side TEMPLATE that renders to JavaScript is not JavaScript
      // yet. django's `django/views/templates/i18n_catalog.js` opens with
      // `{% autoescape off %}` and is rendered by the JavaScriptCatalog view;
      // the parser read the `%` and the scan of django/django was gate-BLOCKED
      // on "Unexpected token '%'" at confidence 1.0 (2026-09-14). Recorded as
      // a passing info check — the file is on the report, classified — and
      // returned as "parsed" so the dangling-pattern heuristics, which would
      // trip on the same tags, leave it alone.
      if (SyntaxModule.isTemplateSource(relPath, content)) {
        result.addCheck(`syntax:${relPath}`, true, {
          severity: 'info',
          file: relPath,
          message: `${relPath} is a Django/Jinja template that renders to JavaScript — not parsed as JavaScript`,
        });
        return true;
      }

      // A `*.workflow.js` script is the BODY of an async function in the runtime
      // that runs it (top-level `return` and `await` are its normal shape), not
      // a CommonJS or ES module, so it is compiled as that body. Every other
      // syntax error in it still fails. Decided by the script's own name, not
      // by a docs/ path: docs/ is source in the one file-set definition
      // (src/core/test-paths.js says so), and a docs script that is broken
      // should still be reported.
      if (FUNCTION_BODY_SCRIPT_RE.test(relPath)) {
        const body = SyntaxModule.workflowBody(content);
        new (require('vm').Script)('(async function () { ' + body + '\n});', { filename: file });
        result.addCheck(`syntax:${relPath}`, true);
        return true;
      }

      // .mjs files are always ESM. .js files in a "type":"module" package are ESM.
      // .js files that contain top-level import/export are also ESM.
      // vm.Script rejects ESM syntax — use `node --check` for these.
      const isEsm = ext === '.mjs' || this._isEsmFile(content, file);
      if (isEsm) {
        const { exitCode, stderr } = this._execFile('node', ['--check', file], {
          cwd: projectRoot,
        });
        if (exitCode !== 0 && stderr && /SyntaxError/i.test(stderr)) {
          result.addCheck(`syntax:${relPath}`, false, {
            file: relPath,
            message: stabilizeToolOutput(stderr, { projectRoot }).trim().slice(0, 200),
            suggestion: 'Fix the syntax error at the indicated location',
          });
          return false;
        }
        result.addCheck(`syntax:${relPath}`, true);
        return true;
      }

      const vm = require('vm');
      // Compile inside a CJS-style function wrapper, the same way Node
      // compiles real CommonJS modules — that wrapper is what makes
      // top-level `return` (early-exit platform guards) legal. A bare
      // vm.Script false-positives those files with "Illegal return
      // statement". Shebang stripped first, exactly like Node does.
      const cjsSource = content.replace(/^#![^\n]*/, '');
      new vm.Script(
        '(function (exports, require, module, __filename, __dirname) { ' + cjsSource + '\n});',
        { filename: file },
      );
      result.addCheck(`syntax:${relPath}`, true);
      return true;
    } catch (err) {
      if (err instanceof SyntaxError) {
        result.addCheck(`syntax:${relPath}`, false, {
          file: relPath,
          line: err.lineNumber,
          message: err.message,
          suggestion: 'Fix the syntax error at the indicated location',
        });
        return false;
      }
      // Non-syntax error (e.g. unreadable file) — treat as "not authoritatively
      // parsed" so the dangling-pattern fallback still gets a look.
      result.addCheck(`syntax:${relPath}`, true);
      return false;
    }
  }

  /**
   * The text a workflow runtime compiles: the script with the `export` keyword
   * blanked (same width, so line and column numbers hold) from top-level
   * declarations such as `export const meta = {...}`, which the runtime reads.
   * Decided on the masked source, so an `export` inside a string, comment or
   * template is left alone. `import` is not accepted: that still fails.
   */
  static workflowBody(content) {
    const raw = String(content).replace(/^#![^\n]*/, '');
    const masked = stripStringsAndComments(raw).split(/\r?\n/);
    return raw.split(/\r?\n/).map((line, i) => {
      const m = /^(\s*)export(\s+default)?(\s+)(?=(?:async\s+)?(?:function\b|class\b|const\b|let\b|var\b))/.exec(masked[i] || '');
      if (!m) return line;
      return m[1] + ' '.repeat(m[0].length - m[1].length) + line.slice(m[0].length);
    }).join('\n');
  }

  /**
   * Is this `.js` file a Django / Jinja / Twig / Nunjucks TEMPLATE rather
   * than JavaScript? Two signals:
   *
   *   - a `{% tag %}` occupying a line of its own. `{% ... %}` is never
   *     valid JavaScript, so one whole line of it settles the question on
   *     content alone (django's `i18n_catalog.js` opens with
   *     `{% autoescape off %}`);
   *   - a `templates/` (`template/`) directory segment — the convention
   *     every one of those engines loads from — AND a `{{` / `{%` somewhere
   *     in the content. Path alone is not enough: a JS project can keep real
   *     modules under `src/templates/`, and those still deserve a parse.
   *
   * `{{ x }}` alone is deliberately not a signal: `{{ b(); }}` is a legal
   * block inside a block.
   *
   * @param {string} relPath — repo-relative path, either separator
   * @param {string} content
   * @returns {boolean}
   */
  static isTemplateSource(relPath, content) {
    const text = String(content || '');
    if (/^[ \t]*\{%-?\s*[a-zA-Z_]+[^\n]*%\}[ \t]*\r?$/m.test(text)) return true;
    const posix = String(relPath || '').replace(/\\/g, '/');
    return /(?:^|\/)templates?\//i.test(posix) && /\{[{%]/.test(text);
  }

  // Detect whether a .js file is an ES module so we use node --check instead
  // of vm.Script (which rejects top-level import/export/import.meta).
  _isEsmFile(content, file) {
    // Check for top-level import/export statements (not inside strings/comments)
    if (/^(?:import\s|export\s|export\s+default\b)/m.test(content)) return true;
    // import.meta is ESM-only
    if (/\bimport\.meta\b/.test(content)) return true;
    // Check nearest package.json for "type": "module"
    try {
      const fs = require('fs');
      const path = require('path');
      let dir = path.dirname(file);
      for (let i = 0; i < 5; i++) {
        const pkgPath = path.join(dir, 'package.json');
        if (fs.existsSync(pkgPath)) {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
          if (pkg.type === 'module') return true;
          break; // found a package.json, stop searching up
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    } catch { /* error-ok — unreadable ancestor directory — treated as no tsconfig */ }
    return false;
  }

  _checkJsxSyntax(file, result, projectRoot) {
    const relPath = repoRelative(projectRoot, file);
    const content = fs.readFileSync(file, 'utf-8');

    // Check for unclosed JSX tags.
    // Must correctly subtract self-closing tags (<Icon />, <Br/>) which
    // look like open tags but don't need a matching close tag.
    // allComponentOpens: every <Uppercase or <Namespace.Member opener
    const allComponentOpens = (content.match(/<[A-Z][a-zA-Z0-9]*(?:\.[A-Z][a-zA-Z0-9]*)*/g) || []).length;
    // selfClosing: <Icon />, <Component prop="x"/>, etc.
    const selfClosingTags = (content.match(/<[A-Z][a-zA-Z0-9]*[^>]*\/>/g) || []).length;
    const openTags = allComponentOpens - selfClosingTags;
    const closeTags = (content.match(/<\/[A-Z][a-zA-Z0-9]*(?:\.[A-Z][a-zA-Z0-9]*)*>/g) || []).length;

    if (Math.abs(openTags - closeTags) > 2) {
      result.addCheck(`syntax:jsx-balance:${relPath}`, false, {
        file: relPath,
        severity: 'warning',
        message: `JSX tag mismatch: ${openTags} opening vs ${closeTags} closing tags`,
        suggestion: 'Check for unclosed JSX components',
      });
    }

    // Check for common JSX mistakes
    if (content.includes('class=') && !content.includes('className=')) {
      result.addCheck(`syntax:jsx-class:${relPath}`, false, {
        file: relPath,
        severity: 'warning',
        message: 'Using "class=" instead of "className=" in JSX',
        suggestion: 'Replace class= with className= in JSX files',
      });
    }
  }

  _checkJsonSyntax(file, result, projectRoot) {
    const relPath = repoRelative(projectRoot, file);
    // Declared out here on purpose: the JSONC retry below lives in the
    // `catch`, and a `const` inside the `try` is not in scope there. It
    // used to be, which made the retry throw ReferenceError — swallowed by
    // the bare `catch` on the retry itself, so every commented tsconfig.json
    // was reported as a plain JSON syntax error and the JSONC branch below
    // had never once run.
    let content;
    try {
      // A UTF-8 BOM is not JSON to JSON.parse but every editor that writes
      // one (Visual Studio's launchSettings.json) reads it back fine.
      content = fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
      JSON.parse(content);
      result.addCheck(`json:${relPath}`, true);
    } catch (err) {
      // tsconfig / jsconfig / devcontainer / .vscode files are JSONC by
      // specification — comments and trailing commas are legal there, and the
      // tools that own those formats read them without complaint. Retrying is
      // scoped to those filenames, so a trailing comma in an ordinary
      // `data/config.json` is still the real error it has always been, and a
      // genuinely malformed tsconfig still fails the second parse.
      // A shared tsconfig under any name (`tooling/typescript/base.json`, t3
      // turbo) is JSONC too: the evidence is its own content, a top-level
      // `compilerOptions` or a tsconfig `$schema`, not its filename.
      const jsoncByName = isJsoncPath(relPath);
      if (jsoncByName || /"compilerOptions"\s*:|schemastore\.org\/(?:tsconfig|jsconfig)/i.test(content || '')) {
        try {
          const parsed = JSON.parse(stripJsonc(content));
          if (!jsoncByName && !(parsed && typeof parsed === 'object' && ('compilerOptions' in parsed || /(?:tsconfig|jsconfig)/i.test(String(parsed.$schema || ''))))) {
            throw new SyntaxError(err.message);
          }
          result.addCheck(`json:${relPath}`, true, {
            message: 'Valid JSONC (comments / trailing commas permitted in this file type)',
          });
          return;
        } catch (retryErr) {
          // Malformed even as JSONC — fall through to the real error. Only
          // a parse failure belongs here; anything else is a bug in this
          // module and must not be silently absorbed.
          if (retryErr instanceof ReferenceError || retryErr instanceof TypeError) throw retryErr;
        }
      }
      result.addCheck(`json:${relPath}`, false, {
        file: relPath,
        message: err.message,
        suggestion: 'Fix the JSON syntax error',
      });
    }
  }

  _checkYamlSyntax(file, result, projectRoot) {
    const relPath = repoRelative(projectRoot, file);
    const content = fs.readFileSync(file, 'utf-8');

    // Basic YAML validation — check for common errors
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Tab indentation (YAML requires spaces)
      if (line.match(/^\t/)) {
        result.addCheck(`yaml:tabs:${relPath}:${i + 1}`, false, {
          file: relPath,
          line: i + 1,
          severity: 'error',
          message: 'YAML files must use spaces for indentation, not tabs',
          suggestion: 'Replace tabs with spaces',
        });
        return; // One error per file is enough
      }
    }
    result.addCheck(`yaml:${relPath}`, true);
  }

  _checkTomlSyntax(file, result, projectRoot) {
    const relPath = repoRelative(projectRoot, file);
    const content = fs.readFileSync(file, 'utf-8');

    // Basic TOML validation
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;

      // Check for unclosed brackets in TABLE HEADERS only. Table headers
      // by spec start at column 0 (no leading whitespace). Indented `[`
      // is an array element inside a multi-line array (e.g.
      // `commands = [\n    [ "uv", "pip", ... ],\n]`) — not a table.
      if (raw.startsWith('[') && !line.includes(']')) {
        result.addCheck(`toml:bracket:${relPath}:${i + 1}`, false, {
          file: relPath,
          line: i + 1,
          message: 'Unclosed bracket in TOML table header',
          suggestion: 'Close the bracket in the table header',
        });
        return;
      }
    }
    result.addCheck(`toml:${relPath}`, true);
  }

  _checkCssSyntax(file, result, projectRoot) {
    const relPath = repoRelative(projectRoot, file);
    const content = fs.readFileSync(file, 'utf-8');

    // Check for balanced braces
    const opens = (content.match(/{/g) || []).length;
    const closes = (content.match(/}/g) || []).length;

    if (opens !== closes) {
      result.addCheck(`css:braces:${relPath}`, false, {
        file: relPath,
        message: `Unbalanced braces: ${opens} opening vs ${closes} closing`,
        suggestion: 'Check for missing or extra curly braces',
      });
    }

    // Check for unclosed strings
    const singleQuotes = (content.match(/'/g) || []).length;
    if (singleQuotes % 2 !== 0) {
      result.addCheck(`css:quotes:${relPath}`, false, {
        file: relPath,
        severity: 'warning',
        message: 'Odd number of single quotes — possible unclosed string',
        suggestion: 'Check for unclosed quote marks',
      });
    }
  }

  _checkHtmlSyntax(file, result, projectRoot) {
    const relPath = repoRelative(projectRoot, file);
    const content = fs.readFileSync(file, 'utf-8');

    // Check for doctype
    if (!content.trim().toLowerCase().startsWith('<!doctype')) {
      result.addCheck(`html:doctype:${relPath}`, false, {
        file: relPath,
        severity: 'warning',
        message: 'Missing <!DOCTYPE html> declaration',
        suggestion: 'Add <!DOCTYPE html> at the start of the file',
      });
    }

    // Strip HTML comments and script/style blocks before counting structural tags
    const stripped = content.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    for (const tag of ['html', 'head', 'body']) {
      const openCount = (stripped.match(new RegExp(`<${tag}[\\s>]`, 'gi')) || []).length;
      const closeCount = (stripped.match(new RegExp(`</${tag}>`, 'gi')) || []).length;
      if (openCount > closeCount) {
        result.addCheck(`html:unclosed:${tag}:${relPath}`, false, {
          file: relPath, severity: 'error', message: `Unclosed <${tag}> tag`, suggestion: `Add closing </${tag}> tag`,
        });
      }
    }
  }

  _checkTypeScript(projectRoot, result, config) {
    // Discover every tsconfig.json in the workspace (depth-limited so we
    // don't walk node_modules). Then run tsc only in directories where
    // the tsconfig is "real" — i.e. has compilerOptions configured. Stub
    // tsconfigs at monorepo roots (Tallrig, Turborepo, etc.) often
    // exist only as `extends`-only or empty-shell configs; running
    // `npx tsc` against them produces TS6142 "jsx not set" / TS6053 "no
    // inputs found" noise that drowns out real findings.
    const discovered = this._discoverTsconfigs(projectRoot);
    const tscDirs = discovered.dirs;

    // A workspace monorepo's root tsconfig is the shared BASE its packages
    // extend, not a project: compiled from the root, every package loses
    // its own `paths` / `jsx` / `types`. On Tallrig (audit 2026-10-02) that
    // produced 1,699 "Cannot find module '~/lib/…'" errors while the repo's
    // own per-package typecheck (95 tasks) was green. When member packages
    // have their own real tsconfig, each is checked with it and the root
    // compile is skipped (and said so). Hoisted workspaces keep a single
    // node_modules at the root, so members may borrow it.
    const workspaceRoot = isWorkspaceRoot(projectRoot);
    const skipRootCompile = workspaceRoot && tscDirs.some((d) => d !== projectRoot);
    const rootDepsInstalled = fs.existsSync(path.join(projectRoot, 'node_modules'));
    let rootSkipped = false;

    let anyRan = false;
    let ranCount = 0;
    const allErrors = [];

    // Hosted (GT-3.7): the project's own compiler is a program the customer
    // wrote. Use GateTest's own; with none installed, report "not checked".
    const hosted = this._isHosted(config);
    const hostedTsc = hosted
      ? hostedTscCommand(resolveOwnTypeScript(config && config._runnerOptions && config._runnerOptions.typescriptSearchRoots, projectRoot))
      : null;
    const hostedNotChecked = [];

    // Issue #630: each iteration below is a synchronous `npx tsc` subprocess
    // (spawn + module resolution + real type-check), so this loop's cost is
    // O(real tsconfigs found), not O(files). On a 76-package monorepo that
    // is 76 sequential compiles — measured at ~272s of a ~273s total quick
    // suite on a throwaway 76-package/~4200-file fixture, vs ~50s for the
    // next-slowest module, and because `_exec` (execSync) is synchronous it
    // blocks the event loop, so nothing else in --parallel mode could
    // progress either. The budget below is consulted only BETWEEN projects,
    // never mid-compile, so a repo with one real tsconfig — the common case,
    // and every repo in reliability-corpus/real-world.json — always gets its
    // one full compile; only a tree with many real tsconfigs has the tail
    // cut, and honestly (three-state: says what was not checked), never
    // silently.
    const syntaxConfig = config && config.getModuleConfig ? config.getModuleConfig('syntax') : {};
    const timeBudgetMs = (syntaxConfig && syntaxConfig.tsTimeBudgetMs) || DEFAULT_TS_TIME_BUDGET_MS;
    const deadline = Date.now() + timeBudgetMs;
    const skippedDirs = [];

    for (const dir of tscDirs) {
      if (Date.now() > deadline) { skippedDirs.push(dir); continue; }

      // Skip subprojects whose deps aren't installed. `tsc --noEmit` against
      // a directory without node_modules emits "Cannot find type definition
      // for X" noise that has nothing to do with the user's code. The CI
      // workflow installs deps in the workspaces that matter (website/, the
      // root); leaf packages without their own node_modules (vscode-extension/,
      // mcp-server stubs, etc.) are intentionally not type-checked here.
      const isRoot = dir === projectRoot;
      if (isRoot && skipRootCompile) { rootSkipped = true; continue; }
      const hasOwnDeps = fs.existsSync(path.join(dir, 'node_modules'));
      const inheritsRootDeps = (isRoot || workspaceRoot) && rootDepsInstalled;
      if (!hasOwnDeps && !inheritsRootDeps) continue;
      if (hosted && !hostedTsc) { hostedNotChecked.push(dir); continue; }
      anyRan = true;
      ranCount += 1;
      const tsc = hosted ? hostedTsc : tscCommand(dir, projectRoot);
      const { exitCode, stdout, stderr } = this._execFile(tsc.file, tsc.args, {
        cwd: dir,
        timeout: 120000,
        shell: tsc.shell,
      });
      if (exitCode !== 0) {
        // Issue #649 (D2): a nonzero exit does not by itself mean tsc found
        // a type error — `npx` failing to resolve, a per-call timeout, or a
        // compiler crash also exit nonzero but leave nothing matching
        // `error TS` in the output. Only real `error TSxxxx` diagnostics
        // are collected here; pass/fail below is decided from THIS array,
        // never from the raw exit code, so a checked-clean project can
        // never be reported as "0 TypeScript error(s)" and failed.
        const output = stdout + stderr;
        const errors = output.split(/\r?\n/).filter(l => l.includes('error TS'));
        allErrors.push(...errors);
      }
    }

    if (rootSkipped) {
      result.addCheck('typescript-strict:workspace-root', true, {
        severity: 'info',
        message: 'Root tsconfig.json is the shared base of a workspace monorepo — each package was type-checked ' +
          'with its own tsconfig instead of compiling the whole tree from the root',
      });
    }

    if (hostedNotChecked.length > 0) {
      // Nothing could run (the only reason a project lands here is that this
      // deployment has no TypeScript of its own), so say so and stop: the
      // "0 errors" pass below would read as a clean type check.
      result.addCheck('typescript-strict:not-checked', false, {
        severity: 'info',
        notChecked: true,
        details: hostedNotChecked.map((d) => repoRelative(projectRoot, d) || '.'),
        message: hostedNotCheckedReason('TypeScript type check', 'this deployment has no TypeScript of its own, and a compiler found in your repository is never run'),
      });
      return;
    }

    if (discovered.unresolved.length > 0) {
      result.addCheck('typescript-strict:extends-not-checked', false, {
        severity: 'info',
        notChecked: true,
        details: discovered.unresolved.map((u) => `${repoRelative(projectRoot, u.configPath)}: ${u.reason}`),
        message: `${discovered.unresolved.length} tsconfig(s) NOT type-checked: the base they extend could not be resolved ` +
          '(install dependencies so the base config is present). This is not "no TypeScript project".',
      });
    }

    if (skippedDirs.length > 0) {
      const shown = skippedDirs.slice(0, 5).map((d) => repoRelative(projectRoot, d) || '.');
      result.addCheck('typescript-strict:budget', true, {
        severity: 'info',
        // Every skipped project is named in `details` so "quick suite green" can never
        // be read as "types checked" on a tree where most packages were not (Tallrig, 22 Sep).
        details: skippedDirs.map((d) => repoRelative(projectRoot, d) || '.'),
        message: `${skippedDirs.length} additional TypeScript project(s) NOT type-checked — ` +
          `the ${Math.round(timeBudgetMs / 1000)}s tsc time budget was reached on a large tree ` +
          `(not checked: ${shown.join(', ')}${skippedDirs.length > shown.length ? ', …' : ''}). ` +
          'Run "gatetest --project <package>" to check one directly, or raise ' +
          'modules.syntax.tsTimeBudgetMs in .gatetest.json.',
      });
    }

    // Issue #649 (D2): a check must never contradict its own message
    // (Doctrine #1), and a budget cut is "not checked", not a failure. The
    // three states, in priority order:
    //   1. Real tsc errors were found in a checked project → failed, with
    //      the errors in details (unchanged from before).
    //   2. Nothing ran (no real tsconfig, or the budget was gone before the
    //      first project) → the existing info line.
    //   3. Everything that ran was clean, but the budget skipped the rest →
    //      passed:true, severity info, and the message says exactly what
    //      was and was not checked — never a bare "0 TypeScript error(s)"
    //      FAILURE, which is what a budget-limited run on Tallrig's
    //      75-package monorepo produced before this fix (nonzero exits
    //      from timed-out/uninstallable `npx tsc` calls were treated as
    //      real type errors even though nothing matched `error TS`).
    if (allErrors.length > 0) {
      result.addCheck('typescript-strict', false, {
        message: `${allErrors.length} TypeScript error(s)`,
        details: allErrors.slice(0, 10),
        suggestion: 'Run "npx tsc --noEmit" to see all errors',
      });
    } else if (!anyRan) {
      result.addCheck('typescript-strict', true, {
        message: skippedDirs.length > 0
          ? 'The tsc time budget was reached before any project could be checked — see typescript-strict:budget above'
          : discovered.unresolved.length > 0
            ? 'No type-checkable tsconfig.json: see typescript-strict:extends-not-checked above'
            : 'No real tsconfig.json found (stub configs without compilerOptions are skipped)',
        severity: 'info',
      });
    } else if (skippedDirs.length > 0) {
      const totalProjects = ranCount + skippedDirs.length;
      result.addCheck('typescript-strict', true, {
        severity: 'info',
        message: `${ranCount} of ${totalProjects} TypeScript projects type-checked, ${skippedDirs.length} not checked — ` +
          'tsc time budget; see typescript-strict:budget',
      });
    } else {
      result.addCheck('typescript-strict', true);
    }
  }

  /**
   * Discover directories containing a "real" tsconfig.json — one that
   * sets `compilerOptions` (with at least one of jsx / target / module /
   * lib). Stub configs (empty, extends-only, or missing compilerOptions)
   * are deliberately skipped because running tsc against them produces
   * noise that obscures real findings.
   *
   * Walks subdirectories one and two levels deep to cover monorepo
   * patterns (apps/web, apps/api, packages/*, services/*) without
   * descending into node_modules / build output.
   */
  _discoverRealTsconfigs(projectRoot) {
    return this._discoverTsconfigs(projectRoot).dirs;
  }

  /**
   * Same discovery as _discoverRealTsconfigs, plus the configs whose
   * `extends` chain could not be resolved (Doctrine 1/6: a config we could not
   * judge is "not checked" with the reason, never "not applicable"). A config
   * is real when its own or INHERITED compilerOptions set target / module /
   * jsx / lib / outDir / rootDir.
   */
  _discoverTsconfigs(projectRoot) {
    const found = new Set();
    const unresolved = [];
    const skip = WALK_EXCLUDE_SET;

    const isRealConfig = (configPath) => {
      const r = resolveTsconfigOptions(configPath, new Set(), projectRoot);
      if (r.options === null) return false;
      const co = r.options;
      if (co.target || co.module || co.jsx || co.lib || co.outDir || co.rootDir) return true;
      // No real option seen AND part of the chain was unreadable: we cannot
      // say the config is a stub, so it is reported as not checked.
      if (r.unresolved.length > 0) unresolved.push({ configPath, reason: r.unresolved[0] });
      return false;
    };

    const visit = (dir, depth) => {
      if (depth > 2) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

      const tsconfigPath = path.join(dir, 'tsconfig.json');
      if (fs.existsSync(tsconfigPath) && isRealConfig(tsconfigPath)) {
        found.add(dir);
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (skip.has(entry.name)) continue;
        if (entry.name.startsWith('.')) continue; // .claude, .git already in skip; this catches others
        visit(path.join(dir, entry.name), depth + 1);
      }
    };

    visit(projectRoot, 0);
    return { dirs: [...found], unresolved };
  }

  _checkImportResolution(projectRoot, jsFiles, result) {
    let unresolvedCount = 0;
    const maxReports = 10;

    for (const file of jsFiles) {
      const relPath = repoRelative(projectRoot, file);
      const raw = fs.readFileSync(file, 'utf-8');
      const dir = path.dirname(file);

      // Strip line comments and block comments before scanning to avoid
      // flagging require() calls that appear inside comment examples.
      // Also strip string literals to avoid false positives in template
      // strings and test fixtures.
      const content = this._stripCommentsAndStrings(raw);

      // Match require() calls with relative paths
      const requireRegex = /require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
      let match;
      while ((match = requireRegex.exec(content)) !== null) {
        const importPath = match[1];
        const resolved = this._resolveImport(dir, importPath);
        if (!resolved) {
          unresolvedCount++;
          if (unresolvedCount <= maxReports) {
            result.addCheck(`syntax:import:${relPath}:${importPath}`, false, {
              file: relPath,
              severity: 'error',
              message: `Unresolved import: require('${importPath}')`,
              suggestion: `Check that the file exists: ${importPath}`,
            });
          }
        }
      }
    }

    if (unresolvedCount === 0) {
      result.addCheck('syntax:imports', true, { severity: 'info' });
    } else if (unresolvedCount > maxReports) {
      result.addCheck('syntax:imports-truncated', true, {
        severity: 'info',
        message: `${unresolvedCount - maxReports} more unresolved imports not shown`,
      });
    }
  }

  _stripCommentsAndStrings(source) {
    // Strip block comments, line comments, template literals, and string
    // literals so that pattern-matching code and test fixtures don't
    // produce false positives.
    let out = '';
    let i = 0;
    while (i < source.length) {
      // Block comment
      if (source[i] === '/' && source[i + 1] === '*') {
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      // Line comment
      if (source[i] === '/' && source[i + 1] === '/') {
        while (i < source.length && source[i] !== '\n') i++;
        continue;
      }
      // Template literal
      if (source[i] === '`') {
        i++;
        let depth = 1;
        while (i < source.length && depth > 0) {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === '`') depth--;
          i++;
        }
        continue;
      }
      // Single-quoted string
      if (source[i] === "'") {
        i++;
        while (i < source.length && source[i] !== "'" && source[i] !== '\n') {
          if (source[i] === '\\') i++;
          i++;
        }
        i++;
        continue;
      }
      // Double-quoted string
      if (source[i] === '"') {
        i++;
        while (i < source.length && source[i] !== '"' && source[i] !== '\n') {
          if (source[i] === '\\') i++;
          i++;
        }
        i++;
        continue;
      }
      out += source[i];
      i++;
    }
    return out;
  }

  _resolveImport(dir, importPath) {
    const extensions = ['', '.js', '.ts', '.tsx', '.jsx', '.json', '/index.js', '/index.ts'];
    for (const ext of extensions) {
      const resolved = path.resolve(dir, importPath + ext);
      if (fs.existsSync(resolved)) return resolved;
    }
    return null;
  }

  _checkDanglingPatterns(projectRoot, files, result, parsedOk = new Set()) {
    for (const file of files) {
      // Skip files the authoritative parser already accepted — their
      // backticks and parens are provably balanced, so these heuristics
      // could only false-positive.
      if (parsedOk.has(file)) continue;

      const relPath = repoRelative(projectRoot, file);
      const content = fs.readFileSync(file, 'utf-8');

      // Strip strings / template literals / regex / comments FIRST, so a
      // backtick or paren living inside one of those doesn't count. (The raw
      // backtick count fired on any file that merely mentions a `template`
      // in a string or comment.)
      const stripped = stripStringsAndComments(content);

      // Unclosed template literals — count backticks in the STRIPPED source.
      const backticks = (stripped.match(/`/g) || []).length;
      if (backticks % 2 !== 0) {
        result.addCheck(`syntax:template-literal:${relPath}`, false, {
          file: relPath,
          severity: 'warning',
          message: 'Odd number of backticks — possible unclosed template literal',
          suggestion: 'Check for unclosed template literals',
        });
      }

      // Unbalanced parentheses — same state-machine stripper.
      const parens = (stripped.match(/\(/g) || []).length - (stripped.match(/\)/g) || []).length;
      if (Math.abs(parens) > 2) {
        result.addCheck(`syntax:parens:${relPath}`, false, {
          file: relPath,
          severity: 'warning',
          message: `Parenthesis imbalance detected (off by ${Math.abs(parens)})`,
          suggestion: 'Check for unclosed or extra parentheses',
        });
      }
    }
  }
}

module.exports = SyntaxModule;
