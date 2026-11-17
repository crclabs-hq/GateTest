#!/usr/bin/env bash
# Website build step of the Stop-hook sweep (.claude/scripts/sweep.sh).
#
# Usage: sweep-build.sh <repo-root> <log-file>
# Exit:  0  the build passed
#        10 skipped: another build of this checkout was already running
#           (it is judged by its own sweep, not this one)
#        1  the build failed; the reason is printed on stdout
#
# Why a script of its own (2026-11-15): sweep.sh serialised builds with
# flock, which macOS does not ship, so on the Mac every overlapping sweep
# ran `next build` at once. The second one refused to start ("Another next
# build process is already running"), the error grep filtered that line out,
# and the fallback `tail -5` reported the FIRST build's progress lines as
# "Website build failing" while that build in fact completed. The lock is
# now a directory (mkdir is atomic everywhere), and Next's own refusal is a
# skip, never a failure.

repo="$1"
log="$2"
lock="${SWEEP_BUILD_LOCK:-/tmp/gatetest-sweep-build.lock.d}"
stale_after="${SWEEP_BUILD_LOCK_STALE_S:-1800}"

# A lock left by a sweep that was killed mid-build is reclaimed after
# $stale_after seconds, so one crash cannot disable the build step for good.
if [ -d "$lock" ]; then
  now=$(date +%s)
  # GNU stat first: on Linux `stat -f` is the filesystem-status mode, which
  # exits 0 and prints a block of text (CI run 1787, 2026-11-15). BSD/macOS
  # stat rejects `-c`, so the second form runs there. Anything that is not
  # an integer counts as "age unknown" and the lock is left alone.
  mtime=$(stat -c %Y "$lock" 2>/dev/null)
  case "$mtime" in ''|*[!0-9]*) mtime=$(stat -f %m "$lock" 2>/dev/null) ;; esac
  case "$mtime" in ''|*[!0-9]*) mtime="$now" ;; esac
  if [ $((now - mtime)) -gt "$stale_after" ]; then
    rmdir "$lock" 2>/dev/null
  fi
fi

if mkdir "$lock" 2>/dev/null; then
  trap 'rmdir "$lock" 2>/dev/null' EXIT
elif [ -d "$lock" ]; then
  # Another sweep holds the lock: its build is judged by its own sweep.
  exit 10
fi
# Otherwise the lock path is unusable (read-only /tmp, a file in the way):
# build without the lock rather than skip, so a real failure is never hidden.
# Next's own lock still catches an overlap, and that is mapped to a skip below.

# The log is emptied first: a log that cannot be written would keep an old run's
# lines (a refusal line read as "another build was running"), so that fails.
if ! : 2>/dev/null >"$log"; then
  printf '    cannot write the build log %s, so the build was not run\n' "$log"
  exit 1
fi
(cd "$repo/website" && npx --no-install next build) >"$log" 2>&1
rc=$?

if [ "$rc" -eq 0 ]; then
  exit 0
fi

# A build started outside the sweep (a session, an agent) holds Next's own
# lock: not this checkout's failure to report. Next refuses with exit 1; any
# other code after that line (a crash, a signal) is this build failing.
if [ "$rc" -eq 1 ] && grep -q "Another next build process is already running" "$log"; then
  exit 10
fi

# Killed by a signal (128+N): say so first, whatever the log holds.
crash=""
if [ "$rc" -gt 128 ]; then
  crash="    next build was killed by signal $((rc - 128)) (exit $rc)"
fi
errs=$(grep -E "(error|Error|⨯)" "$log" | head -3 | sed 's/^/    /')
[ -z "$errs" ] && errs=$(tail -5 "$log" | sed 's/^/    /')
[ -z "$errs" ] && errs="    next build exited $rc with no output (log: $log)"
[ -n "$crash" ] && errs="${crash}"$'\n'"${errs}"
printf '%s\n' "$errs"
exit 1
