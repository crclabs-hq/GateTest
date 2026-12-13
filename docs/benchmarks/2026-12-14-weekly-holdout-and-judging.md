# Weekly Unseen-Holdout Scan, Dual-Judge Adjudication, and Corpus Verdicts (2026-12-14)

Dated ADR-034 execution record for `GT-F.320` (weekly unseen-holdout job), `GT-F.321` (independent dual-judge adjudication workflow), and `GT-S.14` (20/20 real-world corpus verdicts with `--require-verdicts` ON by default).

- **Date:** 2026-12-14 (run completed `2026-12-13T11:54:10Z` UTC / 2026-12-14 NZDT)
- **Holdout week & seed:** `2026-W49`, seed `adr034-2026-W49` (`reliability-corpus/holdout/list.json`, 30 pinned repositories, zero overlap with `reliability-corpus/real-world.json` or earlier holdouts)
- **Engine version:** `1.64.1` (`suite: full`, `--no-packs`)

---

## 1. `GT-F.320` — Weekly Unseen-Holdout Scan & Deterministic Sampling

### Strict Manifest Verification
```text
$ node scripts/holdout-scan.js --dry-run --strict-manifest
EXIT=0 (30/30 pinned repositories verified; zero tuning-corpus contamination; seed present)
```

### Real 12-Repository Unseen-Holdout Scan
```text
$ lockf -k ~/.claude/goal-state/heavy.lock node scripts/holdout-scan.js \
    --limit 12 --no-packs --strict-manifest --max-per-rule 5 \
    --out-dir /tmp/gt-holdout-2026-12-14 \
    --sample-out /tmp/gt-holdout-2026-12-14/sample.json
EXIT=0
```

- **Repositories scanned:** `12 / 12` (`status: scanned`, zero skipped/errored repos)
- **Actual scan wall-clock:** `302s` (**5m 02s**, under the 10-minute / 600s job budget)
- **Unparsed source files:** `0` (`completeCoverage: true`, sample status `PASSED`)
- **Blocking findings:** `4` total across 12 unseen repositories (`4` sampled, capped at `<= 5` per repository per rule)
- **Clean third-party control repos with zero blocking findings:** `10 / 12` (`lodash_lodash`, `yargs_yargs`, `chalk_chalk`, `socketio_socket.io`, `psf_requests`, `pallets_jinja`, `encode_starlette`, `pallets_click`, `encode_httpx`, `spf13_cobra`)

| # | Repository | Language | Pin Prefix (full 40-hex in `list.json`) | Scan Time | Gate Status | Blocking Errors |
|---|---|---|---:|---:|---|---:|
| 1 | `prettier_prettier` | `js-ts` | `ecd7fc552954` | 226s | `BLOCKED` | 3 |
| 2 | `lodash_lodash` | `js-ts` | `2b5e6f7399a7` | 11s | `PASSED` | 0 |
| 3 | `yargs_yargs` | `js-ts` | `9588a764365c` | 8s | `PASSED` | 0 |
| 4 | `chalk_chalk` | `js-ts` | `72110019e147` | 22s | `PASSED` | 0 |
| 5 | `socketio_socket.io` | `js-ts` | `c04ce00d380a` | 20s | `PASSED` | 0 |
| 6 | `psf_requests` | `python` | `3c7baaa05ab4` | 2s | `PASSED` | 0 |
| 7 | `pallets_jinja` | `python` | `5ef70112a1ff` | 2s | `PASSED` | 0 |
| 8 | `encode_starlette` | `python` | `c150aac30f59` | 2s | `PASSED` | 0 |
| 9 | `pallets_click` | `python` | `08b803cf32ce` | 2s | `PASSED` | 0 |
| 10 | `encode_httpx` | `python` | `e347fb5e93b9` | 2s | `PASSED` | 0 |
| 11 | `spf13_cobra` | `go` | `adbc8813901b` | 1s | `PASSED` | 0 |
| 12 | `gorilla_mux` | `go` | `db9d1d0073d2` | 4s | `BLOCKED` | 1 |

---

## 2. `GT-F.321` — Independent Blind Dual-Judge Adjudication

