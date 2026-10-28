#!/usr/bin/env bash
# install-env-pull.sh — one-time (idempotent) box install for the Tallrig env
# pull. See docs/ops/tallrig-env-pull.md. Run as root from the checkout:
#
#   sudo bash /opt/gatetest/scripts/deploy/install-env-pull.sh              # preview only
#   sudo CONFIRM=1 bash /opt/gatetest/scripts/deploy/install-env-pull.sh    # install and enable
#
# The first form changes NOTHING on the box: it runs the pull's --dry-run
# (whoami, fetch, validate, merge, drop guard; no file written) and prints, by
# NAME only, what a pull would write, remove and refuse, and which names would
# override a DIFFERENT value in .env.local. It then stops. Read it, then re-run
# with CONFIRM=1 (the same two-step as scripts/ops/secrets-import-env.js APPLY=1).
# It copies no unit in the preview: gatetest-web@.service Wants the pull service,
# so a stray daemon-reload after a copy would run a real pull.
#
# A separate script from install-secrets.sh on purpose: that one installs the
# local admin panel's apply path and works without a Tallrig key; this one
# needs the platform key and is rolled back on its own (the runbook's last
# section). Run install-secrets.sh first on a box that has never had it.
#
# With CONFIRM=1 it:
#   1. refuses to start unless TALLRIG_ENV_PULL_KEY is present in the app env
#      file (checked by NAME only, the value is never read out);
#   2. makes sure the unit-env directory exists, 0700, owned like the web unit;
#   3. installs the pull service, timer and path units, the apply path unit
#      (which now also watches tallrig.env) and the web template (which now
#      reads tallrig.env between .env.local and platform.env);
#   4. reloads systemd, enables the timer and the path unit, and runs ONE pull;
#   5. lists, by NAME, anything already in platform.env, because those names
#      silently override Tallrig's values (the preview lists them too).
# It is idempotent and root-only. It prints no value and no key; the pull's own
# output is reason codes and names only.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "install-env-pull: must run as root (sudo) — refusing." >&2
  exit 1
fi

APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
UNIT_SRC="$APP_DIR/scripts/deploy/systemd"
UNIT_DST="${GATETEST_SYSTEMD_DIR:-/etc/systemd/system}"
UNIT_ENV_DIR="${GATETEST_UNIT_ENV_DIR:-/var/lib/gatetest/unit-env}"
APP_ENV_FILE="${GATETEST_APP_ENV_PATH:-$APP_DIR/website/.env.local}"
UNITS="gatetest-env-pull.service gatetest-env-pull.timer gatetest-env-pull.path gatetest-secrets-apply.path gatetest-web@.service"

for f in $UNITS "../tallrig-env-pull.js"; do
  if [ ! -f "$UNIT_SRC/$f" ]; then
    echo "install-env-pull: expected file not found: $UNIT_SRC/$f — run this from a checkout at GATETEST_APP_DIR (default /opt/gatetest) that has the Tallrig pull merged." >&2
    exit 1
  fi
done

# The key must be there BEFORE anything is installed: a timer pulling without
# a key would only record no_pull_key every 5 minutes. Name check only.
if [ ! -r "$APP_ENV_FILE" ] || ! grep -Eq '^(TALLRIG|VAPRON|CRONTECH)_ENV_PULL_KEY=..*' "$APP_ENV_FILE"; then  # retired-ok: alias names the box may still carry
  echo "install-env-pull: no TALLRIG_ENV_PULL_KEY in $APP_ENV_FILE — nothing installed. Add it first (docs/ops/tallrig-env-pull.md, step 2), keeping the file mode 0600." >&2
  exit 1
fi

# platform.env is read AFTER tallrig.env, so every name in it beats Tallrig's value.
# Names only; the values are never read out.
list_platform_overrides() {
  if [ -r "$UNIT_ENV_DIR/platform.env" ]; then
    OVERRIDES="$(sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$UNIT_ENV_DIR/platform.env" | sort -u | tr '\n' ' ')"
    if [ -n "$OVERRIDES" ]; then
      echo "[install-env-pull] NOTE: these names are in platform.env and OVERRIDE Tallrig's values: $OVERRIDES"
    else
      echo "[install-env-pull] platform.env holds no names: nothing overrides Tallrig"
    fi
  fi
}

if [ "${CONFIRM:-}" != "1" ]; then
  echo "[install-env-pull] PREVIEW: nothing is installed, enabled or written. Running the pull's --dry-run (names only):"
  if PREVIEW="$(GATETEST_APP_ENV_FILE="$APP_ENV_FILE" GATETEST_UNIT_ENV_DIR="$UNIT_ENV_DIR" node "$APP_DIR/scripts/deploy/tallrig-env-pull.js" --dry-run)"; then
    echo "$PREVIEW"
  else
    echo "$PREVIEW"
    echo "[install-env-pull] the dry run did not complete; the reason is above (fixes by reason: docs/ops/tallrig-env-pull.md). Nothing was installed." >&2
    exit 1
  fi
  list_platform_overrides
  echo "[install-env-pull] re-run with CONFIRM=1 to enable: sudo CONFIRM=1 bash $0"
  exit 0
fi

WEB_USER="$(sed -n 's/^User=//p' "$UNIT_SRC/gatetest-web@.service" | tail -n 1)"
WEB_USER="${WEB_USER:-root}"
WEB_GROUP="$(id -gn "$WEB_USER")"
install -d -m 0700 -o "$WEB_USER" -g "$WEB_GROUP" "$UNIT_ENV_DIR"
chmod 0700 "$UNIT_ENV_DIR"
chown "$WEB_USER:$WEB_GROUP" "$UNIT_ENV_DIR"

# A rolled-back box has the service masked (a symlink to /dev/null): unmask it
# BEFORE copying, or cp would write the unit into /dev/null.
systemctl unmask gatetest-env-pull.service 2>/dev/null || true
for u in $UNITS; do
  cp "$UNIT_SRC/$u" "$UNIT_DST/$u"
done
systemctl daemon-reload
systemctl enable --now gatetest-secrets-apply.path
systemctl enable --now gatetest-env-pull.path
systemctl enable --now gatetest-env-pull.timer

echo "[install-env-pull] units installed; $UNIT_ENV_DIR: owner $WEB_USER, mode 0700"
list_platform_overrides
echo "[install-env-pull] running one pull now (a changed pull restarts the site blue/green through gatetest-secrets-apply.path)"
if systemctl start gatetest-env-pull.service; then
  node "$APP_DIR/scripts/deploy/tallrig-env-pull.js" --status \
    || echo "[install-env-pull] could not print the pull status; read it with: journalctl -u gatetest-env-pull.service" >&2
  echo "[install-env-pull] done. Check /admin/secrets (docs/ops/tallrig-env-pull.md, step 4)."
else
  node "$APP_DIR/scripts/deploy/tallrig-env-pull.js" --status \
    || echo "[install-env-pull] could not print the pull status; read it with: journalctl -u gatetest-env-pull.service" >&2
  echo "[install-env-pull] the first pull failed; the state and reason are above. The timer keeps retrying every 5 minutes. Fixes by reason: docs/ops/tallrig-env-pull.md" >&2
  exit 1
fi
