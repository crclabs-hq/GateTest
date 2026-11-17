#!/usr/bin/env bash
# Sourced by .claude/scripts/sweep.sh: how the sweep reads the website build
# step's exit code (sweep-build.sh). Only 0 is a pass. Exit 10 means another
# build was running, so this sweep did not judge the build: that is reported as
# not checked, never as green. Any other code is a failure, including a crash:
# 127 (a command not found), 2 (a usage error) and 128+N (killed by signal N).
# Tested by tests/sweep-build-verdict.test.js.

# sweep_build_finding <exit-code> <error-lines>: prints the finding, or nothing for a pass.
sweep_build_finding() {
  local rc="$1" errs="$2" why
  case "$rc" in
    0) return 0 ;;
    10)
      printf '\n- Website build NOT CHECKED: another build of this checkout was running, so this sweep did not judge it.\n  Run the sweep again once that build has finished.\n'
      return 0 ;;
  esac
  why="exit ${rc}"
  if [[ "$rc" =~ ^[0-9]+$ ]] && [ "$rc" -gt 128 ]; then
    why="${why}, killed by signal $((rc - 128))"
  fi
  [ -n "$errs" ] || errs="    the build step printed nothing"
  printf '\n- Website build failing (%s):\n%s\n' "$why" "$errs"
}

# sweep_build_step <repo-root> <log-file>: runs sweep-build.sh (beside this
# file) and prints its finding. The exit code is read here, on the line after
# the build, so sweep.sh has no exit code of its own to get wrong; the tests
# run this function end to end with a stub build.
sweep_build_step() {
  local here errs rc
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  errs=$(bash "$here/sweep-build.sh" "$1" "$2")
  rc=$?
  sweep_build_finding "$rc" "$errs"
}
