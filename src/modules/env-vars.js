/**
 * Env-Vars Module — cross-check code references against declared env.
 *
 * Two silent footguns every team has:
 *
 *   1. `process.env.STRIPE_SECRET_KEY` appears in code but isn't in
 *      `.env.example`. The developer has it locally; nobody else
 *      does. Production deploy: app boots, endpoint 500s on first
 *      request. "Works on my machine" squared.
 *
 *   2. `.env.example` lists `FEATURE_FLAG_OLD_CHECKOUT` that no code
 *      reads anymore. Dead config accumulates. New engineers copy
 *      it into their `.env`, wonder what it does, ship pull requests
 *      toggling a flag that no longer exists.
 *
 * Competitors:
 *   - `dotenv-linter` (Rust) checks `.env` file syntax only — not
 *     cross-reference with code.
 *   - `@dotenvx/dotenvx` has a `diff` subcommand but only between two
 *     `.env` files — not against source.
 *   - Nothing unifies code-↔-env contract verification.
 *
 * Approach (two-phase, line-heuristic):
 *
 *   Phase 1 — Harvest declared env keys from:
 *     - `.env.example` / `.env.sample` / `.env.template` /
 *       `.env.local.example` (these are the public contract)
 *     - `.env` (local defaults — counts as "declared" for the purpose
 *       of "is this accessible")
 *     - `config.yml` / `docker-compose.yml` env blocks
 *     - `.github/workflows/*.yml` `env:` blocks
 *     - `vercel.json` / `netlify.toml` env blocks
 *     - an env MANIFEST: a source file that lists every variable as an entry
 *       with a name and its documentation (`{ name: "DATABASE_URL", level:
 *       "required", whenMissing: "..." }`, or `DATABASE_URL: { description }`).
 *       It is the contract for a repo that keeps its variables there instead
 *       of in `.env.example` (Tallrig: 325 entries, 100 false errors
 *       before 2026-10-31, issue #17805). Recognised by structure, never by
 *       file name alone (see `harvestManifestKeys`); a key in neither the
 *       manifest nor a `.env*` file is still missing.
 *
 *   Phase 2 — Harvest referenced env keys from source:
 *     - JS/TS: `process.env.<KEY>` / `process.env["<KEY>"]`
 *     - JS/TS: `const { KEY } = process.env`
 *     - JS/TS: `env.<KEY>` / `env["<KEY>"]` in a file that shows where `env`
 *       comes from — `env = process.env` (an alias or a parameter default)
 *       or `env` as a parameter the caller injects. Dependency-injected
 *       config is how testable code reads the environment; before
 *       2026-09-13 every such read was invisible and the keys it consumed
 *       were reported as dead configuration (11 on this repo).
 *     - Python: `os.environ["FOO"]` / `os.environ.get("FOO")` /
 *       `os.getenv("FOO")`
 *     - Go: `os.Getenv("FOO")` / `os.LookupEnv("FOO")`
 *     - Next.js: `process.env.NEXT_PUBLIC_*` (client-exposed)
 *     - ONE marker for the reads no regex can see — a key built at runtime
 *       (`env[`${prefix}${name}`]`) or looked up through a helper
 *       (`envOr('KEY', d)`): a comment beside the read naming the keys, or
 *       a prefix with a trailing `*` when the code reads a whole family —
 *       the comment opener followed directly by `env:`, e.g.
 *
 *           env: TALLRIG_* VAPRON_* PLATFORM_CANONICAL_HOST   (after `//`)
 *           env: SELF_SCAN_STATUS_URL                          (after `#`)
 *
 *       An exact key in a marker is a read (and is missing-from-example
 *       when undeclared); a `PREFIX_*` only says "every declared key with
 *       this prefix is consumed here".
 *
 *   Phase 3 — Cross-reference and flag:
 *     - Referenced in code, NOT declared anywhere → error
 *     - Declared in a `.env*` file, NOT referenced in code → warning. Only
 *       the env FILES are the contract here: a key that exists only in a
 *       workflow `env:` block, a `secrets.X`, or a compose `${X}` is read
 *       by that workflow's own `run:` steps or by compose itself, which
 *       this module does not read — calling it "dead" was a guess (18 on
 *       this repo before 2026-09-13, every one consumed by the shell).
 *     - `NEXT_PUBLIC_*` referenced server-side only → info
 *
 * Rules:
 *
 *   error:   `process.env.X` read in source but `X` is absent from
 *            every declared env source (deploy will boot a broken app).
 *            (rule: `env-vars:missing-from-example:<KEY>`)
 *            Only an UNGUARDED read is an error. Quiet (at most a warning):
 *            a fallback (`|| d`, `?? d`, `parseInt(X, 10) || d`, `.get(K, d)`),
 *            a test of the same key (`if (X)`, `X &&`, `!X`, a binding tested
 *            later), an `A || X` alternative chain, a Python block under
 *            `if "X" in os.environ:`, an assignment, a platform variable, and a
 *            `runtimeEnv: { X: process.env.X }` entry (the validated schema
 *            decides: a REQUIRED schema entry is one finding at the schema line,
 *            an optional or defaulted one makes bare reads documentation debt).
 *
 *   info:    a default port (`process.env.X ?? 6432`, `*_PORT=` in an env
 *            example, a compose `${X:-6432}`, a local URL default) that
 *            nothing in the repo listens on (`listen(`, compose ports,
 *            EXPOSE, unit file). NOT CHECKED when the repo declares no
 *            listener at all.
 *            (rule: `env-vars:default-listener:<KEY>:<port>:<file>`)
 *
 *   warning: `X=...` declared in `.env.example` (or any `.env*` file) but
 *            nothing reads it anywhere in source. The finding points at the
 *            declaring file and line.
 *            (rule: `env-vars:unused-in-code:<KEY>`)
 *
 *   info:    `NEXT_PUBLIC_*` key — recorded for visibility (these
 *            are bundled into client code and visible to end users,
 *            so "secret-shaped" names here are dangerous).
 *            (rule: `env-vars:client-exposed:<KEY>`)
 *
 * TODO(gluecron): host-neutral — but the CI env harvest will need a
 * Gluecron adapter once Gluecron publishes its workflow schema.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { findRepoRoot } = require('../core/repo-root');
const { listWorkspacePackages, nearestWorkspacePackage } = require('../core/workspaces');
const BaseModule = require('./base-module');
const { analyzeDefaultListeners } = require('../core/default-listener');

// Directory excludes beyond what `BaseModule._collectFiles` already skips
// (node_modules, .git, dist, build, coverage, .next, out, …). The old
// private walk (removed under KI #104) also skipped these.
const EXTRA_EXCLUDES = ['.terraform'];

const CODE_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.go',
]);

const ENV_BASENAME_RE = /^\.env(?:\.(?:example|sample|template|local\.example|production\.example))?$/i;

const CI_WORKFLOW_RE = /\.ya?ml$/i;

// Test paths contain scanner fixtures like `"process.env.SOME_KEY"` embedded
// as string literals; they'd pollute the reference set with keys that
// are not real app env reads. Skip.

// Local-dev config files legitimately read env vars (BASE_URL, CI)
// that CI sets at runtime; they don't need `.env.example` entries.
const DEV_CONFIG_BASENAME_RE = /^(?:playwright|vitest|jest|cypress|webpack|vite|rollup|next|tailwind|postcss|babel|eslint|prettier)\.config\.(?:js|mjs|cjs|ts|mts|cts)$/i;

// Keys that are _always_ considered declared — they come from the
// runtime/platform, not from the app.
const RUNTIME_ENV_ALLOWLIST = new Set([
  'NODE_ENV', 'PORT', 'HOST', 'HOME', 'PATH', 'USER', 'PWD', 'LANG',
  'TZ', 'TMPDIR', 'TEMP', 'TMP', 'CI', 'VERCEL', 'VERCEL_ENV',
  'VERCEL_URL', 'VERCEL_REGION', 'VERCEL_GIT_COMMIT_SHA',
  'VERCEL_GIT_COMMIT_REF', 'VERCEL_GIT_COMMIT_MESSAGE',
  'VERCEL_GIT_COMMIT_AUTHOR_LOGIN', 'VERCEL_GIT_REPO_SLUG',
  'VERCEL_GIT_REPO_OWNER', 'NEXT_RUNTIME', 'NEXT_PHASE',
  'RENDER', 'HEROKU', 'NETLIFY', 'AWS_LAMBDA_FUNCTION_NAME',
  'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_EXECUTION_ENV',
  'GITLAB_CI', 'CI_COMMIT_SHA', 'CI_PIPELINE_ID',
  'DEBUG', '__NEXT_PRIVATE_ORIGIN',
  // Windows OS variables — never app-controlled
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'WINDIR', 'SYSTEMROOT',
  'COMPUTERNAME', 'USERNAME', 'USERDOMAIN', 'PROCESSOR_ARCHITECTURE',
  // Terminal — every shell sets this; never app-controlled.
  'TERM', 'COLORTERM', 'TERM_PROGRAM', 'SHELL', 'EDITOR', 'VISUAL',
  // Flask framework runtime vars — same role as NODE_ENV: framework
  // reads them at boot. Never put in .env.example.
  'FLASK_DEBUG', 'FLASK_ENV', 'FLASK_APP', 'FLASK_RUN_HOST',
  'FLASK_RUN_PORT', 'FLASK_RUN_CERT', 'FLASK_RUN_KEY',
  'FLASK_RUN_FROM_CLI', 'FLASK_SKIP_DOTENV',
  // Django framework runtime vars
  'DJANGO_SETTINGS_MODULE', 'DJANGO_ALLOW_ASYNC_UNSAFE',
  // FastAPI / uvicorn / gunicorn runtime
  'UVICORN_HOST', 'UVICORN_PORT', 'GUNICORN_CMD_ARGS',
  // Python runtime
  'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONDONTWRITEBYTECODE',
  'PYTHONUNBUFFERED', 'PYTHONIOENCODING', 'PYTHONHASHSEED',
  // Ruby / Rails runtime
  'RAILS_ENV', 'RACK_ENV', 'BUNDLE_GEMFILE', 'BUNDLE_PATH',
  // Go runtime
  'GOPATH', 'GOROOT', 'GOPROXY', 'GOCACHE', 'GOMODCACHE',
  // Node tooling
  'NPM_CONFIG_LOGLEVEL', 'NPM_TOKEN', 'NODE_OPTIONS',
  'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED',
  // Set by `node --test` in the processes it runs; a script reads it to
  // know it is under the test runner. Never app-controlled.
  'NODE_TEST_CONTEXT',
]);

// Runtime-allowlist by PREFIX — covers ecosystems where the runtime
// sets a wide family of env vars and any of them might be read from
// user code. Listing every `GITHUB_*` / `RUNNER_*` exhaustively is
// brittle (GitHub adds new ones — GITHUB_REPOSITORY_ID, GITHUB_OUTPUT,
// GITHUB_STEP_SUMMARY, GITHUB_TRIGGERING_ACTOR etc — without notice).
// Prefix matching keeps the allowlist correct as GitHub evolves the
// Actions runtime contract.
//
// References:
//   GitHub Actions default env vars:
//     https://docs.github.com/en/actions/learn-github-actions/variables#default-environment-variables
//   Runner env vars: same page, RUNNER_* section.
const RUNTIME_ENV_PREFIX_ALLOWLIST = [
  'GITHUB_',   // GitHub Actions default env (GITHUB_RUN_ID, _EVENT_NAME, _EVENT_PATH, _WORKSPACE, _SERVER_URL, _HEAD_REF, etc.)
  'RUNNER_',   // GitHub Actions runner env (RUNNER_OS, RUNNER_TEMP, RUNNER_TOOL_CACHE, RUNNER_ARCH, RUNNER_DEBUG, RUNNER_ENVIRONMENT, RUNNER_NAME)
  'VERCEL_',   // Vercel build/runtime env beyond the exhaustive list above — same platform, same rationale.
  'NPM_CONFIG_', // npm sets a wide family of NPM_CONFIG_* vars for lifecycle scripts (registry, userconfig, cache, etc.)
  'NEXT_PUBLIC_VERCEL_', // Vercel "expose System Environment Variables" to the browser bundle (NEXT_PUBLIC_VERCEL_URL, _ENV, _GIT_COMMIT_SHA ...); the platform sets them, never the app.
  'RAILWAY_',  // Railway deployment env (RAILWAY_ENVIRONMENT, RAILWAY_PUBLIC_DOMAIN, RAILWAY_GIT_COMMIT_SHA ...)
  'RENDER_',   // Render service env (RENDER_EXTERNAL_URL, RENDER_GIT_COMMIT, RENDER_SERVICE_NAME ...)
  'FLY_',      // Fly.io machine env (FLY_APP_NAME, FLY_REGION, FLY_ALLOC_ID ...)
  'CF_PAGES',  // Cloudflare Pages build env (CF_PAGES, CF_PAGES_BRANCH, CF_PAGES_COMMIT_SHA, CF_PAGES_URL)
];

// An env manifest entry: a name key holding an UPPER_SNAKE value (`name:
// "DATABASE_URL"`, JSON `"name": "X"`), or a map member `X: {`. It counts only
// when documentation sits in the same entry: a doc-ish field before the next
// entry starts. Three confirmed entries make the file a manifest.
const MANIFEST_NAME_RE = /["']?name["']?\s*:\s*["'`]([A-Z][A-Z0-9_]+)["'`]|^[ \t]*["']?([A-Z][A-Z0-9_]{2,})["']?\s*:\s*\{/gm;
const MANIFEST_DOC_RE = /["']?(?:description|whenMissing|when_missing|doc|docs|help|summary|purpose|subsystem|default|defaultValue|required|level)["']?\s*:/;
const MANIFEST_MIN_ENTRIES = 3;
const MANIFEST_MAX_BYTES = 2 * 1024 * 1024;
const MANIFEST_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.json']);

// A file is a manifest candidate only when its PATH says so: a basename that
// pairs env with manifest / schema / registry / catalog / variables, a bare
// `env` or `manifest` file, or a file inside an `env` / `config/env` directory.
// Structure alone is not enough: any config array of `{ name, description }`
// rows would otherwise declare variables and silence real findings. Test,
// fixture and spec paths never qualify (the caller applies `_isTestPath`).
const MANIFEST_BASENAME_RE = /^(?:env(?:ironment)?[-_.]?(?:manifest|schema|registry|catalog|vars|variables|spec)|(?:manifest|schema|registry)[-_.]?env(?:ironment)?|env(?:ironment)?|manifest)(?:\.(?:schema|d))?$/i;
const MANIFEST_DIR_RE = /(?:^|\/)(?:env|environment|config\/env)\//i;

function isManifestPath(rel) {
  const norm = rel.replace(/\\/g, '/');
  const base = path.basename(norm).replace(/\.[^.]+$/, '');
  if (/(?:^|\/)(?:tests?|__tests__|spec|specs|fixtures?|__fixtures__|e2e)(?:\/|$)/i.test(norm)) return false;
  if (/\.(?:test|spec)\.[^/]+$/i.test(norm)) return false;
  return MANIFEST_BASENAME_RE.test(base) || MANIFEST_DIR_RE.test(norm);
}

/**
 * Keys an env manifest declares, or null when the text is not one. Pure.
 * @returns {{ keys: string[], prefixes: string[] } | null}
 */