### Blind Packet Export & Independent Import
```text
$ node scripts/judge-findings.js --export-packets /tmp/gt-holdout-2026-12-14/judge-packets \
    --holdout-sample /tmp/gt-holdout-2026-12-14/sample.json \
    --holdout-manifest /tmp/gt-holdout-2026-12-14/manifest.json --date 2026-12-14
exported 4 packets per judge to /tmp/gt-holdout-2026-12-14/judge-packets (a11y:3 ci-security:1)
EXIT=0
```

Two strictly separate read-only judge agents independently evaluated `judge-a.jsonl` (precision reviewer prompt) and `judge-b.jsonl` (adversarial false-positive-seeker prompt), seeing only opaque 24-hex IDs, language tags, and line-renumbered code windows (zero repo names, zero file paths, `.private/state.json` isolated).

```text
$ node scripts/judge-findings.js \
    --import-judgements /tmp/gt-holdout-2026-12-14/judge-packets \
    --model agent:judge-a-independent --model-b agent:judge-b-independent \
    --strict-independence --repo-label holdout-2026-w49 --date 2026-12-14 \
    --out-dir /tmp/gt-holdout-2026-12-14/judged \
    --rollup-out /tmp/gt-holdout-2026-12-14/judged/standing-rollup.json
judged 4: agreed 4, adjudicated 0, emitted 0, disputed 0, invalid 0, blocked 0, not checked 4, kappa null, spend $0.0000 in 0 calls
IMPORT_EXIT=3
```

### Per-Finding Dual-Judge Verdicts

| Packet ID | Rule | Repository | Location | Judge A | Judge B | Consensus / Adjudicated |
|---|---|---|---|---|---|---|
| `2263a0d90fbf9978b91a747f` | `a11y:landmark-main` | `prettier_prettier` | `website/static/playground-redirect.html:2` | `TP` | `TP` | `TP` (consensus) |
| `377a1cf7cd91b81930b6bfed` | `ci-security:branch-pin` | `gorilla_mux` | `.github/workflows/security.yml:29` | `TP` | `TP` | `TP` (consensus) |
| `68a62c6bd7cf64d11af74316` | `a11y:img-alt` | `prettier_prettier` | `website/src/pages/users/index.jsx:16` | `TP` | `TP` | `TP` (consensus) |
| `4e56636c87b0b4881e6b49b1` | `a11y:html-lang` | `prettier_prettier` | `website/static/playground-redirect.html:2` | `TP` | `TP` | `TP` (consensus) |

### Summary Statistics & Honest Three-State Calibration Gate
- **Totals:** `blockingTotal = 4`, `truePositives = 4`, `falsePositives = 0`, `unsure = 0`, `unparsedFiles = 0`
- **Agreement:** `4 / 4` unanimous consensus (`agreed: 4`, `disputed: 0`, `adjudicated: 0`, `invalid: 0`, `blocked: 0`)
- **Cohen's kappa:** `null` — both judges unanimously assigned `TP` to every packet (`p_o = 1.0`, `p_e = 1.0`), making `(p_o - p_e) / (1 - p_e) = 0 / 0` undefined; the harness reports `null` honestly rather than fabricating a numeric score.
- **Calibration gate (`IMPORT_EXIT=3`):** `reliability-corpus/judge-calibration.json` is not yet populated (`calibration: null`), so `doc.verdicts` emission remains honestly gated (`emitted: 0`, `notChecked: 4`, exit `3`), and `standingRollup` keeps all 4 rules at `ADVISORY` (`minJudged: 20`, `minWilsonLb: 0.95`, `wilsonLowerBound: 0.2065` at `n = 1`). No rule standing was promoted without calibration or sufficient sample size.

---

## 3. `GT-S.14` — Real-World Corpus Verdicts (20/20 + Default-ON Gate)

```text
$ node scripts/corpus-verdicts.js
Corpus verdict coverage: 20/20 (PASSED; --require-verdicts ON via auto-default-ready)
EXIT=0
```

- `reliability-corpus/verdicts.json` covers all `20 / 20` pinned repositories in `reliability-corpus/real-world.json` with exact SHA matches and valid schema.
- `scripts/real-world-precision.js` (`resolveDefaultPrecisionVerdictGate`) enforces `--require-verdicts` ON by default (`auto-default-ready` at 20/20, `default-on` below 20/20), refusing silent passes on unjudged repos and surfacing explicit `NOT CHECKED` only on explicit `--no-require-verdicts` opt-out.
