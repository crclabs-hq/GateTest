# Break-glass deploy & offline rollback runbook (GT-3.9)

**Last updated:** 2026-12-07 (wires `src/core/break-glass-deploy-verify.js` through `scripts/ops/break-glass-deploy-verify.js` and `scripts/ops/break-glass-deploy.sh`).

When the primary git host (Merjax) is unavailable, production keeps serving the last deployed build: `scripts/deploy/pull-deploy.sh` fails closed on fetch or CI-status errors and never deploys an unverified commit. This runbook covers the offline verification, mirror-origin hotfix deploy, and local last-known-good (LKG) rollback path when a production change cannot wait for the primary host to recover.

> **Owner gate:** Executing a break-glass deploy or rollback against the live production box runs the documented path below on the box. Agents run verification and drills (`scripts/ops/break-glass-deploy-verify.js`, `--verify-only`) locally. A real hotfix deploy to production follows this runbook; it is not gated by a Boss Rule of its own (CLAUDE.md lists three: live money and billing, live production DNS/secrets/public registry publishing, final legal copy).

> **Mirror hazard (read before any mirror deploy):** the fallback mirror must contain the target commit. The GitHub repo `https://github.com/crclabs-hq/GateTest` is frozen at `9b42cb60` since 2026-10-12, so deploying from it ships stale code. Check first with `git ls-remote <mirror> | grep <sha>`, or `git fetch <mirror>` followed by `git cat-file -e <sha>`; stop if the commit is absent. A current mirror depends on Merjax's read-only outage mode (Merjax capability CAP-0.8). Until it exists, the live drill is blocked. The GitHub URLs in the example below are an example of a frozen mirror only.

## Three-state exit contract

Both `scripts/ops/break-glass-deploy-verify.js` and `scripts/ops/break-glass-deploy.sh` enforce three-state honesty with zero network calls (`networkCallsRequired: 0`):

| Exit code | Status | Meaning | Action |
|---|---|---|---|
| `0` | `PASSED` | Bundle digest, manifest metadata, optional Ed25519 signature, or LKG switch plan verified cleanly | Safe to proceed to deploy or symlink switch |
| `1` | `BLOCKED` | Tampered bundle, SHA-256 mismatch, invalid signature, missing required signature, symlink or path-traversal attempt, or no eligible LKG release | Stop immediately; never deploy or switch |
| `2` | `NOT CHECKED` | Missing bundle/manifest/inventory file, unreadable path, missing required arguments, or usage error | Fix inputs and re-verify; never treat as a pass |

## 1. Verify an offline release bundle

Run the merge-gate test and lint checks locally on the hotfix commit first, record the local green output, and package the release tarball and manifest JSON (`commitSha`, `builtAt`, `version`, `nodeVersion`, `sha256`). Then verify offline with zero network calls:

```bash
node scripts/ops/break-glass-deploy-verify.js verify \
  --bundle /path/to/release.tar.gz \
  --manifest /path/to/manifest.json \
  --expected-sha256 <64-hex-sha256> \
  --public-key-file /path/to/release-signing.pub.pem \
  --signature-file /path/to/manifest.json.sig \
  --require-signature \
  --json
```

What `src/core/break-glass-deploy-verify.js` enforces before returning `PASSED` (exit `0`):

1. **No symlinks or path escapes:** Opens bundle, manifest, key, and signature files with `O_NOFOLLOW`, rejecting symlinks and `..` traversal as `BLOCKED` (exit `1`).
2. **Bounded manifest & schema validation:** Rejects oversized manifests (> 1 MiB), malformed JSON, or invalid `commitSha` / `builtAt` / `version` / `nodeVersion` fields as `BLOCKED` (exit `1`).
3. **Constant-time SHA-256 verification:** Streams the bundle file and compares its digest against `--expected-sha256` and `manifest.sha256` with `crypto.timingSafeEqual`.
4. **Ed25519 signature verification:** Verifies the raw manifest bytes against the SPKI PEM public key and 64-byte base64 signature. Pass `--require-signature` in production so missing signature inputs fail closed (`BLOCKED`, reason `signature_required`).

## 2. Break-glass hotfix deploy from a fallback mirror

Once the offline bundle verification passes (`exit 0`), deploy the verified commit from the fallback mirror (for example GitHub, which is frozen and therefore only valid if it contains the target commit: see the mirror hazard above) through `scripts/ops/break-glass-deploy.sh`. The wrapper validates `--mirror-origin` (`https://<host>/<path>` or `git@<host>:<path>` only), requires the `verify` subcommand, runs `scripts/ops/break-glass-deploy-verify.js` **first**, and refuses fail-closed without invoking `scripts/deploy/pull-deploy.sh` if verification exits `1` (`BLOCKED`) or `2` (`NOT CHECKED`).

