/**
 * Rollback Honesty Module — verifies that "rollback on failure" branches in
 * deploy scripts are structurally different from the failing deploy.
 * Catches: rollbacks that re-run the same broken health check, rollbacks that
 * use the same artifact/SHA as the failing deploy, and rollbacks that silently
 * "succeed" while production stays broken.
 */

const BaseModule = require('./base-module');
const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
// One tokeniser for shell commands (Doctrine 4): src/core/shell-commands.js.
const { shellView, commandOf, unwrap, isInert, notifies } = require('../core/shell-commands');

// Patterns that indicate a rollback branch
const ROLLBACK_MARKERS  = /rollback|revert|restore|fallback|previous|prev_sha|PREV_SHA|prev_version/i;
const ON_FAILURE        = /on[-_]?failure|if.*fail|catch|ROLLBACK/i;

// Health check patterns
const HEALTH_CHECK_RE   = /curl\s+.*(?:health|ping|ready|status)|wget\s+.*(?:health|ping|ready|status)/i;

// Same artifact/SHA patterns — rollback should use PREV_SHA not CURRENT/HEAD
const SAME_SHA_PATTERN  = /git\s+reset\s+--hard\s+(?:HEAD|CURRENT|LATEST|\$(?:CURRENT_SHA|NEW_SHA|SHA))/i;
const DIFF_SHA_PATTERN  = /git\s+reset\s+--hard\s+\$(?:PREV|PREVIOUS|OLD|LAST|BEFORE)_?SHA/i;

// Prose runbooks, not executable code — this module's block-extraction is a
// shell-syntax heuristic (brace/if/fi depth) with no equivalent in English,
// so a doc is out of scope; only real scripts/workflows have a rollback
// BRANCH to structurally compare against the main deploy branch.
const DOC_EXT_RE = /\.(md|mdx|rst|txt|adoc)$/i;

