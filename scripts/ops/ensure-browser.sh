#!/usr/bin/env bash
# ensure-browser.sh — put the headless browser the website scan launches on THIS box,
# at the revision the installed Playwright expects. Idempotent: when it is already
# there nothing is downloaded. The ONE install path for a running box (the CI runner's
# own is scripts/ops/playwright-chromium.sh, which installs inside the checkout).
#
# Why it exists: twelve of the twenty website-scan modules launch a headless browser.
# No script on the deploy path ever fetched one, so production reported all twelve as
# not run (walk of 2026-11-21: "Executable doesn't exist at
# /var/lib/gatetest/.cache/ms-playwright/chromium_headless_shell-1223/...").
#
# The browser goes where the running service looks for it: the default cache of the
# service user ($HOME/.cache/ms-playwright, /var/lib/gatetest/.cache/ms-playwright on
# the box), unless PLAYWRIGHT_BROWSERS_PATH says otherwise. The revision comes from the
# installed Playwright's own browsers.json, never a number typed here.
#
# Usage (from the repository root, as the service user):
#   bash scripts/ops/ensure-browser.sh status   # ok | missing | not_checked; exit 0 / 3 / 4
#   bash scripts/ops/ensure-browser.sh install  # download the headless shell if absent; exit 0 / 1
#   bash scripts/ops/ensure-browser.sh deps     # list shared libraries the browser cannot find; exit 0 / 5
#   bash scripts/ops/ensure-browser.sh probe    # launch it once, headless; exit 0 / 1
#
# System libraries need root and are installed once, by scripts/new-box/bootstrap.sh on a
# new box, or on the running box with the apt line `deps` prints. The deploy runs as the
# unprivileged service user, so it can fetch the browser but not the libraries.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-${HOME:-/var/lib/gatetest}/.cache/ms-playwright}"

state() {
  (cd "$ROOT/website" && node -e 'const r=require("../src/core/browser-readiness").readBrowserReadiness();process.stdout.write(r.state+"\n");if(r.executable)process.stderr.write("expected: "+r.executable+"\n")')
}

# The Ubuntu 24.04 packages Chromium's headless shell loads (what `playwright install-deps` lists).
APT_PACKAGES="libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 fonts-liberation"

case "${1:-}" in
  status)
    s="$(state)"
    echo "browser: $s (cache $PLAYWRIGHT_BROWSERS_PATH)"
    case "$s" in ok) exit 0 ;; missing) exit 3 ;; *) exit 4 ;; esac
    ;;
  install)
    if [ "$(state 2>/dev/null)" = "ok" ]; then
      echo "browser: already installed in $PLAYWRIGHT_BROWSERS_PATH (nothing to download)"
      exit 0
    fi
    START=$(date +%s)
    # The headless shell only: that is what a headless launch uses; the full browser is a
    # second download the scan never touches. NOT --with-deps: it runs apt as root.
    if ! (cd "$ROOT/website" && npx playwright install --only-shell chromium); then
      echo "browser: the download failed (egress to the Playwright CDN, disk space or the unpack)" >&2
      exit 1
    fi
    if [ "$(state 2>/dev/null)" != "ok" ]; then
      echo "browser: the install finished but the expected revision is still not on disk" >&2
      exit 1
    fi
    echo "browser: installed in $(( $(date +%s) - START )) s, $(du -sh "$PLAYWRIGHT_BROWSERS_PATH" | cut -f1) in $PLAYWRIGHT_BROWSERS_PATH"
    ;;
  deps)
    dir="$(cd "$ROOT/website" && node -e 'const r=require("../src/core/browser-readiness").readBrowserReadiness();if(r.executable)process.stdout.write(r.executable)')"
    bin="$(find "$dir" -type f -name 'chrome-headless-shell' 2>/dev/null | head -1)"
    if [ -z "$bin" ]; then echo "deps: the browser is not installed yet; run install first" >&2; exit 4; fi
    missing="$(ldd "$bin" 2>/dev/null | awk '/not found/ {print $1}' | sort -u)"
    if [ -n "$missing" ]; then
      echo "deps: shared libraries the browser cannot find:" >&2
      echo "$missing" >&2
      echo "as root, once:  apt-get install -y -q $APT_PACKAGES" >&2
      exit 5
    fi
    echo "deps: every shared library the browser loads is present"
    ;;
  probe)
    if ! (cd "$ROOT/website" && timeout 60 node -e "require('playwright').chromium.launch({ headless: true }).then(async (b) => { console.log('browser launched, version', b.version()); await b.close(); process.exit(0); }).catch((e) => { console.error('browser launch FAILED'); process.exit(1); })"); then
      echo "browser: it did not launch headless here (see 'deps' for missing libraries)" >&2
      exit 1
    fi
    ;;
  *)
    echo "usage: bash scripts/ops/ensure-browser.sh status|install|deps|probe" >&2
    exit 2
    ;;
esac
