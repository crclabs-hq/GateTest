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
const { splitCommands, commandOf, unwrap, isInert } = require('../core/shell-commands');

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
// (print, true, sleep, exit, read-only commands: src/core/shell-commands.js
// `isInert`). An unknown command (`./deploy.sh`, `fly deploy`, `ansible-playbook`,
// a function call) counts as an action: the rule's job is to catch the
// print-only lie with high precision, not to certify a rollback.
//
// What announces: "rolled back", "rolling back", "rollback complete/done/ok",
// and revert/restore ONLY beside a deploy noun ("reverted to the previous
// release", "restoring the last known good build"). "reverting to default
// config", "reverted the login change" and "restored the previous cache layer"
// are not deploy rollbacks. "manual rollback required", "NOT rolled back" and
// "see the rollback runbook" are not claims.
const DEPLOY_NOUN = '(?:release|deploy(?:ment)?|versions?|builds?|images?|commit|sha|known[- ]good|snapshot|backup)';
const ANNOUNCE_RE = new RegExp(`\\b(?:rolled[\\s-]*back|rolling[\\s-]*back|rollback\\s+(?:complete|completed|successful|succeeded|done|finished|ok)|(?:revert(?:ed|ing)|restor(?:ed|ing))\\b[^.\\n]{0,40}\\b${DEPLOY_NOUN}s?\\b)`, 'i');
const NEGATED_RE = /\b(?:not|no|never|cannot|can't|couldn't|unable|failed\s+to|manual(?:ly)?|skip(?:ped)?|without|please|should|must)\b/i;
// A database transaction the ENGINE rolled back on error ("the failing migration
// is named above and its transaction rolled back", scripts/deploy/deploy-on-box.sh)
// reports why a step failed. Exempt only as database wording: a deploy noun
// directly before it ("deploy transaction rolled back") still announces.
const DB_TRANSACTION_RE = /(?<!\b(?:deploy(?:ment)?|release|versions?|builds?|images?)\s+)\b(?:transactions?|txns?)\s+(?:was\s+|is\s+|were\s+|has\s+been\s+)?rolled[\s-]*back\b/gi;
const SUCCESS_CLAIM_RE = /\b(?:success(?:ful(?:ly)?)?|succeeded|complete[d]?|done|finished|ok)\b/i;
const PRINT_COMMANDS = new Set(['echo', 'printf', 'log', 'info', 'warn', 'say', 'notice', 'logger']);
const FUNC_DEF_RE = /^\s*(?:function\s+([\w-]+)\s*(?:\(\s*\))?|([\w-]+)\s*\(\s*\))\s*\{/;
const ROLLBACK_FUNC_RE = /rollback|revert/i;
const DEAD_COND_RE = /\bif\s+(?:false|\/(?:usr\/)?bin\/false|!\s*true|\[\s*0\s+-eq\s+1\s*\]|\[\s*1\s+-eq\s+0\s*\])/;
const SUBCOMMAND_TOOLS = new Set(['git', 'systemctl', 'service', 'docker', 'podman', 'kubectl', 'helm', 'pm2', 'supervisorctl', 'npm', 'yarn', 'pnpm', 'fly', 'flyctl', 'heroku', 'vercel', 'aws', 'gcloud']);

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

function announces(cmd, vars) {
  const c = commandOf(cmd);
  if (!c || !PRINT_COMMANDS.has(c.name)) return null;
  const text = c.args.join(' ').replace(/\$\{?(\w+)\}?/g, (m, k) => (vars.has(k) ? vars.get(k) : m)).replace(DB_TRANSACTION_RE, 'transaction');
  return ANNOUNCE_RE.test(text) && !NEGATED_RE.test(text) ? text : null;
}

const BLOCK_TOKEN_RE = /(?:^|[\s;&|(])(if|then|elif|else|fi|case|esac|while|until|for|do|done|\{|\})(?=$|[\s;&|)])|;;/g;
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

// The innermost block open at line `idx`: `{ kind, open, body, branch }`
// (`body` = first line of the branch the line sits in), or null at top level.
function enclosingBlock(lines, idx) {
  const stack = [];
  for (let i = 0; i <= idx; i++) {
    for (const t of blockTokens(lines[i])) {
      const top = stack[stack.length - 1];
      if (OPENERS.has(t) && i < idx) stack.push({ kind: t, open: i, body: i, branch: 'then' });
      else if (CLOSERS.has(t) && i < idx) stack.pop();
      else if (top && (t === 'then' || t === 'else' || t === 'elif' || t === ';;')) { top.body = i; if (t !== 'then') top.branch = 'else'; }
    }
  }
  return stack[stack.length - 1] || null;
}

// Last line of the branch holding line `idx`: the block's closer, or the
// `else` / `elif` / `;;` that starts the next branch.
function branchEnd(lines, idx) {
  let depth = 0;
  for (let i = idx; i < lines.length; i++) {
    for (const t of blockTokens(lines[i])) {
      if (OPENERS.has(t)) depth++;
      else if (CLOSERS.has(t)) { if (depth === 0) return i; depth--; }
      else if (depth === 0 && i > idx && (t === 'else' || t === 'elif' || t === ';;')) return i - 1;
    }
  }
  return lines.length - 1;
}

// End line of a function whose `{` is on line `start`.
function functionEnd(lines, start) {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    for (const t of blockTokens(lines[i])) {
      if (OPENERS.has(t)) depth++;
      else if (CLOSERS.has(t) && --depth <= 0) return i;
    }
  }
  return lines.length - 1;
}

