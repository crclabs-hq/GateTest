#!/usr/bin/env bash
# playwright-chromium.sh — the ONE definition of how a Gluecron runner gets
# Playwright's Chromium (Doctrine #4). Used by the Website E2E nightly
# (.gluecron/workflows/e2e.yml), the merge gate (.gluecron/workflows/ci.yml)
# and the npm publish (.gluecron/workflows/publish.yml).
#
# Runner facts it relies on (Gluecron docs/RUNNER.md, read 2026-10-24, and
# the e2e.yml header): Chromium is NOT pre-installed; the image carries the
# system libraries Chromium loads; `npx playwright install chromium` works
# without root; `--with-deps` FAILS (it runs apt as root); headless only.
#
# The browser lives in website/.pw (gitignored), INSIDE the checkout, so the
# workflow's `actions/cache` step can restore and save it as a
# workspace-relative path. The Playwright that installs and launches it is
# website/'s (@playwright/test in website/package-lock.json), which is also
# the one the engine and the root tests resolve when the root has none.
#
# Usage (from the repository root):
#   bash scripts/ops/playwright-chromium.sh key      # print the cache key; append PW_CACHE_KEY to $GITHUB_ENV when set
#   bash scripts/ops/playwright-chromium.sh install  # install Chromium into $PLAYWRIGHT_BROWSERS_PATH (default website/.pw)
#   bash scripts/ops/playwright-chromium.sh probe    # launch it headless once
#
# Exit codes: 0 — done; 1 — the step failed (the message says which);
#             2 — usage / invalid timeout; 124 — install timed out (NOT CHECKED).
set -euo pipefail

ROOT="$(CDPATH='' cd -- "$(dirname "${BASH_SOURCE[0]}")/../.." >/dev/null && pwd)"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$ROOT/website/.pw}"
INSTALL_TIMEOUT="${PLAYWRIGHT_INSTALL_TIMEOUT:-300}"

run_with_timeout() {
  local seconds="$1"
  shift
  if command -v timeout >/dev/null 2>&1; then
    timeout --kill-after=10 "$seconds" "$@"
    return $?
  fi
  node -e '
    const { spawn } = require("child_process");
    const seconds = Number(process.argv[1]);
    const child = spawn(process.argv[2], process.argv.slice(3), { stdio: "inherit", detached: true });
    let timedOut = false;
    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch (err) {
        if (!err || err.code !== "ESRCH") throw err;
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 2000).unref();
    }, seconds * 1000);
    timer.unref();
    child.on("close", (code) => {
      clearTimeout(timer);
      process.exit(timedOut ? 124 : (code == null ? 1 : code));
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    });
  ' "$seconds" "$@"
}

# The key is the @playwright/test version from website/package-lock.json
# plus the chromium-headless-shell revision that version pins
# (playwright-core/browsers.json). A stale cache is safe:
# `playwright install chromium --only-shell` checks the revision directory
# and downloads what is missing.
cache_key() {
  local version revision
  version="$(cd "$ROOT" && node -e 'const l=require("./website/package-lock.json");const p=l.packages&&l.packages["node_modules/@playwright/test"];if(!p||!p.version){console.error("@playwright/test is not in website/package-lock.json");process.exit(1)}process.stdout.write(p.version)')"
  revision="$(cd "$ROOT" && node -e 'const b=require("./website/node_modules/playwright-core/browsers.json");const c=b.browsers.find(x=>x.name==="chromium-headless-shell");if(!c){console.error("no chromium-headless-shell entry in browsers.json");process.exit(1)}process.stdout.write(c.revision)')"
  printf 'pw-chromium-shell-%s-r%s-linux' "$version" "$revision"
}

cmd="${1:-}"
case "$cmd" in
  key)
    KEY="$(cache_key)"
    echo "playwright cli: $(cd "$ROOT/website" && npx playwright --version)"
    echo "cache key: $KEY"
    if [ -n "${GITHUB_ENV:-}" ]; then
      echo "PW_CACHE_KEY=$KEY" >> "$GITHUB_ENV"
    fi
    ;;
  install)
    if ! [[ "$INSTALL_TIMEOUT" =~ ^[1-9][0-9]*$ ]]; then
      echo "NOT CHECKED: invalid PLAYWRIGHT_INSTALL_TIMEOUT=${INSTALL_TIMEOUT} (expected positive integer seconds)" >&2
      exit 2
    fi
    if [ -d "$PLAYWRIGHT_BROWSERS_PATH" ]; then
      echo "cache restored: $(ls "$PLAYWRIGHT_BROWSERS_PATH" | tr '\n' ' ')"
    else
      echo "cache miss: $PLAYWRIGHT_BROWSERS_PATH does not exist, downloading"
    fi
    START=$(date +%s)
    # NOT --with-deps: it runs apt as root and fails on the runner image.
    # --only-shell: CI and browser tests run headless only; installing
    # chromium-headless-shell skips full headed Chromium (~450 MB unpacked),
    # cutting cold install time in half and keeping website/.pw cache-sized.
    RC=0
    if (cd "$ROOT/website" && run_with_timeout "$INSTALL_TIMEOUT" npx playwright install chromium --only-shell); then
      RC=0
    else
      RC=$?
    fi
    if [ "$RC" -eq 124 ] || [ "$RC" -eq 137 ]; then
      echo "NOT CHECKED: chromium install timed out after ${INSTALL_TIMEOUT}s (egress to cdn.playwright.dev stalled)" >&2
      exit 124
    fi
    if [ "$RC" -ne 0 ]; then
      echo "chromium: npx playwright install chromium --only-shell failed (egress to cdn.playwright.dev or the unpack)" >&2
      exit 1
    fi
    echo "chromium install: $(( $(date +%s) - START )) s, $(du -sh "$PLAYWRIGHT_BROWSERS_PATH" | cut -f1) in $PLAYWRIGHT_BROWSERS_PATH"
    ls "$PLAYWRIGHT_BROWSERS_PATH"
    ;;
  probe)
    # The system libraries are the image's, not the download's: a browser
    # that installed can still fail to start, so launch it once.
    if ! (cd "$ROOT/website" && run_with_timeout 120 node -e "require('playwright').chromium.launch({ headless: true }).then(async (b) => { console.log('chromium launched:', b.version()); await b.close(); process.exit(0); }).catch((e) => { console.error('chromium launch FAILED:', e && e.message ? e.message : e); process.exit(1); })"); then
      echo "chromium: the installed Chromium did not launch headless here" >&2
      exit 1
    fi
    ;;
  *)
    echo "usage: bash scripts/ops/playwright-chromium.sh key|install|probe" >&2
    exit 2
    ;;
esac
