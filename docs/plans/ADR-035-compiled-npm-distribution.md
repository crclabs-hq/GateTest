# ADR-035: npm ships compiled code, not readable source; packs reach customers through one licensed path

**Status:** PROPOSED, 2026-11-29. This is a design only. The PR that adds this file changes no code, package manifest, price or public copy. Stage 1 needs a new dev dependency (Boss Rule 2) and waits for Craig. Stage 4 decides which packs are paid and where they are sold (Boss Rules 3 and 8) and also waits for Craig.
**Mandate (owner Craig, 2026-11-29):** "Whatever we do, we must make sure that we are not Open source … It is not. It never was meant to be. And we need to try and fix what we can there." The same day: "ship it so it works, and put it on the website, update our npm package."
**Plan items:** `GT-F.327` (compiled, proprietary npm packaging; open since 2026-11-25) and decision `D-BM3` (the bundler, Craig), both from ADR-034 section 10 stage 8. This ADR is the detailed design for GT-F.327 and does not open a parallel item. Only the pack entitlement work (stage 4) is new, proposed in section 9. `GT-F.328` (the WordPress plugin as a thin GPL connector that calls the API) depends on GT-F.327 and is unchanged here.
**Builds on, and does not redesign:** ADR-034 stage 8 (which named the goal and the decision, but no design), ADR-011 (licensed modules and the `GATETEST_API_KEY` licence check), the sovereign appliance packager (`scripts/package-sovereign-appliance.mjs`, PR 10792), and the 1.64.1 proprietary `LICENSE` (#10479).
**Numbering:** 035 is the next free number. `merjax/main` b895d78a3 holds up to 034, and no remote branch carries an ADR-035 (checked with `git ls-tree` over `git branch -r`, 2026-11-29).

## 1. What is true today (measured 2026-11-29 on `merjax/main` b895d78a3)

| # | Fact | Evidence |
|---|---|---|
| 1 | `@gatetest/cli` 1.64.1 is the latest on npm and carries `"license": "SEE LICENSE IN LICENSE"`. Versions up to 1.63.0 were published under MIT. | `npm view @gatetest/cli version` (1.64.1); `npm view @gatetest/cli@1.63.0 license` (MIT) |
| 2 | **The tarball is readable source.** It has 655 files and 8.7 MB unpacked, including 550 plain `.js` files under `src/`. Every rule, prover and licence check can be read and copied. | `npm pack @gatetest/cli@1.64.1`, then `tar tzf` (561 entries under `src/`); `npm view … dist.fileCount dist.unpackedSize` |
| 3 | A published version cannot be withdrawn. An MIT grant on ≤ 1.63.0 stands for those versions; a deprecation only redirects new installs. | npm policy (unpublish is limited to 72 h); not re-measured here |
| 4 | **Packs do not ship on npm.** `files` includes `packs/_sdk/` but no pack, and `bin/gatetest-audit.js` (the pack runner), `bin/gatetest-wp-certify.js` and `bin/gatetest-wp-hardening.js` are files in the tarball with no `bin` entry. A customer on npm cannot run `--profile=<pack>`. | `package.json` `files` and `bin` (7 entries: gatetest, cli, gatetest-mcp, gatetest-lsp, gatetest-sovereign, gatetest-reliability, gatetest-agent-hooks) |
| 5 | Eight packs exist on main: ai-app-rescue, cloud-iac-supply-chain, compliance-posture, polyglot-appsec, sovereign-release-attestation, tech-dd-license, wordpress-agency, wordpress-plugin-cert. None is licence-gated; ADR-011's resolver gates only the `noSlop` module. | `git ls-tree merjax/main packs/`; `src/core/licensed-modules.js` |
| 6 | The engine loads modules by computed path: `registry.js:218` does `path.resolve(__dirname, relativePath)` over `BUILT_IN_MODULES`, then `require`s it on the first `get()`. Any bundler must see a static map of those requires, or the bundle loses every module. | `src/core/registry.js:212-230` |
| 7 | Two consumers depend on the package layout. `@gatetest/mcp-server` resolves `@gatetest/cli/bin/gatetest-mcp.mjs` with `import.meta.resolve`. The VS Code extension bundles `@gatetest/cli` and loads it file by file in a worker thread. Its `.vscodeignore` whitelists `node_modules/@gatetest/cli/src/**` and `lib/**`, so if `src/` leaves the tarball, the `.vsix` ships an empty engine. | `packages/mcp-server/bin/server.mjs:73`; `vscode-extension/.vscodeignore:7-33`; `vscode-extension/test/packaged-vsix.test.js` |
| 10 | `bin/` holds 79 scripts, but only 6 are `bin` entries (a seventh, `gatetest-agent-hooks`, points into `plugins/adapters/`). The other 73, including `gatetest-audit`, the WordPress tools and the infrastructure auditors (`gatetest-dns-audit`, `gatetest-k8s-rbac` and others), ship as files that a customer can run only by path. `lib/` (33 files) and `plugins/` (38) also ship as source. | `ls bin`; `package.json` `bin`; the `npm pack` listing |
| 8 | Runtime dependencies are `@modelcontextprotocol/sdk`, `acorn`, `pixelmatch` and `pngjs`. The peer dependencies `typescript` and `playwright` are optional. Root dev dependencies hold no bundler or minifier. | `package.json` |
| 9 | The pack measurement across 9 third-party repos (8 packs × 9 repos, on main before Phase 1) ran without crashes or timeouts. `compliance-posture` reads NOT CHECKED on every source repo because it consumes evidence artifacts (posture snapshots, `wp-config.php`, RoE manifests, SARIF), not source. | the scratchpad run `pack-matrix.jsonl`, 2026-11-29; `packs/compliance-posture/index.js:56-63` |

## 2. Target state

1. **What npm ships is compiled.** `@gatetest/cli` publishes one minified bundle per `bin` entry: today's seven (`gatetest`/`cli`, `gatetest-mcp`, `gatetest-lsp`, `gatetest-sovereign`, `gatetest-reliability`, `gatetest-agent-hooks`), plus any script promoted to a `bin` entry in stage 4 (`gatetest-audit` and the WordPress tools first). Each of the other `bin/*.js` scripts gets one of two dispositions in stage 2, listed in the PR: it is promoted to a `bin` entry (and bundled), or it is removed from the tarball (an internal tool, such as `gatetest-sweep` or `gatetest-train`). `lib/` and `plugins/` are bundled into the entry points that `require` them. The `plugins/claude-code/` assets that are not JavaScript (manifests, markdown) ship as data. Of `integrations/`, only the three CI templates in `files` ship, unchanged, because they are YAML that customers copy. There is no `src/` tree in the tarball. It also ships `LICENSE`, `README.md`, `package.json`, the JSON data files the engine reads at runtime, and the `.d.ts`-free MCP and LSP entry points that dependents resolve by path.
2. **Packs reach customers through one licensed path.** A pack is a licensed capability in ADR-011's sense. It runs where a valid entitlement exists: a GateTest key, the hosted tier that includes it, or the sovereign appliance's licence. Without an entitlement it reports **not checked**, never a pass. The appliance (PR 10792) ships every pack. Which packs are paid, and at what price, is Craig's decision (section 8).
3. **Behaviour is identical.** The bundled CLI produces byte-identical JSON reports to the source CLI on the determinism corpus.

What this is not: compilation is a deterrent, not cryptographic protection. A determined reader can still reverse a minified bundle. The binding protections are the proprietary `LICENSE` and the hosted and appliance licence check. Public copy must not claim the code is unreadable.

## 3. Staged execution (each stage its own PR)

| Stage | Change | Retires | Needs |
|---|---|---|---|
| 0 | `npm deprecate '@gatetest/cli@<=1.63.0'` and `'@gatetest/mcp-server@<=1.3.0'`, with a message pointing to the proprietary release | new installs of MIT versions | Craig (npm owner account, 2FA) |
| 1 | Add the bundler chosen in D-BM3 as a dev dependency. Generate a static module map (`scripts/generate-module-manifest.js` already exists; extend it to emit `require('./modules/x')` literals) so `registry.js` resolves from the map when bundled. | the computed-path `require` in the shipped artifact | Craig: D-BM3, Boss Rule 2 (dependency) |
| 2 | `npm run build:dist` writes `dist/` (bundled, minified, with no source maps in the tarball). `files` becomes `dist/`, `LICENSE`, `README.md` and the runtime data. `bin` points into `dist/`. Repoint the MCP server's `import.meta.resolve` target. Move the VS Code extension to the bundled worker entry: `vscode-extension/.vscodeignore` whitelists `dist/**` instead of `src/**` and `lib/**`, and `vscode-extension/test/packaged-vsix.test.js` asserts that the engine loads from the packaged `.vsix`. Give every `bin/*.js` script its disposition (row 10). | readable `src/` on npm | the stage-1 dependency |
| 3 | Parity gate in CI: run the source CLI and the `dist/` CLI on the determinism corpus and require identical JSON (ignoring timestamps). The publish workflow refuses to publish when parity fails. | the chance of shipping a bundle that silently drops a module (Doctrine 1) | none |
| 4 | Packs: add a `pack:<id>` entitlement to `licensed-modules.js`, have `gatetest-audit` check it, add `gatetest-audit` to `bin`, and add the packs to the bundle. Until Craig names which packs are paid, every pack keeps its current state: not on npm, shipped in the appliance. | the gap where the website lists a pack the CLI cannot run | Craig: Boss Rules 3 and 8 (which packs, price, where sold) |

## 4. Testing

- Stage 1: a unit test that the module map lists every `BUILT_IN_MODULES` entry. Control: a temporary map missing one module makes the test fail.
- Stage 2: `vscode-extension/test/packaged-vsix.test.js` passes against the bundled engine. `tests/heavy/dist-smoke.test.js` runs `npm pack`, installs the tarball into a temp prefix, and runs `gatetest --list` (it must show 125 modules), `gatetest --suite quick` on a fixture, and the MCP server's `check_health`. It also asserts that no `.js` file in the tarball is over N KB unminified, and that no `src/` path is present.
- Stage 3: the parity gate itself, run on every PR that touches `package.json`, `scripts/build-dist*` or `src/core/registry.js`.
- Stage 4: a pack without an entitlement gives NOT CHECKED, and one with an entitlement runs. Both are pinned by a control pair.

## 5. Rollback

Each stage is one PR. A bad bundle is caught by the stage-3 parity gate before publish. If one ships anyway, `npm dist-tag add @gatetest/cli@<previous> latest` restores the previous version within minutes, and the next release reverts the `files` and `bin` change. Deprecation (stage 0) is reversible with `npm deprecate <range> ""`.

## 6. Cost (estimate)

- Build time: under 10 s per bundle set on the CI runner (an estimate based on esbuild's typical speed; to be measured in stage 2).
- Tarball: expected to shrink from 8.7 MB, unmeasured.
- Engineering: stages 1–3 are about three PRs, each 150–400 lines.
- No running cost.

## 7. Alternatives rejected

- **Leave the source readable, rely on LICENSE only.** That contradicts Craig's 2026-11-29 directive. The licence stays; it is not enough alone.
- **Unpublish old versions.** npm's published policy limits unpublishing to the first 72 hours, with narrow exceptions (not re-measured here, row 3), and a removed version cannot be re-used. Deprecation does the job without breaking anyone who pinned an old version.
- **Obfuscators (javascript-obfuscator class).** They are slower at runtime, easy to break, larger, and add another heavy dependency. Minification plus licensing gives most of the deterrent at a fraction of the cost.
- **A native binary (pkg, nexe, Node SEA).** It loses `npx` installs, the MCP server's module resolution and the VS Code worker. It needs per-platform builds. This could be reconsidered for the appliance only.
- **Hosted-only engine (stop shipping a CLI).** It breaks the zero-egress sovereign promise and the free local MCP (Craig 2026-07-23).
- **terser alone.** It minifies but does not bundle, so the `src/` tree and its file names would still ship. esbuild does both, with no runtime dependency.

## 8. Steps that need Craig's hands

1. **Answer D-BM3, the bundler** (esbuild recommended), as a dev dependency. D-BM3 asks for the packed-artifact facts first; section 1 rows 2, 4, 7 and 10 are those facts. Also recorded as `npm-compiled-distribution-bundler` in `docs/ops/blocking-on-craig.json` by PR 10825 (armed, not yet on main when this was written).
2. **Run the deprecation** (stage 0). Recorded as `npm-deprecate-mit-versions` by the same PR 10825.
3. **Decide pack commercial terms.** Which of the eight packs are paid, the price, and where each is sold (npm with a key, the appliance only, or hosted). Until then, packs stay appliance-only and the website lists them without prices. This is written to `docs/ops/blocking-on-craig.json` in the next owner-docs edit, as the file is in an armed PR now.

## 9. Plan items

- Stages 1 to 3 are `GT-F.327`. Its proof stays as written: a package inspection test finds no readable engine source, and the CLI passes its own tests from the packed artifact. This ADR adds the source-vs-dist parity gate (stage 3) and the VS Code packaged test to that proof.
- Proposed, new: `GT-F.npm-packs`, pack entitlements plus `gatetest-audit` as a bin (stage 4). It depends on GT-F.327 and on Craig's pack terms (section 8, item 3). The orchestrator adds it when `docs/plans/build-plan.json` is next edited.

## 10. Rules rewritten

None. CLAUDE.md "No open-source products" (memory, Craig 2026-11-25) already states the intent. When stage 2 lands, the `## VERSION` section records the first compiled release.
