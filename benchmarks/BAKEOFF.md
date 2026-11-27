# Reproducible Blinded Competitor Bake-Off Harness

This harness lets any independent security team, CISO, or buyer reproduce side-by-side verification benchmarks comparing **GateTest** (`runSovereignGate`) against external static analyzers (`semgrep`, `opengrep`, `bandit`, `gosec`) over identical real-world repositories.

## Four-State Honesty Guarantee

- Every comparator binary is probed directly on the local machine before scanning.
- **Installed comparators** run real CLI scans with explicit per-repository timeouts (`60s` default) and offline/metrics-off flags where supported.
- **Uninstalled comparators** are recorded explicitly as `status: "NOT_CHECKED"` with `reason: "binary not installed on host"` — never simulated, mocked, or fabricated.
- **Timed-out or crashed scans** are recorded as `NOT_CHECKED` or counted under `crashes` — never disguised as zero findings.
- **Zero host path leaks:** the emitted JSON scoreboard strips/rejects absolute host paths (`/tmp/`, `/Users/`, `/home/`) before writing.

## 1. Clone the Benchmark Corpus

Create a clean working directory (for example `/tmp/gt-pilot-repos`) and fetch the eight benchmark targets:

```bash
mkdir -p /tmp/gt-pilot-repos && cd /tmp/gt-pilot-repos

# Clean controls (expected: 0 blocking false positives)
git clone --depth 1 https://github.com/expressjs/express.git express
git clone --depth 1 https://github.com/fastify/fastify.git fastify
git clone --depth 1 https://github.com/pallets/flask.git flask
curl -sSL https://downloads.wordpress.org/plugin/classic-editor.latest-stable.zip -o classic-editor.zip \
  && unzip -q classic-editor.zip -d classic-editor && rm classic-editor.zip

# Vulnerable benchmarks (expected: blocking catches)
git clone --depth 1 https://github.com/OWASP/NodeGoat.git nodegoat
git clone --depth 1 https://github.com/adeyosemanputra/pygoat.git pygoat

# WordPress mega-plugins (scale, crash resistance, real PHP AST audit)
curl -sSL https://downloads.wordpress.org/plugin/contact-form-7.latest-stable.zip -o cf7.zip \
  && unzip -q cf7.zip -d contact-form-7 && rm cf7.zip
curl -sSL https://downloads.wordpress.org/plugin/woocommerce.latest-stable.zip -o wc.zip \
  && unzip -q wc.zip -d woocommerce && rm wc.zip
```

## 2. Install External Comparators (Optional)

Install any subset of comparators you want included in the live run (omitted tools are reported honestly as `NOT_CHECKED`):

```bash
# macOS (Homebrew)
brew install semgrep gosec
pipx install bandit
# Opengrep: download release binary from https://github.com/opengrep/opengrep/releases
```

## 3. Run the Bake-Off

```bash
# Dry-run: verify repo inventory and installed binaries without running scans
node benchmarks/bakeoff-runner.mjs --repos-dir /tmp/gt-pilot-repos --dry-run

# Full bake-off across all detected tools (writes deterministic JSON + Markdown table)
node benchmarks/bakeoff-runner.mjs \
  --repos-dir /tmp/gt-pilot-repos \
  --out artifacts/bakeoff-scoreboard.json

# Run a specific subset of tools or point Semgrep/Opengrep at a local air-gapped ruleset
node benchmarks/bakeoff-runner.mjs \
  --repos-dir /tmp/gt-pilot-repos \
  --tools gatetest,semgrep,bandit \
  --semgrep-config /path/to/local-rules \
  --out artifacts/bakeoff-scoreboard.json
```

## 4. Metrics Reported

| Metric | Definition |
|--------|-----------|
| `cleanControlFpCount` | Blocking (`ERROR`) findings fired on clean production controls (`express`, `fastify`, `flask`, `classic-editor`). |
| `cleanControlFindings` | Total findings (blocking + advisory/info) fired on clean production controls. |
| `blockingFalsePositiveRate` | Fraction of clean control repositories blocked (`0.0` = zero broken builds). |
| `vulnerableRepoCatches` | Blocking (`ERROR`) security findings caught on `nodegoat` and `pygoat`. |
| `wordpressPhpFilesScanned` | PHP files scanned across `contact-form-7` and `woocommerce`. |
| `wordpressCrashes` | Prover or analyzer errors recorded on WordPress mega-plugins. |
| `wallClockMs` | Real wall-clock execution time in milliseconds across all repositories. |
| `zeroEgressEnforced` | `true` when the scan ran with zero outbound registry/network calls. |
| `explicitNotCheckedHonesty` | `true` when the tool exposes a first-class `NOT_CHECKED` verdict state instead of silently passing skipped/unsupported targets. |

## 5. Committed Artifact & Offline Verification

The latest host run is committed at `artifacts/bakeoff-scoreboard.json` and validated by:

```bash
node --test tests/bakeoff-runner.test.js
```
