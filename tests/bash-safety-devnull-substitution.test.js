'use strict';

// bash-safety:devnull-swallow inside a command substitution (Tallrig, 2026-11-21):
//   verdict.sh "$(sed -n 's/^rc=//p' "$out/run.env" 2>/dev/null || true)" ...
// `|| true` inside `$(...)` cannot change the OUTER command's control flow: the
// empty value is the signal the consumer handles. Quiet only when (a) the
// substitution's value is consumed (argument, assignment, test operand) and
// (b) every command inside it is read-only. A statement-level swallow, a
// substitution run for side effects, and a mutating inner command still fire.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BashSafetyModule = require('../src/modules/bash-safety');

async function fires(file, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bash-subst-'));
  try {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
    const checks = [];
    await new BashSafetyModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.some((c) => !c.passed && /devnull-swallow/.test(c.name));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const sh = (line) => fires('ci/run.sh', `#!/usr/bin/env bash\nset -euo pipefail\n${line}\n`);
const yml = (line) => fires('.gluecron/workflows/ci.yml', `name: x\njobs:\n  a:\n    steps:\n      - name: verdict\n        run: |\n          ${line}\n`);

const QUIET = [
  `verdict.sh "$(sed -n 's/^rc=//p' -- "$out/run.env" 2>/dev/null || true)" "$x"`,
  `rc="$(sed -n 's/^rc=//p' "./$out/run.env" 2>/dev/null || true)"`,
  `rc=$(cat "$out/rc" 2>/dev/null || true)`,
  'rc=`cat "$out/rc" 2>/dev/null || true`',
  `[ -z "$(git rev-parse HEAD 2>/dev/null || true)" ] && echo none`,
  `deploy.sh --sha "$(git rev-parse HEAD 2>/dev/null || true)"`,
  `n="$(cat f 2>/dev/null | wc -l || true)"`,
  `deploy.sh "$(echo "$(cat f 2>/dev/null || true)")"`,
  `x="$(systemctl is-active caddy 2>/dev/null || true)"`,
  `x="$(sed -n 's/^rc=//p' f 2>/dev/null || true)"`,
  `x="$(sed -n '3p' f 2>/dev/null || true)"`,
  `x="$(sed -n '1,3p' f 2>/dev/null || true)"`,
  `x="$(sed -n '/x/p' f 2>/dev/null || true)"`,
  `x="$(sed -E 's/a+/b/g' f 2>/dev/null || true)"`,
  `x="$(uniq f 2>/dev/null || true)"`,
  `x="$(git log -1 --format=%H 2>/dev/null || true)"`,
  `x="$(git diff --stat 2>/dev/null || true)"`,
  `x="$(cat f 2>&1 2>/dev/null || true)"`,
  `reason="$(grep -m1 'ERROR:' deploy.log 2>/dev/null || true)"`,
  `p=$(jq -nc --arg s "$1" '{t: $s}' 2>/dev/null || true)`,
  // argument positions: harmless-operand commands take any operand
  `x="$(cat $opts f 2>/dev/null || true)"`,
  `x="$(head $n f 2>/dev/null || true)"`,
  `x="$(tail \${n} f 2>/dev/null || true)"`,
  `x="$(cat "$@" 2>/dev/null || true)"`,
  `x="$(readlink "$d/current" 2>/dev/null || true)"`,
  // non-harmless commands: a literal prefix, or an explicit --, makes one quoted operand checkable
  `x="$(sort "./$f" 2>/dev/null || true)"`,
  `x="$(sort -- "$f" 2>/dev/null || true)"`,
  `x="$(dig @"$NS" example.org A +short 2>/dev/null || true)"`,
  `x="$(grep -m1 'ERR' "./$log" 2>/dev/null || true)"`,
  // printf / test / [ : a literal format or a literal-operator shape keeps runtime data operands quiet
  `x="$(printf '%s\\n' "$x" 2>/dev/null || true)"`,
  `x="$(printf "%s $x" "$y" 2>/dev/null || true)"`,
  `x="$(printf -- '%s' "$x" "$y" 2>/dev/null || true)"`,
  `x="$(test -z "$x" 2>/dev/null || true)"`,
  `x="$([ -n "$x" ] 2>/dev/null || true)"`,
  `x="$([ "$a" = "$b" ] 2>/dev/null || true)"`,
  `x="$([ "$a" -eq 3 ] 2>/dev/null || true)"`,
  `x="$([ ! -f "$f" ] 2>/dev/null || true)"`,
  `x="$([ ! "$a" = "$b" ] 2>/dev/null || true)"`,
  `x="$(test "$x" 2>/dev/null || true)"`,
  // sed: a fully literal script and plain file operands
  `x="$(sed -n "s/a/b/p" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' f g 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "./$f" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "/tmp/$f" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' -- "$out/run.env" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' /etc/x 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' - 2>/dev/null || true)"`,
];
const FIRES = [
  // printf: -v NAME evaluates NAME as a subscript and runs a substitution inside it
  `x="$(printf $x 2>/dev/null || true)"`,
  `x="$(printf "$x" 2>/dev/null || true)"`,
  `x="$(printf "$v" "$s" 2>/dev/null || true)"`,
  `x="$(printf -- "$v" "$s" 2>/dev/null || true)"`,
  `x="$(printf -v 'a[x]' '%s' y 2>/dev/null || true)"`,
  `x="$(printf \${v} "$s" 2>/dev/null || true)"`,
  `x="$(test -v "$s" 2>/dev/null || true)"`,
  `x="$([ -v "$s" ] 2>/dev/null || true)"`,
  `x="$([ -R "$s" ] 2>/dev/null || true)"`,
  `x="$([ "$a" "$b" ] 2>/dev/null || true)"`,
  `x="$([ ! "$a" "$b" ] 2>/dev/null || true)"`,
  `x="$(test $a $b 2>/dev/null || true)"`,
  `x="$([ -n "$a" "$b" ] 2>/dev/null || true)"`,
  `x="$([ -n "$a" -a -n "$b" ] 2>/dev/null || true)"`,
  `x="$([ $x = y ] 2>/dev/null || true)"`,
  // sed: a quoted option word is still an option (GNU sed permutes options)
  `x="$(sed -n 's/a/b/p' "-i" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' '-i' f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "--in-place" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "-ibak" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "-i.bak" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "-i/x" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "-s" "-i" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "-i/$d" f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' f "-i" 2>/dev/null || true)"`,
  // sed: an expansion inside the script can inject the `e` flag or `w FILE`
  `x="$(sed -n "s/a/$b/p" f 2>/dev/null || true)"`,
  `x="$(sed -n "s/$a/b/p" f 2>/dev/null || true)"`,
  `x="$(sed -n "\${n}p" f 2>/dev/null || true)"`,
  `x="$(sed -n "s/a/b\\/p" f 2>/dev/null || true)"`,
  `cmd 2>/dev/null || true`,
  `systemctl reset-failed "$unit" 2>/dev/null || true`,
  `x="$(rm -rf "$d" 2>/dev/null || true)"`,
  `x="$(systemctl reset-failed "$u" 2>/dev/null || true)"`,
  `x="$(git push origin main 2>/dev/null || true)"`,
  `"$(deploy_prod 2>/dev/null || true)"`,
  `$(cat f 2>/dev/null || true)`,
  `$(cat f 2>/dev/null || true) && echo done`,
  `x="$(cat f > out.txt 2>/dev/null || true)"`,
  `x="$(sed -i 's/a/b/' f 2>/dev/null || true)"`,
  `x="$(find . -delete 2>/dev/null || true)"`,
  `x="$(echo $(rm -rf d) 2>/dev/null || true)"`,
  `x="$($cmd 2>/dev/null || true)"`,
  `x="$(cat f 2>/dev/null || true)"; rm -rf "$d" 2>/dev/null || true`,
  `verdict.sh "$(cat f 2>/dev/null || true)" ; migrate 2>/dev/null || true`,
  `x=$(cat f & rm x 2>/dev/null || true)`,
  `x="$(cat f &> out 2>/dev/null || true)"`,
  `x="$(sed -n '1,3w out' f 2>/dev/null || true)"`,
  `x="$(sed -n '/x/!w out' f 2>/dev/null || true)"`,
  `x="$(sed -n '1e rm x' f 2>/dev/null || true)"`,
  `x="$(sed -n '$!e rm x' f 2>/dev/null || true)"`,
  `x="$(sed -f script.sed f 2>/dev/null || true)"`,
  `x="$(sed -s -n 'p' f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/w out' f 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/e' f 2>/dev/null || true)"`,
  `x="$(uniq in out 2>/dev/null || true)"`,
  `x="$(git log --output=file 2>/dev/null || true)"`,
  `x="$(git log --output file 2>/dev/null || true)"`,
  `x="$(git diff --output=file 2>/dev/null || true)"`,
  `x="$(ss -K dst 1.2.3.4 2>/dev/null || true)"`,
  `x="$(cat <<EOF 2>/dev/null || true)"`,
  `x="$(sort -o out in 2>/dev/null || true)"`,
  `x="$(sort in --output=out 2>/dev/null || true)"`,
  `x="$(rg --pre ./run.sh x 2>/dev/null || true)"`,
  `x="$(find . -exec rm {} + 2>/dev/null || true)"`,
  `x="$(sort --out=f g 2>/dev/null || true)"`,
  `x="$(sort --o=f g 2>/dev/null || true)"`,
  `x="$(sort --comp=sh g 2>/dev/null || true)"`,
  `x="$(git ls-remote --upload-pack=cmd origin 2>/dev/null || true)"`,
  `x="$(rg --hostname-bin x y 2>/dev/null || true)"`,
  `x="$(git log --ext-diff 2>/dev/null || true)"`,
  `x="$(git show --textconv HEAD 2>/dev/null || true)"`,
  `x="$(sort "--output=f" g 2>/dev/null || true)"`,
  // uncheckable words at an argument position (they can word-split or expand into options)
  `x="$(sort $opts f 2>/dev/null || true)"`,
  `x="$(sort "$@" f 2>/dev/null || true)"`,
  'x="$(sort ${FLAGS[@]} f 2>/dev/null || true)"',
  `x="$(sort $'-o' out f 2>/dev/null || true)"`,
  `x="$(sort \\-o out f 2>/dev/null || true)"`,
  `x="$(find . $a 2>/dev/null || true)"`,
  `x="$(find . -name x $a rm 2>/dev/null || true)"`,
  `x="$(git log $a 2>/dev/null || true)"`,
  `x="$(grep $a x f 2>/dev/null || true)"`,
  `x="$(jq $a . 2>/dev/null || true)"`,
  `x="$(sort "$f" 2>/dev/null || true)"`,
  `x="$(sort "$DIR/name" 2>/dev/null || true)"`,
  `x="$(sort "\${arr[@]}" 2>/dev/null || true)"`,
  `x="$(sort *.txt 2>/dev/null || true)"`,
  `x="$(sort a{1,2} 2>/dev/null || true)"`,
  'x="$(sort `echo -o` out 2>/dev/null || true)"',
  `x="$(systemctl is-active "$name" 2>/dev/null || true)"`,
  `x="$(git rev-parse "$sha" 2>/dev/null || true)"`,
  `x="$(systemctl show "$unit" "\${args[@]}" -p LoadState 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "$f" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' $f 2>/dev/null || true)"`,
  `x="$(sed --zz-unknown -n '3p' f 2>/dev/null || true)"`,
  // sed: a file operand that STARTS with an expansion could be `-i/tmp/x*` or `-f...` at run time (exec-verified, GNU sed)
  `x="$(sed -n 's/a/b/p' "$out/run.env" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' f "$out/run.env" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "$a/$b" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "\${out}/run.env" 2>/dev/null || true)"`,
  `x="$(sed -n 's/a/b/p' "$out/" 2>/dev/null || true)"`,
  `verdict.sh "$(sed -n 's/^rc=//p' "$out/run.env" 2>/dev/null || true)" "$x"`,
];
// Generic control per allow-listed command: an invented option is never safe.
const COMMANDS = ['cat f', 'grep x f', 'egrep x f', 'fgrep x f', 'rg x f', 'head f', 'tail f', 'cut f', 'tr a b', 'wc f',
  'sort f', 'uniq f', 'ls d', 'df d', 'free', 'uptime', 'stat f', 'readlink f', 'basename f', 'dirname f', 'jq . f',
  'echo hi', 'printf hi', 'test -f f', 'pwd', 'id u', 'whoami', 'uname', 'nproc', 'which x', 'dig x', 'find .',
  'systemctl show u', 'systemctl status u', 'systemctl is-active u', 'systemctl is-enabled u', 'systemctl is-failed u',
  'git rev-parse HEAD', 'git describe', 'git log', 'git status', 'git diff', 'git show', 'git ls-remote origin',
  'docker ps', 'docker inspect c', 'docker images'];

// Accepted residual: an empty value flowing into a destructive consumer
// (`rm -rf "$DIR/$(cat name 2>/dev/null || true)"`) is a different defect that
// this rule does not judge.
describe('bash-safety:devnull-swallow — inside a consumed read-only substitution', () => {
  for (const line of QUIET) {
    it(`quiet (sh): ${line}`, async () => { assert.equal(await sh(line), false); });
  }
  it('quiet (workflow run block): the Tallrig line with `--` before the operand', async () => {
    assert.equal(await yml(QUIET[0]), false);
  });
  for (const line of FIRES) {
    it(`fires (sh): ${line}`, async () => { assert.equal(await sh(line), true); });
  }
  it('fires (workflow run block): statement-level and mutating-substitution shapes', async () => {
    assert.equal(await yml(FIRES[0]), true);
    assert.equal(await yml(FIRES[3]), true);
  });
  for (const cmd of COMMANDS) {
    const [head, ...tail] = cmd.split(' ');
    const sub = head === 'git' || head === 'systemctl' || head === 'docker' ? `${head} ${tail[0]} --zz-unknown ${tail.slice(1).join(' ')}` : `${head} --zz-unknown ${tail.join(' ')}`;
    it(`quiet without, fires with an invented option: ${cmd}`, async () => {
      assert.equal(await sh(`x="$(${cmd} 2>/dev/null || true)"`), false);
      assert.equal(await sh(`x="$(${sub.trim()} 2>/dev/null || true)"`), true);
    });
  }
  it('fires: a substitution opened on one line and swallowed on the next is not judged quiet', async () => {
    assert.equal(await fires('ci/m.sh', '#!/usr/bin/env bash\nset -e\nx="$(cat a\n  cat f 2>/dev/null || true)"\n'), true);
  });
});