// ─── announce-without-act ──────────────────────────────────────────────────
// A branch that ANNOUNCES a DEPLOY rollback in printed text must, in the same
// failure branch, contain something that can change deployed state. The test is
// inverted: a branch is announce-ONLY when everything else in it is inert
// (print, notify, true, sleep, exit, read-only commands: src/core/shell-commands.js
// `isInert`). An unknown command (`./deploy.sh`, `fly deploy`, `ansible-playbook`,
// a function call) counts as an action: the rule's job is to catch the
// print-only lie with high precision, not to certify a rollback.
//
// What announces: "rolled back", "rolling back", "rollback complete/done/ok", and
// revert/restore ONLY beside a deploy noun ("reverted to the previous release",
// "restoring the last known good build"). "reverting to default config", "reverted
// the login change" and "restored the previous cache layer" are not deploy
// rollbacks. A database restore ("restored the database", "restore complete")
// announces only in a failure branch. "manual rollback required", "NOT rolled
// back" and "see the rollback runbook" are not claims.
//
// Cost: the file is indexed ONCE (one pass over its lines with a block stack:
// every line's branch, every function's extent; one tokenisation of the whole
// text), so judging an announcement is O(its branch), memoised per command; a
// file nested deeper than MAX_DEPTH blocks, or whose judging would exceed
// WORK_BUDGET command visits, is reported NOT CHECKED rather than scanned.
const DEPLOY_NOUN = '(?:release|deploy(?:ment)?|versions?|builds?|images?|commit|sha|known[- ]good|snapshot|backup)';
const ANNOUNCE_RE = new RegExp(`\\b(?:rolled[\\s-]*back|rolling[\\s-]*back|rollback\\s+(?:complete|completed|successful|succeeded|done|finished|ok)|(?:revert(?:ed|ing)|restor(?:ed|ing))\\b[^.\\n]{0,40}\\b${DEPLOY_NOUN}s?\\b)`, 'i');
const DB_RESTORE_RE = /\b(?:restor(?:ed|ing|e)\b[^.\n]{0,40}\b(?:database|db)s?\b|restore\s+(?:complete|completed|successful|done|finished|ok))/i;
const NEGATED_RE = /\b(?:not|no|never|cannot|can't|couldn't|unable|failed\s+to|manual(?:ly)?|skip(?:ped)?|without|please|should|must)\b/i;
// A database transaction the ENGINE rolled back on error ("the failing migration
// is named above and its transaction rolled back", scripts/deploy/deploy-on-box.sh)
// reports why a step failed. Exempt only as database wording: a deploy noun
// directly before it ("deploy transaction rolled back") still announces.
const DB_TRANSACTION_RE = /(?<!\b(?:deploy(?:ment)?|release|versions?|builds?|images?)\s+)\b(?:transactions?|txns?)\s+(?:was\s+|is\s+|were\s+|has\s+been\s+)?rolled[\s-]*back\b/gi;
const SUCCESS_CLAIM_RE = /\b(?:success(?:ful(?:ly)?)?|succeeded|complete[d]?|done|finished|ok)\b/i;
const FAILURE_OPEN_RE = /(?:\bif\s+!|\$\?|-ne\s+0|fail|error|\|\|)/i;
const PRINT_COMMANDS = new Set(['echo', 'printf', 'log', 'info', 'warn', 'say', 'notice', 'logger']);
const FUNC_DEF_RE = /^\s*(?:function\s+([\w-]+)\s*(?:\(\s*\))?|([\w-]+)\s*\(\s*\))\s*\{/;
const ROLLBACK_FUNC_RE = /rollback|revert/i;
const SUBCOMMAND_TOOLS = new Set('git systemctl service docker podman kubectl helm pm2 supervisorctl npm yarn pnpm fly flyctl heroku vercel aws gcloud'.split(' '));
const MAX_LIES_PER_FILE = 25;   // announce-without-action findings listed per file; the rest are counted in one summary
const MAX_DEPTH = 200;          // nested open blocks before a file is called pathological
const WORK_BUDGET = 3000000;     // command visits per file

// A leaf command as a short, SAFE label: its name and a plain subcommand word,
// never its other arguments (those can hold URLs, passwords or tokens).
function labelOf(leaf, functions) {
  if (functions && functions.has(leaf.name)) return `${leaf.name}()`;
  const sub = SUBCOMMAND_TOOLS.has(leaf.name) ? leaf.args.find((a) => /^[a-z][a-z-]{1,19}$/.test(a)) : null;
  return sub ? `${leaf.name} ${sub}` : leaf.name;
}

// `NAME=value` assignments with a literal value, so `MSG="rolled back"; echo "$MSG"` resolves.
function variablesOf(cmds) {
  const vars = new Map();
  for (const cmd of cmds) {
    const w = cmd.words.find((x) => !/^(?:export|local|readonly|declare)$/.test(x));
    const m = w && /^([A-Za-z_]\w*)=(.*)$/.exec(w);
    if (m && !/[$`]/.test(m[2])) vars.set(m[1], m[2]);
  }
  return vars;
}

// The text an announcing command prints (an echo, a notification), else null.
function printedText(cmd, vars) {
  const leaf = unwrap(cmd)[0];
  if (!leaf || !(PRINT_COMMANDS.has(leaf.name) || notifies(leaf))) return null;
  return leaf.args.join(' ').replace(/\$\{?(\w+)\}?/g, (m, k) => (vars.has(k) ? vars.get(k) : m)).replace(DB_TRANSACTION_RE, 'transaction');
}

// `{ text, weak }` when the printed text announces a deploy rollback. `weak` =
// a database restore, which counts only in a failure branch.
function announcement(cmd, vars) {
  const text = printedText(cmd, vars);
  if (text === null || NEGATED_RE.test(text)) return null;
  if (ANNOUNCE_RE.test(text)) return { text, weak: false };
  return DB_RESTORE_RE.test(text) ? { text, weak: true } : null;
}

const BLOCK_TOKEN_RE = /(?:^|[\s;&|(])(if|then|elif|else|fi|case|esac|while|until|for|do|done|\{|\})(?=$|[\s;&|)])|;;&|;&|;;/g;
const OPENERS = new Set(['if', 'case', 'while', 'until', 'for', '{']);
const CLOSERS = new Set(['fi', 'esac', 'done', '}']);

// A line reduced to its shell structure: quoted text, comments and ${...}
// expansions removed, so a keyword inside an echo never opens a block.
function blockTokens(line) {
  const masked = line
    .replace(/\$\{\{.*?\}\}|\$\{[^}]*\}/g, 'X')
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""')
    .replace(/(^|\s)#.*$/, '$1');
  const out = [];
  const re = new RegExp(BLOCK_TOKEN_RE.source, 'g');
  let m;
  while ((m = re.exec(masked)) !== null) out.push(m[1] || ';;');
  return out;
}

/**
 * ONE pass over the lines with a block stack. Returns, for every line, the
 * branch it sits in (`segAt[i]`: `{ kind, open, start, end, branch }`, or null at
 * top level) and every function's extent (`funcs`, `funcAt[i]`). `tooDeep` is set
 * when blocks nest deeper than MAX_DEPTH (a pathological file).
 */
function indexLines(lines, inDoc) {
  const segAt = new Array(lines.length).fill(null);
  const funcAt = new Int32Array(lines.length).fill(-1);
  const funcs = [];
  const stack = [];
  const open = [];
  const newSeg = (kind, openLine, start, branch, parent) => { const s = { kind, open: openLine, start, end: -1, branch, parent }; open.push(s); return s; };
  for (let i = 0; i < lines.length; i++) {
    const toks = inDoc.has(i) ? [] : blockTokens(lines[i]);
    let recorded = false;
    for (const t of toks) {
      const top = stack[stack.length - 1];
      const structural = OPENERS.has(t) || CLOSERS.has(t);
      // A trailing `;;` ends the arm the line's commands belong to: record before it applies.
      if ((structural || t === ';;') && !recorded) { segAt[i] = top ? top.seg : null; recorded = true; }
      if (OPENERS.has(t)) {
        if (stack.length >= MAX_DEPTH) return { tooDeep: true };
        const frame = { seg: newSeg(t, i, i, 'then', top ? top.seg : null), func: -1 };
        const def = t === '{' ? FUNC_DEF_RE.exec(lines[i]) : null;
        if (def) { frame.func = funcs.length; funcs.push({ name: def[1] || def[2], start: i, end: lines.length - 1 }); }
        stack.push(frame);
      } else if (CLOSERS.has(t)) {
        const frame = stack.pop();
        if (frame) { frame.seg.end = i; if (frame.func >= 0) funcs[frame.func].end = i; }
      } else if (top && t === 'then') top.seg.start = i;
      else if (top && (t === 'else' || t === 'elif')) { top.seg.end = i - 1; top.seg = newSeg(top.seg.kind, top.seg.open, i, 'else', top.seg.parent); }
      else if (top && t === ';;') { top.seg.end = i; top.seg = newSeg(top.seg.kind, top.seg.open, i + 1, 'else', top.seg.parent); }
    }
    if (!recorded) segAt[i] = stack.length ? stack[stack.length - 1].seg : null;
  }
  for (const s of open) if (s.end < 0) s.end = lines.length - 1;
  funcs.forEach((f, k) => { for (let i = f.start; i <= f.end; i++) funcAt[i] = k; });
  return { segAt, funcs, funcAt, tooDeep: false };
}

const YAML_BREAK_RE = /^\s*(?:-\s+)?(?:name|uses|if|with|env|id)\s*:/;
// Top level: the run of lines around `idx` up to a blank line (or YAML key).
function paragraph(lines, idx, yaml) {
  const stop = (l) => l.trim() === '' || (yaml && YAML_BREAK_RE.test(l));
  let a = idx;
  let b = idx;
  while (a > 0 && idx - a < 20 && !stop(lines[a - 1])) a--;
  while (b < lines.length - 1 && b - idx < 20 && !stop(lines[b + 1])) b++;
  return [a, b];
}

// For every command: the first and last command of its logical line (commands
// joined by `;` `&&` `||` `|`, not by a newline), computed once.
function lineGroups(cmds) {
  const first = new Int32Array(cmds.length);
  const last = new Int32Array(cmds.length);
  let start = 0;
  for (let i = 0; i < cmds.length; i++) {
    if (i === 0 || cmds[i].sep === '\n' || cmds[i].sep === '') start = i;
    first[i] = start;
  }
  let end = cmds.length - 1;
  for (let i = cmds.length - 1; i >= 0; i--) {
    if (i === cmds.length - 1 || cmds[i + 1].sep === '\n' || cmds[i + 1].sep === '') end = i;
    last[i] = end;
  }
  return { first, last };
}

const CHAIN_REACH = 200; // commands looked at either side of an announcement on one logical line

// The commands in the SAME branch as the announcement `cmds[i]` when it follows
// `||`, `&&`, `;` or `then` on one line: that line's chain from the last `||`
// (or `then`/`else`) boundary, or from the `{` of the group it is in. null when
// it starts its own line (use the block).
function chainOf(cmds, i, groups) {
  if (groups.first[i] === i) return null;
  const first = Math.max(groups.first[i], i - CHAIN_REACH);
  let end = Math.min(groups.last[i], i + CHAIN_REACH);
  for (let k = i + 1; k <= end; k++) if (cmds[k].sep === ';;') { end = k - 1; break; } // the next `case` arm is not this branch
  let open = -1;
  for (let k = i - 1, depth = 0; k >= first && open < 0; k--) {
    if (cmds[k].words[0] === '}') depth++;
    else if (cmds[k].words[0] === '{') { if (depth === 0) open = k; else depth--; }
  }
  let start = open >= 0 ? open : i;
  // A '||' starts the failure branch, EXCEPT when what follows it only swallows the failure (`|| true`, `|| :`) or the
  // announcement is its own statement after a ';' (`git checkout prev || true; echo "rolled back"`): then the
  // command before the '||' is part of the same rollback.
  const fresh = cmds[i].sep === ';';
  const boundary = (c) => c.sep === '||' && !fresh && !/^(?:true|:)$/.test((commandOf(c) || {}).name);
  while (open < 0 && start > first && !boundary(cmds[start]) && cmds[start].sep !== ')' && cmds[start].sep !== ';;' && !/^(?:then|else|elif|do)$/.test(cmds[start].words[0])) start--;
  return cmds.slice(start, end + 1);
}

// Index of the first command on line >= `line` (1-based); cmds are in line order.
function lowerBound(cmds, line) {
  let lo = 0;
  let hi = cmds.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cmds[mid].line < line) lo = mid + 1; else hi = mid; }
  return lo;
}

// Commands of lines [a, b] (0-based) from the file's ONE tokenisation, minus the
// `if`/`elif` CONDITION on the first line: `if ! node migrate.js; then` tests, it
// does not roll back.
function branchCommands(cmds, a, b) {
  const from = lowerBound(cmds, a + 1);
  const to = lowerBound(cmds, b + 2);
  const slice = cmds.slice(from, to);
  const t = slice.findIndex((c) => /^(?:then|else|do)$/.test(c.words[0]));
  return t >= 0 && slice[t].line === a + 1 ? slice.slice(t) : slice;
}

// Commands inside an `if <literally false>` branch never run: `if false`,
// `if ! true`, `if [ 0 -eq 1 ]`, one-line or multi-line, also when the
// announcement sits after the `fi`.
const FALSE_COND_RE = /^(?:false|\/(?:usr\/)?bin\/false|! true|\[\[? (?:0 -eq 1|1 -eq 0|1 -gt 1) \]\]?|test (?:0 -eq 1|1 -eq 0))$/;
function deadCommands(cmds) {
  const dead = new Set();
  const stack = [];
  for (const cmd of cmds) {
    const w = cmd.words;
    if (w[0] === 'if') stack.push({ dead: FALSE_COND_RE.test(w.slice(1).join(' ')) });
    else if (w[0] === 'elif' && stack.length) stack[stack.length - 1].dead = FALSE_COND_RE.test(w.slice(1).join(' '));
    else if (w[0] === 'else' && stack.length) stack[stack.length - 1].dead = false;
    else if (w[0] === 'fi') stack.pop();
    else if (stack.some((f) => f.dead)) dead.add(cmd);
  }
  return dead;
}

const SUCCESS_ARM_RE = /^(?:ok|okay|success|succeeded|pass|passed|healthy|green|up|0|200|true|yes|done)$/i;

// Is this `case` arm a SUCCESS arm (`ok)`, `0)`, `healthy)`)? Judged on the alternatives of its pattern list.
function armIsSuccess(cmds, seg) {
  const names = [];
  for (let k = lowerBound(cmds, seg.start + 1); k < cmds.length && cmds[k].line <= seg.end + 1; k++) {
    if (cmds[k].pattern) names.push(cmds[k].words[cmds[k].words.length - 1]);
    else if (names.length) break;
  }
  return names.length > 0 && names.every((n) => SUCCESS_ARM_RE.test(n));
}

// A branch that is part of the failure path: a `case` arm that is not a success arm, or an
// `if` whose condition says failure.
function onFailurePath(cmds, lines, p) {
  return (p.kind === 'case' && !armIsSuccess(cmds, p)) || (p.kind === 'if' && FAILURE_OPEN_RE.test(lines[p.open]));
}

// The commands of lines [a, b] that sit DIRECTLY in branch `p`: not in a block nested inside it
// (an unrelated `if` that closed before the announcement ran only conditionally).
function directCommands(cmds, index, p, a, b) {
  return branchCommands(cmds, a, b).filter((c) => index.segAt[c.line - 1] === p);
}

// Commands that ran earlier in every enclosing branch on the failure path. Climbs the
// whole chain, so a nested case inherits from every outer arm. `self` is the line of an
// announcement that shares its line with the branch's own earlier commands (a one-line
// arm `a) echo "rolled back" ;;`, `if [ -n "$T" ]; then echo ...; fi`): the lines of `seg`
// before it count too. `-1` when `seg` is the announcement's own branch already read in full.
function inheritedCommands(cmds, lines, index, seg, self) {
  const out = [];
  if (!seg) return out;
  if (self > seg.start && onFailurePath(cmds, lines, seg)) out.push(...directCommands(cmds, index, seg, seg.start, self - 1));
  let child = seg;
  for (let p = seg.parent; p; p = p.parent) {
    if (onFailurePath(cmds, lines, p) && child.open > p.start) out.unshift(...directCommands(cmds, index, p, p.start, child.open - 1));
    child = p;
  }
  return out;
}

// Local shell functions of the file as a lookup the inert test can follow (one level).
function functionTable(funcs, cmds) {
  const table = new Map();
  funcs.forEach((f) => { if (!table.has(f.name)) table.set(f.name, f); });
  const bodies = new Map();
  const body = (f) => bodyCommands(cmds, f);
  return {
    has: (n) => table.has(n),
    get: (n) => { if (!bodies.has(n)) bodies.set(n, body(table.get(n))); return bodies.get(n); },
    active: new Set(),
  };
}

// A function's commands: its lines, minus the header word(s) naming it.
function bodyCommands(cmds, f) {
  const slice = cmds.slice(lowerBound(cmds, f.start + 1), lowerBound(cmds, f.end + 2));
  return slice.length && slice[0].line === f.start + 1 && slice[0].words[0] === f.name ? slice.slice(1) : slice;
}

// Every rollback "unit" in a script: each rollback()/revert() function, and each
// announcement outside one, with the commands of its own branch. `notChecked`
// carries the reason when the file is too deep or too costly to judge.
function rollbackUnits(content, yaml, budget = WORK_BUDGET) {
  // YAML block scalars are dedented and their here-documents found per block (shellView).
  const { lines, cmds, inDoc } = shellView(content, yaml);
  const index = indexLines(lines, inDoc); // here-document bodies are text, not structure
  if (index.tooDeep) return { units: [], notChecked: `blocks nest deeper than ${MAX_DEPTH} levels` };
  const vars = variablesOf(cmds);
  const dead = deadCommands(cmds);
  const functions = functionTable(index.funcs, cmds);
  const groups = lineGroups(cmds);
  const fnUnits = new Map();
  const units = [];
  const seen = new Set();
  let work = 0;
  for (let i = 0; i < cmds.length; i++) {
    const cmd = cmds[i];
    const ann = announcement(cmd, vars);
    if (ann === null) continue;
    const idx = cmd.line - 1;
    const k = index.funcAt[idx];
    if (k >= 0 && ROLLBACK_FUNC_RE.test(index.funcs[k].name)) {
      const f = index.funcs[k];
      if (!fnUnits.has(k)) fnUnits.set(k, { name: f.name, start: f.start, end: f.end, line: null, text: '' });
      const fu = fnUnits.get(k);
      fu.line = fu.line || cmd.line;
      fu.text = fu.text || ann.text;
      continue;
    }
    const chain = chainOf(cmds, i, groups);
    const base = index.segAt[idx];
    const seg = chain ? null : base;
    const failure = chain ? chain.some((c) => c.sep === '||') : !!seg && (seg.branch === 'else' || FAILURE_OPEN_RE.test(lines[seg.open]));
    if (ann.weak && !failure && !FAILURE_OPEN_RE.test(ann.text)) continue;
    const [a, b] = chain ? [idx, idx] : (seg ? [seg.start, seg.end] : paragraph(lines, idx, yaml));
    const key = chain ? `c${i}` : `b${a}-${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let own = chain || branchCommands(cmds, a, b);
    // Nested inside a FAILURE branch or a `case` arm (`if [ "$DEPLOY_FAILED" = 1 ]; then <rollback>; if rb_ok; then
    // notify "rollback succeeded"; fi; fi`; `fail) git checkout x; case ... echo "rolled back"`): what each enclosing
    // branch did BEFORE this one began is part of the same rollback. What runs after it, or in a sibling arm, is not.
    const inherited = inheritedCommands(cmds, lines, index, chain ? base : seg, chain ? idx : -1);
    if (inherited.length > 0) own = inherited.concat(own);
    work += own.length;
    if (work > budget) return { units: [], notChecked: 'judging its rollback branches would exceed the work limit for one file' };
    const head = chain ? null : FUNC_DEF_RE.exec(lines[a] || '');
    units.push({ line: cmd.line, label: 'rollback branch', text: ann.text, dead: dead.has(cmd), self: head ? (head[1] || head[2]) : undefined, cmds: own });
  }
  for (const [k, fu] of fnUnits) {
    units.push({ line: fu.start + 1, label: `${fu.name}()`, announced: fu.line, text: fu.text, self: fu.name, cmds: bodyCommands(cmds, index.funcs[k]) });
  }
  const withUnit = new Set([...fnUnits.values()].map((u) => u.start));
  for (const f of index.funcs) {
    if (!ROLLBACK_FUNC_RE.test(f.name) || withUnit.has(f.start)) continue;
    units.push({ line: f.start + 1, label: `${f.name}()`, announced: null, text: '', self: f.name, cmds: bodyCommands(cmds, f) });
  }
  return { units, functions, dead };
}

const LABELS = new WeakMap();
// The non-inert leaf commands of one command (memoised: the same command is
// judged by every branch window that contains it).
function leafLabels(cmd, functions) {
  const memo = functions.active.size === 0;
  if (memo && LABELS.has(cmd)) return LABELS.get(cmd);
  const out = [];
  for (const leaf of unwrap(cmd)) {
    if (!functions.active.has(leaf.name) && !isInert(leaf, functions)) out.push(labelOf(leaf, functions));
  }
  if (memo) LABELS.set(cmd, out);
  return out;
}

// What a unit's branch can change: leaf commands that are not inert, split into
// those whose failure is swallowed (`cmd || true`) and the rest.
function judgeUnit(u, functions, dead) {
  const real = [];
  const swallowed = [];
  if (u.dead) return { real, swallowed };
  if (u.self) functions.active.add(u.self);
  const unitCmds = u.cmds;
  for (let i = 0; i < unitCmds.length; i++) {
    const cmd = unitCmds[i];
    if (dead.has(cmd)) continue;
    if (cmd.pattern) continue; // a `case` pattern (`fail)`, `0)`, `a|b)`), not a command
    const labels = leafLabels(cmd, functions);
    if (labels.length === 0) continue;
    const next = unitCmds[i + 1];
    const nc = next && (next.sep === '||' || next.sep === ';') ? commandOf(next) : null;
    // `|| true`, `|| :` and `|| echo ...` swallow the failure; `|| exit 1` does not.
    const swallows = !!nc && (/^(?:true|:)$/.test(nc.name) || (next.sep === '||' && PRINT_COMMANDS.has(nc.name)));
    const target = swallows ? swallowed : real;
    for (let j = 0; j < labels.length; j++) target.push(labels[j]);
  }
  if (u.self) functions.active.delete(u.self);
  return { real, swallowed };
}

// A URL as it may be printed: no userinfo, no query, no fragment.
function safeUrl(u) {
  return String(u).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1').replace(/[?#].*$/, '');
}

class RollbackHonestyModule extends BaseModule {
  constructor() {
    super('rollbackHonesty', 'Rollback Honesty Checker');
    this._workBudget = WORK_BUDGET; // command visits per file; a test lowers it
  }

  async run(result, config) {
    const root = config.projectRoot;
    const deployFiles = this._findDeployFiles(root);

    if (deployFiles.length === 0) {
      // Nothing of this kind here: NOT APPLICABLE (not "not checked": that is
      // reserved for something we could not look at). Same shape as
      // origin/fix/not-checked-one-definition so the two merge cleanly.
      result.addCheck('rollback-no-deploy-scripts', true, { severity: 'info', notApplicable: true, message: 'No deploy scripts found — nothing to validate', fix: 'No deploy scripts found — nothing to validate' });
      return;
    }

    let foundRollback = false;
    const notExamined = [];

    for (const file of deployFiles) {
      const rel = repoRelative(root, file);
      const r = this._analyzeScript(file, rel, result);
      if (r.found) foundRollback = true;
      if (!r.examined) notExamined.push(rel);
    }

    if (notExamined.length > 0) {
      // Something was there to look at and we could not: the summary says so, and
      // there is NO "none found" pass for the files we did not read.
      result.addCheck('rollback-not-examined', true, {
        severity: 'info',
        notChecked: true,
        message: `${deployFiles.length - notExamined.length} of ${deployFiles.length} deploy script(s) examined, ${notExamined.length} not examined: ${notExamined.slice(0, 10).join(', ')}${notExamined.length > 10 ? ' and more' : ''}`,
      });
    } else if (!foundRollback) {
      result.addCheck('rollback-none-found', true, { severity: 'info', fix: `Read ${deployFiles.length} deploy script(s); none announces or performs a rollback` });
    }
  }

  _analyzeScript(file, rel, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf8'); } catch { return { found: false, examined: false }; /* error-ok — an unreadable script is reported as not examined */ }
    const units = this._checkUnits(content, file, rel, result);
    if (units === null) return { found: false, examined: false };
    return { found: this._checkStructure(content, file, rel, result) || units, examined: true };
  }

  /**
   * Announce-without-act: a rollback branch (a rollback()/revert() function, or
   * any branch that prints "rolled back" / "rolling back" / "reverted to the
   * previous release") must contain something that can change deployed state.
   * Both outcomes are explicit checks; a pass says what was SEEN, never that the
   * rollback is correct.
   */
  _checkUnits(content, file, rel, result) {
    const { units, functions, dead, notChecked } = rollbackUnits(content, /\.ya?ml$/i.test(rel), this._workBudget);
    if (notChecked) {
      // A passing info check marked notChecked: the runner files the module "skipped,
      // NOT CHECKED" when nothing else was found, never a green tick.
      result.addCheck(`rollback:not-checked:${rel}`, true, { severity: 'info', notChecked: true, file, message: `${rel}: rollback branches not examined: ${notChecked}` });
      return null;
    }
    let lies = 0;
    for (const u of units) {
      const { real, swallowed } = judgeUnit(u, functions, dead);
      const line = u.announced || u.line;
      if (real.length === 0 && swallowed.length > 0 && u.text && SUCCESS_CLAIM_RE.test(u.text)) {
        result.addCheck(`rollback:swallowed-failure:${rel}:${line}`, false, {
          severity: 'warning',
          file,
          line,
          fix: `${rel}:${line}: claims a successful rollback, but every state-changing command in the branch is followed by \`|| true\` (${[...new Set(swallowed)].join('; ')}). If it fails the script still prints success.\nFix: let a failed rollback fail the script, or say it failed.`,
        });
      } else if (real.length + swallowed.length > 0) {
        result.addCheck(`rollback:performed:${rel}:${u.line}`, true, {
          severity: 'info',
          file,
          message: `${rel}:${u.line}: ${u.label} contains command(s) that can change deployed state: ${[...new Set([...real, ...swallowed])].join('; ')} (seen; not verified to be a correct rollback)`,
        });
      } else if (u.announced !== null && ++lies > MAX_LIES_PER_FILE) {
        // counted, not listed: a 976 KB file produced 31,232 findings and a 4.2 MB report
      } else if (u.announced !== null) {
        result.addCheck(`rollback:announces-without-action:${rel}:${line}`, false, {
          severity: 'error',
          file,
          line,
          fix: `${rel}:${line}: announces a rollback but the same branch contains nothing that changes deployed state: only print, read-only or no-op commands${u.dead ? ' (the branch is under a condition that is never true)' : ''}.\nA deploy that fails its health check and prints "rolled back" leaves production broken while the log says otherwise.\nFix: perform the rollback in this branch (e.g. git reset --hard "$PREV_SHA" && systemctl restart app), or print what really happened.`,
        });
      }
    }
    if (lies > MAX_LIES_PER_FILE) {
      result.addCheck(`rollback:announces-without-action-more:${rel}`, false, {
        severity: 'error',
        file,
        fix: `${lies - MAX_LIES_PER_FILE} more announce-without-action lines in ${rel} (${lies} in all; the first ${MAX_LIES_PER_FILE} are listed above): each announces a rollback in a branch that contains nothing that changes deployed state.`,
      });
    }
    return units.length > 0;
  }

  _checkStructure(content, file, rel, result) {
    if (!ROLLBACK_MARKERS.test(content)) return false;

    // Split into logical sections — look for rollback blocks
    const rollbackBlocks = this._extractRollbackBlocks(content);
    if (rollbackBlocks.length === 0) return false;

    const mainHealthChecks = this._findHealthChecks(content);
    // Deploy commands counted ONCE for the file; a block's own commands are
    // subtracted per block (`content.replace(block, '')` per block was quadratic).
    const fileCommands = new Map();
    for (const c of this._findDeployCommands(content)) fileCommands.set(c, (fileCommands.get(c) || 0) + 1);

    for (const block of rollbackBlocks) {
      const blockChecks = this._findHealthChecks(block.content);

      // A block that only matched ON_FAILURE (`if … fail`) is a rollback only
      // if something it EXECUTES says so; a failure branch that prints and
      // exits is not one.
      // (`echo "Deploy failed — rollback"` opening the branch counts: it is
      // what the script says it is about to do; a `#` comment does not.)
      const opener = block.content.split(/\r?\n/)[0];
      const isRollback = (!/^\s*#/.test(opener) && ROLLBACK_MARKERS.test(opener))
        || ROLLBACK_MARKERS.test(this._executableText(block.content));

      // Check 1: Does rollback run the same health check URLs as the main deploy?
      for (const check of isRollback ? blockChecks : []) {
        const identical = mainHealthChecks.find(mc => mc.url === check.url && check.url);
        if (identical) {
          result.addCheck(`rollback:same-health-check:${rel}`, false, {
            severity: 'error',
            file,
            fix: `${rel}: Rollback block runs the same health check as the failing deploy: "${safeUrl(check.url)}"\nIf the URL was wrong in the main deploy, the rollback will also fail — producing a false "rollback succeeded" while production stays broken.\nFix: rollback health check should verify the PREVIOUS version's endpoint, or skip the health check and alert a human instead.`,
          });
        }
      }

      // Check 2: Does rollback use the same SHA as the failing deploy?
      if (SAME_SHA_PATTERN.test(block.content)) {
        result.addCheck(`rollback:same-sha:${rel}`, false, {
          severity: 'error',
          file,
          fix: `${rel}: Rollback uses git reset --hard HEAD/CURRENT_SHA — this resets to the same broken commit it's trying to recover from.\nFix: use git reset --hard $PREV_SHA or git reset --hard HEAD~1 to go back to the known-good version.`,
        });
      }

      // Check 3: Rollback that just re-runs the same deploy command
      const rollbackCommands = this._findDeployCommands(block.content);
      const inBlock = new Map();
      for (const c of rollbackCommands) inBlock.set(c, (inBlock.get(c) || 0) + 1);
      const sharedCommands = rollbackCommands.filter(rc => (fileCommands.get(rc) || 0) > inBlock.get(rc));

      if (sharedCommands.length > 0 && !DIFF_SHA_PATTERN.test(block.content)) {
        result.addCheck(`rollback:same-deploy-command:${rel}`, false, {
          severity: 'warning',
          file,
          fix: `${rel}: Rollback runs the same deploy command(s) as the main deploy (${sharedCommands.join(', ')}) without switching to a different SHA/artifact.\nThis is not a rollback — it's a retry of the same broken thing.\nFix: capture $PREV_SHA before deploying and use it in the rollback branch.`,
        });
      }

      // Check 4: Rollback that exits 0 regardless of outcome
      if (/exit\s+0/.test(block.content) && rollbackBlocks.length > 0) {
        result.addCheck(`rollback:silent-success:${rel}`, false, {
          severity: 'warning',
          file,
          fix: `${rel}: Rollback block contains "exit 0" — this makes CI report success even if the rollback itself fails.\nFix: exit with an error code or alert a human when rollback is triggered.`,
        });
      }

      // Bonus: Good rollback pattern — PREV_SHA reference
      if (DIFF_SHA_PATTERN.test(block.content)) {
        result.addCheck(`rollback:good-sha-pattern:${rel}`, true, {
          severity: 'info',
          fix: `${rel}: Rollback correctly references a previous SHA (PREV_SHA / PREVIOUS_SHA) — structurally different from the failing deploy.`,
        });
      }
    }

    return true;
  }

  _extractRollbackBlocks(content) {
    const blocks = [];
    const lines  = content.split(/\r?\n/);
    let inBlock  = false;
    let depth    = 0;
    let start    = 0;
    let buffer   = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (!inBlock && (ROLLBACK_MARKERS.test(line) || ON_FAILURE.test(line))) {
        inBlock = true;
        depth   = 0;
        start   = i;
        buffer  = [line];
        continue;
      }

      if (inBlock) {
        buffer.push(line);
        if (/\bif\b|\bfor\b|\bwhile\b|\bfunction\b|\{/.test(line)) depth++;
        if (/\bfi\b|\bdone\b|\}/.test(line)) depth--;
        if (depth < 0 || (buffer.length > 2 && depth === 0 && /^[a-zA-Z]/.test(line) && !ROLLBACK_MARKERS.test(line))) {
          blocks.push({ start, content: buffer.join('\n') });
          inBlock = false;
          buffer  = [];
          depth   = 0;
        }
      }
    }

    if (inBlock && buffer.length > 0) blocks.push({ start, content: buffer.join('\n') });
    return blocks;
  }

  /**
   * Only EXECUTED lines can be a health check. A hint printed to the operator
   * (`echo "    curl -sI https://host/healthz"`) or a comment is text: Gluecron
   * scripts/standalone-deploy.sh:236 was compared with itself — it sat in the
   * "main" text and in the phantom "rollback block" that the word `restores`
   * in a header comment had opened — and reported as a rollback re-running the
   * failing deploy's health check (2026-10-03). Printing verbs are matched as
   * the first word of the line, never as a substring.
   */
  _executableText(content) {
    return content.split(/\r?\n/).map((line) => {
      const t = line.trim().replace(/^(?:-\s*)?(?:run:\s*\|?\s*)?/, '');
      if (t.startsWith('#')) return '';
      if (/^(?:echo|printf|fail|die|warn|log|say|info|error|usage|cat)\b/.test(t)) return '';
      return line;
    }).join('\n');
  }

  _findHealthChecks(rawContent) {
    const content = this._executableText(rawContent);
    const checks = [];
    const re = /curl\s+(?:-[a-zA-Z0-9]+\s+)*['"]?(https?:\/\/[^\s'"]+|localhost[^\s'"]*|127\.[^\s'"]*|\$\{?[A-Z_]+\}?[^\s'"]*)['"]?/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      if (HEALTH_CHECK_RE.test(m[0])) checks.push({ url: m[1] || null, raw: m[0] });
    }
    return checks;
  }

  _findDeployCommands(content) {
    const commands = [];
    const patterns = [
      /\bbun\s+(?:install|run|build)\b/g,
      /\bnpm\s+(?:install|run|ci|build)\b/g,
      /\bsystemctl\s+(?:restart|start)\s+\S+/g,
      /\bpm2\s+(?:restart|start)\s+\S+/g,
      /\bdocker\s+(?:build|push|run)\b/g,
      /\bkubectl\s+(?:apply|rollout)\b/g,
    ];
    for (const pat of patterns) {
      let m;
      while ((m = pat.exec(content)) !== null) commands.push(m[0].split(/\s+/).slice(0, 3).join(' '));
    }
    return commands;
  }

  _findDeployFiles(root) {
    // KI #104: shared walk replaces the private one. Deploy scripts are
    // matched by name, not extension (`deploy.yml`, `Deployfile`, a bare
    // `deploy`), so the sweep takes '*' and filters on basename. The old
    // walk visited `.github/workflows` and then the whole tree again, so
    // every workflow was analysed twice; one pass covers it.
    //
    // Scoped to executable scripts/workflows only (self-scan 2026-09-16):
    // docs/deploy/JARVIS-MCP-DEPLOY.md is a prose runbook, not a script —
    // `_extractRollbackBlocks`'s brace/if/fi depth counter is a shell-syntax
    // heuristic that has no equivalent in markdown, so the word "fallback"
    // in an unrelated commentary sentence ("not a fallback") opened a
    // "rollback block" that never closed and swallowed the rest of the
    // document, including its own smoke-test/verify curl commands — which
    // of course matched themselves as "the same health check". A doc has no
    // deploy/rollback BRANCHES to compare in the first place; only real
    // scripts and CI workflows do.
    return this._collectFiles(root, ['*']).filter((full) => {
      const name = path.basename(full);
      // A test file's fixture strings are not deploy scripts (self-scan: this
      // repo's own tests/deploy-rules-*.test.js were read as deploys).
      if (this._isTestPath(repoRelative(root, full))) return false;
      if (DOC_EXT_RE.test(name)) return false;
      return /\.(sh|bash)$/.test(name) || /deploy/.test(name.toLowerCase());
    });
  }
}

module.exports = RollbackHonestyModule;