const YAML_BREAK_RE = /^\s*(?:-\s+)?(?:name|uses|if|with|env|id)\s*:/;
// Top level: the run of lines around `idx` up to a blank line (or YAML key).
function paragraph(lines, idx, yaml) {
  const stop = (l) => l.trim() === '' || (yaml && YAML_BREAK_RE.test(l));
  let a = idx;
  let b = idx;
  while (a > 0 && idx - a < 40 && !stop(lines[a - 1])) a--;
  while (b < lines.length - 1 && b - idx < 40 && !stop(lines[b + 1])) b++;
  return [a, b];
}

// The commands in the SAME branch as the announcement `cmds[i]` when it follows
// `||`, `&&`, `;` or `then` on one line: that line's chain from the last `||`
// (or `then`/`else`) boundary. null when it starts its own line (use the block).
function chainOf(cmds, i) {
  const joined = (k) => cmds[k].sep !== '\n' && cmds[k].sep !== '';
  let first = i;
  while (first > 0 && joined(first)) first--;
  if (first === i) return null;
  let end = i;
  while (end + 1 < cmds.length && joined(end + 1)) end++;
  // Inside `|| { a; b; }` the branch starts at the `{`, not at an inner `||`.
  let open = -1;
  for (let k = i - 1, depth = 0; k >= first && open < 0; k--) {
    if (cmds[k].words[0] === '}') depth++;
    else if (cmds[k].words[0] === '{') { if (depth === 0) open = k; else depth--; }
  }
  let start = open >= 0 ? open : i;
  while (open < 0 && start > first && cmds[start].sep !== '||' && !/^(?:then|else|elif|do)$/.test(cmds[start].words[0])) start--;
  return cmds.slice(start, end + 1);
}

// Commands of lines [a, b], minus the `if`/`elif` CONDITION on the first line:
// `if ! node migrate.js; then` tests, it does not roll back.
function branchCommands(lines, a, b, opts) {
  const cmds = splitCommands(lines.slice(a, b + 1).join('\n'), opts);
  const t = cmds.findIndex((c) => /^(?:then|else|do)$/.test(c.words[0]));
  return t >= 0 && cmds[t].line === 1 ? cmds.slice(t) : cmds;
}

// Local shell functions of the file as a lookup the inert test can follow (one level).
function functionTable(lines, opts) {
  const table = new Map();
  lines.forEach((l, i) => {
    const m = FUNC_DEF_RE.exec(l);
    if (!m) return;
    const end = functionEnd(lines, i);
    const body = [l.slice(l.indexOf('{') + 1), ...lines.slice(i + 1, end + 1)].join('\n');
    table.set(m[1] || m[2], { start: i, end, cmds: splitCommands(body, opts) });
  });
  return {
    table,
    has: (n) => table.has(n),
    get: (n) => table.get(n).cmds,
    active: new Set(),
  };
}

// Every rollback "unit" in a script: each rollback()/revert() function, and each
// announcement outside one, with the commands of its own branch.
function rollbackUnits(content, yaml) {
  const lines = content.split(/\r?\n/);
  const opts = { quotesEndAtEol: yaml };
  const cmds = splitCommands(content, opts);
  const vars = variablesOf(cmds);
  const functions = functionTable(lines, opts);
  const funcs = [...functions.table].filter(([n]) => ROLLBACK_FUNC_RE.test(n)).map(([name, f]) => ({ name, ...f, announce: null, text: '' }));
  const units = [];
  const seen = new Set();
  cmds.forEach((cmd, i) => {
    const text = announces(cmd, vars);
    if (text === null) return;
    const idx = cmd.line - 1;
    const fn = funcs.find((f) => idx >= f.start && idx <= f.end);
    if (fn) { fn.announce = fn.announce || cmd.line; fn.text = fn.text || text; return; }
    const chain = chainOf(cmds, i);
    const blk = chain ? null : enclosingBlock(lines, idx);
    const [a, b] = chain ? [idx, idx] : (blk ? [blk.body, branchEnd(lines, idx)] : paragraph(lines, idx, yaml));
    const key = chain ? `c${i}` : `b${a}-${b}`;
    if (seen.has(key)) return;
    seen.add(key);
    const dead = !!blk && blk.kind === 'if' && blk.branch === 'then' && DEAD_COND_RE.test(lines[blk.open]);
    const head = chain ? null : FUNC_DEF_RE.exec(lines[a] || '');
    units.push({ line: cmd.line, label: 'rollback branch', text, dead, self: head ? (head[1] || head[2]) : undefined, cmds: chain || branchCommands(lines, a, b, opts) });
  });
  for (const f of funcs) {
    units.push({ line: f.start + 1, label: `${f.name}()`, announced: f.announce, text: f.text, self: f.name, cmds: f.cmds });
  }
  return { units, functions };
}

