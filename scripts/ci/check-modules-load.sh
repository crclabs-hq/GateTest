#!/usr/bin/env bash
# Merge-gate lane: every module loads (moved verbatim from the step in
# .gluecron/workflows/ci.yml so it can run as one concurrent lane).
OUTPUT="$(node bin/gatetest.js --list)"
echo "$OUTPUT"
LINES="$(printf '%s\n' "$OUTPUT" | wc -l)"
echo "module list line count: $LINES"
if [ "$LINES" -lt 120 ]; then
  echo "FAIL: expected at least 120 module-list lines, got $LINES" >&2
  exit 1
fi
