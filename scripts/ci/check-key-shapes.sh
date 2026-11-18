#!/usr/bin/env bash
# Merge-gate lane: no committed secrets in tracked files (moved verbatim from
# the step in .gluecron/workflows/ci.yml so it can run as one concurrent lane).
PATTERN='AKIA[0-9A-Z]{16}|AKIB[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|sk_live_[0-9a-zA-Z]{24,}|sk_test_[0-9a-zA-Z]{24,}|ghp_[0-9a-zA-Z]{36,}|github_pat_[0-9a-zA-Z_]{60,}|glpat-[0-9a-zA-Z_-]{20,}|SG\.[0-9a-zA-Z_-]{22,}\.[0-9a-zA-Z_-]{43,}'
FILES="$(git ls-files | grep -Ev '^(\.gitignore|\.env\.example|tests/|docs/)' || true)"
if [ -z "$FILES" ]; then
  # On the only gate, "nothing to scan" is a broken checkout, not a pass.
  echo "FAIL: git ls-files produced no files to scan — broken checkout" >&2
  exit 1
fi
# AWS's documented ...EXAMPLE keys are allowed; see .github/workflows/ci.yml.
ALLOW='AKIA[0-9A-Z]*EXAMPLE'
HITS="$(printf '%s\n' "$FILES" | xargs -d '\n' grep -EnH "$PATTERN" 2>/dev/null | grep -Ev "$ALLOW" || true)"
if [ -n "$HITS" ]; then
  echo "FAIL: secret-shape strings found in tracked files:" >&2
  printf '%s\n' "$HITS" >&2
  exit 1
fi
echo "no secret-shape strings found"
