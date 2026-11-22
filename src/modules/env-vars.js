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
 *            Only an UNGUARDED read is an error, judged read by read (a key
 *            read with a fallback in one place and bare in another is still an
 *            error at the bare read). Quiet (at most a warning): a fallback on
 *            the read (`|| d`, `?? d`, `parseInt(X, 10) || d`, `.get(K, d)`), a
 *            read that is itself the test (`!X`, `X === "1"`, an operand of an
 *            `if` condition), a binding tested before it is used, an assignment,
 *            a platform variable by its exact documented name, a Python block
 *            under `if "X" in os.environ:`, and a read a test of the SAME key
 *            DOMINATES: the read is inside the block (or the same statement) the
 *            test controls, or the test's block exits (return / throw /
 *            process.exit / continue / break) and the read follows it in the
 *            same function. Proximity is not a guard. A `runtimeEnv: { X:
 *            process.env.X }` entry inside a `createEnv({...})` call defers to a
 *            schema in the same file that names the key: a REQUIRED schema entry
 *            is one finding at the schema line, an optional or defaulted one is
 *            quiet; a key the schema does not name is an ordinary read.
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

// Variables a hosting platform documents as set BY THE PLATFORM itself, one
// exact name each (a prefix would also match the keys the customer sets:
// `RENDER_API_KEY`, `FLY_API_TOKEN`, `RAILWAY_TOKEN`, `CF_PAGES_API_TOKEN`,
// `NEXT_PUBLIC_VERCEL_ANALYTICS_ID` stay reads that must be declared). A name
// not on the platform's own list is left out: a false alarm beats a false quiet.
//   Vercel     https://vercel.com/docs/projects/environment-variables/system-environment-variables
//   Render     https://render.com/docs/environment-variables
//   Fly.io     https://fly.io/docs/machines/runtime-environment/
//   Railway    https://docs.railway.com/reference/variables
//   CF Pages   https://developers.cloudflare.com/pages/configuration/build-configuration/
const VERCEL_SYSTEM_ENV = [
  'VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV', 'VERCEL_URL', 'VERCEL_BRANCH_URL',
  'VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_REGION', 'VERCEL_DEPLOYMENT_ID',
  'VERCEL_GIT_PROVIDER', 'VERCEL_GIT_REPO_SLUG', 'VERCEL_GIT_REPO_OWNER',
  'VERCEL_GIT_REPO_ID', 'VERCEL_GIT_COMMIT_REF', 'VERCEL_GIT_COMMIT_SHA',
  'VERCEL_GIT_COMMIT_MESSAGE', 'VERCEL_GIT_COMMIT_AUTHOR_LOGIN',
  'VERCEL_GIT_COMMIT_AUTHOR_NAME', 'VERCEL_GIT_PREVIOUS_SHA', 'VERCEL_GIT_PULL_REQUEST_ID',
];
const PLATFORM_ENV_NAMES = Object.freeze([
  ...VERCEL_SYSTEM_ENV,
  // "Automatically expose System Environment Variables": the same names, NEXT_PUBLIC_-prefixed.
  ...VERCEL_SYSTEM_ENV.map((n) => `NEXT_PUBLIC_${n}`),
  'RENDER', 'RENDER_EXTERNAL_URL', 'RENDER_EXTERNAL_HOSTNAME', 'RENDER_GIT_COMMIT',
  'RENDER_GIT_BRANCH', 'RENDER_GIT_REPO_SLUG', 'RENDER_SERVICE_ID', 'RENDER_SERVICE_NAME',
  'RENDER_SERVICE_TYPE', 'RENDER_INSTANCE_ID', 'RENDER_DISCOVERY_SERVICE', 'IS_PULL_REQUEST',
  'FLY_APP_NAME', 'FLY_REGION', 'FLY_ALLOC_ID', 'FLY_MACHINE_ID', 'FLY_PUBLIC_IP',
  'FLY_IMAGE_REF', 'FLY_PRIVATE_IP', 'FLY_PROCESS_GROUP', 'FLY_VM_MEMORY_MB', 'PRIMARY_REGION',
  'RAILWAY_ENVIRONMENT', 'RAILWAY_ENVIRONMENT_NAME', 'RAILWAY_PUBLIC_DOMAIN',
  'RAILWAY_PRIVATE_DOMAIN', 'RAILWAY_STATIC_URL', 'RAILWAY_PROJECT_ID', 'RAILWAY_PROJECT_NAME',
  'RAILWAY_SERVICE_ID', 'RAILWAY_SERVICE_NAME', 'RAILWAY_REPLICA_ID', 'RAILWAY_DEPLOYMENT_ID',
  'RAILWAY_GIT_COMMIT_SHA', 'RAILWAY_GIT_BRANCH',
  'CF_PAGES', 'CF_PAGES_URL', 'CF_PAGES_BRANCH', 'CF_PAGES_COMMIT_SHA',
]);

