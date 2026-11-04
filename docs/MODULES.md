# GateTest Module Reference

The full competitive tool-replacement table — which of the 121 modules replaces which market tool.

> Split out of CLAUDE.md (the Bible) 2026-07-07 to keep every session's context lean.
> The Bible holds rules + current truth; this file holds the detail. Nothing was deleted.

## COMPETITIVE POSITION

### We replace 10+ tools with ONE:
| They use | GateTest replaces it with |
|----------|--------------------------|
| Jest/Vitest/Mocha | `gatetest --module unitTests` |
| Cypress / BrowserStack / Sauce Labs | `gatetest --module e2e` |
| ESLint/Stylelint | `gatetest --module lint` |
| Snyk/npm audit | `gatetest --module security` |
| Renovate/Dependabot (hygiene) plus typosquat, install-script and lockfile-drift checks Dependabot does not make | `gatetest --module dependencies` (known-malware advisories: `--module cveFeed`) |
| hadolint / dockle / docker bench | `gatetest --module dockerfile` |
| actionlint / StepSecurity / zizmor | `gatetest --module ciSecurity` |
| shellcheck / bashate / shfmt | `gatetest --module shell` |
| squawk / gh-ost safety checks / pg-osc / Strong Migrations; plus Postgres privilege checks (`CREATE EXTENSION` an unprivileged role cannot run, `CREATE DATABASE` left open to PUBLIC, row-level security with a `pg_dump` role that lacks BYPASSRLS and a script that ignores the exit status; SQL in application code is read too) none of them make | `gatetest --module sqlMigrations` |
| tfsec / Checkov / Terrascan / KICS | `gatetest --module terraform` |
| kube-score / kubeaudit / Polaris / Kubesec | `gatetest --module kubernetes` |
| LLM Guard / Lakera Guard / Rebuff (static config + prompt-shape slice — bundled keys, no max_tokens, deprecated models, injection-surface templates) | `gatetest --module promptSafety` |
| Promptfoo / Garak / Lakera Red (dynamic behavioural / scenario testing of deployed LLM endpoints — jailbreak, injection, PII leak, hallucination, tool exfil, cost-DoS, schema integrity, topic constraints) | `gatetest --module aiGuardrails` (Nuclear tier; requires customer-supplied endpoint URL + auth) |
| ts-prune / knip / unimport / Vulture (Python) | `gatetest --module deadCode` |
| gitleaks (age analysis) / secretlint / dotenv-linter | `gatetest --module secretRotation` |
| securityheaders.com / Mozilla Observatory / helmet | `gatetest --module webHeaders` |
| type-coverage / `@typescript-eslint/no-explicit-any` / `tsc --noEmit` strictness audits | `gatetest --module typescriptStrictness` |
| eslint-plugin-jest-no-focused-tests / eslint-plugin-jest-no-disabled-tests / flaky-test retry plugins | `gatetest --module flakyTests` |
| eslint `no-empty` / `no-floating-promises` / `handle-callback-err` (fragmented across ESLint rules); plus compensation scope (a create whose undo a failure can skip, a create after the compensating try, an undo whose own failure is swallowed) | `gatetest --module errorSwallow` |
| New Relic / Datadog runtime N+1 profiling + prisma-lint-find-many (per-ORM, one-at-a-time) | `gatetest --module nPlusOne` |
| (no direct equivalent — nobody statically scans for retry-backoff / retry-jitter / unbounded retry loops) | `gatetest --module retryHygiene` |
| (no direct equivalent — SonarQube has 2 Java-specific concurrency rules, nobody scans JS/TS) | `gatetest --module raceCondition` |
| (no direct equivalent — runtime profilers only catch leaks after the process falls over) | `gatetest --module resourceLeak` |
| Semgrep (narrow per-language rules) / Snyk (function-signature flags only) / SonarQube (one Java rule) | `gatetest --module ssrf` |
| (no unified tool — SonarQube has a 127.0.0.1-only rule; ESLint has no rule; Semgrep has narrow localhost patterns) | `gatetest --module hardcodedUrl` |
| (no unified tool — `dotenv-linter` checks only `.env` syntax; `@dotenvx/dotenvx diff` compares two `.env` files; nothing cross-references `.env.example` with actual `process.env` / `os.environ` / `os.Getenv` reads in source) | `gatetest --module envVars` |
| (nothing unifies it — ESLint `no-async-promise-executor` catches only `new Promise(async ...)`, `@typescript-eslint/no-misused-promises` is opt-in / narrow / skips `.reduce`, SonarQube covers `forEach` only) | `gatetest --module asyncIteration` |
| (fragmented — Semgrep has one bidi rule, SonarQube has one bidi rule, ESLint has none; GitHub warns in diff view only; nothing unifies bidi + mixed-script identifiers + zero-width + control chars) | `gatetest --module homoglyph` |
| (no unified tool — `openapi-cli lint` only validates spec syntax, `dredd` is runtime contract tests not static drift, `schemathesis` is fuzzing; nothing statically cross-references `openapi.yaml` against Express / Fastify / Next.js App Router routes) | `gatetest --module openapiDrift` |
| Danger.js (needs a Dangerfile + CI config per repo) / GitHub's built-in "diff too large" warning (UI-only, no gate) | `gatetest --module prSize` |
| `safe-regex` (unmaintained since 2021, high FP rate) / ESLint `no-misleading-character-class` (narrow subset only) / `recheck` (accurate but opt-in CI setup) / SonarQube (one rule only) | `gatetest --module redos` |
| crontab.guru (web-only, not a linter) / actionlint (syntax only, no impossible-date semantics) / node-cron runtime errors (if you're lucky) — nothing unifies validation across GitHub Actions + k8s CronJob + Vercel + source code | `gatetest --module cronExpression` |
| (no unified tool — ESLint has nothing on naive datetimes; `pylint`/`ruff` flag `datetime.utcnow` in Py 3.12+ but don't cross-reference `datetime.now()` missing tz; `moment-deprecation-handler` is a runtime shim; SonarQube has one Java-only rule on `java.util.Date`; nothing unifies Python naive-datetime + JS 0-vs-1 month + moment legacy at the gate) | `gatetest --module datetimeBug` |
| `madge --circular` (standalone CLI, separate install, no gate integration) / `eslint-plugin-import/no-cycle` (opt-in, slow, TS-alias-blind) / `dependency-cruiser` (heavy config) / `tsc` catches nothing — nothing gate-native for JS+TS import cycles with suppression markers, and none of them elide type-only imports the way the compiler does, so a cycle through an `.interface.ts` barrel is reported as if it loaded (2026-09-05: GateTest classifies each import as type-only / load-time / deferred, blocks only load-time cycles, and warns on call-time-only ones as `cycle-deferred`) | `gatetest --module importCycle` |
| `dependency-cruiser` (can express layer rules, but you must hand-write and maintain the ruleset — it never tells you the grain your code already has) / `madge` (draws the graph, judges nothing) / SonarQube + CodeClimate report per-file complexity, which says a file is hard to READ, not what it costs to CHANGE / ESLint `import/no-restricted-paths` (needs a configured layer map per repo) / Structure101 + NDepend (paid, desktop, .NET/Java-centric) — nothing gate-native computes blast radius, INFERS the layering grain from the codebase so it needs no config, excludes test-only fan-in, calibrates thresholds per repo, and trends coupling scan-over-scan | `gatetest --module spineHealth` |
| SonarQube has one Java-only rule on `float`/`double` for money; ESLint / pylint / ruff have nothing; Semgrep has a handful of community rules with high FP — nothing unifies JS `parseFloat`/`Number` + Python `float()` + `.toFixed(0)`/`.toFixed(1)` on money-named variables with library-aware safe-harbour (decimal.js / big.js / dinero.js / Python `decimal`) at the gate | `gatetest --module moneyFloat` |
| ESLint has nothing on logger-PII; Pylint has nothing; Semgrep has a few community rules with high FP; SonarQube has one PHP-only rule on `var_dump`; Snyk Code catches some but requires their SaaS — nothing gate-native unifies `console.log`/`logger.info`/`log.debug`/`winston`/`pino`/`bunyan` with sensitive-identifier + object-dump + `JSON.stringify()` + template-string-interpolation detection across JS + Python | `gatetest --module logPii` |
| ESLint `no-constant-condition` (catches `if (true)` but not `!true` / `!false` idioms and misses flag-named const lies); SonarQube has a scattered "always true/false" family (JS only); LaunchDarkly's `ld-find-code-refs` catches *their* flag API specifically, no cross-vendor detection; Pylint / Ruff / Pyflakes have nothing on feature-flag hygiene — nothing gate-native unifies always-true-if + dead-branch + flag-named SCREAMING_SNAKE const + multi-line template-literal awareness across JS + Python | `gatetest --module featureFlag` |
| SonarQube `javascript:S4830` (JS `rejectUnauthorized: false` — misses `strictSSL: false` and env-bypass); Bandit catches Python `requests.verify=False` only (misses httpx / aiohttp / urllib3 PoolManager); Snyk Code catches subsets behind SaaS; ESLint has nothing cross-cutting — nothing gate-native unifies Node `rejectUnauthorized` + `NODE_TLS_REJECT_UNAUTHORIZED=0` env bypass + `strictSSL` + Python `verify=False` / `_create_unverified_context` / `check_hostname=False` / `CERT_NONE` / `disable_warnings` with `process.env.` prefix disambiguation and test-path downgrade | `gatetest --module tlsSecurity` |
| SonarQube `javascript:S2092` (JS `secure: false`) and `javascript:S3330` (JS `httpOnly: false`) — JS-only, misses Python framework configs entirely; Bandit has `hardcoded_password_string` (weak-secret adjacent) but nothing on `SESSION_COOKIE_*` flags; OWASP ZAP catches insecure cookies only at runtime against a deployed environment; ESLint / Pylint / Ruff have nothing — nothing gate-native unifies Express / Next `httpOnly:false` + `secure:false` + placeholder `secret:'changeme'` detection with Django / Flask `SESSION_COOKIE_SECURE`/`_HTTPONLY = False` + FastAPI / Starlette `httponly=False` kwarg detection at the gate | `gatetest --module cookieSecurity` |
| Lighthouse | `gatetest --module performance` |
| axe/pa11y | `gatetest --module accessibility` |
| Percy/Chromatic | `gatetest --module visual` |
| SonarQube | `gatetest --module codeQuality` |
| git-secrets/truffleHog | `gatetest --module secrets` |
| broken-link-checker | `gatetest --module links` |

### Module 123: forensicStub (2026-11-04; `standard`, `full`, `nuclear`; not `quick`, Craig's call under Boss Rule 3)

Code that looks finished and does nothing. Source `src/modules/forensic-stub.js` (class), `src/modules/forensic-stub-scan.js` (pure scanners); control pairs in `tests/forensic-stub.test.js`. Swallowed errors stay with `errorSwallow`; `href="#"` stays with `links`; `fakeFixDetector` reports the same drift shapes on a diff, this module reads the whole repo.

| Rule | Fires | Stays quiet | Not checked |
|---|---|---|---|
| `forensicStub:mock-fallback` (error) | A missing-config guard (`if (!process.env.X)`, `if (!apiKey)`) or `process.env.X ?? 'mock-key'` that answers a mock / simulated / fake / dummy / stub WORD or a bare `success: true` | The same guard that throws, answers a 4xx/5xx status, or returns null / false; `mockingbird`, `stubborn` | A fake produced two calls away |
| `forensicStub:hollow-route` (error) | A Next.js verb export or `app/router.<verb>(path, fn)` returning a hardcoded literal with no await and no call but the response, carrying TODO / FIXME / "not implemented", or faking latency with a timer | A handler that awaits real work; a 4xx/5xx answer; health / ping routes or a handler whose leading comment says it is a health shim | A handler passed by reference |
| `forensicStub:dead-ui-wire` (error) | `onClick` / `onSubmit` bound to `() => {}`, `() => null`, a local empty function or a lone `console.log` | `() => setOpen(true)`, `handleSubmit` | Local-state-only handlers (too fuzzy to detect honestly) |
| `forensicStub:drift-bypass` (error; skip / todo warning) | `.only(` on describe / it / test; a script, workflow or package.json script subtracting a known-failures baseline | `test.skip(cond, 'reason')` inside a test; the words in a comment | |

### Module 124: noSlop (2026-11-04; `full`, `nuclear` and the `no-slop` suite; left `standard` for licensing, ADR-011; not `quick`, Craig's call under Boss Rule 3)

**Licensed; entitlement `no-slop`; without a key: not checked.** A run holds the entitlement through `GATETEST_API_KEY` (verified once per run), a hosted tier that grants it, or this repo's own first-party `owner`; otherwise the module does not run and reports "No-Slop Gate needs a GateTest key (gatetest.io/pricing)" as NOT CHECKED, exit code unaffected. `GATETEST_ADMIN=1` does not grant it. One registry: `src/core/licensed-modules.js`.

Finish or flag, never fake (Craig 2026-11-04, "No-Slop Rules"; `docs/NO-SLOP-RULES.md`). Eleven rules: three errors, eight warnings. Source `src/modules/no-slop*.js`; control pairs in `tests/no-slop.test.js`. Finding id `noSlop:<rule>:<file>:<line>`. Suppress a deliberate case with `// no-slop-ok` on the line or the one above. Warnings promote to blocking with `modules.noSlop.severity` in `.gatetest.json`.

| Rule | Severity | Fires | Not checked |
|---|---|---|---|
| `noSlop:empty-body` | error | An exported function or method whose body is empty | Non-exported helpers |
| `noSlop:fake-success` | error | A function that returns success without doing the work | Success produced two calls away |
| `noSlop:todo-marker` | warning | An unfinished-work marker in code | |
| `noSlop:arbitrary-value` | warning | A Tailwind arbitrary value (only when the repo uses Tailwind) | |
| `noSlop:slop-gradient` | warning | A cliché gradient or glassmorphism in markup | Glassmorphism in raw CSS |
| `noSlop:emoji-icon` | warning | An emoji used as an icon | |
| `noSlop:filler-copy` | warning | Filler marketing copy | |
| `noSlop:multiple-h1` | warning | More than one H1 in a page | |
| `noSlop:missing-state` | warning | A data component with no loading or error state | Empty states |
| `noSlop:dep-unexplained` | warning | Diff mode only: a new package.json dependency that no commit message mentions | Dependency additions without a diff base |
| `noSlop:banned-line` (`src/modules/no-slop-diff.js`) | error | Diff mode only: a line the change **adds** that carries one of the banned patterns of `docs/NO-SLOP-RULES.md` section 5: an unfinished-work word (to-do, fix-me, triple-X, hack, "not implemented", "implement later", filler Latin, "placeholder"), a TypeScript suppression directive in a comment, `: any` in `.ts` / `.tsx` / `.mts` / `.cts`, an empty `catch` (braces may sit on two added lines), `console.log` in code. One finding per added line; confidence is fixed at 1, so a comment line blocks. | The word as a regex literal, a prop / attribute / class name or a longer token; a catch whose comment gives a 10+ character reason; `console.log` under `modules.codeQuality.excludePaths`; `// no-slop-ok`. Not checked, said in the summary: no diff base ("banned lines (no diff base: run with --diff or --since)") |

Owned elsewhere, not re-detected: `throw new Error("not implemented")`, lorem ipsum / placeholder text and mock data (`claudeCompliance`); `@ts-ignore` / `any` (`typescriptStrictness`); empty catch (`errorSwallow`); `console.log` (`codeQuality`); mock fallbacks, hollow routes, dead `onClick` and `.only` (`forensicStub`).

**Suite `no-slop`** (13 modules: noSlop, forensicStub, errorSwallow, claudeCompliance, typescriptStrictness, codeQuality, secrets, hardcodedUrl, envVars, deadCode, duplicateCode, dependencies, fakeFixDetector): `gatetest --suite no-slop --diff` is the pre-merge banned-pattern gate. Add it to a pre-push hook or CI step as an option; the `integrations/` templates are unchanged.

**The CI step** (Craig 2026-11-04, mandatory for every platform that runs CI): `gatetest --module noSlop --since <base>` exits 1 on a `noSlop:banned-line` error. GateTest's own merge gate runs it as `node bin/gatetest.js --module noSlop --since origin/main` (`.gluecron/workflows/ci.yml`, right after the merge-base step). Any customer pipeline adds the same one line; `--suite no-slop --diff` runs the 13-module view locally. The rules are in `docs/NO-SLOP-RULES.md`.

### Supply-chain checks (2026-10-31; `dependencies` + `cveFeed`, module count unchanged at 122)

These extend two existing modules rather than adding a 123rd, because they are the same job (what is in the dependency tree) and a new module would move every Sync Rule surface for no new capability. Helpers live in `src/core/supply-chain/`; tests in `tests/dependencies-supply-chain.test.js`. All three run at WARNING; the OSV malware match is an error.

| Check | Check name | Fires | Stays quiet |
|---|---|---|---|
| Typosquat | `dependencies:typosquat:<ecosystem>:<name>` | a name one edit (insert, delete, substitute, transpose), confusable-character fold (`0/o`, `1/l`, `rn/m`), separator/scope confusion (`cross_env`, `types-node`) or scope typo (`@typse/node`) from a popular name; npm `package.json` and PyPI `requirements.txt` | the popular name itself, any name on the popular list (so `lodash-es` beside `lodash`), workspace/file/alias specs, names under 5 characters |
| Known malware | `cve-feed:malicious:<ecosystem>:<name>` | an OSV advisory whose id starts `MAL-` for a locked name@version (OpenSSF malicious-packages feed) | a package with no `MAL-` advisory; ordinary CVE/GHSA advisories keep their own check |
| Install scripts | `dependencies:install-script:<name>` | a `preinstall`/`install`/`postinstall` hook (or the `node file.js` it runs, read from disk, 256 KB cap) that pipes a download into a shell, evaluates a base64 payload, holds a 200+ character base64 blob, or reads credentials beside a network client | `node-gyp rebuild`, `node-gyp-build`, `prebuild-install`, hooks that only print; known binary downloaders (esbuild, sharp, puppeteer...) are not judged on network use alone |
| Lockfile drift | `dependencies:lockfile-drift:{mismatch,missing,orphan}:<name>` | `package.json` range the lockfile does not satisfy or recorded differently; declared but absent from the lockfile; locked but unreachable from `package.json` (npm only) | a satisfied lockfile; transitive and nested packages reachable from a root or workspace |
| Advisory companion floors | `cve-feed:advisory:<GHSA>:<pkg>` (error) | a package-lock.json anywhere in the scanned tree (the project file walk, node_modules skipped; each judged on its own, e.g. `website/package-lock.json`) resolves `next` patched for GHSA-2464-fhr4-w9xw (15.5.28 / 16.4.1) while any resolved `sharp`, nested `node_modules/**/sharp` included, is below 0.35.5 (next 15.5.28 still allows sharp ^0.34.3, so scanners keyed on next say clean); also `next` in the affected range when the OSV check did not already report it | sharp >= 0.35.5 everywhere, no next, next outside the affected range, an override the lockfile honours. A package.json naming next/sharp with no package-lock.json at its directory or an ancestor, an unreadable lockfile, or an entry with no resolved version prints a per-path `NOT checked` (yarn.lock and pnpm are not parsed). The OSV lockfile read uses the same discovery | `tests/advisory-floors.test.js`; table `ADVISORIES` in `src/core/supply-chain/advisory-floors.js` (add an entry to cover another advisory) |

Three-state: no `node_modules` prints `install-script check: not checked (no installed packages)`; a lockfile we cannot judge prints `lockfile drift: not checked for <file>` (npm `package-lock.json` v1-v3 and `yarn.lock` are fully checked, `pnpm-lock.yaml` v6+ is checked for missing/changed specifiers, orphans are npm only, `bun.lockb` is not checked). Nothing is installed or executed, and the typosquat list is read from disk: `src/core/supply-chain/popular-packages.json`, generated by `node scripts/generate-popular-packages.js` (npm: top 5000 by downloads from the `download-counts` snapshot dated 2026-09-01; PyPI: top 3000 from hugovk/top-pypi-packages dated 2026-10-01). A deliberate hit is silenced by its check name in `.gatetestignore` (the rule identity includes the package name).


### Production-fault recall checks (2026-10-31; `flakyTests`, `claudeCompliance`, `envVars`, module count unchanged at 122)

Built from ccantynz/gatetest#17804 (GateTest caught 0 of 13 real Tallrig production faults). Each extends the module that already owns the job; helpers live in `src/core/test-state-leak.js`, `src/core/stub-text.js` and `src/core/default-listener.js`.

| Check | Check name | Severity | Fires | Stays quiet |
|---|---|---|---|---|
| Shared test state | `flaky-tests:test-state-leak:<file>:<line>:<name>` | warning | a non-test module keeps a top-level `Map` / `Set` / array / object that code in it mutates at run time, two or more test files import it (the one import graph), and none resets it | one importing test; a collection only read; a table filled once at load; a test that calls a reset/clear function, clears the state, or calls `resetModules` |
| Stub text | `claude-compliance:stub-text:<file>:<line>` | warning | "coming soon", "not implemented", "TODO", "lorem ipsum" or "placeholder" in a JSX text node, a component copy key (`label`, `title`, `description` ...), an HTTP / tRPC response body or an LLM prompt string | comments, regex literals, test / docs paths, the HTML `placeholder=` attribute, a prompt that tells the model to use a placeholder, `// claude-ok` |
| Default listener | `env-vars:default-listener:<KEY>:<port>:<file>` | info (advisory) | a default port (`process.env.X ?? 6432`, `*_PORT=` in an env example, compose `${X:-6432}`, a local URL default) that no `listen(`, `Bun.serve`, compose `ports`, `EXPOSE`, unit file or templated unit instance in the repo serves | a default equal to a served port; a stock datastore port (5432, 6379 ...); a remote URL |

Three-state: when defaults exist but the repo declares no listener at all, `env-vars:default-listener:not-checked` prints `NOT CHECKED`; if the import graph cannot be built, `flaky-tests:test-state-leak:not-checked` says so. The stub-text ratchet is the existing baseline (`gatetest --baseline` grandfathers known sites, a new one shows). Medium false-positive risk on the first and third, which is why neither is blocking.

### Recall rules from Gluecron issue 17804 (2026-10-31; `ciSecurity`, `hardcodedUrl`, `dependencies`, module count unchanged)

GateTest caught 0 of 13 real production faults on Tallrig. Three are closed by extending the module that owns the domain; all three keys live in the one config schema (`src/core/config.js`, so the unknown-key warning knows them). Each has a control pair in its test.

| Rule | Config key | Fires | Stays quiet | Test |
|---|---|---|---|---|
| ciLiveness (`ciSecurity`) | `ci.host`: `"gluecron"` or a list (`github`, `gluecron`, `woodpecker`, `circleci`, `buildkite`, `gitlab`, `azure`, `bitbucket`) | The existing CI rules (injection, pinning, soft-fail) now run on `.gluecron/workflows` and `.woodpecker`. With `ci.host` set, every other CI location is a retired host: reported once as `N workflow(s) in a retired CI host, not scanned`, never scanned as live | No `ci.host`: nothing is retired (no guessing). A misspelt host warns and declares nothing. `permissions:` / `actions: read` rules stay on `.github` (Gluecron has no GITHUB_TOKEN) | `tests/ci-liveness.test.js`; one definition `src/core/ci-hosts.js` |
| retiredHosts (`hardcodedUrl`) | `retiredHosts`: bare domains / IPv4, or `{ host, replacement }` | `hardcoded-url:retired-host:<file>:<line>` (error) in EVERY text file: YAML defaults, `.env`, JSON, shell, source. A subdomain of a listed domain counts | Whole-line comments, a `retired-ok:` line, lookalikes (`notgatetest.ai`, `gatetest.air`, `x149.28.119.158`). Markdown, `docs/` and tests are on record at info, never blocking | `tests/retired-hosts.test.js`; matcher `src/core/retired-hosts.js`. This repo's list is in `.gatetest.json` and a test pins it to `config/retired-names.json` |
| dependencyPolicy (`dependencies`) | `dependencyPolicy.deny: [{ name, reason }]` (exact or `prefix*`), `dependencyPolicy.exempt: [{ name, owner, expires: "YYYY-MM-DD", reason }]` | `dependencies:policy-denied:<ecosystem>:<name>:<file>` (error) from a manifest OR a root lockfile (npm, yarn, pnpm, poetry, uv, Cargo.lock, go.sum, Gemfile.lock, composer.lock), so transitive packages count. An expired exemption fires and names its owner and date | An exemption with an owner and a future expiry (info line, exactly that name). An exemption without owner or a valid expiry is invalid and exempts nothing. Manifest kinds without an extractor (maven, gradle, pyproject, pipenv) print `NOT checked` | `tests/dependency-policy.test.js`; `src/core/supply-chain/policy.js` |

### Rules from AlecRae code-verified defects (2026-11-01; `dataIntegrity`, module count unchanged at 122)

Two defects found in a sibling platform's code, closed by extending the module that already owns the domain. Both read the write's own text, never a file-wide or name-only heuristic; each has a control pair in `tests/data-integrity-web-storage-and-relay.test.js`.

| Rule | Fires | Stays quiet | Not checked | Code |
|---|---|---|---|---|
| Credentials in web storage (`data:pii:Sensitive data in localStorage:<file>` / `...sessionStorage:<file>`, error) | A refresh/access token, JWT, password, secret or session id written to `localStorage` / `sessionStorage` / `localforage` (`setItem`, `setItems`) / `idb-keyval` (`set`, `setMany`; only where the file imports it) (also `window.`-prefixed, a wrapper bound to one, property and bracket assignment), including through a same-file constant key (`setItem(REFRESH_KEY, t)`) and a computed key whose literal fragment names a credential (`` `${p}_token` ``, `p + '_token'`, `p.concat('_token')`). Raw IndexedDB `objectStore.put/add` is not judged (the key path lives in the store schema; undecided, not reported). The key and the value are read together: a token value under an innocent key still fires | Non-secret keys (theme, locale, `tokenExpiresAt` while its value is a timestamp), CSRF/XSRF tokens, including in a key fragment (not a session credential), a computed key whose fragments name only a preference (`` `${p}_theme` ``), httpOnly cookie setting, test files, secure stores (`SecureStore`, keychain), in-memory `*Store` objects, and a value proven public by its own text (`pk_` literal, `NEXT_PUBLIC_*` / `VITE_*` env var; a name that says "publishable" proves nothing). `// pii-ok` suppresses | `data:pii:web-storage-not-checked`: the key is an imported or computed constant and the value names no credential either way; lists `file:line` | `src/core/web-storage-secrets.js` |
| Relay accept recorded as delivered (`data:relay-accept-as-delivered:<file>:<line>`, error) | A delivered-like status WRITE (`status: 'delivered'`, `x.status = Status.DELIVERED`, SQL `SET status = 'delivered'`, `markDelivered()`, a delivered event) on the success path of a relay/SMTP send call (`sendMail`, `relayClient.send`, `smtp.send`): same open block, nothing closed in between | `accepted` / `sent` / `queued` / `relayed`; "delivered" set inside a DSN, webhook, delivery-receipt or bounce handler (read from that block's own header); delivered only read (`where`, `===`); test files; `// delivery-ok` | `data:relay-delivered-not-checked`: the file relays and records delivered, but not on one success path (the link runs through another function). JS/TS only | `src/core/relay-delivery-claims.js` |

### Bun's hidden fetch deadline (2026-11-01; `compatibility`, module count unchanged at 122)

Bun's `fetch` throws `TimeoutError: The operation timed out.` once 300 s pass with no byte from the server, headers or body, whatever `signal` is passed; a longer `AbortSignal.timeout(ms)` or an AbortController timer never fires first. It is an idle limit, not a total one: a response that keeps sending lives as long as it needs, so the calls it reaches are the ones that can be silent for five minutes (a long-poll that answers when an operation finishes, a build-log stream with a quiet stretch). The one opt-out is Bun's RequestInit extension `timeout: false`. Measured on Bun 1.3.14 against a unix-socket server: no answer for 330 s fails at 300.002 s; headers at once then a byte every 10 s completes at 330.025 s; headers and a byte then 330 s of silence fails at 300.002 s; with `timeout: false` the first returns at 330.001 s. A literal deadline over 300 s is an error because it still cannot apply to a silent call; a unix call is a warning because a short ping to a daemon is fine. It caused two incidents in Gluecron (runner /exec on 2026-09-30, every CI step over 5 min failed; the Incus operation wait on 2026-11-01, the golden image build went RED). Modelled on Gluecron's selfcheck rule `fetch-hidden-deadline`; it extends `compatibility` because it is a runtime question decided by the manifest that owns the file. Control pairs in `tests/bun-fetch-deadline.test.js`, including both shapes from Gluecron main before its fix.

| Check | Fires | Stays quiet | Code |
|---|---|---|---|
| `compat:bun-fetch-hidden-deadline:<file>:<line>` | error: a `fetch` whose init literal has `signal: AbortSignal.timeout(n)` with n a literal (or literal arithmetic) over 300 000 ms, in a file whose owning package runs on Bun (`packageManager: bun@…`, `engines.bun`, a `bun`/`bunx` script, `@types/bun`/`bun-types`, a `bun.lock`/`bun.lockb`/`bunfig.toml` beside it). warning: a `fetch` with a `unix` option (Bun-only), in any package. The init is read through `as` / `satisfies` / `<T>` casts and parentheses; a conditional spread is read branch by branch (`...(c ? {} : {...})` keeps the deadline) | `timeout: false`, a spread of `NO_FETCH_TIMEOUT` or `fetchDeadline(...)`, a conditional spread whose every branch opts out, a spread this cannot see into (`...init`), an init that is a variable, a computed deadline (not guessed at), a deadline of 300 s or less, test files, browser-shipped code, browser code inside a template literal, prose, a `fetch(req) {` handler, `// bun-timeout-ok` on the call line or the line above | `src/core/bun-fetch-deadline.js` |

Plus 12 more modules they don't have: AI code review, **fake-fix detector (catches AI chicken-scratching symptom patches)**, mutation testing, chaos testing, autonomous exploration, live crawling, data integrity, documentation validation, compatibility analysis, integration test detection, CI generation, and SARIF output.

