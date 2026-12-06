#!/usr/bin/env bash
# trainer-dated-reports — the two file moves the nightly trainer publish makes,
# done so that a dated report already on main is never rewritten.
#
# Run inside the publish clone, with HEAD at main's tip (before the commit):
#
#   trainer-dated-reports.sh carry <rolling-ref> <dir>
#       Check out, from <rolling-ref>, every file under <dir> that HEAD does
#       not have: the unmerged nights. A file HEAD already has stays as main
#       has it. When a workflow file differs between HEAD and <rolling-ref>,
#       the job token could not push the rebuilt branch: HEAD is reset to
#       <rolling-ref> instead (stacked), main is kept as refs/trainer/main,
#       and `place` checks it too.
#   trainer-dated-reports.sh place <src> <dest>
#       Copy <src> to <dest>, unless <dest> is already in HEAD's tree: a dated
#       report that main holds is kept, and the run says so.
#   trainer-dated-reports.sh pack <dir> [<tests-dir>]
#       Rotate old whole months of dated reports under <dir> into
#       <dir>/archive/YYYY-MM.tar.gz (GT-F.232). Only a month that lies before
#       the previous calendar month and that no file under <tests-dir> pins
#       (a dated trainer filename in a test) is packed. Each archive is
#       deterministic (git archive, fixed mtime, gzip -n), extracted again and
#       compared byte for byte with the originals before any original is
#       `git rm`'d; any mismatch exits 1 and deletes nothing. An archive that
#       already exists is never rewritten: its month's loose files are removed
#       only if they match it. TRAINER_PACK_TODAY=YYYY-MM-DD overrides today
#       (tests).
#
# `carry` skips any file whose date an archive on HEAD covers (a monthly
# YYYY-MM.tar.gz, or a range archive A-to-B.tar.gz with A and B as dates), so
# a rolling branch that still holds archived nights cannot resurrect them.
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
  echo "usage: $0 carry <rolling-ref> <dir> | place <src> <dest> | pack <dir> [<tests-dir>]" >&2
  exit 2
}

[ "$#" -ge 2 ] || usage

