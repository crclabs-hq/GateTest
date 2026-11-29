/**
 * Bash Safety Module — detects error-swallowing patterns in shell scripts,
 * CI YAML run: blocks, and package.json scripts.
 * Flags: || true, 2>/dev/null || true, set +e without set -e, ; true.
 * Requires explicit // gatetest:swallow-ok reason="..." justification.
 */

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { marker } = require('../core/inline-markers');
const { stripShellLiterals } = require('../core/source-strip');
const { collectShellScripts } = require('../core/shell-files');
const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const shellParamQuote = require('../core/shell-param-quote');
const { parseBashScript, extractGuardedCommand, splitShellWords } = require('../core/ast-bash');

const SWALLOW_OK = marker('gatetest:swallow-ok', /gatetest:swallow-ok/);
/** `[ -d x ]`, `[[ ! -f x ]]`, `test -s x`, `if ! [ -e x ]`, `$?` — a decision on the artefact. */
const OUTCOME_TEST_RE = /(?:^|\s|!)(?:\[\[?\s+!?\s*-[a-zA-Z]\s|test\s+!?\s*-[a-zA-Z]\s)|\$\?/;

// Which files are shell scripts is decided ONCE in src/core/shell-files.js
// (KI #106): `.sh`/`.bash`/`.zsh`/`.ksh` plus extensionless shebang scripts.
// This module's private list used to be `['.sh', '.bash']` — no `.zsh`, and
// `bin/deploy` with `#!/usr/bin/env bash` on line one was never opened.
const YAML_EXTS = ['.yml', '.yaml'];
// `run:` as a YAML key (optionally a list item), and any YAML key / list item —
// the two shapes `_isInRunBlock` distinguishes when walking out of a block.
const RUN_KEY_RE = /^\s*(?:-\s+)?run:(?:\s|$)/;
const YAML_STRUCTURAL_RE = /^\s*(?:-\s+)?[A-Za-z_][\w.-]*:(?:\s|$)|^\s*-\s/;

/**
 * Commands that use a NON-ZERO EXIT AS AN ANSWER, not as a failure report.
 * `grep` exiting 1 means "no match"; `command -v` exiting 1 means "not
 * installed"; `diff` exiting 1 means "they differ". Under `set -e` every one of
 * these NEEDS `|| true` (or an `if`) to keep the script alive, so flagging them
 * is this module's single largest source of false positives.
 *
 * The list is deliberately short and every entry has that same justification.
 * Anything NOT on it keeps firing at error severity: `node deploy.js || true`
 * is a swallowed error no matter which directory it lives in, and that is the
 * failure this module exists to catch (a swallowed error in
 * scripts/deploy/deploy-on-box.sh let production sit 60 commits stale for six
 * days — see .github/workflows/deploy-box.yml).
 */
const TOLERANT_EXIT = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'ag',
  'command', 'which', 'type', 'hash',
  'pgrep', 'diff', 'cmp', 'test', '[',
  'jq', 'yq', 'head', 'tail', 'read',
  'git diff', 'git grep', 'git check-ignore', 'git ls-files', 'git show-ref',
  'npm ls', 'docker inspect', 'docker ps',
  // `git remote add` fails only when the remote already exists: the exit code
  // answers "already configured", and an idempotent setup needs the tolerance
  // under `set -e` (laravel/framework bin/split.sh:16). Matched as THREE words,
  // so `git remote set-url` / `git push` keep blocking.
  'git remote add',
]);

/**
 * An optional seed of a local env file from its checked-in template:
 * `cp .env.example .env || true`. The template is absent in some checkouts by
 * design (trpc main.yml:154 runs the `cp` over a 19-directory matrix of which
 * only one carries a `.env.example`), so a missing source is the answer, not a
 * failure. Judged on BASENAMES — the source must BE a template name and the
 * destination `.env` / `.env.local` — so `not.env.example`, `.env.production`
 * and a build artefact copied into place all keep blocking.
 */
