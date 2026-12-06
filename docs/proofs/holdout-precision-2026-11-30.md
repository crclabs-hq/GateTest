# Holdout precision baseline, 2026-11-30 (exit gate 3)

Engine 1.64.1 (main 5f96d2761), suite `full`, standing not enforced, so "blocking" is what the engine blocks on today. Twenty never-tuned public repositories from the week-49 unseen list (`reliability-corpus/holdout/list.json`), each at its pinned commit: chalk_chalk, lodash_lodash, yargs_yargs, socketio_socket.io, psf_requests, pallets_jinja, encode_starlette, pallets_click, spf13_cobra, gorilla_mux, labstack_echo, square_retrofit, FasterXML_jackson-core, mybatis_mybatis-3, WordPress_classic-editor, WordPress_wordpress-importer, easydigitaldownloads_easy-digital-downloads, woocommerce_woocommerce-gateway-stripe, terraform-aws-modules_terraform-aws-vpc, terraform-aws-modules_terraform-aws-security-group. None is in `real-world.json`, holdout-a/b or the estate. Every blocking finding was read in the checkout and judged **true** (a real defect that should block), **debatable** (accurate but not merge-blocking, or exploitability unproven; counts against precision) or **false**. File, line and a one-line reason for each of the 949 findings are in `holdout-precision-2026-11-30.json`.

## Result

- 949 blocking findings, 6 true, 120 debatable, 823 false.
- **Overall false-positive rate on blocking findings: 99.4% as judged, 99.6% if the second judge's two contrast downgrades stand (confirmed range 99.4% to 99.6%)** (86.7% counting only findings judged plainly false). The exit-gate target is under 5%.
- 575 of the 949 sit in generated javadoc HTML in one repository (retrofit). Without it: 6 true of 374, still 98.4% not true.
- 48 rules blocked; 46 are under 95% precision. The two at 100% (`ci-security:branch-pin`, `a11y:contrast-static`) have 3 findings each, too few to prove (Wilson lower bound 0.44).

| Rule | Judged | True | Debatable | False | Precision | Verdict |
|---|---|---|---|---|---|---|
| `perf:render-blocking` | 499 | 0 | 0 | 499 | 0% | must not block |
| `quality:innerHTML assignment detected — use textContent or sanitize` | 101 | 0 | 33 | 68 | 0% | must not block |
| `cve-feed` | 94 | 0 | 72 | 22 | 0% | must not block |
| `links:javascript-href` | 76 | 0 | 0 | 76 | 0% | must not block |
| `wp-php:xss-echo` | 25 | 0 | 3 | 22 | 0% | must not block |
| `error-swallow:empty-catch` | 19 | 0 | 0 | 19 | 0% | must not block |
| `wp-php:unauth-state-mutation` | 14 | 0 | 0 | 14 | 0% | must not block |
| `bash-safety:pipe-true` | 10 | 0 | 0 | 10 | 0% | must not block |
| `quality` | 10 | 0 | 0 | 10 | 0% | must not block |
| `money-float:arithmetic` | 8 | 0 | 2 | 6 | 0% | must not block |
| `security:npm-audit` | 7 | 0 | 0 | 7 | 0% | must not block |
| `bash-safety:set-e-disabled` | 6 | 0 | 0 | 6 | 0% | must not block |
| `redos:nested-quantifier` | 6 | 0 | 0 | 6 | 0% | must not block |
| `security:innerHTML assignment` | 5 | 0 | 1 | 4 | 0% | must not block |
| `money-float:js-parse-float` | 5 | 0 | 2 | 3 | 0% | must not block |
| `java:empty-catch` | 4 | 0 | 0 | 4 | 0% | must not block |
| `syntax` | 4 | 0 | 0 | 4 | 0% | must not block |
| `error-swallow:catch-noop` | 4 | 0 | 0 | 4 | 0% | must not block |
| `ci-security:branch-pin` | 3 | 3 | 0 | 0 | 100% | may block (n too small to prove) |
| `php:unescaped-super` | 3 | 0 | 0 | 3 | 0% | must not block |
| `a11y:contrast-static` | 3 | 3 | 0 | 0 | 100% | may block (n too small to prove) |
| `perf:event-cleanup` | 3 | 0 | 0 | 3 | 0% | must not block |
| `secrets` | 3 | 0 | 1 | 2 | 0% | must not block |
| `hardcoded-url:localhost` | 3 | 0 | 0 | 3 | 0% | must not block |
| `security` | 3 | 0 | 0 | 3 | 0% | must not block |
| `import-cycle:cycle` | 2 | 0 | 2 | 0 | 0% | must not block |
| `wp-php:rest-open-permission-callback` | 2 | 0 | 1 | 1 | 0% | must not block |
| `go:nil-map-write` | 2 | 0 | 0 | 2 | 0% | must not block |
| `seo:description` | 2 | 0 | 0 | 2 | 0% | must not block |
| `seo:h1-missing` | 2 | 0 | 0 | 2 | 0% | must not block |
| `visual:viewport` | 2 | 0 | 0 | 2 | 0% | must not block |
| `python:exec` | 2 | 0 | 0 | 2 | 0% | must not block |
| `security:secret` | 2 | 0 | 0 | 2 | 0% | must not block |
| `php:eval` | 1 | 0 | 0 | 1 | 0% | must not block |
| `log-pii:sensitive-interp` | 1 | 0 | 0 | 1 | 0% | must not block |
| `a11y:focus-outline` | 1 | 0 | 1 | 0 | 0% | must not block |
| `shell:unsafe-rm` | 1 | 0 | 0 | 1 | 0% | must not block |
| `homoglyph:bidi-override` | 1 | 0 | 0 | 1 | 0% | must not block |
| `web-headers:cors-wildcard-with-credentials` | 1 | 0 | 0 | 1 | 0% | must not block |
| `shell:curl-pipe-sh` | 1 | 0 | 1 | 0 | 0% | must not block |
| `redos:overlapping-alternation` | 1 | 0 | 0 | 1 | 0% | must not block |
| `links:dead-links` | 1 | 0 | 0 | 1 | 0% | must not block |
| `data:pii:PII in logs` | 1 | 0 | 0 | 1 | 0% | must not block |
| `resource-leak:setinterval` | 1 | 0 | 0 | 1 | 0% | must not block |
| `bash-safety:devnull-swallow` | 1 | 0 | 0 | 1 | 0% | must not block |
| `forensicStub:dead-ui-wire` | 1 | 0 | 0 | 1 | 0% | must not block |
| `resource-leak:stream` | 1 | 0 | 0 | 1 | 0% | must not block |
| `lint:stylelint` | 1 | 0 | 1 | 0 | 0% | must not block |