# covered_by_head_archive <dir> <file>: succeed when an archive in HEAD's
# <dir>/archive covers the date in the file's name.
covered_by_head_archive() {
  local dir="${1%/}" name date month a lo hi
  name="$(basename "$2")"
  date="${name:0:10}"
  month="${name:0:7}"
  [[ "$date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || return 1
  # Read HEAD's archive list first: a git failure must stop the run, never
  # read as "no archive covers this night" (a missing archive/ dir is an
  # empty list with exit 0, not a failure).
  local list
  if ! list="$(git ls-tree --name-only HEAD "${dir}/archive/")"; then
    echo "trainer-dated-reports: could not list ${dir}/archive/ on HEAD; stopping" >&2
    exit 1
  fi
  while IFS= read -r a; do
    a="$(basename "$a" .tar.gz)"
    if [ "$a" = "$month" ]; then return 0; fi
    if [[ "$a" =~ ^([0-9]{4}-[0-9]{2}-[0-9]{2})-to-([0-9]{4}-[0-9]{2}-[0-9]{2})$ ]]; then
      lo="${BASH_REMATCH[1]}"; hi="${BASH_REMATCH[2]}"
      if [[ ! "$date" < "$lo" && ! "$date" > "$hi" ]]; then return 0; fi
    fi
  done <<< "$(printf '%s\n' "$list" | grep '\.tar\.gz$' || true)"
  return 1
}

# pinned_months <tests-dir> <dir>: every YYYY-MM holding a file under <dir>
# that a dated trainer filename in a test names. A name no file carries (a
# fixture in a temp repo) pins nothing: packing cannot break what is not there.
# A missing tests dir or a failed read stops the run: with no pin list every
# month would look unpinned, and a pinned report would be packed away.
pinned_months() {
  local n names rc=0
  if [ ! -d "$1" ]; then
    echo "trainer-dated-reports: tests dir '$1' not found; cannot tell which months tests pin, nothing packed" >&2
    exit 1
  fi
  names="$(grep -rhoE '[0-9]{4}-[0-9]{2}-[0-9]{2}-[A-Za-z0-9-]+\.(md|json)' "$1")" || rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "trainer-dated-reports: reading '$1' for pinned reports failed (grep exit ${rc}); nothing packed" >&2
    exit 1
  fi
  while IFS= read -r n; do
    if [ -n "$n" ] && [ -f "${2%/}/${n}" ]; then echo "${n:0:7}"; fi
  done <<< "$(printf '%s\n' "$names" | sort -u)" | sort -u
}

# pack_month <dir> <month> <archive-dir>
pack_month() {
  local dir="$1" month="$2" adir="$3" files f tmp tree n
  files="$(find "$dir" -maxdepth 1 -type f -name "${month}-[0-9][0-9]-*" | LC_ALL=C sort)"
  [ -n "$files" ] || return 0
  n="$(printf '%s\n' "$files" | wc -l | tr -d ' ')"
  tmp="$(mktemp -d)"
  git add -- "${dir}/${month}-[0-9][0-9]-*"
  if [ -f "${adir}/${month}.tar.gz" ]; then
    cp "${adir}/${month}.tar.gz" "$tmp/a.tar.gz"
    echo "archive ${adir}/${month}.tar.gz exists: left as is; removing only loose files that match it"
  else
    tree="$(git write-tree)"
    git archive --format=tar --mtime=2000-01-01T00:00:00Z "$tree" -- "${dir}/${month}-[0-9][0-9]-*" | gzip -n -9 > "$tmp/a.tar.gz"
  fi
  mkdir "$tmp/x"
  tar xzf "$tmp/a.tar.gz" -C "$tmp/x"
  local removed=0 kept=0
  while IFS= read -r f; do
    if [ -f "$tmp/x/$f" ] && cmp -s "$f" "$tmp/x/$f"; then
      removed=$((removed + 1))
    elif [ -f "${adir}/${month}.tar.gz" ] && [ ! -f "$tmp/x/$f" ]; then
      kept=$((kept + 1)); echo "kept $f: not in the existing archive"
    else
      echo "trainer-dated-reports: ARCHIVE VERIFY FAILED for ${f} (month ${month}); nothing was deleted" >&2
      rm -rf "$tmp"
      exit 1
    fi
  done <<< "$files"
  if [ ! -f "${adir}/${month}.tar.gz" ]; then
    mkdir -p "$adir"
    mv "$tmp/a.tar.gz" "${adir}/${month}.tar.gz"
    git add -- "${adir}/${month}.tar.gz"
  fi
  while IFS= read -r f; do
    if [ -f "$tmp/x/$f" ] && cmp -s "$f" "$tmp/x/$f"; then git rm -q -f -- "$f"; fi
  done <<< "$files"
  rm -rf "$tmp"
  echo "packed ${month}: ${removed} of ${n} file(s) verified byte for byte, archived and removed from the tree (${kept} left loose)"
}

pack_cmd() {
  local dir="${1%/}" tests="${2:-tests}" adir today prev m pins
  adir="${dir}/archive"
  today="${TRAINER_PACK_TODAY:-$(date -u +%Y-%m-%d)}"
  local y="${today:0:4}" mo=$((10#${today:5:2}))
  mo=$((mo - 1)); if [ "$mo" -eq 0 ]; then mo=12; y=$((y - 1)); fi
  prev="$(printf '%04d-%02d' "$y" "$mo")"
  pins="$(pinned_months "$tests" "$dir")"
  local packed=0 pinned=0 recent=0 ranged=0
  for m in $(find "$dir" -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]-*' -exec basename {} \; | cut -c1-7 | sort -u); do
    if [[ ! "$m" < "$prev" ]]; then
      recent=$((recent + 1)); echo "left loose ${m}: not before the previous calendar month (${prev})"
    elif printf '%s\n' "$pins" | grep -qx "$m"; then
      pinned=$((pinned + 1)); echo "left loose ${m}: a test pins a file in it"
    elif [ ! -f "${adir}/${m}.tar.gz" ] && covered_by_head_archive "$dir" "${m}-15-x"; then
      ranged=$((ranged + 1)); echo "left loose ${m}: a range archive on HEAD already covers it (carry keeps it from coming back)"
    else
      pack_month "$dir" "$m" "$adir"; packed=$((packed + 1))
    fi
  done
  echo "pack: ${packed} month(s) packed, ${pinned} pinned, ${recent} too recent, ${ranged} covered by a range archive"
}

if [ "$1" = "pack" ]; then pack_cmd "$2" "${3:-}"; exit 0; fi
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
    # STACKED MODE. The job token cannot change workflow files or protected
    # governance files (Merjax ruleset "protected-governance-files"); the server
    # refuses the whole push. Rebuilt from main, the branch changes every file
    # main changed since the rolling tip, so once main changes a workflow or
    # protected governance file the push is refused every night (run 39 at
    # 16e1e12; runs 49-50 at c2d38e7/1b76fda). Then the night is stacked on the
    # rolling tip instead: HEAD (the branch) is reset to it, and `place` also
    # checks main through refs/trainer/main. Where the tip holds a different
    # copy of a dated report main has, main's is taken.
    PROTECTED_PATHS=(
      .github/workflows
      .gluecron/workflows # retired-ok: literal workflow directory path
      .merjax/workflows
      .forgejo/workflows
      AGENTS.md
      CLAUDE.md
      GEMINI.md
      CODEOWNERS
      LEDGER.json
      docs/handoff/LEDGER.json
      .githooks
      packs/_sdk
      scripts/enforce-goal-guardrails.mjs
      scripts/build-goal-proof.mjs
    )
    WF="$(git diff --name-only HEAD "$REF" -- "${PROTECTED_PATHS[@]}")"
    if [ -n "$WF" ]; then
      MAIN="$(git rev-parse --verify HEAD)"
      git update-ref refs/trainer/main "$MAIN"
      echo "main changed workflow or protected governance files since the rolling tip, which the job token cannot push:"
      printf '%s\n' "$WF" | sed 's/^/  - /'
      git reset -q --hard "$REF"
      git diff --no-renames --name-only --diff-filter=M -z HEAD "$MAIN" -- "$DIR" > "$LIST"
      while IFS= read -r -d '' f; do
        git checkout "$MAIN" -- "$f"
        N=$((N + 1))
      done < "$LIST"
      echo "so tonight is stacked on the previous tip; ${N} dated report(s) set back to main's copy. Update the branch from main with a personal credential and the next night rebuilds from main"
      exit 0
    fi
    # Files present on the rolling ref and absent from HEAD (main). --no-renames:
    # with rename detection a file only main has pairs with a similar unmerged
    # night, and --diff-filter=A then drops that night silently.
    git diff --no-renames --name-only --diff-filter=A -z HEAD "$REF" -- "$DIR" > "$LIST"
    S=0
    while IFS= read -r -d '' f; do
      if covered_by_head_archive "$DIR" "$f"; then
        S=$((S + 1))
        continue
      fi
      git checkout "$REF" -- "$f"
      N=$((N + 1))
    done < "$LIST"
    echo "carried forward ${N} unmerged report file(s); files main already has are left as main has them; skipped ${S} file(s) an archive on main already covers"
    ;;
  place)
    SRC="$2"
    DEST="$3"
    if git cat-file -e "HEAD:${DEST}" 2>/dev/null; then
      echo "kept ${DEST}: main already has it, and a dated report on main is never rewritten"
    elif git rev-parse --verify --quiet refs/trainer/main >/dev/null && git cat-file -e "refs/trainer/main:${DEST}" 2>/dev/null; then
      git checkout refs/trainer/main -- "$DEST"
      echo "kept ${DEST}: main already has it (stacked publish), and a dated report on main is never rewritten"
    else
      mkdir -p "$(dirname "$DEST")"
      cp "$SRC" "$DEST"
    fi
    ;;
  *)
    usage
    ;;
esac