// What a unit's branch can change: leaf commands that are not inert, split into
// those whose failure is swallowed (`cmd || true`) and the rest.
function judgeUnit(u, functions) {
  const real = [];
  const swallowed = [];
  if (u.dead) return { real, swallowed };
  if (u.self) functions.active.add(u.self);
  u.cmds.forEach((cmd, i) => {
    const next = u.cmds[i + 1];
    // A `case` pattern (`0)`, `*)`, `a|b)`) is not a command.
    if (cmd.words.length === 1 && /^(?:\d+|[\w.*?[\]-]*[*?|][\w.*?|[\]-]*)$/.test(cmd.words[0])) return;
    if (next && next.sep === ')' && cmd.sep !== '(') return;
    const nc = next && next.sep === '||' ? commandOf(next) : null;
    const swallows = !!nc && /^(?:true|:)$/.test(nc.name);
    for (const leaf of unwrap(cmd)) {
      if (leaf.name === u.self || isInert(leaf, functions)) continue;
      (swallows ? swallowed : real).push(labelOf(leaf, functions));
    }
  });
  if (u.self) functions.active.delete(u.self);
  return { real, swallowed };
}

// A URL as it may be printed: no userinfo, no query, no fragment.
function safeUrl(u) {
  return String(u).replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1').replace(/[?#].*$/, '');
}

class RollbackHonestyModule extends BaseModule {
  constructor() { super('rollbackHonesty', 'Rollback Honesty Checker'); }

  async run(result, config) {
    const root = config.projectRoot;
    const deployFiles = this._findDeployFiles(root);

    if (deployFiles.length === 0) {
      // Nothing to read is "not checked", never a pass (Doctrine 1).
      this._notChecked(result, 'no deploy script or deploy workflow was found, so no rollback branch could be examined');
      return;
    }

    let foundRollback = false;

    for (const file of deployFiles) {
      const rel = repoRelative(root, file);
      const found = this._analyzeScript(file, rel, result);
      if (found) foundRollback = true;
    }

    if (!foundRollback) {
      result.addCheck('rollback-none-found', true, { severity: 'info', fix: `Read ${deployFiles.length} deploy script(s); none announces or performs a rollback` });
    }
  }

  _analyzeScript(file, rel, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf8'); } catch { return false; }
    const units = this._checkUnits(content, file, rel, result);
    return this._checkStructure(content, file, rel, result) || units;
  }

  /**
   * Announce-without-act: a rollback branch (a rollback()/revert() function, or
   * any branch that prints "rolled back" / "rolling back" / "reverted to the
   * previous release") must contain something that can change deployed state.
   * Both outcomes are explicit checks; a pass says what was SEEN, never that the
   * rollback is correct.
   */
  _checkUnits(content, file, rel, result) {
    const { units, functions } = rollbackUnits(content, /\.ya?ml$/i.test(rel));
    for (const u of units) {
      const { real, swallowed } = judgeUnit(u, functions);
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
      } else if (u.announced !== null) {
        result.addCheck(`rollback:announces-without-action:${rel}:${line}`, false, {
          severity: 'error',
          file,
          line,
          fix: `${rel}:${line}: announces a rollback but the same branch contains nothing that changes deployed state: only print, read-only or no-op commands${u.dead ? ' (the branch is under a condition that is never true)' : ''}.\nA deploy that fails its health check and prints "rolled back" leaves production broken while the log says otherwise.\nFix: perform the rollback in this branch (e.g. git reset --hard "$PREV_SHA" && systemctl restart app), or print what really happened.`,
        });
      }
    }
    return units.length > 0;
  }

  _checkStructure(content, file, rel, result) {
    if (!ROLLBACK_MARKERS.test(content)) return false;

    // Split into logical sections — look for rollback blocks
    const rollbackBlocks = this._extractRollbackBlocks(content);
    if (rollbackBlocks.length === 0) return false;

    const mainHealthChecks = this._findHealthChecks(content);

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
      const deployCommands = this._findDeployCommands(content.replace(block.content, ''));
      const rollbackCommands = this._findDeployCommands(block.content);
      const sharedCommands = rollbackCommands.filter(rc => deployCommands.includes(rc));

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