function harvestManifestKeys(text) {
  if (!text || text.length > MANIFEST_MAX_BYTES) return null;
  const hits = [];
  MANIFEST_NAME_RE.lastIndex = 0;
  let m;
  while ((m = MANIFEST_NAME_RE.exec(text)) !== null) hits.push({ key: m[1] || m[2], at: m.index, end: m.index + m[0].length });
  const keys = [];
  const prefixes = [];
  for (let i = 0; i < hits.length; i += 1) {
    const stop = i + 1 < hits.length ? hits[i + 1].at : hits[i].end + 1500;
    const body = text.slice(hits[i].end, Math.min(stop, hits[i].end + 1500));
    if (!MANIFEST_DOC_RE.test(body)) continue;
    keys.push(hits[i].key);
    if (/["']?prefix["']?\s*:\s*true/.test(body)) prefixes.push(hits[i].key);
  }
  return keys.length >= MANIFEST_MIN_ENTRIES ? { keys, prefixes } : null;
}

function isRuntimeAllowed(key) {
  if (RUNTIME_ENV_ALLOWLIST.has(key)) return true;
  for (const prefix of RUNTIME_ENV_PREFIX_ALLOWLIST) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

// Env-key shape: UPPER_SNAKE, at least 2 chars.
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,}$/;

// process.env.<KEY>  /  process.env['<KEY>']  /  process.env["<KEY>"]
// Matched on the MASKED line (BaseModule._maskedLines — strings and comments
// blanked, delimiters and offsets kept), so a `process.env.X` quoted in an
// advice string or a doc comment is not a read. The bracket form's key is
// string content, blank on the masked line: the regex stops at the opening
// quote and NODE_ENV_BRACKET_KEY_RE reads the key from the raw line at that
// offset. The per-line quote counter this replaced (2026-09-05) could not see
// a template literal or a block comment spanning lines.
const NODE_ENV_REF_RE = /\bprocess\.env\.([A-Z][A-Z0-9_]+)\b|\bprocess\.env\[\s*['"`]/g;
const NODE_ENV_BRACKET_KEY_RE = /^([A-Z][A-Z0-9_]+)['"`]\s*\]/;

// `env.KEY` / `env['KEY']` through a binding named `env` — counted only when
// the file shows where `env` comes from (ENV_ALIAS_RE on the masked source):
// `env = process.env` as an alias or a parameter default, `opts.env ||
// process.env`, or `env` as a parameter (`(env)`, `(a, env = …)`,
// `({ env, sql })`) the caller injects. `import.meta.env.X` and `cfg.env.X`
// are excluded by the lookbehind. Recorded as guarded: the binding may carry
// an injected default, so an absent value is not proven to break boot.
const ENV_ALIAS_RE = /\benv\s*=\s*(?:[^;\n]*?\|\|\s*)?process\.env\b(?![.[\w$])|(?:\(|,)\s*env\s*(?:[,=)])|\{[^{}]*\benv\b[^{}]*\}\s*\)/;
const ALIAS_ENV_REF_RE = /(?<![\w$.])env\.([A-Z][A-Z0-9_]+)\b|(?<![\w$.])env\[\s*['"`]/g;

// `const { A, B = 'x', C: renamed } = process.env` — every key named on the
// left is read; one with a default is a guarded read.
const DESTRUCTURE_ENV_RE = /\{([^{}]*)\}\s*=\s*process\.env\b(?![.[\w$])/g;

// The one marker for reads no regex can see (a key built at runtime, a
// helper lookup): a comment whose opener (`//` or `#`) is followed directly
// by `env:` and the keys — `KEY, OTHER_KEY, PREFIX_*` — read on the RAW
// line, a comment being the point. Tokens are UPPER_SNAKE keys or a prefix
// ending in `*`; the list ends at the first token that is neither. (This
// file's own comments spell the marker without its opener for that reason.)
const ENV_MARKER_RE = /(?:\/\/|#)\s*env:\s*([A-Z][A-Z0-9_]*\*?(?:\s*[,\s]\s*[A-Z][A-Z0-9_]*\*?)*)/;

// `env: {` opening a child's environment object, and a `KEY:` / `KEY,`
// member inside it — both on the masked line, so a key inside a string is
// not a member. Matched from the start of a member (after `{`, `,` or the
// line start) so `...process.env` and `NODE_OPTIONS: ''` read as members
// and `foo.BAR:` does not.
const CHILD_ENV_BLOCK_RE = /\benv\s*:\s*\{/;
const CHILD_ENV_KEY_RE = /(?:^|[{,]|\n)\s*([A-Z][A-Z0-9_]+)\s*(?=[:,}]|$)/g;

// os.environ["FOO"] / os.environ.get("FOO") / os.getenv("FOO")
const PY_ENV_REF_RE = /\bos\.(?:environ\[|environ\.get\(|getenv\()\s*['"]([A-Z][A-Z0-9_]+)['"]/g;

// Go: os.Getenv("FOO") / os.LookupEnv("FOO")
const GO_ENV_REF_RE = /\bos\.(?:Getenv|LookupEnv)\(\s*"([A-Z][A-Z0-9_]+)"/g;

// After the key: any closers (`)` of a wrapping call, `]` of a subscript), then a
// fallback operator. ONE character class: the old `(?:\)|\]|\))*` listed `\)` twice,
// so every run of `)` split two ways per character (exponential on a failing tail).
const GUARD_OPERATOR_AFTER_CLOSERS_RE = /^\s*(?:[)\]]+\s*)?(?:\|\||\?\?|\?\.|\?\s|\|\|=)/;

// Raw line on purpose: Python and Go lines are never masked, and the
// `.get(K, d)` shape reads the quoted key itself.
function isGuardedRead(raw, end) {
  const tail = raw.slice(end, end + 60);
  return GUARD_OPERATOR_AFTER_CLOSERS_RE.test(tail)
    || /^\s*,\s*[^)]+\)/.test(tail) && /(?:\.get|getenv)\s*\(\s*['"]?[A-Z_]+['"]?\s*$/.test(raw.slice(0, end))
    || /\b(?:os\.environ\.get|os\.getenv|getenv)\s*\(\s*['"][A-Z0-9_]+['"]\s*,/.test(raw)
    || /^\s*\)*\s*or\b/.test(tail) && /\bos\.(?:environ\.get|getenv)\(/.test(raw);
}

// An assignment TO the key: `= v`, `||= v`, `??= v`, `+= v` (never `==`, `===`
// or `=>`), or `delete process.env.X`. Python's `os.environ["X"] = v` leaves
// the closing bracket in the tail.
function isEnvWrite(raw, start, end) {
  return /^\s*\]?\s*(?:\*\*|\?\?|\|\||&&|<<|>>>?|[-+*/%|&^])?=(?![=>])/.test(raw.slice(end))
    || /\bdelete\s+$/.test(raw.slice(0, start));
}

// JS reads whose absent value only selects a branch: compared (`=== "1"`,
// `!== "1"`), negated or coerced (`!X`, `!!X`, `Boolean(X)`), the whole
// condition of an `if`/`while`, or the left of `&&`. (2026-10-03: 30 of the
// 36 blocking misses on Gluecron were `process.env.FLAG === "1"` toggles.)
function isPresenceCheck(raw, start, end) {
  const before = raw.slice(0, start);
  const tail = raw.slice(end);
  return /^\s*\)*\s*(?:[!=]==?|&&)/.test(tail)
    || /(?:!|\bBoolean\(\s*)\s*$/.test(before)
    || (/\b(?:if|while)\s*\(\s*$/.test(before) && /^\s*\)/.test(tail));
}

// `const raw = process.env.X;` (optionally through Number/parseInt/String)
// whose binding the next five lines test — `!raw`, `raw ||`, `raw ?? d`,
// `Number.isFinite(raw)`, `raw > 0` — before anything else can use it.
const BOUND_READ_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=\s*(?:(?:Number|parseInt|parseFloat|String)\(\s*)?$/;
function boundThenChecked(raw, start, end, masked, i) {
  const bm = BOUND_READ_RE.exec(raw.slice(0, start));
  if (!bm || !/^\s*\)?\s*(?:;|$)/.test(raw.slice(end))) return false;
  const n = bm[1].replace(/\$/g, '\\$');
  const test = new RegExp(`!\\s*${n}\\b|\\b${n}\\s*(?:\\?\\?|\\|\\||&&|\\?(?![.?])|[!=]==?|[<>]=?)|\\b(?:isFinite|isNaN|isInteger)\\(\\s*${n}\\b|\\bBoolean\\([^()]*(?<![\\w$.])${n}\\b|\\b(?:if|while)\\s*\\(\\s*${n}\\s*\\)`);
  // Joined, so a test split across lines (`const m = s\n  ? a : b`) counts.
  if (test.test(masked.slice(i + 1, i + 6).join('\n'))) return true;
  // Further down (ten lines for a local binding, the whole file for a
  // module-level one) the binding's FIRST mention must itself be the test:
  // `send(token); ...; if (!token)` used it before testing it.
  const moduleLevel = !/^\s/.test(raw);
  const text = masked.slice(i + 1, moduleLevel ? masked.length : i + 1 + WINDOW_AFTER).join('\n');
  const first = new RegExp(`(?<![\\w$.])${n}\\b`).exec(text);
  const hit = test.exec(text);
  return Boolean(first && hit && hit.index <= first.index && hit.index + hit[0].length > first.index);
}

// --- Guards decided from the read's own expression and its few lines ------
// (2026-11-22: 79 of 103 blocking misses on twenty unseen repos were reads that
// were guarded: a fallback on a wrapped call, a test of the key a few lines
// above, an `A || B` alternative chain, a Python `"X" in os.environ` block, a
// `runtimeEnv` map entry feeding a validated schema.)

// `Number(X, ..)`-style coercer around the read, extra arguments allowed, then
// a fallback operator: `parseInt(process.env.X, 10) || 200`.
const COERCER_BEFORE_RE = /\b(?:Number|parseInt|parseFloat|String|Boolean|BigInt)\(\s*$/;
const COERCER_TAIL_RE = /^\s*(?:,\s*[^()]*)?\)\s*(?:\|\||\?\?|\?(?![.?]))/;
// The read is the last alternative of `A || process.env.X` / `A ?? env.X`
// (A itself an env read): either name may carry the value.
const ALTERNATE_BEFORE_RE = /(?:\bprocess\.env(?:\.\w+|\[[^\]\n]*\])|(?<![\w$.])env\.\w+)\s*(?:\|\||\?\?)[(\s]*$/;
// Next line opens with an operator that makes the read a condition or gives it a fallback.
const CONTINUATION_OPERATOR_RE = /^\s*(?:\|\||\?\?|&&|\?(?![.?]))/;
const WINDOW_BEFORE = 6;
const WINDOW_AFTER = 10;

function jsKeyRef(key) {
  return `(?:\\bprocess\\.env|(?<![\\w$.])env)\\s*\\.${key}\\b`;
}

// The code tests the SAME key in the six lines above (or earlier on this
// line), or this read sits inside an `if (` / `while (` condition: an absent
// value takes the branch the code wrote for it.
function testedNearby(masked, i, key, start) {
  const ref = jsKeyRef(key);
  const before = masked.slice(Math.max(0, i - WINDOW_BEFORE), i).concat([(masked[i] || '').slice(0, start)]).join('\n');
  if (/\b(?:if|while)\s*\([^;{}]*$/.test(before)) return true;
  return new RegExp(`!\\s*${ref}|${ref}\\s*(?:&&|\\|\\||\\?\\?|\\?(?![.?])|[!=]==?)|\\b(?:if|while)\\s*\\([^;{}]*${ref}`).test(before);
}

function continuedWithOperator(raw, end, masked, i) {
  if (!/^\s*\)*\s*(?:\/\/.*)?$/.test(raw.slice(end))) return false;
  for (let j = i + 1; j < Math.min(masked.length, i + 3); j += 1) {
    if (!(masked[j] || '').trim()) continue;
    return CONTINUATION_OPERATOR_RE.test(masked[j]);
  }
  return false;
}

// JS reads the expression itself shows are guarded or only branch on the key.
function guardedByExpression(raw, start, end, masked, i, key) {
  const before = raw.slice(0, start);
  const tail = raw.slice(end);
  return (COERCER_BEFORE_RE.test(before) && COERCER_TAIL_RE.test(tail))
    || ALTERNATE_BEFORE_RE.test(before)
    || (/^\s*$/.test(before) && i > 0 && ALTERNATE_BEFORE_RE.test(`${masked[i - 1] || ''} `))
    || continuedWithOperator(raw, end, masked, i)
    || testedNearby(masked, i, key, start);
}

// Python: the read sits inside a block whose header (an `if` / `elif` / `while`,
// or a line of a multi-line condition) tests the same key, or the same line
// tests it (`os.environ["X"] if "X" in os.environ else d`, `.get("X") or d`).
function pyIndent(line) { return line.length - line.replace(/^[ \t]+/, '').length; }
function pyGuardedByBlock(lines, i, key) {
  const anyIn = new RegExp(`["']${key}["']\\s+in\\s+os\\.environ\\b`);
  if (anyIn.test(lines[i])) return true;
  const inTest = new RegExp(`^(?:(?:if|elif|while|or|and)\\b\\s*\\(?\\s*|\\(\\s*)?${anyIn.source}`);
  const getTest = new RegExp(`^(?:if|elif|while)\\b[^\\n]*(?:os\\.environ\\.get|os\\.getenv)\\(\\s*["']${key}["']`);
  // The header's own read (`if os.environ.get("X"):`) is the test, not a use.
  if (getTest.test(lines[i].trim())) return true;
  let limit = pyIndent(lines[i]);
  for (let j = i - 1; j >= 0 && limit > 0; j -= 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = pyIndent(lines[j]);
    if (ind >= limit) continue;
    limit = ind;
    if (inTest.test(t) || getTest.test(t)) return true;
    if (t.startsWith(')')) {
      // Closing line of a multi-line condition: read the whole header.
      for (let k = j - 1; k >= 0; k -= 1) {
        if (anyIn.test(lines[k])) return true;
        if (/^\s*(?:if|elif|while)\b/.test(lines[k])) break;
      }
    }
  }
  return false;
}

// `runtimeEnv: { X: process.env.X }` (t3-env / @t3-oss/env-*): the map only
// hands values to a schema that validates them, so an entry is not a read that
// boots broken; the SCHEMA entry decides. A required one (zod / valibot / Joi
// shape with no optional, default, nullish or catch) is reported once, at the
// schema line (`requiredSchemaLine` > 0); an optional or defaulted one (-1) says
// the key may be unset, so a bare read of it elsewhere is documentation debt; an
// unfound schema (0) is a use and nothing more.
const RUNTIME_ENV_BLOCK_RE = /\b(?:experimental__)?runtimeEnv\s*:\s*\{/;
const SCHEMA_VALUE_RE = /^\s*(?:z|v|zod|Joi|yup)\s*\.\s*\w+/;
const SCHEMA_OPTIONAL_RE = /\.\s*(?:optional|default|nullish|catch|prefault)\s*\(|\boptional\s*\(|\bz\s*\.\s*undefined\b|\.\s*or\s*\(\s*z\s*\.\s*undefined/;
function requiredSchemaLine(masked, key) {
  const head = new RegExp(`^(\\s*)["']?${key}["']?\\s*:(?!\\s*process\\.env\\b)`);
  for (let j = 0; j < masked.length; j += 1) {
    const m = head.exec(masked[j]);
    if (!m) continue;
    const next = new RegExp(`^\\s{0,${m[1].length}}(?:[A-Za-z_$][\\w$]*\\s*:|[}\\]])`);
    let text = masked[j].slice(m[0].length);
    for (let k = j + 1; k < Math.min(masked.length, j + 12) && !next.test(masked[k]); k += 1) text += `\n${masked[k]}`;
    if (!SCHEMA_VALUE_RE.test(text) || /process\.env/.test(text)) continue;
    return SCHEMA_OPTIONAL_RE.test(text) ? -1 : j + 1;
  }
  return 0;
}

class EnvVarsModule extends BaseModule {
  constructor() {
    super(
      'envVars',
      'Env-vars — cross-reference process.env / os.environ reads against .env.example and CI env blocks; flag missing and unused keys',
    );
    // Opt out of incremental: the declared-vs-referenced comparison is a
    // whole-repo set diff — scanning only the changed files would report
    // every key read elsewhere as "declared but unused". Cross-file
    // invariant — always full set.
    this._respectsIncremental = false;
  }

  async run(result, config) {
    this._cfg = config; // read by `_flag` for absence findings (tree coverage)
    const projectRoot = config.projectRoot;

    const { declared, contract, declaredPrefixes } = this._harvestDeclared(projectRoot);
    const { referenced, prefixes } = this._harvestReferenced(projectRoot);

    if (declared.size === 0 && referenced.size === 0) {
      result.addCheck('env-vars:no-env', true, {
        severity: 'info',
        message: 'No `.env.example` / no `process.env.*` references found — skipping',
      });
      return;
    }

    result.addCheck('env-vars:scanning', true, {
      severity: 'info',
      message: `Env audit: ${declared.size} declared key(s), ${referenced.size} referenced key(s)`,
    });

    let issues = 0;

    // Missing-from-example: referenced in code, not declared.
    // Severity follows RISK: only an UNGUARDED read (no `||`/`??`/`.get(k, d)`
    // fallback) in a package that SHIPS ITS OWN `.env.example` can "boot a
    // broken app" — that package has opted into a documented contract and
    // this key fell through it. A guarded read, or a read in a package that
    // has no `.env.example` of its own at all (nothing it promised to be
    // complete), is a warning. Message names the language's own idiom
    // (`os.environ["X"]`, not `process.env.X`, on a Python file).
    // (2026-08-18 audit: fastapi's `os.environ.get("FASTAPI_ENV")` with a
    // fallback was a blocking error, worded as `process.env.`.)
    //
    // G5 (KI #112, issue #633): on a monorepo, "has `.env.example`" was
    // checked once at the repo ROOT and applied to every workspace — a
    // 76-workspace platform tree with one root `.env.example` covering the
    // main app turned 291 warnings in unrelated packages into blocking
    // errors. `.env.example` is resolved per the OWNING workspace
    // (`src/core/workspaces.js` — the one definition), and only that
    // package's own file (not an ancestor's, not root's, unless the read is
    // itself in root) makes a miss blocking. A variable documented in ANY
    // `.env.example` anywhere in the tree (the `declared` set above, built
    // from every such file) is never "missing" at all, regardless of which
    // package reads it.
    const workspaceMembers = listWorkspacePackages(projectRoot);
    const ownExampleFileCache = new Map();
    const ownerHasExampleFile = (relFile) => {
      const owner = nearestWorkspacePackage(workspaceMembers, relFile);
      const ownerDir = owner ? owner.dir : projectRoot;
      if (ownExampleFileCache.has(ownerDir)) return ownExampleFileCache.get(ownerDir);
      const dirs = owner ? [ownerDir] : [...new Set([ownerDir, findRepoRoot(projectRoot)])];
      const has = dirs.some((d) => ['.env.example', '.env.sample', '.env.template'].some((f) => fs.existsSync(path.join(d, f))));
      ownExampleFileCache.set(ownerDir, has);
      return has;
    };
    for (const [key, refs] of referenced) {
      if (isRuntimeAllowed(key)) continue;
      if (declared.has(key)) continue;
      if (declaredPrefixes.some((p) => key.startsWith(p))) continue;
      // A key the program only SETS for a child process is not a key the
      // program needs configured — `GIT_TERMINAL_PROMPT: '0'` on a spawn is
      // an output, and nothing boots broken when it is absent from
      // `.env.example`. It still counts as a use above (unused-in-code).
      if (refs.every((r) => r.form === 'child-env' || r.form === 'write')) continue;
      // A `runtimeEnv` entry only feeds a schema; the schema entry (recorded
      // as `schema-required` when it has no optional or default) is the claim.
      if (refs.every((r) => ['runtime-env', 'schema-optional', 'child-env', 'write'].includes(r.form))) continue;
      // The env schema says the key may be unset: a bare read elsewhere is
      // documentation debt, not a boot risk.
      const schemaOptional = refs.some((r) => r.form === 'schema-optional') && !refs.some((r) => r.form === 'schema-required');
      const unguardedRefs = schemaOptional ? [] : refs.filter((r) => !r.guarded);
      const firstRef = unguardedRefs[0] || refs[0];
      const unguarded = unguardedRefs.length > 0;
      // Blocking only when an unguarded read's OWN package ships a contract
      // it fell through — not merely because some other package, or the
      // root, happens to have one.
      const blocking = unguardedRefs.some((r) => ownerHasExampleFile(r.file));
      const lang = firstRef.lang || 'js';
      const schema = firstRef.form === 'schema-required';
      const idiom = lang === 'py' ? `os.environ["${key}"]` : lang === 'go' ? `os.Getenv("${key}")` : `process.env.${key}`;
      issues += this._flagAbsence(result, `env-vars:missing-from-example:${key}`, {
        severity: blocking ? 'error' : 'warning',
        key,
        file: firstRef.file,
        line: firstRef.line,
        references: refs.length,
        message: schema
          ? `\`${key}\` is a required entry of the validated env schema (${firstRef.file}:${firstRef.line}: no optional, no default) but is NOT in \`.env.example\` / \`.env.sample\` / CI env — the validation fails at boot when it is unset`
          : `\`${idiom}\` is read in ${refs.length} location(s) (first: ${firstRef.file}:${firstRef.line}) but \`${key}\` is NOT in \`.env.example\` / \`.env.sample\` / CI env${unguarded ? ' — an unguarded read boots a broken app when it is unset' : (schemaOptional ? ' (the env schema marks it optional or defaulted, so this is documentation debt, not a boot risk)' : ' (every read has a fallback, so this is documentation debt, not a boot risk)')}`,
        suggestion: `Add \`${key}=\` to \`.env.example\` with a comment explaining what it is.${unguarded ? ` If it has a safe default, use a fallback at the call site.` : ''}`,
      }, 'missing-from-example');
    }

    // Unused-in-code: declared in a `.env*` file (the contract), not
    // referenced — by a read, by a marker naming it, or by a marker prefix
    // (`TALLRIG_*`) it falls under. Keys declared only by CI / compose are
    // not the contract (header, Phase 3). The finding points at the line.
    for (const [key, at] of contract) {
      if (isRuntimeAllowed(key)) continue;
      if (referenced.has(key)) continue;
      if (prefixes.some((p) => key.startsWith(p))) continue;
      issues += this._flagAbsence(result, `env-vars:unused-in-code:${key}`, {
        severity: 'warning',
        key,
        file: at.file,
        line: at.line,
        message: `\`${key}\` is declared in \`${at.file}\` but nothing in the codebase reads it — dead configuration`,
        suggestion: `Delete \`${key}\` from \`${at.file}\`, add the \`process.env.${key}\` read that was planned, or — when the key is read through a name built at runtime — put \`// env: ${key}\` beside that read.`,
      }, 'unused-in-code');
    }

    // NEXT_PUBLIC_* info pass.
    for (const [key, refs] of referenced) {
      if (!key.startsWith('NEXT_PUBLIC_') && !key.startsWith('VITE_') && !key.startsWith('REACT_APP_')) continue;
      const firstRef = refs[0];
      issues += this._flag(result, `env-vars:client-exposed:${key}`, {
        severity: 'info',
        key,
        file: firstRef.file,
        line: firstRef.line,
        message: `\`${key}\` is a client-bundled env var — its value ships to every browser. Never put secrets here.`,
        suggestion: `If \`${key}\` holds a secret, rename it to drop the \`NEXT_PUBLIC_\` / \`VITE_\` / \`REACT_APP_\` prefix and move reads to server-only code.`,
      });
    }

    issues += this._scanDefaultListeners(projectRoot, result);

    result.addCheck('env-vars:summary', true, {
      severity: 'info',
      message: `Env-vars scan: declared=${declared.size}, referenced=${referenced.size}, issues=${issues}`,
    });
  }

  /**
   * Rule `default-listener` (advisory): a default port nothing in the repo
   * listens on (src/core/default-listener.js; issue #17804). Kept apart from
   * the declared-vs-referenced passes above: it reads ports, not keys.
   */
  _scanDefaultListeners(projectRoot, result) {
    const files = this._collectFiles(projectRoot, ['*'], EXTRA_EXCLUDES);
    const r = analyzeDefaultListeners({ files, root: projectRoot, isTestPath: (rel) => this._isTestPath(rel) });
    if (r.notChecked) {
      const list = r.notChecked.candidates.slice(0, 5).map((d) => `${d.name}=${d.port}`).join(', ');
      result.addCheck('env-vars:default-listener:not-checked', true, {
        severity: 'info',
        message: `NOT CHECKED: ${r.notChecked.candidates.length} default port(s) (${list}) but no listener is declared in this repo (no listen(), compose ports, EXPOSE or unit file), so whether anything serves them is unknown`,
      });
      return 0;
    }
    let n = 0;
    for (const d of r.findings) {
      n += this._flagAbsence(result, `env-vars:default-listener:${d.name}:${d.port}:${d.file}`, {
        severity: 'info',
        key: d.name,
        file: d.file,
        line: d.line,
        message: `\`${d.name}\` defaults to port ${d.port} (${d.file}:${d.line}) but nothing in this repo listens on ${d.port} (listeners declared: ${r.listeners.join(', ') || 'none'}): a deploy that omits the variable connects to nothing`,
        suggestion: `Point the default at a port something serves, declare the service that listens on ${d.port} (compose ports, unit file, EXPOSE), or make \`${d.name}\` required instead of defaulted.`,
      }, 'default-listener');
    }
    return n;
  }

  /**
   * @returns {{ declared: Set<string>, contract: Map<string, {file: string, line: number}> }}
   *   `declared` — every key any source declares (env files, CI, compose,
   *   vercel.json), the set missing-from-example is judged against;
   *   `contract` — the keys the `.env*` files declare, with the first
   *   declaring file and line, the set unused-in-code is judged against.
   */
  _harvestDeclared(projectRoot) {
    const declared = new Set();
    const contract = new Map();
    const declaredPrefixes = [];
    // Shared walk from BaseModule (KI #104) — '*' because the declaring
    // files (.env*, vercel.json, compose files, CI workflows) share no
    // extension; the basename routing below is unchanged.
    for (const full of this._collectFiles(projectRoot, ['*'], EXTRA_EXCLUDES)) {
      const name = path.basename(full);
      if (ENV_BASENAME_RE.test(name)) {
        this._harvestEnvFile(full, declared, contract, path.relative(projectRoot, full).split(path.sep).join('/'));
      } else if (
        name === 'vercel.json' ||
        name === 'netlify.toml' ||
        name === 'docker-compose.yml' ||
        name === 'docker-compose.yaml' ||
        name === 'compose.yml' ||
        name === 'compose.yaml'
      ) {
        this._harvestConfigFile(full, declared);
      } else if (full.replace(/\\/g, '/').includes('.github/workflows/') && CI_WORKFLOW_RE.test(name)) {
        this._harvestWorkflowFile(full, declared);
      } else if (MANIFEST_EXTS.has(path.extname(name).toLowerCase())
        && isManifestPath(repoRelative(projectRoot, full)) && !this._isTestPath(repoRelative(projectRoot, full))) {
        this._harvestManifestFile(full, declared, declaredPrefixes);
      }
    }
    // Scanning a subdirectory: the repo root's own env files still declare
    // keys (#19547). Declared-only: the contract (unused-in-code) stays the
    // scanned subtree's, since the rest of the repo's code is not read.
    const repoRoot = findRepoRoot(projectRoot);
    if (repoRoot !== path.resolve(projectRoot)) {
      let names = [];
      try { names = fs.readdirSync(repoRoot); } catch { names = []; } // error-ok: unreadable root = nothing extra declared
      for (const name of names) {
        if (ENV_BASENAME_RE.test(name)) this._harvestEnvFile(path.join(repoRoot, name), declared, new Map(), name);
      }
    }
    return { declared, contract, declaredPrefixes };
  }

  _harvestManifestFile(file, out, prefixes) {
    let content;
    try {
      if (fs.statSync(file).size > MANIFEST_MAX_BYTES) return;
      content = fs.readFileSync(file, 'utf-8');
    } catch { return; }
    // Cheap gate before the regex walk: most files have no `name:` entries.
    if (!/name["']?\s*:\s*["'`][A-Z]|^[ \t]*["']?[A-Z][A-Z0-9_]{2,}["']?\s*:\s*\{/m.test(content)) return;
    const found = harvestManifestKeys(content);
    if (!found) return;
    for (const k of found.keys) out.add(k);
    for (const p of found.prefixes) prefixes.push(p);
  }

  _harvestEnvFile(file, out, contract, rel) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return; }
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      // `# KEY=` — the usual way an example file documents an OPTIONAL key
      // (Gluecron .env.example, 2026-10-03). It is declared, so a read of it
      // is not missing-from-example; it is not the contract, so nothing
      // reports it as unused. The key must follow the `#` directly: prose
      // (`# Set FOO=1 to enable`) is not a declaration.
      if (line.startsWith('#')) {
        const commented = /^#\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
        if (commented && ENV_KEY_RE.test(commented[1])) out.add(commented[1]);
        continue;
      }
      // Remove optional `export `
      const body = line.replace(/^export\s+/, '');
      const eq = body.indexOf('=');
      if (eq <= 0) continue;
      const key = body.slice(0, eq).trim();
      if (!ENV_KEY_RE.test(key)) continue;
      out.add(key);
      if (contract && !contract.has(key)) contract.set(key, { file: rel, line: i + 1 });
    }
  }

  _harvestConfigFile(file, out) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return; }
    // Match ${VAR} interpolations (docker-compose, netlify.toml) — on the
    // non-comment lines. A `${VAR:-default}` quoted in a `#` comment is prose
    // (this repo's compose file explains its own expansions that way, and
    // `VAR` was "declared" for it until 2026-09-13).
    const code = content.split(/\r?\n/).filter((ln) => !/^\s*#/.test(ln)).join('\n');
    const interp = /\$\{([A-Z][A-Z0-9_]+)(?::-[^}]*)?\}/g;
    let m;
    while ((m = interp.exec(code)) !== null) out.add(m[1]);
    // vercel.json has `"env": { "KEY": "@..." }`.
    if (file.endsWith('vercel.json')) {
      try {
        const json = JSON.parse(content);
        const env = json.env || {};
        for (const k of Object.keys(env)) {
          if (ENV_KEY_RE.test(k)) out.add(k);
        }
      } catch { /* error-ok — unreadable vercel.json — its env keys are not collected */ }
    }
    // docker-compose environment: KEY: value lines (cheap YAML peek).
    // Only consume lines that look like `  KEY: value` inside an
    // `environment:` block. We approximate state with a flag.
    let inEnv = false;
    for (const ln of content.split(/\r?\n/)) {
      if (/^\s*environment\s*:\s*$/.test(ln)) { inEnv = true; continue; }
      if (inEnv) {
        if (/^\S/.test(ln)) { inEnv = false; }
        const match = ln.match(/^\s+-?\s*([A-Z][A-Z0-9_]+)\s*[:=]/);
        if (match) out.add(match[1]);
      }
    }
  }

  _harvestWorkflowFile(file, out) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return; }
    // `env:` block: lines indented under `env:` header look like
    // `  FOO: ${{ secrets.FOO }}` or `  FOO: bar`.
    let inEnv = false;
    let envIndent = -1;
    for (const ln of content.split(/\r?\n/)) {
      const headerMatch = ln.match(/^(\s*)env\s*:\s*$/);
      if (headerMatch) { inEnv = true; envIndent = headerMatch[1].length; continue; }
      if (inEnv) {
        const lineIndent = ln.match(/^(\s*)/)[1].length;
        if (ln.trim() === '' ) continue;
        if (lineIndent <= envIndent) { inEnv = false; continue; }
        const km = ln.match(/^\s+([A-Z][A-Z0-9_]+)\s*:/);
        if (km) out.add(km[1]);
      }
    }
    // Also harvest `secrets.X` and `vars.X` refs — `secrets.X` means
    // the maintainer has decided `X` is a platform secret, so treat as
    // "declared at CI level".
    const secretsRe = /\b(?:secrets|vars)\.([A-Z][A-Z0-9_]+)\b/g;
    let m;
    while ((m = secretsRe.exec(content)) !== null) out.add(m[1]);
  }

  /**
   * @returns {{ referenced: Map<string, object[]>, prefixes: string[] }}
   *   `referenced` — key → every read of it; `prefixes` — the `PREFIX_*`
   *   families a marker says are consumed whole.
   */
  _harvestReferenced(projectRoot) {
    const referenced = new Map(); // key → [{file, line}]
    const prefixes = new Set();
    // Shared walk from BaseModule (KI #104); test-path and dev-config
    // skips are unchanged.
    for (const full of this._collectFiles(projectRoot, [...CODE_EXTS], EXTRA_EXCLUDES)) {
      const rel = repoRelative(projectRoot, full);
      if (this._isTestPath(rel)) continue;
      if (DEV_CONFIG_BASENAME_RE.test(path.basename(full))) continue;
      this._scanReferences(full, projectRoot, referenced, prefixes);
    }
    return { referenced, prefixes: [...prefixes] };
  }

  _scanReferences(file, projectRoot, referenced, prefixes = new Set()) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return; }
    const rel = repoRelative(projectRoot, file);
    const ext = path.extname(file).toLowerCase();
    const isJs = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'].includes(ext);
    const isJsx = ext === '.jsx' || ext === '.tsx';
    const lang = isJs ? 'js' : ext === '.go' ? 'go' : ext === '.py' ? 'py' : null;
    if (!lang) return;
    const record = (key, ref) => {
      if (!referenced.has(key)) referenced.set(key, []);
      referenced.get(key).push(ref);
    };

    const lines = content.split(/\r?\n/);
    // JS/TS: the one stripper decides what is a comment or a string. Go and
    // Python keep the line-state trackers below — the stripper is JS-only.
    const masked = isJs ? this._maskedLines(content) : null;
    // Does this file read the environment through a binding named `env`?
    const aliasOk = isJs && ENV_ALIAS_RE.test(masked.join('\n'));
    const state = { inBlockComment: false, inPyDoc: false };
    // Brace depth inside an `env: {` object handed to a child process
    // (`spawn(cmd, args, { env: { ...process.env, KEY: value } })`). A key
    // SET there is a use of the key: the program passes it on, and the child
    // is where it is read — often from source the parent holds as a string
    // (`src/core/playwright-sandbox.js` boots its worker from one, and its
    // two keys went "unused" the day reads inside strings stopped counting,
    // 2026-09-05). Recorded as guarded: an absent value cannot break boot.
    let envDepth = 0;
    // Brace depth inside a `runtimeEnv: {` map (see RUNTIME_ENV_BLOCK_RE).
    let runtimeDepth = 0;
    const schemaChecked = new Set();

    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i];
      // The marker is a comment, so it is read before the line is judged
      // as code: an exact key is a (guarded) read, a `PREFIX_*` a family.
      const marker = ENV_MARKER_RE.exec(raw);
      if (marker) {
        for (const tok of marker[1].split(/[\s,]+/)) {
          if (tok.endsWith('*')) { if (tok.length > 1) prefixes.add(tok.slice(0, -1)); }
          else if (ENV_KEY_RE.test(tok)) record(tok, { file: rel, line: i + 1, guarded: true, lang, form: 'marker' });
        }
      }
      const code = isJs ? (masked[i] || '') : this._codeOfLine(raw, lang, state);
      if (code === null || !code.trim()) continue;

      if (isJs) {
        // `const { A, B = 'x' } = process.env` — on the masked line the keys
        // are identifiers and survive; a default after `=` makes it guarded.
        DESTRUCTURE_ENV_RE.lastIndex = 0;
        let dm;
        while ((dm = DESTRUCTURE_ENV_RE.exec(code)) !== null) {
          for (const part of dm[1].split(',')) {
            const km = /^\s*([A-Z][A-Z0-9_]+)\s*(?::\s*[\w$]+\s*)?(=)?/.exec(part);
            if (km && ENV_KEY_RE.test(km[1])) record(km[1], { file: rel, line: i + 1, guarded: Boolean(km[2]), lang });
          }
        }
        let from = 0;
        if (envDepth === 0) {
          const open = CHILD_ENV_BLOCK_RE.exec(code);
          if (open) { envDepth = 1; from = open.index + open[0].length; }
        }
        if (envDepth > 0) {
          const inside = code.slice(from);
          CHILD_ENV_KEY_RE.lastIndex = 0;
          let km;
          while ((km = CHILD_ENV_KEY_RE.exec(inside)) !== null) {
            if (!ENV_KEY_RE.test(km[1])) continue;
            if (!referenced.has(km[1])) referenced.set(km[1], []);
            referenced.get(km[1]).push({ file: rel, line: i + 1, guarded: true, lang, form: 'child-env' });
          }
          for (const ch of inside) {
            if (ch === '{') envDepth += 1;
            else if (ch === '}' && (envDepth -= 1) === 0) break;
          }
        }
      }

      let runtimeFrom = runtimeDepth > 0 ? 0 : Infinity;
      if (isJs && runtimeDepth === 0) {
        const open = RUNTIME_ENV_BLOCK_RE.exec(code);
        if (open) { runtimeDepth = 1; runtimeFrom = open.index + open[0].length; }
      }
      if (runtimeFrom !== Infinity) {
        for (const ch of code.slice(runtimeFrom)) {
          if (ch === '{') runtimeDepth += 1;
          else if (ch === '}' && (runtimeDepth -= 1) === 0) break;
        }
      }

      for (const { key, start, end, alias } of this._envRefsOn(code, raw, lang, aliasOk)) {
        if (start >= runtimeFrom) {
          record(key, { file: rel, line: i + 1, guarded: true, lang, form: 'runtime-env' });
          if (!schemaChecked.has(key)) {
            schemaChecked.add(key);
            const at = requiredSchemaLine(masked, key);
            if (at > 0) record(key, { file: rel, line: at, guarded: false, lang, form: 'schema-required' });
            else if (at < 0) record(key, { file: rel, line: i + 1, guarded: true, lang, form: 'schema-optional' });
          }
          continue;
        }
        // JSX text naming a key (`<code>process.env.INPUT</code>` on a docs
        // page) is prose, not a read; the stripper only masks strings.
        if (isJsx && /^\s*<\//.test(raw.slice(end))) continue;
        // A read WITH a fallback (`|| default`, `?? default`, `.get(K, d)`,
        // `getenv(K, d)`, `?.`) cannot break boot when the key is absent —
        // that is exactly what the fallback is for. Record it as guarded.
        // So is a read through an `env` binding (see ENV_ALIAS_RE).
        // So is a presence check (`=== "1"`, `!X`, `if (X)`) and a binding
        // the next lines test before use (`const s = X; if (!s) …`): an
        // absent key takes the branch the code wrote for it.
        // `process.env.X = "0"` / `||=` / `delete process.env.X` WRITES the key:
        // the program is configuring its own environment (or a child's), not
        // reading a value somebody must supply. It still counts as a use.
        if (isEnvWrite(raw, start, end)) {
          record(key, { file: rel, line: i + 1, guarded: true, lang, form: 'write' });
          continue;
        }
        const guarded = alias || isGuardedRead(raw, end)
          || (isJs && (isPresenceCheck(raw, start, end) || boundThenChecked(raw, start, end, masked, i)
            || guardedByExpression(raw, start, end, masked, i, key)))
          || (lang === 'py' && pyGuardedByBlock(lines, i, key));
        record(key, { file: rel, line: i + 1, guarded, lang });
      }
    }
  }

  // Go: block-comment tracking plus inline comment stripping; Python:
  // triple-quoted docstrings and `#` lines. Returns null for a line that is
  // not code.
  _codeOfLine(raw, lang, state) {
    const trimmed = raw.trim();
    if (lang === 'go') {
      if (state.inBlockComment) {
        if (/\*\//.test(raw)) state.inBlockComment = false;
        return null;
      }
      if (/^\s*\/\*/.test(raw) && !/\*\//.test(raw)) {
        state.inBlockComment = true;
        return null;
      }
      if (trimmed.startsWith('*')) return null;
      return raw.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
    }
    const tripleMatches = (raw.match(/"""/g) || []).length + (raw.match(/'''/g) || []).length;
    if (state.inPyDoc) {
      if (tripleMatches % 2 === 1) state.inPyDoc = false;
      return null;
    }
    if (tripleMatches % 2 === 1) { state.inPyDoc = true; return null; }
    if (trimmed.startsWith('#')) return null;
    return raw;
  }

  // Every env read on one line: `{ key, end, alias }`, `end` being the raw
  // offset just past the reference (where a fallback operator would begin),
  // `alias` true for a read through an `env` binding (JS, when `aliasOk`).
  _envRefsOn(code, raw, lang, aliasOk = false) {
    const res = lang === 'js' ? [NODE_ENV_REF_RE] : lang === 'go' ? [GO_ENV_REF_RE] : [PY_ENV_REF_RE];
    if (lang === 'js' && aliasOk) res.push(ALIAS_ENV_REF_RE);
    const refs = [];
    for (const re of res) {
      const alias = re === ALIAS_ENV_REF_RE;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(code)) !== null) {
        let key = m[1];
        let end = m.index + m[0].length;
        if (lang === 'js' && !key) {
          const km = NODE_ENV_BRACKET_KEY_RE.exec(raw.slice(end));
          if (!km) continue;
          key = km[1];
          end += km[0].length;
        }
        if (!key || !ENV_KEY_RE.test(key)) continue;
        refs.push({ key, start: m.index, end, alias });
      }
    }
    return refs;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }

  /**
   * A finding that says something is ABSENT (not in the example file, read by
   * nothing, listened on by nothing). On a tree declared incomplete (hosted
   * scan over a capped read) it is reported as NOT CHECKED, not filed
   * (`BaseModule._absence`, src/core/tree-coverage.js). Returns the issue count.
   */
  _flagAbsence(result, name, details, what) {
    return this._absence(result, this._cfg, name, details, what) ? 1 : 0;
  }
}

module.exports = EnvVarsModule;
module.exports.harvestManifestKeys = harvestManifestKeys;
module.exports.isManifestPath = isManifestPath;
module.exports.GUARD_OPERATOR_AFTER_CLOSERS_RE = GUARD_OPERATOR_AFTER_CLOSERS_RE;