const ENV_TEMPLATE_BASENAMES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const ENV_SEED_TARGETS = new Set(['.env', '.env.local']);
function isOptionalEnvSeed(command) {
  // `${{ matrix.dir }}` holds spaces and would split a path into words.
  const cmd = String(command).replace(/\$\{\{[^}]*\}\}/g, 'X');
  const at = cmd.search(/\|\|\s*true\b/);
  if (at < 0) return false;
  const words = cmd.slice(0, at).trim().split(/\s+/);
  if (words[0] !== 'cp') return false;
  const args = words.slice(1).filter((w) => !w.startsWith('-'));
  if (args.length !== 2) return false;
  const base = (p) => p.replace(/^["']|["']$/g, '').split('/').pop();
  return ENV_TEMPLATE_BASENAMES.has(base(args[0])) && ENV_SEED_TARGETS.has(base(args[1]));
}

/**
 * Teardown of something that may already be gone, and read-only diagnostics
 * printed for a human. `|| true` on these is a warning, not a blocked build:
 * `systemctl stop caddy || true` before installing the replacement, `userdel
 * old-user || true` in an uninstaller, `journalctl -u svc -n 30 || true` in a
 * failure report. A failure leaves nothing the script goes on to rely on.
 * (Tallrig 2026-10-03: 103 teardown + 24 diagnostic lines of 229.)
 * Every entry exits non-zero when its target is already gone, so it needs
 * the tolerance. `rm` is NOT here: `rm -f` tolerates absence by itself, so
 * `|| true` on it hides only real failures (tests/infra-oracles.test.js).
 * NOT here, and blocking: anything that brings state INTO being —
 * `systemctl start|restart|enable|reload`, `rsync`, `cp`, `tar`,
 * `git reset`, `bun install` (Tallrig deploy.sh rollback hid all four).
 */
const TEARDOWN_OR_READONLY = new Set([
  'systemctl stop', 'systemctl disable', 'systemctl mask', 'systemctl unmask',
  'systemctl reset-failed', 'systemctl kill', 'systemctl show', 'systemctl status',
  'systemctl is-active', 'systemctl is-enabled', 'systemctl is-failed',
  'ufw delete', 'docker rm', 'docker stop', 'docker kill', 'docker rmi',
  'git remote rm', 'git remote remove', 'nft list', 'wg show', 'ip link',
  'userdel', 'groupdel', 'pkill', 'killall', 'fuser',
  'journalctl', 'dmesg', 'dig', 'ss', 'ls', 'df', 'free', 'uptime',
  // Housekeeping (Gluecron scan 2026-10-31): signalling a process that may
  // already have exited, removing what may already be gone, reaping a child
  // whose status is read elsewhere, and listing local docker state.
  'kill', 'rmdir', 'unlink', 'wait',
  'docker image rm', 'docker network rm', 'docker volume rm', 'docker container rm',
  'docker container stop', 'docker images', 'docker image ls',
]);
// A stage that is a grep-family filter in a pipeline: grep exits 1 for "no
// match" (`grep -c` prints 0 AND exits 1), and under pipefail that status is
// the pipeline's. The `|| true` is the author keeping a legitimate zero alive.
const GREP_STAGE_RE = /^(?:grep|egrep|fgrep|rg)(?:\s|$)/;
// Read-only producers and pure text filters. A pipeline is a grep filter only
// when EVERY stage is one of these (or a grep): then the only exit status that
// `|| true` can be masking is grep's "no match". A stage that does work
// (`migrate_database | grep -v noise`, `grep -q x f | deploy_prod`) keeps its
// failure hidden, so the pipeline keeps firing.
const READONLY_STAGE_HEADS = new Set([
  'cat', 'find', 'ls', 'echo', 'printf', 'sort', 'uniq', 'tr', 'cut', 'head', 'tail', 'wc',
]);
function stageHead(stage) {
  const words = stage.split(/\s+/).filter(Boolean);
  if (words[0] === 'xargs') {
    const rest = words.slice(1);
    let i = 0;
    while (i < rest.length && rest[i].startsWith('-')) i += 1;
    return rest[i] || '';
  }
  return words[0] || '';
}
function isGrepFilterPipeline(stages) {
  if (stages.length < 2 || !stages.some((t) => GREP_STAGE_RE.test(stageHead(t)))) return false;
  return stages.every((t) => {
    const h = stageHead(t);
    return GREP_STAGE_RE.test(h) || READONLY_STAGE_HEADS.has(h);
  });
}
/**
 * `rm -f x`: forced single-file removal (no `-r`/`-R`, so a recursive delete of
 * a computed path still blocks). Read on the flag TOKENS right after `rm`.
 */
function isForceRemove(command) {
  const m = /(?:^|[\s;&|(])rm((?:\s+-[A-Za-z-]+)+)\s/.exec(command);
  if (!m) return false;
  const flags = m[1].trim().split(/\s+/);
  const letters = flags.filter((f) => !f.startsWith('--')).join('').replace(/-/g, '');
  return /f/.test(letters) && !/[rR]/.test(letters) && !flags.includes('--recursive');
}
const TRAP_TEARDOWN_HEADS = new Set([
  'kill', 'wait', 'rmdir', 'unlink', 'umount', 'printf', 'echo', 'pkill', 'killall',
  'docker rm', 'docker stop', 'docker kill', 'docker rmi', 'docker image rm', 'docker network rm',
  'docker volume rm', 'docker container rm', 'docker container stop',
]);
const TEMP_NAME_RE = /^(?:tmp|temp|tmpdir|tmpfile|scratch|workdir|work_dir|errlog|logfile)$|(?:^|_)(?:tmp|temp)(?:_|$)/i;
/** Does the `rm -f` on this line target a temp path: $TMPDIR, /tmp, a mktemp variable, or a variable named like one? */
function removesTempPath(rawLine, tempVars) {
  const args = rawLine.replace(/\|\|.*$/, '').replace(/\d*>&?\S*/g, ' ').split(/\s+/).filter((w) => w && !w.startsWith('-'));
  const paths = args.slice(args.indexOf('rm') + 1);
  if (paths.length === 0) return false;
  return paths.every((p) => {
    const t = p.replace(/^["']|["']$/g, '');
    if (/^(?:\/tmp\/|\/var\/tmp\/)/.test(t)) return true;
    const v = /^\$\{?([A-Za-z_]\w*)\}?(?:\/|$)/.exec(t);
    return Boolean(v) && (tempVars.has(v[1]) || TEMP_NAME_RE.test(v[1]) || v[1] === 'TMPDIR');
  });
}
// `pg_ctl -D data stop`: the server may already be down.
const SERVICE_STOP_RE = /\b(?:pg_ctl|pg_ctlcluster)\b[^|;&]*\bstop\b/;
// `[ "$(cmd || true)" = "x" ]`: the substitution's output is compared on the
// same line, so the outcome is tested (a poll loop waiting for a value).
const COMPARED_SUBSTITUTION_RE = /^\s*(?:\[\[?|test)\s+!?\s*"?\$\([^)]*\|\|\s*true\s*\)"?\s*(?:=|==|!=)\s/;
// A bookkeeping write: `printf … >> "$RESULTS" 2>/dev/null || true`.
const APPEND_WRITE_RE = /^\s*(?:printf|echo)\b[^|;&]*>>?\s*\S+/;

/**
 * A YAML step whose `name:`/`id:` says it is CI plumbing, never the
 * product's own test/build/gate — AlecRae.com's standalone-deploy.yml
 * (issue #771, GT-13) posts its gate result to a flywheel endpoint under a
 * "report" step with `|| true`: `|| true` on an "Upload coverage" / "Post PR
 * comment" / "Report result" step is a warning, not a blocked build.
 * Control pair below: `name: "Upload coverage"` / `run: npx codecov ||
 * true` is a warning; an unnamed `run: npm test || true` still fires as an
 * error. The shell shapes that made up most of GT-13's count are
 * METADATA_ONLY_CMDS and `_selfReportingFunction` below.
 */
const BEST_EFFORT_STEP_RE = /upload|artifact|cache|comment|notify|coverage|report|lint-annot|summary|telemetry|badge/i;

/**
 * Commands that run the product's own tests, build, or the gate itself —
 * these stay blocking even when the step's `name:`/`id:` also matches
 * BEST_EFFORT_STEP_RE (a step named "Test and report failures" is still the
 * gate; the NAME does not override what the line actually runs). Checked
 * against the masked line so a quoted string can't earn the downgrade.
 */
const GATE_COMMAND_RE = /\b(?:npm|yarn|pnpm)\s+(?:run\s+)?(?:test|build)\b|\b(?:jest|vitest|mocha|ava|pytest|tox|rspec)\b|\bgo\s+test\b|\bcargo\s+(?:test|build)\b|\bmake\s+(?:test|build)\b|\btsc\b|\bnext\s+build\b|\bwebpack\b|\bgatetest\b/i;

/**
 * Commands that only touch a file's METADATA — permission bits, owner,
 * mtime. Whether `chmod 644 "$STATUS_FILE" 2>/dev/null || true` succeeds or
 * not, the file's contents and every later line of the script are the same;
 * the one consumer that needs the permission (another service reading the
 * file) fails on its own, visibly, at read time. AlecRae.com (issue #771,
 * GT-13) carried this exact line in three deploy-status scripts and each
 * was a blocking finding. Worth a warning — the customer is still told —
 * never a blocked build. The list is deliberately metadata-only: `cp`,
 * `mkdir`, `rm` and `exec N>` change what the script goes on to read
 * (`exec 9>"$LOCK" || true` + `flock -n 9` skips a deploy for good when the
 * lock dir is missing — the same script, kept blocking as the control).
 */
const METADATA_ONLY_CMDS = new Set(['chmod', 'chown', 'chgrp', 'touch']);

/**
 * An HTTP call whose response nothing reads: `curl -fsS "$PING_URL" >/dev/null
 * 2>&1 || true`. Gluecron's heartbeat workflow and auto-update.sh carry it on
 * health-check pings and deploy-event POSTs (2026-10-02: 9 of 69 blocking
 * bashSafety findings). Whether the ping lands or not, the script reads
 * nothing from it and goes on identically — a warning, never a blocked
 * build. Only when the body is discarded (`>/dev/null`, `-o /dev/null`) and
 * NOT piped on (`curl … | sh`) or saved to a file the script later reads
 * (`-o file`): those keep blocking. The command is read whole, across `\`
 * continuations, because the URL line is often not the one with `|| true`.
 */
const NOTIFY_CMD_RE = /^\s*(?:docker\s+exec\s+(?:-\S+\s+)*[\w.-]+\s+)?(?:curl|wget)\b/;
function discardedHttpCall(command) {
  if (!NOTIFY_CMD_RE.test(command)) return false;
  if (/\|(?!\|)/.test(command.replace(/\|\|\s*true\b.*$/, ''))) return false;
  const discards = /(?:^|\s)(?:>|1>)\s*\/dev\/null\b|\s(?:-o|--output|-O)\s+\/dev\/null\b|\s-q\s+-O-?\s*\/dev\/null/.test(command);
  const savesFile = /\s(?:-o|--output|-O|--output-document)\s+(?!\/dev\/null\b)\S/.test(command);
  return discards && !savesFile;
}

/**
 * `^name() {` / `^function name {` — a function defined in THIS script.
 * `_selfReportingFunction` reads its body to decide whether `name … ||
 * true` is a swallow or the author keeping `set -e` from aborting a check
 * that has already printed its own verdict (AlecRae.com health-check.sh:
 * `check_tcp … || true` where `check_tcp` calls `check_fail` on the miss).
 */
const FUNCTION_DEF_RE = /^\s*(?:function\s+([A-Za-z_][\w-]*)\s*(?:\(\s*\))?|([A-Za-z_][\w-]*)\s*\(\s*\))\s*\{?\s*$/;
/** A body line that puts the outcome in front of the reader. */
const REPORTS_OUTCOME_RE = /\b(?:echo|printf|logger)\b|\blog(?:_\w+)?\b|\b\w+_(?:fail|failed|warn|error|pass|ok)\b|>&2/;

/** A line `set +e` cannot hide a failure on: structure, a literal assignment, a builtin that only prints or declares. */
function isTrivialShell(body, raw = body) {
  // An assignment whose RAW value runs no command (`H="${HOME:-}"`; the masked
  // copy blanks quotes, so a `$(...)` inside them is only visible on the raw line).
  if (/^\s*(?:export\s+|local\s+|readonly\s+)?[A-Za-z_]\w*=/.test(raw) && !/\$\(|`/.test(raw)) return true;
  // ...or one whose substitution only reads local facts (`mktemp -d`, `uname -m`, `dirname`).
  if (/^\s*(?:export\s+|local\s+|readonly\s+)?[A-Za-z_]\w*=["']?\$\(\s*(?:mktemp|uname|dirname|basename|pwd|date|id|hostname|cat|command\s+-v)\b[^()]*\)["']?\s*$/.test(raw)) return true;
  if (/^for\b.*;\s*do$/.test(body)) return true; // a loop header runs nothing itself
  if (/^(?:case\b.*\bin|\})/.test(body) || /^[A-Za-z_][\w-]*\s*\(\s*\)\s*\{/.test(body)) return true;
  if (/^mapfile\b[^<]*<<</.test(raw.trim())) return true; // here-string into an array: no command runs
  if (/^[^()]*\)\s*[A-Za-z_]\w*=[^;]*;;\s*$/.test(raw.trim())) return true; // `x86_64) arch=amd64 ;;`
  if (/^(?:fi|done|then|else|do|esac|\{|\}|;;);?$/.test(body)) return true;
  if (/^[A-Za-z_][\w-]*\s*\(\s*\)\s*\{?$/.test(body) || /^function\s+\S+/.test(body)) return true;
  if (/^(?:export\s+|local\s+|readonly\s+)?[A-Za-z_]\w*=(?!.*(?:\$\(|`))\S*$/.test(body)) return true;
  if (/^(?:echo|printf|set|shift|unset|trap|exit|return|:|true|false|sleep|cat|ls|head|tail|wc|umask|chmod|chown|touch|command|test)\b/.test(body)) return true;
  if (/^\[\[?\s/.test(body) || isForceRemove(body)) return true;
  return /^[^\s)]+\)$/.test(body); // case pattern
}

const DEVNULL_SWALLOW_RE = /2>\s*\/dev\/null\s*\|\|\s*true\b/;
const DEVNULL_SWALLOW_RE_G = new RegExp(DEVNULL_SWALLOW_RE.source, 'g');

/**
 * `2>/dev/null || true` INSIDE a command substitution whose value is consumed
 * (Tallrig 2026-11-21: `verdict.sh "$(sed -n 's/^rc=//p' "$out/run.env"
 * 2>/dev/null || true)"`). There `|| true` cannot change the outer command's
 * control flow: the empty value is the signal the consumer handles. (Without
 * `|| true` a bare `x=$(cmd)` would abort under `set -e`; we accept that the
 * author chose to tolerate the failure, because the read has no effect.)
 * ACCEPTED RESIDUAL: an empty value flowing into a destructive consumer
 * (`rm -rf "$DIR/$(cat name 2>/dev/null || true)"`) is a different defect that
 * this rule does not judge. Quiet only when BOTH hold:
 *   1. the substitution is an argument, an assignment value or a test operand
 *      -- not a command of its own (`$(cmd || true)` alone runs its output);
 *   2. every command inside it is read-only, in a form recognised positively
 *      (SAFE_OPTIONS below: command, subcommand and option allow-lists): a
 *      mutating command's failure hidden in a substitution is still hidden
 *      (`$(rm -rf d 2>/dev/null || true)`, `$(systemctl reset-failed u ...)`).
 * A substitution spanning lines, an unresolvable head (`$cmd`) and a redirect
 * to a file all keep firing.
 */
// Read-only means "only in forms we positively recognise". Each listed command
// has an explicit allow-list of options (short letters, whole long options, or
// `--name=` prefixes). ANY other option -- an unknown `-x`, a `--long`, a GNU
// abbreviation (`sort --out=f`), a `--opt=value` not listed -- makes the swallow
// fire. Positional arguments stay allowed: these commands only read them
// (uniq's second operand is its output file, so uniq takes at most one).
// The lists come from the real Tallrig lines plus plainly inert flags.
const opt = (short = '', long = [], extra = []) => ({ short, long, extra });
const NUM = /^-\d+$/;
const GREP_COUNT = /^-(?:m\d+|[ABC]\d+)$/; // `grep -m1`, `-A3`: a count, never a path
const SAFE_OPTIONS = {
  cat: opt('nA'), grep: opt('iEFqnvwxcoslHherRPazm', [], [GREP_COUNT]), egrep: opt('iqnvwxcoslHhe', [], [GREP_COUNT]), fgrep: opt('iqnvwxcoslHhe', [], [GREP_COUNT]),
  rg: opt('iFqnvwxcl'), head: opt('', [], [NUM, /^-[nc]\d+$/, /^-[nc]$/]), tail: opt('', [], [NUM, /^-[nc]\d+$/, /^-[nc]$/]),
  cut: opt('s', [], [/^-[dfcb]\S*$/]), tr: opt('dscC'), wc: opt('lwcmL'),
  sort: opt('nruVfh', ['--numeric-sort', '--reverse', '--unique'], [/^-[kt]\S*$/]), uniq: opt('cdiu'),
  ls: opt('lah1dtr'), df: opt('hkP'), free: opt('hmk'), uptime: opt(), stat: opt('cfL'), readlink: opt('f'),
  basename: opt('a'), dirname: opt(), jq: opt('rcensRS', ['--raw-output', '--compact-output', '--exit-status', '--arg', '--argjson', '--slurp', '--null-input']),
  echo: opt('neE'), printf: opt(), pwd: opt('PL'), id: opt('ugGnrp'), whoami: opt(), uname: opt('asnrmpv'),
  nproc: opt(), which: opt('a'), dig: opt('46xtqp'),
  test: opt('zndfesrwxLhpSbcugkOGNt', [], [/^-(?:nt|ot|ef|eq|ne|lt|le|gt|ge)$/]),
  '[': opt('zndfesrwxLhpSbcugkOGNt', [], [/^-(?:nt|ot|ef|eq|ne|lt|le|gt|ge)$/]),
  find: opt('', [], [/^-(?:name|iname|type|maxdepth|mindepth|mtime|mmin|size|path|print|print0|prune|empty|newer|a|o|not)$/]),
  'systemctl show': opt('pq', ['--value', '--no-pager', '--quiet', '--property=']),
  'systemctl status': opt('q', ['--no-pager', '--quiet']),
  'systemctl is-active': opt('q', ['--quiet']), 'systemctl is-enabled': opt('q', ['--quiet']), 'systemctl is-failed': opt('q', ['--quiet']),
  'git rev-parse': opt('q', ['--is-inside-work-tree', '--show-toplevel', '--short', '--short=', '--abbrev-ref', '--verify', '--git-dir', '--quiet']),
  'git describe': opt('', ['--tags', '--always', '--abbrev=']),
  'git log': opt('', ['--oneline', '--format='], [NUM]),
  'git status': opt('sb', ['--porcelain', '--short', '--branch']),
  'git diff': opt('', ['--stat', '--name-only', '--name-status', '--quiet', '--exit-code', '--shortstat', '--numstat', '--cached', '--staged']),
  'git show': opt('s', ['--stat', '--format=', '--name-only', '--no-patch']),
  'git ls-remote': opt('q', ['--heads', '--tags', '--exit-code']),
  'docker ps': opt('aq', ['--format', '--filter', '--filter=', '--format=', '--no-trunc']),
  'docker inspect': opt('f', ['--format', '--format=', '--type=']),
  'docker images': opt('aq', ['--format', '--format=', '--filter', '--filter=', '--no-trunc']),
};
function optionIsSafe(spec, tok) {
  if (tok === '-' || tok === '--') return true;
  if (tok.startsWith('--')) return spec.long.some((l) => (l.endsWith('=') ? tok.startsWith(l) : tok === l));
  if (spec.extra.some((re) => re.test(tok))) return true;
  return /^-[A-Za-z]+$/.test(tok) && [...tok.slice(1)].every((c) => spec.short.includes(c));
}

const SED_SCRIPT_RE = [
  /^s([^\w\\\s])(?:(?!\1)[^\\]|\\.)*\1(?:(?!\1)[^\\]|\\.)*\1[gpI0-9]*$/, // s/a/b/ with flags from gpI0-9 only
  /^\/(?:[^/\\]|\\.)*\/p$/, /^\d+p$/, /^\d+,\d+p$/, /^\$p$/,
];
const STATEMENT_START_RE = /(?:^|[;&|({!]|(?:^|[\s;&|(])(?:then|do|else|elif|if|while|until))\s*$/;

function substitutionSpans(masked) {
  const spans = [];
  const stack = [];
  let backtick = -1;
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === '$' && masked[i + 1] === '(') {
      if (masked[i + 2] === '(') { stack.push(null, null); i += 2; } else { stack.push(i); i += 1; }
    } else if (ch === '(') {
      stack.push(null);
    } else if (ch === ')') {
      const start = stack.pop();
      if (typeof start === 'number') spans.push({ start, inner: start + 2, end: i });
    } else if (ch === '`') {
      if (backtick < 0) backtick = i; else { spans.push({ start: backtick, inner: backtick + 1, end: i }); backtick = -1; }
    }
  }
  return spans;
}


// ARGUMENT POSITIONS. A literal `-x` is judged by the allow-list above; every
// other word is judged by what it can turn into at run time. Per command:
//   operands harmless (no option of the command writes or runs anything, so any
//   operand value is safe): cat readlink basename dirname id wc head tail echo
//   pwd whoami nproc uptime uname free df ls stat cut tr which
//   operands judged by position (NOT in the harmless set): printf test [ -- see
//   dataOperandsSafe below; bash evaluates `-v 'a[$(cmd)]'` and RUNS the cmd.
//   operands NOT harmless (a value starting with `-` could be an option that
//   writes or executes): grep egrep fgrep rg sort uniq jq find dig sed and
//   every git / systemctl / docker subcommand.
// For the second group a word is checkable only when it is a literal, or a
// double-quoted word that is ONE operand and either follows `--` or starts with
// a literal character that is not `-` and not `$` (`"./$f"`, `@"$ns"`).
// Uncheckable, so firing: an unquoted expansion (`$x`, `${x}`, `$@`), ANSI-C
// quoting, a backslash, brace expansion, a glob, a backtick or `$(...)`, and a
// multi-word `"$@"` / `"${a[@]}"`. Recall beats quiet: when unsure, fire.
// sed FILE operands follow the same rule: `"$out/run.env"` fires (a value of
// `-i/tmp/x*` makes it an in-place edit, exec-verified with GNU sed), while
// `"./$f"`, `"/tmp/$f"` and anything after a literal `--` stay quiet.
const HARMLESS_OPERANDS = new Set(['cat', 'readlink', 'basename', 'dirname', 'id', 'wc', 'head', 'tail', 'echo',
  'pwd', 'whoami', 'nproc', 'uptime', 'uname', 'free', 'df', 'ls', 'stat', 'cut', 'tr', 'which']);

/** Split on whitespace outside quotes via the canonical shell AST lexer. */
const shellWords = splitShellWords;

/** What a word can become: { literal } when fully literal, else flags. */
function wordShape(tok) {
  const shape = { literal: '', bad: false, unquotedExpansion: false, quotedExpansion: false, firstExpansion: false, dq: false };
  let q = '';
  let first = true;
  for (let i = 0; i < tok.length; i += 1) {
    const ch = tok[i];
    if (q === "'") { if (ch === "'") q = ''; else { shape.literal += ch; first = false; } continue; }
    if (ch === '\\' && q === '') { shape.bad = true; i += 1; continue; }
    if (ch === '`') { shape.bad = true; continue; }
    if (ch === '$') {
      const nx = tok[i + 1];
      if (nx === "'" || nx === '"' || nx === '(') { shape.bad = true; continue; }
      if (q === '"') {
        shape.quotedExpansion = true;
        if (first) shape.firstExpansion = true;
        if (nx === '@' || /^\{[^}]*\[@\]/.test(tok.slice(i + 1))) shape.bad = true;
      } else shape.unquotedExpansion = true;
      first = false;
      continue;
    }
    if (q === '' && ch === "'") { q = "'"; continue; }
    if (ch === '"') { q = q === '"' ? '' : '"'; shape.dq = true; continue; }
    if (q === '' && /[*?[{]/.test(ch)) shape.bad = true;
    shape.literal += ch;
    first = false;
  }
  return shape;
}

/** Is this word acceptable at an operand position of a command whose operands are not harmless? */
function operandIsCheckable(tok, afterDashDash, pathOk) {
  const sh = wordShape(tok);
  if (sh.bad || sh.unquotedExpansion) return false;
  if (!sh.quotedExpansion) return true; // a fully literal word: any dash was judged as an option already
  if (afterDashDash) return true;
  if (!sh.firstExpansion && !sh.literal.startsWith('-')) return true;
  return pathOk && /^"/.test(tok) && /\//.test(tok);
}

// printf / test / [ : their `-v NAME` (and test's `-R NAME`) evaluate NAME as an
// array subscript, which bash expands arithmetically, so `a[$(cmd)]` RUNS cmd
// (verified bash 5.2). So a runtime-valued word that could BE `-v` (or the
// subscript after it) must fire. By bash's own parsing:
//   printf: options are read only before the FORMAT (the first non-option word,
//     after an optional `--`); every word after the format is data. So the
//     format must not be able to start with `-` (a literal, or a double-quoted
//     word that begins with a literal non-dash character); the rest is free:
//     `printf '%s\n' "$x"` is quiet, `printf $x` / `printf "$x"` fire.
//   test / [ : with the argument count fixed by LITERAL operators, bash never
//     reads a runtime word as an operator: 1 word (string test); `-n|-z|... W`
//     and `! W` (2); `A binop B` and `! -n W` (3); `! A binop B` (4). Any other
//     shape (`-a`/`-o` chains, `[ "$a" "$b" ]`) with a runtime word fires.
const TEST_UNARY = /^-[zndfesrwxLhpSbcugkOGNt]$/;
const TEST_BINARY = new Set(['=', '==', '!=', '<', '>', '-eq', '-ne', '-lt', '-le', '-gt', '-ge', '-nt', '-ot', '-ef']);
function literalOf(w) {
  const sh = wordShape(w);
  return sh.bad || sh.quotedExpansion || sh.unquotedExpansion ? null : sh.literal;
}
function dataOperandsSafe(key, words) {
  if (key === 'printf') {
    const i = words[0] !== undefined && literalOf(words[0]) === '--' ? 1 : 0;
    return words.length <= i || operandIsCheckable(words[i], false, false);
  }
  const w = key === '[' && words[words.length - 1] === ']' ? words.slice(0, -1) : words;
  const L = w.map(literalOf);
  if (w.some((x) => { const sh = wordShape(x); return sh.bad || sh.unquotedExpansion; })) return false; // splits / globs into extra operators
  const bang = L[0] === '!';
  if (w.every((x, k) => L[k] !== null || !x)) return true;
  if (w.length === 1) return true;
  if (w.length === 2) return bang || TEST_UNARY.test(L[0]);
  if (w.length === 3) return TEST_BINARY.has(L[1]) || (bang && TEST_UNARY.test(L[1]));
  return w.length === 4 && bang && TEST_BINARY.has(L[2]);
}

/** Every word of a listed command, judged by position; true when nothing is uncheckable or outside the allow-list. */
function argumentsAreSafe(key, spec, words, pathOk) {
  const positional = key === 'printf' || key === 'test' || key === '['; // judged whole by dataOperandsSafe
  const harmless = positional || HARMLESS_OPERANDS.has(key);
  let afterDashDash = false;
  let skip = 0; // jq --arg NAME VALUE: both words are data, never options
  for (const w of words) {
    if (skip > 0) { skip -= 1; if (wordShape(w).bad) return false; continue; }
    if (key === 'jq' && (w === '--arg' || w === '--argjson')) skip = 2;
    const sh = wordShape(w);
    const literalDash = !sh.bad && !sh.quotedExpansion && !sh.unquotedExpansion && sh.literal.startsWith('-');
    if (!afterDashDash && (literalDash || (!sh.bad && /^["']?-/.test(w)))) {
      if (sh.quotedExpansion || sh.unquotedExpansion || sh.bad) return false;
      if (w.replace(/^["']+|["']+$/g, '') === '--' && !key.startsWith('find')) afterDashDash = true;
      if (!optionIsSafe(spec, sh.literal)) return false;
    } else if (!harmless && !operandIsCheckable(w, afterDashDash, pathOk)) return false;
  }
  return !positional || dataOperandsSafe(key, words);
}

function listedWords(rawSeg) {
  const text = rawSeg.replace(/\d*>\s*\/dev\/null/g, ' ').replace(/(^|\s)\d*<\S*/g, ' ').trim()
    .replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, '');
  const words = shellWords(text);
  if (!words.length) return null;
  const key = SAFE_OPTIONS[words[0]] ? words[0] : `${words[0]} ${words[1] || ''}`;
  return { key, spec: SAFE_OPTIONS[key], rest: words.slice(key.includes(' ') ? 2 : 1), head: words[0] };
}

// sed is read-only only for `sed [-nEr]... 'SCRIPT' [FILE]...` where SCRIPT is a
// fully literal quoted word on the allow-list (no expansion can inject an `e`
// flag or `w FILE`; a double-quoted script with a backslash is not judged).
// GNU sed permutes options, so EVERY later word is judged after unquoting: a
// literal that starts with `-` (`"-i"`, `"-ibak"`, `"--in-place"`, `-s`) fires.
function sedIsReadOnly(rawSeg) {
  const words = shellWords(rawSeg.trim());
  let i = 1;
  while (i < words.length && /^-[nEr]+$/.test(words[i])) i += 1;
  const script = words[i];
  if (script === undefined || !/^["']/.test(script)) return false;
  const ss = wordShape(script);
  if (ss.bad || ss.quotedExpansion || ss.unquotedExpansion || (script[0] === '"' && script.includes('\\'))) return false;
  if (!SED_SCRIPT_RE.some((re) => re.test(ss.literal))) return false;
  let afterDashDash = false;
  return words.slice(i + 1).every((w) => {
    if (!afterDashDash && w === '--') { afterDashDash = true; return true; } // GNU sed honours a literal `--` (exec-verified, ubuntu:24.04)
    const sh = wordShape(w);
    if (sh.bad || sh.unquotedExpansion) return false;
    if (afterDashDash) return true; // every word after `--` is a file operand
    if (sh.literal.startsWith('-')) return sh.literal === '-' && !sh.quotedExpansion;
    return operandIsCheckable(w, false, false); // a word that begins with an expansion could BE `-i...` / `-f...`
  });
}

/** false when this command is a listed one with an argument outside its allow-list or uncheckable; true otherwise. */
function listedOptionsSafe(rawSeg) {
  const lw = listedWords(rawSeg);
  if (!lw || lw.head === 'sed' || !lw.spec) return true;
  return argumentsAreSafe(lw.key, lw.spec, lw.rest, false);
}

function commandIsReadOnly(seg, rawSeg) {
  // Only /dev/null and fd duplication are harmless output redirects; `> file` writes.
  if (/>|<</.test(seg.replace(/\d*>\s*\/dev\/null/g, ' '))) return false;
  const lw = listedWords(rawSeg);
  if (!lw) return true;
  if (lw.head === 'sed') return sedIsReadOnly(rawSeg);
  if (!lw.spec || !argumentsAreSafe(lw.key, lw.spec, lw.rest, false)) return false;
  if (lw.key === 'uniq') return lw.rest.filter((w) => !/^["']?-/.test(w)).length <= 1;
  return true;
}

/** Commands of a substitution body as [masked, raw] pairs; `&` splits, `&&` `&>` `>&` do not. */
function substitutionCommands(body, rawBody) {
  const norm = body.replace(/\d*>&\d*-?|&>>?|&&|\|\||[;|\n`()]|\$\(|&/g, (t) => (t === '&' ? '\0' : /^(?:&>|&>>)$/.test(t) ? t : t.replace(/./g, '\0')).padEnd(t.length, ' '));
  const out = [];
  for (const m of norm.matchAll(/[^\0]+/g)) out.push([body.slice(m.index, m.index + m[0].length), rawBody.slice(m.index, m.index + m[0].length)]);
  return out;
}

/** True when this one swallow at `idx` sits in a consumed substitution of read-only commands. */
function swallowIsConsumedRead(masked, raw, idx, spans, continued) {
  let enclosing = null;
  for (const sp of spans) {
    if (sp.inner <= idx && idx < sp.end && (!enclosing || sp.start > enclosing.start)) enclosing = sp;
  }
  if (!enclosing) return false;
  let before = masked.slice(0, enclosing.start).replace(/["\s]+$/, '');
  if (before === '' ? !continued : STATEMENT_START_RE.test(before)) return false;
  const inner = masked.slice(enclosing.inner, enclosing.end);
  const rawInner = raw.slice(enclosing.inner, enclosing.end);
  // Blank the swallow itself, keeping offsets so each command can be read raw too.
  const body = inner.replace(DEVNULL_SWALLOW_RE_G, (t) => ' '.repeat(t.length));
  const rawBody = rawInner.replace(DEVNULL_SWALLOW_RE_G, (t) => ' '.repeat(t.length));
  return substitutionCommands(body, rawBody).every(([m, r]) => commandIsReadOnly(m, r));
}

/** A swallow inside a substitution whose listed command carries an option outside its allow-list. */
function substitutionOptionsUnsafe(masked, raw) {
  const spans = substitutionSpans(masked);
  for (const m of masked.matchAll(DEVNULL_SWALLOW_RE_G)) {
    let enclosing = null;
    for (const sp of spans) if (sp.inner <= m.index && m.index < sp.end && (!enclosing || sp.start > enclosing.start)) enclosing = sp;
    if (!enclosing) continue;
    const blank = (t) => t.slice(enclosing.inner, enclosing.end).replace(DEVNULL_SWALLOW_RE_G, (x) => ' '.repeat(x.length));
    if (!substitutionCommands(blank(masked), blank(raw)).every(([, r]) => listedOptionsSafe(r))) return true;
  }
  return false;
}

/** Does the line carry a devnull swallow that is NOT a consumed read-only substitution? */
function devnullSwallowSurvives(masked, raw, continued) {
  const spans = substitutionSpans(masked);
  for (const m of masked.matchAll(DEVNULL_SWALLOW_RE_G)) {
    if (!swallowIsConsumedRead(masked, raw, m.index, spans, continued)) return true;
  }
  return false;
}

/**
 * `rm composer.lock || true` / `rm -f dist/stale.map || true`: removing named,
 * literal, repo-relative files so the next step starts fresh. A file that is
 * already gone is the expected case and the only failure `rm` has there, so
 * the guard hides nothing. Narrow on purpose: no recursion (`-r`), no
 * variable, glob, `~`, absolute or `..` path, and the line must carry nothing
 * after the guard but a comment. `rm -rf "$DIR" || true` and the same with a
 * `2>/dev/null` (tests/infra-oracles.test.js) keep firing.
 */
function isLiteralFileRm(codeLine) {
  const m = /^\s*(?:-\s+)?(?:run:\s*)?(?:sudo\s+)?rm((?:\s+-[fiv]+)*)((?:\s+[A-Za-z0-9_][\w./+@%-]*)+)\s*\|\|\s*true\s*$/.exec(codeLine.replace(/\s+#.*$/, ''));
  if (!m) return false;
  return !/\.\./.test(m[2]);
}

/**
 * Teardown by NAME: `wp plugin deactivate x`, `wp plugin uninstall x`, `wp post delete 1`.
 * Removing what may already be gone fails exactly as often as the thing is absent, so the
 * `|| true` hides nothing the script goes on to use (wp-graphql bin/setup-wp-env.sh,
 * install-acf.sh, 2026-11-25). Read on the command words, quoted text blanked. `install`,
 * `activate`, `migrate` and `deploy` are NOT here: they bring state into being.
 */
const TEARDOWN_VERB_RE = /(?:^|[\s;&|(])(?:wp(?:\s+\S+)*?\s+(?:deactivate|uninstall|delete)|(?:[\w.-]+\s+)?(?:deactivate|uninstall))(?=\s|$)/;
/** Work that brings state into being: a swallow after one keeps its severity wherever the line sits. */
const STATE_CREATING_RE = /(?<![A-Za-z])(?:build|tests?|deploy|install|migrate|publish|release|provision|apply|push|compile|bundle|activate|restart|start|make|cargo|pytest|jest|vitest|mvn|gradle|pg_dump|mysqldump|rsync|scp|cp|mv|tar|dd|npm\s+ci|psql|mysql|dropdb|helm\s+(?:upgrade|install)|ansible-playbook|aws\s+s3\s+sync|git\s+(?:merge|rebase|commit)|docker\s+run|curl\b[^|;&\n]*-X\s*(?:POST|PUT|DELETE))(?![A-Za-z])/;
/**
 * Build, test, deploy, install, copy and service-start work. `2>/dev/null || true` after one of
 * these stays an error (hiding stderr never makes a failed deploy harmless); after anything
 * else `devnull-swallow` is a warning. `activate` and `provision` are left to the
 * warning (wp-graphql `wp plugin activate x 2>/dev/null || true`, 2026-11-25).
 */
const BLOCKING_WORK_RE = /(?<![A-Za-z])(?:build|tests?|deploy|install|migrate|publish|release|apply|push|compile|bundle|make|cargo|pytest|jest|vitest|mvn|gradle|pg_dump|mysqldump|rsync|scp|cp|mv|tar|dd|exec|npm\s+ci|psql|mysql|dropdb|helm\s+(?:upgrade|install)|ansible-playbook|aws\s+s3\s+sync|git\s+(?:merge|rebase|commit)|docker\s+run|curl\b[^|;&\n]*-X\s*(?:POST|PUT|DELETE))(?![A-Za-z])|git\s+(?:clone|pull|fetch|checkout|reset)\b|systemctl\s+(?:re)?start\b/;
/** The command without wp-env container names (`tests-cli`, `tests-wordpress`): they are not test runs. */
const workWords = (cmd) => cmd.replace(/\btests?-(?:cli|wordpress|mysql|db)\b/g, ' ');
/** `command -v tool >/dev/null && tool args || true`: use the tool when it is installed. */
const OPTIONAL_TOOL_RE = /^\s*(?:-\s+)?(?:run:\s*)?(?:command\s+-v|which|type(?:\s+-[Pp])?)\s+(["']?)([\w./-]+)\1\s*(?:&>\s*\/dev\/null|>\s*\/dev\/null(?:\s+2>&1)?|2>\s*\/dev\/null)?\s*&&\s*["']?\$?\{?\2\b[^&;|]*(?:&>[^&;|]*)?(?:\|\|\s*true\s*)?$/;
/** A read-only dump of a log or file: the thing a failure path prints before it exits. */
const DIAGNOSTIC_DUMP_RE = /^\s*(?:-\s+)?(?:run:\s*)?(?:(?:cat|tail|head|journalctl|dmesg)\b|(?:"[^"]*"|\S+)\s+(?:container\s+|compose\s+)?logs\b)/;
/**
 * Commands whose only failure, once the thing is gone or already in place, is the case the
 * `|| true` exists for (`kill`/`pkill` stay a warning: tests/bash-safety-teardown.test.js pins it): unmounting what may not be
 * mounted, relabelling a path SELinux may not manage, creating a directory that may exist.
 * Judged on the command head alone, never on a path or a file name.
 */
const IDEMPOTENT_CLEANUP_HEADS = new Set(['umount', 'restorecon', 'chcon']);
const MKDIR_PARENTS_RE = /(?:^|[\s;&|(])mkdir\s+(?:-[A-Za-z]*p[A-Za-z]*|--parents)(?=\s)/;
/** The author's own comment, on this line or in the comment block right above, says this command is optional. */
const OPTIONAL_NOTE_RE = /\b(?:best[- ]effort|optional(?:ly)?|non-?fatal|not (?:critical|fatal|important)|ignore[sd]?\s+(?:the\s+)?(?:failure|errors?)|(?:failure|errors?)\s+(?:is|are)\s+(?:ok|fine|ignored|harmless|expected|tolerated)|safe to ignore|doesn'?t matter)\b/i;
/** Work whose failure matters whatever a comment says: network calls, pushes, infrastructure tools. */
const NEVER_OPTIONAL_RE = /(?<![A-Za-z])(?:curl|wget|git\s+push|docker\s+push|terraform|kubectl|helm|ansible-playbook|npm\s+(?:run|test|publish)|yarn|pnpm|pytest|migrations?)(?![A-Za-z])/;
function hasOptionalNote(lines, idx) {
  const own = /\|\|\s*true\b[^#]*#(.*)$/.exec(lines[idx] || '');
  if (own && OPTIONAL_NOTE_RE.test(own[1])) return true;
  for (let k = idx - 1; k >= Math.max(0, idx - 3); k -= 1) {
    if (!/^\s*(?:-\s+)?#/.test(lines[k] || '')) return false;
    if (OPTIONAL_NOTE_RE.test(lines[k])) return true;
  }
  return false;
}
/** Functions whose whole job is teardown: their body is cleanup scope. */
const CLEANUP_FUNCTION_RE = /^(?:cleanup|clean_up|teardown|tear_down|shutdown|on_exit|atexit|_?cleanup_\w+|\w+_cleanup|\w+_teardown|stop_\w+|kill_\w+)$/i;

const RULES = [
  {
    code: 'pipe-true',
    pattern: /\|\|\s*true\b/,
    severity: 'error',
    swallowGuard: true,
    message: (line) => `"|| true" swallows errors — failures are silently ignored: ${line.trim()}`,
  },
  {
    code: 'devnull-swallow',
    pattern: DEVNULL_SWALLOW_RE,
    // Warning-grade by measurement (go-gitea, wp-graphql, monica holdout, 2026-11-25: 7 of 10
    // were teardown or optional steps, the other 3 are hidden failures worth a look, not a block).
    severity: 'warning',
    swallowGuard: true,
    message: (line) => `"2>/dev/null || true" hides stderr AND swallows exit code — undetectable failure: ${line.trim()}`,
  },
  {
    code: 'semicolon-true',
    pattern: /;\s*true\s*($|;|\n)/,
    severity: 'error',
    message: (line) => `"; true" resets exit code — pipeline failure becomes success: ${line.trim()}`,
  },
  {
    code: 'set-e-disabled',
    pattern: /\bset\s+\+e\b/,
    severity: 'error',
    message: (line) => `"set +e" disables error exit — subsequent failures are swallowed until "set -e" is restored: ${line.trim()}`,
  },
  {
    code: 'devnull-only',
    pattern: /2>\/dev\/null(?!\s*\|\|)/,
    severity: 'warning',
    message: (line) => `"2>/dev/null" hides error messages — debugging production failures becomes much harder: ${line.trim()}`,
  },
  {
    code: 'ignore-exit',
    pattern: /\bignore_errors:\s*yes\b/i,
    severity: 'error',
    message: (line) => `"ignore_errors: yes" (Ansible) swallows task failures: ${line.trim()}`,
  },
];


/**
 * The head command of the pipeline that `|| true` actually guards — i.e. whose
 * exit status is being replaced. Resolved structurally via `src/core/ast-bash.js`.
 * Returns null when it cannot be determined, which is treated as "not tolerant"
 * (fail closed: we would rather report a questionable swallow than miss a real one).
 */
function guardedCommandHead(commandText) {
  const info = extractGuardedCommand(commandText);
  if (!info) return null;
  if (isGrepFilterPipeline(info.stages)) return 'grep';
  if (info.twoWordHead && TOLERANT_EXIT.has(info.twoWordHead)) return info.twoWordHead;
  if (info.threeWordHead && TOLERANT_EXIT.has(info.threeWordHead)) return info.threeWordHead;
  if (info.threeWordHead && TEARDOWN_OR_READONLY.has(info.threeWordHead)) return info.threeWordHead;
  if (info.twoWordHead && TEARDOWN_OR_READONLY.has(info.twoWordHead)) return info.twoWordHead;
  return info.head;
}

function isTolerantSwallow(rawLine) {
  const masked = stripShellLiterals(rawLine);
  // `git diff --output=f` writes a file and `rg --pre cmd` runs one: a failure there is not the tolerated "no match".
  if (/(?:^|\s)--(?:output|pre)\b/.test(masked)) return false;
  const head = guardedCommandHead(rawLine);
  return head !== null && TOLERANT_EXIT.has(head);
}

/**
 * An npm script whose NAME says the step is informational: `coverage`,
 * `test:cov`, `cov:report`. A `|| true` there is the author declaring, in
 * the script's own name, that a coverage run never fails the pipeline — the
 * tests are gated by a script that is not swallowed (nestjs/nest: `"test":
 * "vitest run"` next to `"coverage": "vitest run --coverage ... || true"`,
 * corpus6 2026-09-05). That is worth a warning, not a blocked build.
 *
 * The NAME governs, not the command: `"test": "vitest --coverage || true"`
 * is still the test step going green on red, and stays an error. Segments
 * are split on the separators npm script names use; `recover` and
 * `discovery` do not contain the segment `cov`.
 */
const COVERAGE_SEGMENT_RE = /^(?:cov|coverage)$/i;
function isCoverageScript(name) {
  return String(name).split(/[:_\-.\s]+/).some((s) => COVERAGE_SEGMENT_RE.test(s));
}

/**
 * `VAR=$(cmd) || true` — the exit status is traded for the OUTPUT. Under
 * `set -e` (GitHub Actions' default `bash -e`) a failing assignment aborts
 * the step, so the `|| true` is what lets the next lines read `$VAR` at all.
 * Matched on masked code so a quoted string cannot look like an assignment.
 */
// Both placements of the `|| true` — after the substitution and inside it
// (`origin_url=$(git remote get-url "$R" 2>/dev/null || true)`, ktor's
// switch-base-branch.sh:133) — trade the exit status for the output.
const CAPTURE_SWALLOW_RE = /^\s*(?:export\s+|local\s+)?([A-Za-z_][A-Za-z0-9_]*)="?\$\((?:.*\)"?\s*\|\|\s*true\b|.*\|\|\s*true\s*\))/;

/**
 * A shell-option probe: `shopt -u patsub_replacement 2>/dev/null || true`,
 * `set -o pipefail || true`. Older shells lack the option, so the toggle is
 * feature-detected on purpose; the exit status carries nothing the script
 * can act on. Exempt ONLY when the whole statement is the toggle: anything
 * chained after it, or any other command, keeps its finding.
 */
const SHELL_OPTION_PROBE_RE = /^\s*(?:shopt\s+-[su]q?\s+[\w]+(?:\s+[\w]+)*|set\s+[-+]o\s+\w+)\s*(?:(?:2>|&>|>)\s*\/dev\/null(?:\s+2>&1)?\s*)?\|\|\s*true\s*$/;

class BashSafetyModule extends BaseModule {
  constructor() { super('bashSafety', 'Bash / Shell Error-Swallow Detector'); }

  async run(result, config) {
    const root = config.projectRoot;

    // One shared walk for both kinds (KI #104) — it replaced a private glob
    // whose exclude test also matched ancestor segments of the project path.
    const { scripts, others: yaml } = collectShellScripts(this, root, YAML_EXTS);

    // Shell scripts
    for (const file of scripts) {
      this._scanFile(file, repoRelative(root, file), result, 'shell');
    }

    // CI YAML — extract run: blocks
    for (const file of yaml) {
      this._scanFile(file, repoRelative(root, file), result, 'yaml');
    }

    // package.json scripts
    const pkgFile = path.join(root, 'package.json');
    if (fs.existsSync(pkgFile)) {
      this._scanPackageJson(pkgFile, result);
    }

    if (result.checks.length === 0 || result.checks.every(c => c.passed)) {
      result.addCheck('bash-safety-clean', true, { severity: 'info', fix: 'No error-swallowing patterns found in shell scripts or CI workflows' });
    }
  }

  /**
   * An apostrophe inside a double-quoted `${VAR:?msg}` opens a single-quoted
   * string in bash 5.1 and 5.2 (not in dash) that runs to the next `'` in the
   * file; `bash -n` accepts the file when the swallowed text balances.
   */
  _reportParamApostrophes(content, lines, rel, result) {
    let hits;
    try {
      hits = shellParamQuote.findApostropheInParamExpansion(content);
    } catch (err) {
      // Never a silent clean: say this file was not checked for this rule.
      result.addCheck(`bash-safety:apostrophe-in-param-expansion:not-checked:${rel}`, false, {
        severity: 'info',
        notChecked: true,
        file: rel,
        ...failureDetails(`apostrophe-in-param-expansion not checked for ${rel}.`, err),
      });
      return;
    }
    for (const hit of hits) {
      if (SWALLOW_OK.test(lines[hit.line - 1] || '') || SWALLOW_OK.test(lines[hit.line - 2] || '')) continue;
      const range = hit.swallowedTo === null
        ? 'runs to the end of the file (bash stops with "unexpected EOF")'
        : hit.swallowedTo === hit.line
          ? 'closes on the same line, so the text between the two apostrophes is not expanded'
          : `swallows lines ${hit.line}-${hit.swallowedTo} (they never run, and bash -n can still accept the file)`;
      const message = `apostrophe inside a double-quoted parameter expansion (${hit.expansion}) opens a single-quoted string in bash 5.1/5.2 (dash keeps it literal); it ${range}`;
      result.addCheck(`bash-safety:apostrophe-in-param-expansion:${rel}:${hit.line}`, false, {
        severity: 'error',
        file: rel,
        line: hit.line,
        message,
        fix: `${rel}:${hit.line} — ${message}\nFix: remove the apostrophe from the message (write "Lets Encrypt"), or move the message out of the expansion.`,
      });
    }
  }

  _scanFile(file, rel, result, mode) {
    let content;
    try { content = fs.readFileSync(file, 'utf8'); } catch { return; }

    const lines = content.split(/\r?\n/);
    if (mode === 'shell') this._reportParamApostrophes(content, lines, rel, result);
    const astRulesByLine = new Map();
    if (mode === 'shell') {
      const fileAst = parseBashScript(content);
      for (const sw of fileAst.errorSwallows) {
        if (sw.kind === 'or-colon' || sw.kind === 'devnull-or-colon') continue;
        if (!astRulesByLine.has(sw.line)) astRulesByLine.set(sw.line, new Set());
        astRulesByLine.get(sw.line).add(sw.ruleCode);
      }
    }
    const trapLines = mode === 'shell' ? this._trapHandlerLines(lines) : new Set();
    const cleanupLines = this._cleanupFunctionLines(lines);
    const tempVars = new Set();
    for (const l of lines) {
      const m = /^\s*(?:local\s+|export\s+)?([A-Za-z_]\w*)=["']?\$\(\s*mktemp\b/.exec(l) || /^\s*(?:local\s+|export\s+)?([A-Za-z_]\w*)=["']?`\s*mktemp\b/.exec(l);
      if (m) tempVars.add(m[1]);
    }
    lines.forEach((rawLine, idx) => {
      const lineNum = idx + 1;

      // Check for suppression comment on the same line or the line above
      const prevLine = idx > 0 ? lines[idx - 1] : '';
      if (SWALLOW_OK.test(rawLine) || SWALLOW_OK.test(prevLine)) return;

      // For YAML, only scan inside run: blocks
      if (mode === 'yaml' && !this._isInRunBlock(lines, idx)) return;

      // Match against CODE only — a comment or a quoted string that happens to
      // contain "|| true" is documentation, not a swallowed error.
      const codeLine = stripShellLiterals(rawLine);
      let lineRuleCodes;
      if (mode === 'shell') {
        lineRuleCodes = astRulesByLine.get(lineNum) || new Set();
      } else {
        const yamlShell = rawLine.replace(/^\s*(?:-\s+)?run:\s*[|>]?\s*/, '');
        const lineAst = parseBashScript(yamlShell, { startLine: lineNum });
        lineRuleCodes = new Set(
          lineAst.errorSwallows
            .filter((sw) => sw.kind !== 'or-colon' && sw.kind !== 'devnull-or-colon')
            .map((sw) => sw.ruleCode),
        );
      }

      for (const rule of RULES) {
        const matched = rule.code === 'ignore-exit'
          ? rule.pattern.test(codeLine)
          : lineRuleCodes.has(rule.code);
        if (!matched) continue;
        const optionsUnsafe = rule.code === 'devnull-swallow' && substitutionOptionsUnsafe(codeLine, rawLine);
        if (rule.swallowGuard && !optionsUnsafe && (isTolerantSwallow(rawLine) || isTolerantSwallow(this._continuedCommand(lines, idx)))) continue;
        if (rule.swallowGuard && isOptionalEnvSeed(this._continuedCommand(lines, idx))) continue;
        // `2>/dev/null || true` is reported once, as devnull-swallow — the
        // same line under pipe-true too doubled every such finding.
        if (rule.code === 'pipe-true' && DEVNULL_SWALLOW_RE.test(codeLine)) continue;
        if (rule.code === 'pipe-true' && isLiteralFileRm(codeLine)) continue;
        if ((rule.code === 'pipe-true' || rule.code === 'devnull-swallow') && SHELL_OPTION_PROBE_RE.test(codeLine)) continue;
        if (rule.code === 'devnull-swallow' && !devnullSwallowSurvives(codeLine, rawLine, idx > 0 && /\\\s*$/.test(lines[idx - 1]))) continue;
        if (rule.swallowGuard && this._quietSwallow(lines, idx, codeLine, cleanupLines)) continue;
        if (rule.code === 'set-e-disabled' && this._errexitHandled(lines, idx, mode)) continue;

        // `message` + rel path + line are what the finding registry, the
        // confidence scorer and the PR comment consume — this module used
        // to emit only `fix` with an absolute path, which surfaced as
        // `message: null` findings (2026-08-18 audit residue).
        const inspected = rule.swallowGuard && this._capturedForInspection(lines, idx, mode);
        const tested = !inspected && rule.swallowGuard && this._outcomeTestedBelow(lines, idx, mode);
        // GT-13 (issue #771): a `|| true` on a best-effort CI step (upload,
        // artifact, cache, comment, notify, coverage, report, telemetry,
        // badge...) is a warning, not a blocked build — UNLESS the guarded
        // line is itself the command that runs tests/build/the gate, which
        // always stays blocking regardless of the step's name.
        const bestEffort = !inspected && !tested && rule.swallowGuard && mode === 'yaml'
          && !GATE_COMMAND_RE.test(codeLine)
          && this._isBestEffortStep(lines, idx);
        // GT-13 (issue #771), the two shell shapes from AlecRae's scripts:
        // a metadata-only command (chmod/chown/chgrp/touch) whose failure
        // changes nothing the script goes on to do, and a function defined
        // in this file that prints its own verdict before returning non-zero.
        const guardedHead = rule.swallowGuard && !inspected && !tested && !bestEffort
          ? guardedCommandHead(codeLine) : null;
        const metadataOnly = guardedHead !== null && METADATA_ONLY_CMDS.has(guardedHead);
        // Head read from the whole `\`-continued command, so a `|| true` on
        // a continuation line is judged by the command it belongs to.
        const contHead = rule.swallowGuard && !inspected && !tested && !bestEffort && !metadataOnly
          ? guardedCommandHead(this._continuedCommand(lines, idx)) : null;
        const teardown = contHead !== null && TEARDOWN_OR_READONLY.has(contHead);
        const notifyOnly = rule.swallowGuard && !inspected && !tested && !bestEffort && !metadataOnly && !teardown
          && discardedHttpCall(this._continuedCommand(lines, idx));
        const selfReporting = guardedHead !== null && !metadataOnly && !teardown && !notifyOnly && this._selfReportingFunction(lines, guardedHead);
        // Housekeeping the script cannot act on if it fails: anything inside a
        // `trap` handler (cleanup must not abort cleanup), stopping a service
        // that may already be down, a value compared on the same line, a
        // bookkeeping append to a results file.
        const housekeeping = (inspected || tested || bestEffort || metadataOnly || teardown || notifyOnly || selfReporting)
          ? null : this._housekeepingReason(rawLine, this._continuedCommand(lines, idx), trapLines.has(idx), tempVars);
        // devnull-swallow is warning-grade except after build/test/deploy/install/copy work.
        const baseSeverity = rule.code === 'devnull-swallow' && BLOCKING_WORK_RE.test(workWords(this._continuedCommand(lines, idx))) ? 'error' : rule.severity;
        const downgraded = inspected || tested || bestEffort || metadataOnly || teardown || notifyOnly || selfReporting || housekeeping !== null;
        result.addCheck(`bash-safety:${rule.code}:${rel}:${lineNum}`, false, {
          severity: downgraded ? 'warning' : baseSeverity,
          file: rel,
          line: lineNum,
          message: rule.message(rawLine)
            + (inspected ? ' — the captured output is read below; make sure an empty result on failure is not treated as success' : '')
            + (tested ? ' — the outcome is tested on the next line; make sure that test covers the failure, not only the happy path' : '')
            + (bestEffort ? ' — step name/id marks this as best-effort CI plumbing (upload/artifact/cache/coverage/notify/report/...); it does not gate the build' : '')
            + (metadataOnly ? ` — ${guardedHead} only changes file metadata; a failure leaves the script's data and control flow unchanged, so this is best-effort, not a swallowed error` : '')
            + (teardown ? ` — ${contHead} removes or only reads something; a failure leaves nothing the script goes on to rely on` : '')
            + (notifyOnly ? ' — an HTTP call whose response is discarded (a ping or event post); the script reads nothing from it, so a failure changes nothing that follows' : '')
            + (housekeeping !== null ? ` — ${housekeeping}` : '')
            + (selfReporting ? ` — ${guardedHead} is defined in this file and prints its own verdict before returning non-zero; the "|| true" keeps set -e from aborting the remaining checks` : ''),
          fix: `${rel}:${lineNum} — ${rule.message(rawLine)}\nFix: handle the error explicitly or add "# gatetest:swallow-ok reason=\\"<reason>\\"" if intentional.`,
        });
      }
    });
  }

  /**
   * Index of the line where the status of the command spanning `start..end`
   * would be read: the next real line, or -- when the command sits inside an
   * if/for/case block opened after `setLine` -- the line after that block
   * closes, or a `$?`/`PIPESTATUS` line inside it. -1 when there is none.
   */
  _statusReadLine(lines, setLine, start, end) {
    const OPEN = /^\s*(?:if|case|for|while|until)\b/;
    const CLOSE = /^\s*(?:fi|done|esac)\b/;
    const real = (n) => { const l = stripShellLiterals(lines[n] || ''); return l.trim() && !/^\s*#/.test(l); };
    let enclosing = 0;
    for (let n = setLine + 1; n < start; n += 1) {
      const l = stripShellLiterals(lines[n] || '');
      if (OPEN.test(l)) enclosing += 1;
      else if (CLOSE.test(l)) enclosing -= 1;
    }
    let rel = 0;
    for (let n = end + 1; n < lines.length; n += 1) {
      if (!real(n)) continue;
      const l = stripShellLiterals(lines[n]);
      if (/^\s*(?:else|elif\b.*|\})\s*;?\s*(?:then)?$/.test(l)) continue;
      if (CLOSE.test(l)) {
        rel -= 1;
        if (enclosing > 0 && rel === -1) {
          let m = n + 1;
          while (m < lines.length && !real(m)) m += 1;
          return m;
        }
        continue;
      }
      if (rel === 0 && (enclosing === 0 || /\$\?|\bPIPESTATUS\b/.test(lines[n]))) return n;
      if (OPEN.test(l)) rel += 1;
    }
    return lines.length;
  }

  /** Names of functions defined in this script whose body contains `exit`. */
  _exitingFunctions(lines) {
    const out = new Set();
    lines.forEach((raw, i) => {
      const m = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*(?:\(\s*\))?\s*\{/.exec(raw);
      if (!m || !/\(\s*\)|function\s/.test(raw)) return;
      const indent = raw.match(/^\s*/)[0].length;
      for (let j = i; j < lines.length && j < i + 40; j += 1) {
        if (/\bexit\b/.test(stripShellLiterals(lines[j]))) { out.add(m[1]); break; }
        if (j > i && /^\s*\}/.test(lines[j]) && lines[j].match(/^\s*/)[0].length <= indent) break;
      }
    });
    return out;
  }

  /** Why a swallow on this line is housekeeping rather than a hidden failure; null when it is not. */
  _housekeepingReason(rawLine, command, inTrap, tempVars = new Set()) {
    if (isForceRemove(command)) {
      if (inTrap && !removesTempPath(rawLine, tempVars)) return 'rm -f of a non-temp path inside a trap handler: confirm the path is disposable and that leaving it behind is safe';
      return 'rm -f is idempotent removal: the file may already be gone and nothing downstream relies on it';
    }
    // In a trap only TEARDOWN is exempt; `deploy_prod || true` or `pg_dump || true`
    // in a handler is still a hidden failure and keeps its severity.
    if (inTrap && TRAP_TEARDOWN_HEADS.has(guardedCommandHead(command) || '')) return 'inside a trap handler: teardown that fails must not abort the rest of the cleanup';
    if (SERVICE_STOP_RE.test(command) || SERVICE_STOP_RE.test(rawLine)) return 'stopping a service that may already be down; a failure leaves nothing the script relies on';
    if (COMPARED_SUBSTITUTION_RE.test(rawLine)) return 'the substitution\'s output is compared on this line, so the outcome is tested';
    if (APPEND_WRITE_RE.test(rawLine.replace(/\|\|\s*true\b.*$/, ''))) return 'a bookkeeping write of a line the script printed itself; nothing downstream reads it back as a result';
    return null;
  }

  /**
   * Line indexes that run inside a `trap` handler: an inline `trap '...' EXIT`
   * line, and the body of every function a `trap name SIGNAL` registers.
   */
  _trapHandlerLines(lines) {
    const out = new Set();
    const names = new Set();
    lines.forEach((raw, i) => {
      if (!/^\s*trap\s/.test(stripShellLiterals(raw))) return;
      out.add(i);
      const m = /^\s*trap\s+(?:--\s+)?(['"]?)([A-Za-z_][\w-]*)\1\s+(?:EXIT|ERR|INT|TERM|HUP|QUIT|0)\b/.exec(raw);
      if (m) names.add(m[2]);
    });
    lines.forEach((raw, i) => {
      const m = raw.match(FUNCTION_DEF_RE);
      if (!m || !names.has(m[1] || m[2])) return;
      const defIndent = raw.match(/^\s*/)[0].length;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() && lines[j].match(/^\s*/)[0].length <= defIndent && /^\s*\}/.test(lines[j])) break;
        out.add(j);
      }
    });
    return out;
  }

  /** Body lines of functions named like teardown (`cleanup`, `teardown`, `stop_server`): cleanup scope. */
  _cleanupFunctionLines(lines) {
    const out = new Set();
    lines.forEach((raw, i) => {
      const m = raw.match(FUNCTION_DEF_RE);
      if (!m || !CLEANUP_FUNCTION_RE.test(m[1] || m[2])) return;
      const defIndent = raw.match(/^\s*/)[0].length;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() && lines[j].match(/^\s*/)[0].length <= defIndent && /^\s*\}/.test(lines[j])) break;
        out.add(j);
      }
    });
    return out;
  }

  /**
   * A swallow that is not a hidden failure at all, judged on this command's own evidence
   * (every shape comes from a real file, wp-graphql / go-gitea / caddy holdout 2026-11-25):
   *  - an optional tool: `command -v restorecon && restorecon -v x || true`;
   *  - teardown by name (`wp plugin deactivate`, `uninstall`, `wp post delete`) that creates nothing;
   *  - anything but build/test/deploy/install/copy work inside a function named for teardown;
   *  - a log or file dumped to stderr on a path whose next statement is `exit N` / `return N`;
   *  - a helper this file defines that counts its own failures into a counter the script exits on
   *    (`run_test ... || true` keeping set -e alive so the summary can report them all).
   * Build, test, deploy, install and copy commands never reach a return true here.
   */
  _quietSwallow(lines, idx, codeLine, cleanupLines) {
    const cont = this._continuedCommand(lines, idx);
    // One optional tool, one command: no second `&&`/`;` step, and not build/test/deploy/state work.
    if (OPTIONAL_TOOL_RE.test(cont) && !STATE_CREATING_RE.test(workWords(cont)) && !BLOCKING_WORK_RE.test(workWords(cont))) return true;
    if (TEARDOWN_VERB_RE.test(cont) && !STATE_CREATING_RE.test(workWords(cont))) return true;
    const work = workWords(cont);
    const ownHead = guardedCommandHead(cont);
    if ((IDEMPOTENT_CLEANUP_HEADS.has(ownHead) || (ownHead === 'mkdir' && MKDIR_PARENTS_RE.test(cont))) && !STATE_CREATING_RE.test(work)) return true;
    if (hasOptionalNote(lines, idx) && !STATE_CREATING_RE.test(work) && !BLOCKING_WORK_RE.test(work) && !NEVER_OPTIONAL_RE.test(work)) return true;
    if (cleanupLines.has(idx) && !STATE_CREATING_RE.test(workWords(cont))) return true;
    if (DIAGNOSTIC_DUMP_RE.test(cont) && />&2\b/.test(cont) && this._failsNext(lines, idx)) return true;
    const head = guardedCommandHead(cont);
    return head !== null && this._countsFailures(lines, head);
  }

  /** Is the next code line `exit N` / `return N` with N non-zero? */
  _failsNext(lines, idx) {
    for (let i = idx + 1; i < lines.length && i <= idx + 3; i += 1) {
      const code = stripShellLiterals(lines[i]).trim();
      if (!code || code.startsWith('#')) continue;
      return /^(?:exit|return)\s+[1-9]\d*\b/.test(code);
    }
    return false;
  }

  /**
   * `head` is a function this file defines whose body (or a function it calls) increments a
   * failure counter, and the file later exits non-zero on a counter: `log_error() { FAILED=$((FAILED + 1)); }`
   * then `if [ $FAILED -gt 0 ]; then exit 1; fi`. The `|| true` only keeps errexit from
   * stopping the remaining checks; the failure reaches the exit status.
   */
  _countsFailures(lines, head) {
    if (!/^[A-Za-z_][\w-]*$/.test(head)) return false;
    const COUNTER_RE = /\b([A-Za-z_]\w*)=\$\(\(\s*\1\s*\+\s*1\s*\)\)|\(\(\s*\+*([A-Za-z_]\w*)\s*(?:\+\+|\+=\s*1)|\blet\s+\w+\+\+/;
    const bodyOf = (name) => {
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(FUNCTION_DEF_RE);
        if (!m || (m[1] || m[2]) !== name) continue;
        const defIndent = lines[i].match(/^\s*/)[0].length;
        const body = [];
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].trim() && lines[j].match(/^\s*/)[0].length <= defIndent && /^\s*\}/.test(lines[j])) break;
          body.push(stripShellLiterals(lines[j]));
        }
        return body;
      }
      return null;
    };
    const body = bodyOf(head);
    if (!body) return false;
    const counts = (b) => b.some((l) => COUNTER_RE.test(l));
    const callees = body.flatMap((l) => (l.match(/[A-Za-z_][\w-]*/g) || [])).filter((w) => w !== head);
    const increments = counts(body) || [...new Set(callees)].some((w) => { const b = bodyOf(w); return b && counts(b); });
    return increments && lines.some((l) => /^\s*(?:exit\s+(?:[1-9]|\$)|.*\bexit\s+1\b)/.test(stripShellLiterals(l)));
  }

  /** The command ending at `idx`, joined back across `\` line continuations, literals stripped. */
  _continuedCommand(lines, idx) {
    let start = idx;
    while (start > 0 && /\\\s*$/.test(lines[start - 1]) && idx - start < 12) start -= 1;
    return lines.slice(start, idx + 1).map((l) => stripShellLiterals(l).replace(/\\\s*$/, ' ')).join(' ')
      .replace(/^\s*(?:-\s+)?(?:run:\s*\|?\s*)?/, '');
  }

  _scanPackageJson(file, result) {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }

    const scripts = pkg.scripts || {};
    for (const [name, cmd] of Object.entries(scripts)) {
      if (typeof cmd !== 'string') continue;
      const scriptAst = parseBashScript(cmd);
      const scriptRuleCodes = new Set(
        scriptAst.errorSwallows
          .filter((sw) => sw.kind !== 'or-colon' && sw.kind !== 'devnull-or-colon')
          .map((sw) => sw.ruleCode),
      );
      for (const rule of RULES) {
        const matched = rule.code === 'ignore-exit'
          ? rule.pattern.test(stripShellLiterals(cmd))
          : scriptRuleCodes.has(rule.code);
        if (matched) {
          if (rule.swallowGuard && isTolerantSwallow(cmd)) continue;
          if (rule.swallowGuard && isOptionalEnvSeed(stripShellLiterals(cmd))) continue;
          const coverage = rule.swallowGuard && isCoverageScript(name);
          result.addCheck(`bash-safety:${rule.code}:package.json:${name}`, false, {
            severity: coverage ? 'warning' : rule.severity,
            file: 'package.json',
            message: `scripts.${name}: ${rule.message(cmd)}` + (coverage ? ' — a coverage step declared non-fatal by its name; keep the tests gated by a script that is not swallowed' : ''),
            fix: `package.json scripts.${name} — ${rule.message(cmd)}\nFix: handle the error or remove the swallow pattern.`,
          });
        }
      }
    }
  }

  /**
   * The step's own exit status is a captured one: `rc=$?` after the work, then `exit $rc`
   * before the step or script ends (caddy ci.yml: `set +e`, the remote test run through a
   * heredoc, `test_result=$?`, `exit $test_result`). `rc=$?` with no `exit $rc` does not
   * qualify. ACCEPTED RESIDUAL: a failure of an earlier command in the region that the
   * captured status does not cover is not reported.
   */
  _statusReraised(lines, idx, mode) {
    const captured = new Set();
    for (let i = idx + 1; i < lines.length; i++) {
      if (mode === 'yaml' && /^\s*-\s+(name|uses|run|id|if|with|env):/.test(lines[i])) break;
      const raw = lines[i];
      const cap = /^\s*([A-Za-z_]\w*)=\$\?\s*$/.exec(raw);
      if (cap) captured.add(cap[1]);
      const ex = /^\s*exit\s+"?\$\{?([A-Za-z_]\w*)\}?"?\s*$/.exec(raw);
      if (ex && captured.has(ex[1])) return true;
    }
    return false;
  }

  /** A comment directly above `set +e` that says the region is best-effort by design. */
  _declaredBestEffort(lines, idx) {
    for (let i = idx - 1; i >= 0 && i >= idx - 3; i--) {
      const t = lines[i].trim();
      if (!t) continue;
      if (!t.startsWith('#')) return false;
      if (/best[- ]effort|don'?t abort|do not abort|failures? (?:are|is) (?:ok|fine|ignored|tolerated)/i.test(t)) return true;
    }
    return false;
  }

  /**
   * `set +e` is only a swallow when nothing downstream looks at the exit code.
   * The legitimate pattern — used by every retry/report step in this repo —
   * is: disable errexit, run, capture `$?`, then re-raise it (`exit $code`,
   * `echo "exit_code=$?" >> $GITHUB_OUTPUT`) or restore `set -e`.
   *
   * `$?` is matched against the RAW line because it is usually inside double
   * quotes; `set -e` is matched against masked code so that a COMMENT saying
   * "remember to set -e" cannot buy an exemption.
   */
  _errexitHandled(lines, idx, mode) {
    // The region `set +e` governs: the lines after it up to the `set -e` that
    // restores errexit (or the end of the script / YAML step). Every command in
    // it must be handled by ITS OWN line or the line after: a `$?` read, a
    // `|| { ... }` / `|| exit`, or a condition (`if ! cmd`). An unrelated `$?`
    // forty lines on, or a `|| {` on some other command, handles nothing here.
    // A call to a function this file defines that exits on failure is its own handling.
    if (this._statusReraised(lines, idx, mode) || this._declaredBestEffort(lines, idx)) return true;
    const exiting = this._exitingFunctions(lines);
    const inStep = (n) => !(mode === 'yaml' && /^\s*-\s+(name|uses|run|id|if|with|env):/.test(lines[n]));
    for (let i = idx + 1; i < lines.length && inStep(i);) {
      const masked = stripShellLiterals(lines[i] || '');
      if (parseBashScript(lines[i] || '').setFlags.some((f) => f.enablesErrexit)) return true;
      const body = masked.trim();
      if (!body || body.startsWith('#') || isTrivialShell(body, lines[i])) { i += 1; continue; }
      let end = i;
      while (end + 1 < lines.length && /\\\s*$/.test(lines[end])) end += 1;
      const text = lines.slice(i, end + 1).join(' ');
      const maskedCmd = stripShellLiterals(text);
      // The status is read on the next real line, or -- for a command inside an
      // if/else -- on the first real line after that block closes
      // (`PIPE_RC=("${PIPESTATUS[@]}")` after `fi`). Blank, comment and
      // `else`/`fi` lines do not separate a command from the read.
      const next = this._statusReadLine(lines, idx, i, end);
      const orExiting = [...exiting].some((fn) => new RegExp(`\\|\\|\\s*${fn}\\b`).test(maskedCmd));
      const handled = orExiting || exiting.has((body.match(/^[A-Za-z_][\w-]*/) || [''])[0])
        || /\$\?/.test(text)
        || /\|\|\s*(?:\{|exit\b|return\b)/.test(maskedCmd)
        || /^\s*(?:(?:\}\s*)?el)?(?:if|while|until)\s/.test(maskedCmd)
        || /^\s*!\s/.test(maskedCmd)
        || (next < lines.length && /\$\?|\bPIPESTATUS\b/.test(lines[next]));
      if (!handled) return false;
      i = end + 1;
    }
    return true;
  }

  /**
   * Is this line `VAR=$(cmd) || true` with `$VAR` read on a later line of the
   * same block? Then the exit code was swallowed on purpose so the output
   * could be inspected — trpc's `OUTPUT=$(intent stale --json 2>&1) || true`
   * followed by `echo "$OUTPUT" | node -e ...` (.github/workflows/
   * check-skills.yml:44, corpus6 2026-09-05). Downgraded, not exempted: if
   * the command dies, `$VAR` is empty and a naive reader calls that clean,
   * which is exactly Doctrine §1's shape — so the customer is still told.
   *
   * `$VAR` is matched against RAW lines because it is usually quoted; the
   * assignment is matched against masked code. Stops at the next YAML step.
   */
  _capturedForInspection(lines, idx, mode) {
    const m = CAPTURE_SWALLOW_RE.exec(stripShellLiterals(lines[idx]));
    if (!m) return false;
    const ref = new RegExp(`\\$\\{?${m[1]}\\b`);
    const limit = Math.min(lines.length, idx + 60);
    for (let i = idx + 1; i < limit; i++) {
      if (mode === 'yaml' && /^\s*-\s+(name|uses|run|id|if|with|env):/.test(lines[i])) break;
      if (ref.test(lines[i])) return true;
    }
    return false;
  }

  /**
   * Is the swallowed command's OUTCOME tested within the next three code
   * lines — `[ -d "$DIR/.git" ]`, `test -f …`, `$?`? Then the exit code was
   * swallowed so the script could decide on the artefact instead: our own
   * integrations/husky/pre-push:88 — `git clone … 2>/dev/null || true`
   * followed by `if [ ! -d "$GATETEST_CACHE/.git" ]; then … exit 0`
   * (surfaced the day bashSafety learned to open extensionless hooks, KI
   * #106, 2026-09-05). Downgraded, not exempted, for the same reason as
   * `_capturedForInspection`: the rule cannot see whether the test covers
   * the failure. Blank lines and comments do not count toward the three.
   */
  _outcomeTestedBelow(lines, idx, mode) {
    let seen = 0;
    for (let i = idx + 1; i < lines.length && seen < 3; i++) {
      const raw = lines[i];
      if (mode === 'yaml' && /^\s*-\s+(name|uses|run|id|if|with|env):/.test(raw)) break;
      const code = stripShellLiterals(raw).trim();
      if (!code) continue;
      seen++;
      if (OUTCOME_TEST_RE.test(code)) return true;
    }
    return false;
  }

  /**
   * The YAML `run:` key line that owns line `idx` — `idx` itself when it IS
   * the `run:` line (single-line `run: cmd` or the `run: |` header), or the
   * `run:` line above when `idx` is a content line inside its block scalar.
   * Mirrors `_isInRunBlock`'s upward walk but returns the line index instead
   * of a boolean, so callers can inspect the step that OWNS the block.
   */
  _runKeyLineIndex(lines, idx) {
    const cur = lines[idx] || '';
    if (!cur.trim()) return null;
    if (RUN_KEY_RE.test(cur)) return idx;
    let minIndent = cur.match(/^\s*/)[0].length;
    for (let i = idx - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.trim()) continue;
      const indent = l.match(/^\s*/)[0].length;
      if (indent >= minIndent) continue;
      minIndent = indent;
      if (RUN_KEY_RE.test(l)) return /^\s*(?:-\s+)?run:\s*[|>]/.test(l) ? i : null;
      if (YAML_STRUCTURAL_RE.test(l)) return null;
    }
    return null;
  }

  /**
   * The `name:`/`id:` text of the YAML step that owns the run: line at
   * `idx` — walked back to the step's own `- ` boundary in the `steps:`
   * list. A step is:
   *   - name: Upload coverage
   *     id: cov
   *     run: npx codecov || true
   * `name:`/`id:` are siblings of `run:` at the step's field indent; a
   * shallower line or the step's own `- ` opener ends the search. Returns
   * '' when `run:` itself opens the step (`- run: cmd` — nothing can
   * precede it in the same step) or when idx isn't inside a run: block.
   */
  _stepLabel(lines, idx) {
    const runIdx = this._runKeyLineIndex(lines, idx);
    if (runIdx === null) return '';
    const cur = lines[runIdx];
    if (/^\s*-\s+/.test(cur)) return ''; // run: opens the step — no name/id before it
    const fieldIndent = cur.match(/^(\s*)/)[0].length;
    let label = '';
    for (let i = runIdx - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.trim()) continue;
      const d = l.match(/^(\s*)-\s+/);
      const indent = d ? d[0].length : l.match(/^(\s*)/)[0].length;
      if (indent > fieldIndent) continue;  // content of an earlier multi-line field
      if (indent < fieldIndent) break;     // stepped out of this step entirely
      const m = l.match(/^\s*(?:-\s+)?(?:name|id)\s*:\s*(.+)$/);
      if (m) label += ` ${m[1].trim().replace(/^['"]|['"]$/g, '')}`;
      if (d) break; // this line opened the step — nothing further back is ours
    }
    return label.trim();
  }

  _isBestEffortStep(lines, idx) {
    return BEST_EFFORT_STEP_RE.test(this._stepLabel(lines, idx));
  }

  /**
   * `head` is a function defined in this file whose body reports its own
   * outcome (echo, printf, log_…, check_fail, `>&2`) — so `head … || true` is
   * the author keeping `set -e` alive after a check that has already told
   * the reader it failed, not a failure hidden from them. A function whose
   * body only runs commands (`deploy() { ssh box git pull; }`) reports
   * nothing, and `deploy || true` stays the swallow it is. The body is read
   * up to the closing `}` at the definition's own indent; a definition
   * without a body in this file (sourced from elsewhere) is not trusted.
   */
  _selfReportingFunction(lines, head) {
    if (!/^[A-Za-z_][\w-]*$/.test(head)) return false;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(FUNCTION_DEF_RE);
      if (!m || (m[1] || m[2]) !== head) continue;
      const defIndent = lines[i].match(/^\s*/)[0].length;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (!l.trim()) continue;
        if (l.match(/^\s*/)[0].length <= defIndent && /^\s*\}/.test(l)) return false;
        if (REPORTS_OUTCOME_RE.test(stripShellLiterals(l))) return true;
      }
      return false;
    }
    return false;
  }

  _isInRunBlock(lines, idx) {
    // A `run:` block scalar (`run: |`, `run: >`) owns every following line
    // indented deeper than the `run:` key. Walk upward through lines at least
    // as deep as the shallowest line seen so far: a shell line shallower than
    // us (the `if` our `echo` sits in) is still ours; a YAML key or list item
    // shallower than us ends the block — it is `run:` or it is something else.
    //
    // Until 2026-09-05 the walk broke at the first line above that began
    // with a word character, so only the FIRST command of every multi-line
    // run block was scanned; a `|| true` on line two of a step was never
    // seen (this repo's dogfood workflow had two, and its own `ci.yml` was
    // read as clean). Doctrine §1 — the rule reported nothing and looked
    // like a pass.
    const cur = lines[idx] || '';
    if (!cur.trim()) return false;
    if (RUN_KEY_RE.test(cur)) return true;          // `run: cmd || true` on one line
    let minIndent = cur.match(/^\s*/)[0].length;
    for (let i = idx - 1; i >= 0; i--) {
      const l = lines[i];
      if (!l.trim()) continue;
      const indent = l.match(/^\s*/)[0].length;
      if (indent >= minIndent) continue;
      minIndent = indent;
      if (RUN_KEY_RE.test(l)) return /^\s*(?:-\s+)?run:\s*[|>]/.test(l);
      if (YAML_STRUCTURAL_RE.test(l)) return false;   // a shallower key that is not `run:`
    }
    return false;
  }
}

module.exports = BashSafetyModule;