// Keys that are _always_ considered declared — they come from the
// runtime/platform, not from the app.
const RUNTIME_ENV_ALLOWLIST = new Set([
  'NODE_ENV', 'PORT', 'HOST', 'HOME', 'PATH', 'USER', 'PWD', 'LANG',
  'TZ', 'TMPDIR', 'TEMP', 'TMP', 'CI', 'NEXT_RUNTIME', 'NEXT_PHASE',
  'HEROKU', 'NETLIFY', 'AWS_LAMBDA_FUNCTION_NAME',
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
  'NPM_CONFIG_', // npm sets a wide family of NPM_CONFIG_* vars for lifecycle scripts (registry, userconfig, cache, etc.)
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

const PLATFORM_ENV = new Set(PLATFORM_ENV_NAMES);
function isRuntimeAllowed(key) {
  if (RUNTIME_ENV_ALLOWLIST.has(key) || PLATFORM_ENV.has(key)) return true;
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

// --- Reads judged by what is around them, in one pass per file ------------
// Every lookup below is bounded: a window of characters around the read, or an
// index built ONCE per file (bracket pairs, blocks, identifier mentions, the
// schema). Nothing re-reads the file's head or tail per read, so a one-line
// minified bundle with 40,000 reads costs the same per read as a small file.
const BEFORE_WINDOW = 240;
const TAIL_WINDOW = 120;
const MAX_ANCESTORS = 64;
const MAX_GUARD_BLOCK = 4000;
const STMT_LOOKBACK = 600;
const WINDOW_AFTER = 10;
const WINDOW_LINES = 5;
const WINDOW_TEXT = 2000;
const UNKNOWN_BLOCK = -2;

const before = (s, at, n = BEFORE_WINDOW) => s.slice(Math.max(0, at - n), at);

// Raw line on purpose: Python and Go lines are never masked, and the
// `.get(K, d)` shape reads the quoted key itself. Python and Go shapes are
// tied to THIS read (`start` is the offset of `os.`), never to the line.
function isGuardedRead(raw, start, end) {
  const tail = raw.slice(end, end + 60);
  if (GUARD_OPERATOR_AFTER_CLOSERS_RE.test(tail)) return true;
  const own = raw.slice(start, end + 80);
  if (/^(?:os\.environ\.get|os\.getenv|getenv)\s*\(\s*['"][A-Z0-9_]+['"]\s*,/.test(own)) return true;
  if (/^os\.(?:environ\.get|getenv)\(/.test(own) && /^\s*\)*\s*or\s+(?!None\b)\S/.test(tail)) return true;
  return /^\s*,\s*[^)]+\)/.test(tail) && /(?:\.get|getenv)\s*\(\s*['"]?[A-Z_]+['"]?\s*$/.test(before(raw, end, 80));
}

// An assignment TO the key: `= v`, `||= v`, `??= v`, `+= v` (never `==`, `===`
// or `=>`), or `delete process.env.X`. Python's `os.environ["X"] = v` leaves
// the closing bracket in the tail.
function isEnvWrite(raw, start, end) {
  return /^\s*\]?\s*(?:\*\*|\?\?|\|\||&&|<<|>>>?|[-+*/%|&^])?=(?![=>])/.test(raw.slice(end, end + TAIL_WINDOW))
    || /\bdelete\s+$/.test(before(raw, start, 20));
}

// JS reads whose absent value only selects a branch: compared (`=== "1"`,
// `!== "1"`), negated or coerced (`!X`, `!!X`, `Boolean(X)`), the whole
// condition of an `if`/`while`, or the left of `&&`. (2026-10-03: 30 of the
// 36 blocking misses on Gluecron were `process.env.FLAG === "1"` toggles.)
function isPresenceCheck(raw, start, end) {
  const lead = before(raw, start, 40);
  const tail = raw.slice(end, end + TAIL_WINDOW);
  return /^\s*\)*\s*(?:[!=]==?|&&)/.test(tail)
    || /(?:!|\bBoolean\(\s*)\s*$/.test(lead)
    || (/\b(?:if|while)\s*\(\s*$/.test(lead) && /^\s*\)/.test(tail));
}

// `Number(X, ..)`-style coercer around the read, extra arguments allowed, then
// a fallback operator: `parseInt(process.env.X, 10) || 200`.
const COERCER_BEFORE_RE = /\b(?:Number|parseInt|parseFloat|String|Boolean|BigInt)\(\s*$/;
const COERCER_TAIL_RE = /^\s*(?:,\s*[^()]*)?\)\s*(?:\|\||\?\?|\?(?![.?]))/;
// Next line opens with an operator that gives THIS read a fallback: `X\n  || d`,
// `X\n  ?? d`, or (read standing alone as the operand) `X\n  ? a : b`. `&&` is
// not one: `X\n  && other` still reads X bare.
function continuedWithOperator(masked, i, end) {
  const tail = (masked[i] || '').slice(end, end + TAIL_WINDOW);
  if (!/^[\s)]*$/.test(tail)) return false;
  for (let j = i + 1; j < Math.min(masked.length, i + 3); j += 1) {
    const next = (masked[j] || '').slice(0, TAIL_WINDOW);
    if (!next.trim()) continue;
    if (/^\s*\?(?![.?])/.test(next)) return /^\s*$/.test(tail);
    return /^\s*(?:\|\||\?\?)/.test(next);
  }
  return false;
}

// JS reads the expression itself shows are guarded: a coercer with a fallback
// or a next-line fallback operator. Decided from the read's own expression only.
// (An `A || X` chain does not make X guarded: X can still be the unset one.)
function guardedByExpression(raw, start, end, masked, i) {
  return (COERCER_BEFORE_RE.test(before(raw, start)) && COERCER_TAIL_RE.test(raw.slice(end, end + TAIL_WINDOW)))
    || continuedWithOperator(masked, i, end);
}

// --- one file's lazily built indexes ---------------------------------------
// The file's masked text with bracketed keys put back (`process.env['KEY']`
// reads KEY, same offsets), the line starts, the identifier mentions and the
// brace/paren structure. Each is built once, on first need.
const BRACKET_KEY_RE = /(?:\bprocess\.env|(?<![\w$.])env)\[\s*(['"`])( +)\1\s*\]/g;

function makeFileCtx(masked, lines) {
  const ctx = { masked, lines };
  ctx.consistent = masked.length === lines.length && masked.every((m, k) => m.length === lines[k].length);
  let text = null;
  let rawText = null;
  let lineStart = null;
  let mentions = null;
  let scope = null;
  ctx.lineStart = () => {
    if (lineStart === null) {
      lineStart = new Array(masked.length);
      let off = 0;
      for (let k = 0; k < masked.length; k += 1) { lineStart[k] = off; off += masked[k].length + 1; }
    }
    return lineStart;
  };
  ctx.lineOf = (pos) => {
    const ls = ctx.lineStart();
    let lo = 0;
    let hi = ls.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ls[mid] <= pos) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  ctx.raw = () => { if (rawText === null) rawText = lines.join('\n'); return rawText; };
  ctx.text = () => {
    if (text !== null) return text;
    const parts = [];
    const ls = ctx.lineStart();
    let last = 0;
    const joined = masked.join('\n');
    for (let k = 0; k < masked.length; k += 1) {
      if (!masked[k].includes('[')) continue;
      BRACKET_KEY_RE.lastIndex = 0;
      let m;
      while ((m = BRACKET_KEY_RE.exec(masked[k])) !== null) {
        const at = m.index + m[0].indexOf(m[1]) + 1;
        const key = lines[k].slice(at, at + m[2].length);
        if (!/^[A-Z][A-Z0-9_]+$/.test(key)) continue;
        parts.push(joined.slice(last, ls[k] + at), key);
        last = ls[k] + at + m[2].length;
      }
    }
    parts.push(joined.slice(last));
    text = parts.join('');
    return text;
  };
  ctx.mentions = () => {
    if (mentions !== null) return mentions;
    mentions = new Map();
    const re = /(?<![\w$.])[A-Za-z_$][\w$]*/g;
    const t = ctx.text();
    let m;
    while ((m = re.exec(t)) !== null) {
      const list = mentions.get(m[0]);
      if (list) list.push(m.index); else mentions.set(m[0], [m.index]);
    }
    return mentions;
  };
  ctx.scope = (envRefsIn) => {
    if (scope === null) scope = buildScope(ctx.text(), envRefsIn);
    return scope;
  };
  return ctx;
}

// `const raw = process.env.X;` (optionally through Number/parseInt/String)
// whose binding the code tests — `!raw`, `raw ||`, `raw ?? d`,
// `Number.isFinite(raw)`, `raw > 0` — before anything else can use it.
const BOUND_READ_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=\s*(?:(?:Number|parseInt|parseFloat|String)\(\s*)?$/;
// Is the identifier at `q` (length `len`) used as a TEST in `t`: `!x`, `x ?? d`,
// `x || d`, `x ? a : b`, `x === y`, `x > 0`, `isFinite(x)`, `if (x)`. `wide`
// adds `x && y` and `Boolean(a || x)`, for the binding's first later mention.
function testedAt(t, q, len, wide) {
  const lead = before(t, q, 200);
  const tail = t.slice(q + len, q + len + 60);
  return /!\s*$/.test(lead)
    || /^\s*(?:\?\?|\|\||\?(?![.?])|[!=]==?|[<>]=?)/.test(tail)
    || (wide && /^\s*&&/.test(tail))
    || /\b(?:isFinite|isNaN|isInteger)\(\s*$/.test(lead)
    || (wide && /\bBoolean\([^()]*$/.test(lead))
    || (/\b(?:if|while)\s*\(\s*$/.test(lead) && /^\s*\)/.test(tail));
}

function boundThenChecked(raw, start, end, ctx, i) {
  const bm = BOUND_READ_RE.exec(before(raw, start));
  if (!bm || !/^\s*(?:\)\s*)?(?:;|$)/.test(raw.slice(end, end + 40))) return false;
  const name = bm[1];
  // The next five lines (main's rule): any test of the binding counts.
  const nearText = ctx.masked.slice(i + 1, i + 1 + WINDOW_LINES).join('\n').slice(0, WINDOW_TEXT);
  for (let q = nearText.indexOf(name); q !== -1; q = nearText.indexOf(name, q + 1)) {
    if (/[\w$]/.test(nearText[q - 1] || ' ') || /[\w$]/.test(nearText[q + name.length] || ' ')) continue;
    if (testedAt(nearText, q, name.length, false)) return true;
  }
  // Further down (ten lines for a local binding, the whole file for a
  // module-level one) the binding's FIRST later mention must itself be a test:
  // `send(token); ...; if (!token)` used it before testing it.
  const list = ctx.mentions().get(name);
  if (!list) return false;
  const ls = ctx.lineStart();
  const from = ls[i + 1] === undefined ? Infinity : ls[i + 1];
  let lo = 0;
  let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < from) lo = mid + 1; else hi = mid; }
  if (lo >= list.length) return false;
  const q = list[lo];
  if (/^\s/.test(raw) && ctx.lineOf(q) > i + WINDOW_AFTER) return false;
  return testedAt(ctx.text(), q, name.length, true);
}

// --- Brackets, blocks, functions: built once per file ----------------------
const BRACKET_TOKEN_RE = /[{}()]/g;

function classifyOpenBrace(text, p, parenOpenOf) {
  let q = p - 1;
  let walked = 0;
  while (q >= 0 && walked < 200 && /\s/.test(text[q])) { q -= 1; walked += 1; }
  if (q < 0 || walked >= 200) return { kind: 'block' };
  if (text[q] === '>' && text[q - 1] === '=') return { kind: 'func' };
  let closeParen = -1;
  if (text[q] === ')') closeParen = q;
  else if (text[q] === 'e' && text.slice(q - 3, q + 1) === 'else' && !/[\w$.]/.test(text[q - 4] || ' ')) return { kind: 'else', at: q - 3 };
  else {
    // A TypeScript return type: `function f(): Promise<void> {`.
    const headStart = Math.max(0, q - 160);
    const m = /\)\s*:\s*[^;{}()]*$/.exec(text.slice(headStart, q + 1));
    if (m) closeParen = headStart + m.index;
  }
  if (closeParen < 0) return { kind: 'block' };
  const open = parenOpenOf.get(closeParen);
  if (open === undefined) return { kind: 'block' };
  const w = /([A-Za-z_$][\w$]*)\s*$/.exec(text.slice(Math.max(0, open - 40), open));
  const kw = w ? w[1] : '';
  if (kw === 'if' || kw === 'while') return { kind: kw };
  if (kw === 'for' || kw === 'switch' || kw === 'catch' || kw === 'with') return { kind: 'block' };
  return { kind: 'func' };
}

function buildScope(text, envRefsIn) {
  const s = {
    text, envRefsIn, openPos: [], closeAt: [], parent: [], kind: [], elseAt: [], funcOf: [],
    atOpen: new Map(), paren: new Map(), parenOpenOf: new Map(), blockOfClose: new Map(),
    condCache: new Map(), thenGuard: new Map(), exitGuard: new Map(),
  };
  const bstack = [];
  const pstack = [];
  BRACKET_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = BRACKET_TOKEN_RE.exec(text)) !== null) {
    const p = m.index;
    const c = m[0];
    if (c === '{') {
      const idx = s.openPos.length;
      const par = bstack.length ? bstack[bstack.length - 1] : -1;
      const k = classifyOpenBrace(text, p, s.parenOpenOf);
      s.openPos.push(p);
      s.closeAt.push(-1);
      s.parent.push(par);
      s.kind.push(k.kind);
      s.elseAt.push(k.at === undefined ? -1 : k.at);
      s.funcOf.push(k.kind === 'func' ? idx : (par >= 0 ? s.funcOf[par] : -1));
      s.atOpen.set(p, idx);
      bstack.push(idx);
    } else if (c === '}') {
      const idx = bstack.pop();
      if (idx !== undefined) { s.closeAt[idx] = p; s.blockOfClose.set(p, idx); }
    } else if (c === '(') {
      pstack.push(p);
    } else {
      const o = pstack.pop();
      if (o !== undefined) { s.paren.set(o, p); s.parenOpenOf.set(p, o); }
    }
  }
  analyzeControls(s);
  return s;
}

// The innermost block containing `pos`, -1 at the top level, UNKNOWN_BLOCK when
// the nesting is too deep to walk (then nothing is judged guarded).
function blockAt(s, pos) {
  let lo = 0;
  let hi = s.openPos.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s.openPos[mid] < pos) { idx = mid; lo = mid + 1; } else hi = mid - 1;
  }
  let steps = 0;
  while (idx >= 0 && s.closeAt[idx] !== -1 && s.closeAt[idx] < pos) {
    idx = s.parent[idx];
    steps += 1;
    if (steps > MAX_ANCESTORS) return UNKNOWN_BLOCK;
  }
  return idx;
}

// Env keys a condition names, with their sign: `!X`, `X === undefined`,
// `X == null` and `X === ''` are negative; everything else (`X`, `!!X`,
// `X === "1"`) is positive.
function condInfo(s, open, close) {
  if (s.condCache.has(open)) return s.condCache.get(open);
  const info = { pos: new Set(), neg: new Set(), hasAnd: false, hasOr: false };
  s.condCache.set(open, info);
  if (close - open > 2000) return info;
  const code = s.text.slice(open + 1, close);
  info.hasAnd = code.includes('&&');
  info.hasOr = /\|\||\?\?/.test(code);
  for (const r of s.envRefsIn(code, code)) {
    const negative = /(?<!!)!\s*$/.test(before(code, r.start, 8))
      || /^\s*===?\s*(?:undefined|null|(['"`])\1)/.test(code.slice(r.end, r.end + 30));
    (negative ? info.neg : info.pos).add(r.key);
  }
  return info;
}

const EXIT_RE = /(?<![\w$.])(?:return|throw|continue|break)\b|(?<![\w$.])process\s*\.\s*exit\s*\(/;
const EXIT_START_RE = /^(?:return|throw|continue|break)\b|^process\s*\.\s*exit\s*\(/;

// Does the block's own top level (nested blocks skipped) leave the scope?
function blockExits(s, b) {
  const open = s.openPos[b];
  const end = s.closeAt[b];
  if (end === -1 || end - open > MAX_GUARD_BLOCK) return false;
  let p = open + 1;
  while (p < end) {
    const nb = s.text.indexOf('{', p);
    const segEnd = nb === -1 || nb > end ? end : nb;
    if (EXIT_RE.test(s.text.slice(p, segEnd))) return true;
    if (segEnd === end) break;
    const inner = s.atOpen.get(nb);
    const innerEnd = inner === undefined ? -1 : s.closeAt[inner];
    if (innerEnd === -1) break;
    p = innerEnd + 1;
  }
  return false;
}

// End of the single statement starting at `j` (`;` at depth 0, a line break at
// depth 0, or the closing brace of the enclosing block).
function statementEnd(text, j) {
  let depth = 0;
  const hi = Math.min(text.length, j + 400);
  for (let k = j; k < hi; k += 1) {
    const c = text.charCodeAt(k);
    if (c === 40 || c === 91 || c === 123) depth += 1;
    else if (c === 41 || c === 93) depth -= 1;
    else if (c === 125) { if (depth === 0) return k; depth -= 1; } else if (depth <= 0 && (c === 59 || c === 10)) return k + 1;
  }
  return -1;
}

function addGuard(map, block, key, value) {
  let m = map.get(block);
  if (!m) { m = new Map(); map.set(block, m); }
  if (!m.has(key) || value < m.get(key)) m.set(key, value);
}

// Reads every `if` / `while` header once and records what each one guards:
//   thenGuard  block -> keys a positive test makes present inside it;
//   exitGuard  block -> key -> where a negative test whose body LEAVES the
//              scope ends, so a read after it in the same function is present.
// An `else` block inherits the negative keys of the `if` it follows.
function analyzeControls(s) {
  const { text } = s;
  const ifNeg = new Map();
  const re = /\b(if|while)\s*\(/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = s.paren.get(open);
    if (close === undefined) continue;
    const info = condInfo(s, open, close);
    if (info.pos.size === 0 && info.neg.size === 0) continue;
    let j = close + 1;
    while (j < text.length && j < close + 200 && /\s/.test(text[j])) j += 1;
    const negKeys = info.hasAnd ? new Set() : info.neg;
    let body = -1;
    let bodyEnd = -1;
    let exits = false;
    if (text[j] === '{') {
      body = s.atOpen.get(j);
      if (body === undefined) continue;
      bodyEnd = s.closeAt[body];
      if (!info.hasOr) for (const k of info.pos) addGuard(s.thenGuard, body, k, 0);
      if (bodyEnd !== -1 && negKeys.size) ifNeg.set(bodyEnd, negKeys);
      exits = m[1] === 'if' && negKeys.size > 0 && blockExits(s, body);
    } else {
      bodyEnd = statementEnd(text, j);
      exits = m[1] === 'if' && negKeys.size > 0 && EXIT_START_RE.test(text.slice(j, j + 40));
    }
    if (!exits || bodyEnd === -1 || /\belse\s*$/.test(before(text, m.index, 12))) continue;
    const gb = blockAt(s, m.index);
    if (gb === UNKNOWN_BLOCK) continue;
    for (const k of negKeys) addGuard(s.exitGuard, gb, k, bodyEnd);
  }
  for (let b = 0; b < s.kind.length; b += 1) {
    if (s.kind[b] !== 'else') continue;
    let q = s.elseAt[b] - 1;
    while (q >= 0 && /\s/.test(text[q])) q -= 1;
    const keys = text[q] === '}' ? ifNeg.get(q) : undefined;
    if (keys) for (const k of keys) addGuard(s.thenGuard, b, k, 0);
  }
}

const keyPatternCache = new Map();
function keyPatterns(key) {
  let k = keyPatternCache.get(key);
  if (k) return k;
  const ref = `(?:\\bprocess\\s*\\.\\s*env|(?<![\\w$.])env)(?:\\s*\\.\\s*${key}\\b|\\s*\\[\\s*['"\`]${key}['"\`]\\s*\\])`;
  k = {
    and: new RegExp(`${ref}\\s*&&`, 'g'),
    negOr: new RegExp(`!\\s*${ref}\\s*\\|\\|`, 'g'),
    q: new RegExp(`${ref}\\s*\\?(?![.?])`, 'g'),
  };
  if (keyPatternCache.size > 4000) keyPatternCache.clear();
  keyPatternCache.set(key, k);
  return k;
}

// `{` that opens an object literal (an argument, a property value, a returned or
// assigned object), not a block: it does not end the statement.
function isObjectBrace(text, at) {
  let q = at - 1;
  while (q >= 0 && at - q < 50 && /\s/.test(text[q])) q -= 1;
  return q >= 0 && (/[(,:=?[&|!]/.test(text[q]) || /(?<![\w$.])return$/.test(text.slice(Math.max(0, q - 6), q + 1)));
}

// A `:` at the top level of `rest` ends a ternary's true branch.
function hasTopLevelColon(rest) {
  let depth = 0;
  for (let k = 0; k < rest.length; k += 1) {
    const c = rest[k];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ':' && depth === 0) return true;
  }
  return false;
}

// Is the read a SIBLING of what came before (a top-level `,`, or the group the
// test sat in already closed)? `f(X && a, X)`: the test covers only its own
// argument; `X ? f({ a, b: X }) : d`: the read is nested inside the covered part.
function separatedFrom(rest) {
  let depth = 0;
  for (let k = 0; k < rest.length; k += 1) {
    const c = rest[k];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') { depth -= 1; if (depth < 0) return true; } else if (c === ',' && depth === 0) return true;
  }
  return false;
}

// A test of the key earlier in the SAME statement dominates the read:
// `X && use(X)`, `X ? use(X) : d`, `!X || use(X)`, `if (X) use(X);`.
function statementGuard(s, p, key) {
  const { text } = s;
  let b = p - 1;
  const lo = Math.max(0, p - STMT_LOOKBACK);
  for (; b >= lo; b -= 1) {
    const c = text.charCodeAt(b);
    if (c === 123) { if (!isObjectBrace(text, b)) break; } else if (c === 59 || c === 125) break;
  }
  const base = b + 1;
  const prefix = text.slice(base, p);
  // The key must appear in the statement before the read, or nothing tests it.
  if (!prefix.includes(key)) return false;
  const kp = keyPatterns(key);
  for (const re of [kp.and, kp.negOr, kp.q]) {
    re.lastIndex = 0;
    let t;
    while ((t = re.exec(prefix)) !== null) {
      const rest = prefix.slice(t.index + t[0].length);
      if (!separatedFrom(rest) && (re !== kp.q || !hasTopLevelColon(rest))) return true;
    }
  }
  const re = /\b(?:if|while)\s*\(/g;
  let m;
  while ((m = re.exec(prefix)) !== null) {
    const open = base + m.index + m[0].length - 1;
    const close = s.paren.get(open);
    if (close === undefined || close >= p) continue;
    const info = condInfo(s, open, close);
    if (!info.hasOr && info.pos.has(key) && !/\belse\b/.test(text.slice(close, p)) && !separatedFrom(text.slice(close + 1, p))) return true;
  }
  return false;
}

// The read IS a test: a direct operand of an `if` / `while` condition, however
// the condition is broken across lines (`if (\n  a &&\n  X\n)`): its neighbours
// are the condition's open paren or `&&` / `||` / `??` / `!`, and the condition's
// close paren or `&&` / `||` / `??`. A read passed to a call inside the condition
// (`if (check(X))`) is not an operand.
function conditionOperand(s, p, endP) {
  const { text } = s;
  const lo = Math.max(0, p - STMT_LOOKBACK);
  const win = text.slice(lo, p);
  const re = /\b(?:if|while)\s*\(/g;
  let found = null;
  let m;
  while ((m = re.exec(win)) !== null) {
    const open = lo + m.index + m[0].length - 1;
    const close = s.paren.get(open);
    if (close !== undefined && close >= endP) found = { open, close };
  }
  if (!found) return false;
  let depth = 0;
  for (let k = found.open + 1; k < p; k += 1) {
    const c = text.charCodeAt(k);
    if (c === 40) depth += 1; else if (c === 41) depth -= 1;
  }
  if (depth !== 0) return false;
  const lead = text.slice(Math.max(found.open + 1, p - 12), p).trimEnd();
  if (lead !== '' && !/(?:&&|\|\||\?\?|!)$/.test(lead)) return false;
  let k = endP;
  while (k < found.close && /\s/.test(text[k])) k += 1;
  return k === found.close || /^(?:&&|\|\||\?\?)/.test(text.slice(k, k + 2));
}

// Does a test of `key` DOMINATE the read at `p`? Yes when (a) the read is inside
// the block the test controls, or the same statement the test opens, or (b) the
// test's block exits (return / throw / process.exit / continue / break) and the
// read follows it in the same function scope. Proximity alone is not a guard.
function dominated(s, p, key, endP) {
  if (statementGuard(s, p, key) || conditionOperand(s, p, endP)) return true;
  let cur = blockAt(s, p);
  if (cur === UNKNOWN_BLOCK) return false;
  let crossed = false;
  for (let steps = 0; steps <= MAX_ANCESTORS; steps += 1) {
    const then = s.thenGuard.get(cur);
    if (then && then.has(key)) return true;
    if (!crossed) {
      const exit = s.exitGuard.get(cur);
      const at = exit && exit.get(key);
      if (at !== undefined && at <= p) return true;
    }
    if (cur === -1) return false;
    if (s.kind[cur] === 'func') crossed = true;
    cur = s.parent[cur];
  }
  return false;
}

// --- A validated env schema (t3-env style) ----------------------------------
// `createEnv({ server: { X: z.string() }, client: {…}, shared: {…}, runtimeEnv:
// { X: process.env.X } })`. The `runtimeEnv` map only hands values to the
// schema, so an entry is deferred to it ONLY when a schema in the same file
// names the key, and only for reads inside that object's own braces. Required
// entries (no optional / default / nullish / catch) are reported once, at the
// schema entry; optional or defaulted ones are quiet. Server and client
// disagreeing: the stricter (required) wins. A read the schema does not name
// is an ordinary read.
const SCHEMA_VALUE_RE = /^\s*(?:z|v|zod|Joi|yup)\s*\.\s*\w+/;
const SCHEMA_OPTIONAL_RE = /\.\s*(?:optional|default|nullish|catch|prefault)\s*\(|\boptional\s*\(|\bz\s*\.\s*undefined\b|\.\s*or\s*\(\s*z\s*\.\s*undefined/;

function parseSchemaBlock(ctx, s, open, close, entries) {
  const text = s.text;
  const raw = ctx.raw();
  const re = /[()[\]{},]/g;
  re.lastIndex = open + 1;
  let depth = 0;
  let from = open + 1;
  const take = (a, b) => {
    const seg = text.slice(a, b);
    const mm = /^\s*(?:([A-Z][A-Z0-9_]*)|(["'`])( +)\2)\s*:/.exec(seg);
    if (!mm) return;
    const keyAt = mm[1] ? a + mm[0].indexOf(mm[1]) : a + mm[0].indexOf(mm[2]) + 1;
    const key = mm[1] || raw.slice(keyAt, keyAt + mm[3].length);
    if (!ENV_KEY_RE.test(key)) return;
    const value = seg.slice(mm[0].length);
    if (!SCHEMA_VALUE_RE.test(value) || /process\.env/.test(value)) return;
    const required = !SCHEMA_OPTIONAL_RE.test(value);
    const had = entries.get(key);
    if (!had || (required && !had.required)) entries.set(key, { required, line: ctx.lineOf(keyAt) + 1 });
  };
  let m;
  while ((m = re.exec(text)) !== null && m.index < close) {
    const c = m[0];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (depth === 0) { take(from, m.index); from = m.index + 1; }
  }
  take(from, close);
}

function buildSchema(ctx, s) {
  const text = s.text;
  const entries = new Map();
  const spans = [];
  const call = /\bcreate[A-Za-z0-9_$]*Env[A-Za-z0-9_$]*\s*\(/g;
  let m;
  while ((m = call.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    if (s.paren.get(open) === undefined) continue;
    let j = open + 1;
    while (j < open + 200 && /\s/.test(text[j] || '')) j += 1;
    const opts = text[j] === '{' ? s.atOpen.get(j) : undefined;
    if (opts === undefined || s.closeAt[opts] === -1) continue;
    const child = /\b(server|client|shared|runtimeEnv|experimental__runtimeEnv)\s*:\s*\{/g;
    const inner = text.slice(j + 1, s.closeAt[opts]);
    let c;
    while ((c = child.exec(inner)) !== null) {
      const bracePos = j + 1 + c.index + c[0].length - 1;
      const blk = s.atOpen.get(bracePos);
      if (blk === undefined || s.parent[blk] !== opts || s.closeAt[blk] === -1) continue;
      if (/runtimeEnv$/.test(c[1])) spans.push({ open: bracePos, close: s.closeAt[blk] });
      else parseSchemaBlock(ctx, s, bracePos, s.closeAt[blk], entries);
    }
  }
  return { entries, spans };
}

// The structural pass over one JS file's reads: a read inside a `runtimeEnv`
// object the file's schema names is deferred to that schema; every other read
// still unguarded is guarded only when a test of its key dominates it.
function judgeStructure(ctx, reads, record, rel, envRefsIn) {
  const hasRuntimeEnv = ctx.masked.some((l) => l.includes('runtimeEnv'));
  if (!hasRuntimeEnv && reads.every((r) => r.ref.guarded)) return;
  const s = ctx.scope(envRefsIn);
  const starts = ctx.lineStart();
  const schema = hasRuntimeEnv ? buildSchema(ctx, s) : null;
  const reported = new Set();
  for (const r of reads) {
    const p = starts[r.i] + r.start;
    const entry = schema && schema.spans.some((sp) => p > sp.open && p < sp.close) ? schema.entries.get(r.key) : undefined;
    if (entry) {
      r.ref.guarded = true;
      r.ref.form = 'runtime-env';
      if (reported.has(r.key)) continue;
      reported.add(r.key);
      if (entry.required) record(r.key, { file: rel, line: entry.line, guarded: false, lang: 'js', form: 'schema-required' });
      else record(r.key, { file: rel, line: r.i + 1, guarded: true, lang: 'js', form: 'schema-optional' });
    } else if (!r.ref.guarded && dominated(s, p, r.key, starts[r.i] + r.end)) {
      r.ref.guarded = true;
    }
  }
}

// --- Python: the block a read sits in, from one indentation pass -----------
function pyIndent(line) { return line.length - line.replace(/^[ \t]+/, '').length; }

function pyParents(lines) {
  const parentOf = new Int32Array(lines.length).fill(-1);
  const stack = [];
  const indents = [];
  for (let j = 0; j < lines.length; j += 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = pyIndent(lines[j]);
    indents[j] = ind;
    while (stack.length && indents[stack[stack.length - 1]] >= ind) stack.pop();
    parentOf[j] = stack.length ? stack[stack.length - 1] : -1;
    stack.push(j);
  }
  return parentOf;
}

const pyPatternCache = new Map();
function pyPatterns(key) {
  let p = pyPatternCache.get(key);
  if (p) return p;
  const anyIn = new RegExp(`["']${key}["']\\s+in\\s+os\\.environ\\b`);
  p = {
    anyIn,
    inTest: new RegExp(`^(?:(?:if|elif|while|or|and)\\b\\s*\\(?\\s*|\\(\\s*)?${anyIn.source}`),
    getTest: new RegExp(`^(?:if|elif|while)\\b[^\\n]*(?:os\\.environ\\.get|os\\.getenv)\\(\\s*["']${key}["']`),
  };
  if (pyPatternCache.size > 4000) pyPatternCache.clear();
  pyPatternCache.set(key, p);
  return p;
}

// Python: the read sits inside a block whose header (an `if` / `elif` / `while`,
// or a line of a multi-line condition) tests the same key, or the same line
// tests it (`os.environ["X"] if "X" in os.environ else d`, `.get("X") or d`).
function pyGuardedByBlock(lines, parentOf, i, key, start, end) {
  const near = lines[i].slice(Math.max(0, start - 100), end + 100);
  if (/\bin\s+os\.environ\b/.test(near) && pyPatterns(key).anyIn.test(near)) return true;
  if (lines[i].length > TAIL_WINDOW * 16) return false;
  // The header's own read (`if os.environ.get("X"):`) is the test, not a use.
  if (/^\s*(?:if|elif|while)\b/.test(lines[i]) && pyPatterns(key).getTest.test(lines[i].trim())) return true;
  let j = parentOf[i];
  for (let steps = 0; j >= 0 && steps <= MAX_ANCESTORS; steps += 1, j = parentOf[j]) {
    const t = lines[j].trim();
    if (!t.includes(key) && !t.startsWith(')')) continue;
    const { anyIn, inTest, getTest } = pyPatterns(key);
    if (inTest.test(t) || getTest.test(t)) return true;
    if (t.startsWith(')')) {
      // Closing line of a multi-line condition: read the whole header.
      for (let k = j - 1; k >= Math.max(0, j - 40); k -= 1) {
        if (anyIn.test(lines[k])) return true;
        if (/^\s*(?:if|elif|while)\b/.test(lines[k])) break;
      }
    }
  }
  return false;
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
    // JS reads whose guard needs the file's structure (blocks, schema); judged
    // once, after the line loop, from indexes built once per file.
    const reads = [];
    const ctx = isJs ? makeFileCtx(masked, lines) : null;
    let pyParentOf = null;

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

      for (const { key, start, end, alias } of this._envRefsOn(code, raw, lang, aliasOk)) {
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
        const ref = { file: rel, line: i + 1, guarded: false, lang };
        record(key, ref);
        if (lang === 'py') {
          pyParentOf = pyParentOf || pyParents(lines);
          ref.guarded = isGuardedRead(raw, start, end) || pyGuardedByBlock(lines, pyParentOf, i, key, start, end);
        } else if (!isJs) {
          ref.guarded = isGuardedRead(raw, start, end);
        } else {
          ref.guarded = alias || isGuardedRead(raw, start, end) || isPresenceCheck(raw, start, end)
            || boundThenChecked(raw, start, end, ctx, i) || guardedByExpression(raw, start, end, masked, i);
          reads.push({ ref, key, i, start, end });
        }
      }
    }
    if (reads.length > 0 && ctx.consistent) {
      judgeStructure(ctx, reads, record, rel, (a, b) => this._envRefsOn(a, b, 'js', true));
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