Because `scripts/deploy/pull-deploy.sh` checks `git remote get-url origin` against `PULL_DEPLOY_EXPECTED_ORIGIN`, record the box's current primary `origin` URL and point `origin` at the mirror URL before running `--run-pull-deploy`:

```bash
# Dry-run verification only (never touches git or production):
scripts/ops/break-glass-deploy.sh --verify-only verify \
  --bundle /path/to/release.tar.gz \
  --manifest /path/to/manifest.json \
  --expected-sha256 <64-hex-sha256> \
  --public-key-file /path/to/release-signing.pub.pem \
  --signature-file /path/to/manifest.json.sig \
  --require-signature

# Verified break-glass deploy on the production box (operator-run).
# Example mirror URL is the FROZEN GitHub repo; use a mirror that contains the target sha.
sudo systemctl disable --now gatetest-pull-deploy.timer
PRIMARY_ORIGIN="$(sudo git -C /opt/gatetest remote get-url origin)"
sudo git -C /opt/gatetest remote set-url origin https://github.com/crclabs-hq/GateTest
sudo scripts/ops/break-glass-deploy.sh --run-pull-deploy \
  --mirror-origin https://github.com/crclabs-hq/GateTest \
  verify \
  --bundle /path/to/release.tar.gz \
  --manifest /path/to/manifest.json \
  --expected-sha256 <64-hex-sha256> \
  --public-key-file /path/to/release-signing.pub.pem \
  --signature-file /path/to/manifest.json.sig \
  --require-signature
```

When `--run-pull-deploy` receives exit `0` from the verifier, it invokes `scripts/deploy/pull-deploy.sh` with `PULL_DEPLOY_EXPECTED_ORIGIN` pinned to `--mirror-origin`, `PULL_DEPLOY_CI_SOURCE` defaulted via `BREAK_GLASS_CI_SOURCE` (`github`), `PULL_DEPLOY_RETRY_NOW=1`, and `GATETEST_APP_DIR`.

To pin an exact historical commit directly with `scripts/deploy/deploy-on-box.sh` instead of tracking the mirror tip, use `PULL_DEPLOY_TARGET_COMMIT=<sha>` and `PULL_DEPLOY_INPLACE=1` as documented under "Rollback" in `docs/deploy/PULL-DEPLOY.md`.

## 3. Offline Last-Known-Good (LKG) rollback planning

If the active release must be rolled back locally while the git host is down, select the newest verified, healthy, non-expired release from the local release inventory and generate an atomic symlink-swap plan:

```bash
# Step A: Inspect the eligible LKG candidate (zero network calls)
node scripts/ops/break-glass-deploy-verify.js select-lkg \
  --releases-file /var/lib/gatetest/releases.json \
  --current-release <current-release-id> \
  --max-age-days 90 \
  --json

# Step B: Emit the atomic ln -sfn + mv -Tf switch plan (contained inside --releases-dir)
node scripts/ops/break-glass-deploy-verify.js plan-switch \
  --releases-file /var/lib/gatetest/releases.json \
  --current-release <current-release-id> \
  --releases-dir /opt/gatetest/releases \
  --current-symlink /opt/gatetest/current \
  --json
```

`buildBreakGlassSwitchPlan` verifies canonical realpath containment inside `--releases-dir` (blocking `..` traversal, out-of-tree targets, and escaping symlinks) and emits two atomic steps (`stage-symlink` via `ln -sfn`, then `atomic-swap` via `mv -Tf`).

## 4. Restoring normal operations & quarterly drill

1. Once the primary git host recovers, confirm the hotfix commit is merged on `main` (so `origin/main` is a fast-forward of the deployed commit), restore `origin` to the primary remote (`sudo git -C /opt/gatetest remote set-url origin <primary-origin-url>`), verify `sudo git -C /opt/gatetest fetch origin main`, and re-enable `gatetest-pull-deploy.timer` (`sudo systemctl enable --now gatetest-pull-deploy.timer`).
2. **Quarterly drill checklist:** Treat the primary git host as unavailable, verify a signed no-op bundle with `scripts/ops/break-glass-deploy.sh --verify-only`, run the mirror-origin break-glass deploy on a no-op commit, confirm `/api/platform-status` serves the drilled commit, and record the drill date and commit SHA.

## Automated tests

- `tests/gt-3-9-break-glass-deploy-verify.test.js` — unit control pairs for `src/core/break-glass-deploy-verify.js`.
- `tests/gt-3-9-break-glass-wiring.test.js` — CLI (`execFileSync`), shell gate (`scripts/ops/break-glass-deploy.sh`), and runbook path-integrity control pairs.