### Why the per-repo counts add to 946, not 949

The scan reports each repository's `blockingFindings` after the engine folds a duplicate of a blocking finding at the same site into its twin (`blockingFolded`): lodash 9 reported + 2 folded = 11 judged (the `quality:` twin of `security:innerHTML assignment` on `perf-ui.js:39` and `:47` is the folded one), easy-digital-downloads 116 + 1 folded = 117 (the `quality:` twin of the `security:` finding at `files.js:31`). 946 + 3 = 949. All 949 were judged; the proof JSON carries both numbers per repository (`blockingFindings`, `foldedDuplicates`) and in `overall` (`blockingAfterEngineFold`, `foldedDuplicatesJudged`).

## Standing change this produces

The generator reads `reliability-corpus/verdicts/holdout-w49-2026-11-30.json` (new). A rule moves only at 20 judged findings, so on main today these effects change under enforcement (during grace):

- `perf:render-blocking` block to not-checked (499 judged, 0 true)
- `links:javascript-href` block to not-checked (76 judged, 0 true)
- `wp-php:xss-echo` block to warning (25 judged, 0 true; protected family floor)

Every other rule under 95% has fewer than 20 judged findings, so it is **held** (counts recorded, effect unchanged) and still blocks under the grace period that ends 2027-01-17. They stop blocking when grace ends (PR 10843) or when a decided-failing rule lands (PR 10015, held for ADR-021 section 13). Left out of the ledger file on purpose: `money-float:*`, `secrets`, `security:secret` (estate file pins their counts) and the ids that embed an advisory or message text (`cve-feed:*`, `security:npm-audit:*`, the innerHTML message ids), which need the family collapse of PR 10015.

## Findings worth acting on

- `cve-feed` blocks on advisories in dev and docs toolchain lock pins (tox, sphinx-autobuild, an Astro docs site) that do not ship in the library; 22 more are the same CVE counted again under a PYSEC alias. It needs a reachability split like `security:npm-audit` has.
- `security:npm-audit` called lodash and socket.io dependencies "imported from production source" when neither package.json has a production dependency.
- Generated or vendored output (javadoc, Prism, minified bundles, `_fixture/`, test code) accounts for most false findings: the engine has no generated/vendored exclusion shared by these modules.
- `error-swallow:empty-catch` is judged false here (19 of 19, intentional fallbacks) while holdout-a/b recorded 9 real; the earlier judges mapped "should warn" to real. This file counts only "should block".

## Second judge

An independent agent that did not write the first judgement re-judged a stratified sample blind to the first verdicts: seed 10909, n=100 (every site judged true, 30 sites drawn from the debatable ones, every `error-swallow:empty-catch` site, and up to 5 sites from each of the 10 largest rules). Its verdicts are in `reliability-corpus/verdicts/second-judge/holdout-w49-2026-11-30.judge2.json`; they sit in a subdirectory the standing generator does not read, so they cannot change the ledger.

- Agreement on three classes (true / debatable / false): **0.82, kappa 0.64**.
- Agreement on true versus not-true, the decision that matters for blocking: **0.98, kappa 0.79**.
- Low-agreement rules: innerHTML 0.36 (the first judge called 14 sites debatable for unescaped server text, the second called them false as admin-origin markup), `wp-php:xss-echo` 0.67, `a11y:contrast-static` 0.33.
- The two easy-digital-downloads contrast findings at `assets/src/scss/admin/settings/_licenses.scss:135` and `:141` (white on #00a0d2 at 3.02:1 and on #e24e4e at 3.86:1): judge 2 calls both debatable (below WCAG AA but an admin notice, not a merge blocker). If that stands, true falls from 6 to 4 and the false-positive rate is 99.6% (945 of 949). The first judgement is left as it was.
- `error-swallow:empty-catch`: judge 2 found 0 of 19 real, the same as the first judge.
- Both judges agree on every disagreement direction that matters for the standing change: none of the rules that lose blocking (`perf:render-blocking`, `links:javascript-href`, `wp-php:xss-echo`) has a site either judge calls true.
- The sample is stratified, so its agreement figures describe the hard cases, not a uniform draw.

## Limits

Two judges on a stratified sample of 100 (above), one judge on the rest. Recall is not measured (only findings the engine blocks on are judged). Scans used `--no-packs`. Rows judged by uniform evidence rather than one by one: the 575 javadoc findings (checked by path and content for every file).
