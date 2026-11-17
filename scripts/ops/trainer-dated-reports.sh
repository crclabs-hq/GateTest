#!/usr/bin/env bash
# trainer-dated-reports — the two file moves the nightly trainer publish makes,
# done so that a dated report already on main is never rewritten.
#
# Run inside the publish clone, with HEAD at main's tip (before the commit):
#
#   trainer-dated-reports.sh carry <rolling-ref> <dir>
#       Check out, from <rolling-ref>, every file under <dir> that HEAD does
#       not have: the unmerged nights. A file HEAD already has stays as main
#       has it.
#   trainer-dated-reports.sh place <src> <dest>
#       Copy <src> to <dest>, unless <dest> is already in HEAD's tree: a dated
#       report that main holds is kept, and the run says so.
#
# Why (PR 7017, 2026-11-16): the publish step carried the rolling branch's
# whole docs/trainer/ forward with `git checkout FETCH_HEAD -- docs/trainer/`.
# A second run on 2026-10-25 (13:13 UTC) wrote over that day's reports, which
# main already had from the 03:03 run, and every night after carried the
# 13:13 copies back over main's. Three tests pin main's 2026-10-25 reports
# (hacker-news-matcher, adversarial-mutator-runs, pattern-miner-fixture-keys),
# so the rolling PR went red. Dated filenames only never collide if nothing
# rewrites a date that has landed.
set -euo pipefail

usage() {
  echo "usage: $0 carry <rolling-ref> <dir> | place <src> <dest>" >&2
  exit 2
}

[ "$#" -eq 3 ] || usage

case "$1" in
  carry)
    REF="$2"
    DIR="$3"
    N=0
    # The list below comes from a process substitution, whose failure the loop
    # cannot see: resolve the ref first so a bad one fails here, loudly.
    if ! git rev-parse --verify --quiet "${REF}^{commit}" >/dev/null; then
      echo "trainer-dated-reports: rolling ref '${REF}' does not resolve to a commit" >&2
      exit 1
    fi
    LIST="$(mktemp)"
    trap 'rm -f "$LIST"' EXIT
    # Files present on the rolling ref and absent from HEAD (main). --no-renames:
    # with rename detection a file only main has pairs with a similar unmerged
    # night, and --diff-filter=A then drops that night silently.
    git diff --no-renames --name-only --diff-filter=A -z HEAD "$REF" -- "$DIR" > "$LIST"
    while IFS= read -r -d '' f; do
      git checkout "$REF" -- "$f"
      N=$((N + 1))
    done < "$LIST"
    echo "carried forward ${N} unmerged report file(s); files main already has are left as main has them"
    ;;
  place)
    SRC="$2"
    DEST="$3"
    if git cat-file -e "HEAD:${DEST}" 2>/dev/null; then
      echo "kept ${DEST}: main already has it, and a dated report on main is never rewritten"
    else
      mkdir -p "$(dirname "$DEST")"
      cp "$SRC" "$DEST"
    fi
    ;;
  *)
    usage
    ;;
esac
