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
// One tokeniser for shell commands (Doctrine 4): defined in deployContract.
const { splitCommands, commandOf } = require('./deploy-contract');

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
// A branch that ANNOUNCES a rollback in printed text must, in the same failure
// branch, perform an action that changes deployed state. Announcing forms are
// claims (past or progressive); "manual rollback required", "NOT rolled back"
// and "see the rollback runbook" are not.
const ANNOUNCE_RE = /\b(?:rolled[\s-]*back|rolling[\s-]*back|reverted|reverting|rollback\s+(?:complete|completed|successful|succeeded|done|finished|ok)|restor(?:ed|ing)\s+(?:the\s+)?(?:to\s+|from\s+)?(?:previous|prior|last|backup|old|snapshot|known|version|release))\b/i;
const NEGATED_RE = /\b(?:not|no|never|cannot|can't|couldn't|unable|failed\s+to|manual(?:ly)?|skip(?:ped)?|without|please|should|must)\b/i;
// A database transaction the ENGINE rolled back on error ("the failing migration
// is named above and its transaction rolled back", scripts/deploy/deploy-on-box.sh)
// reports why a step failed; it is not a deploy rollback the script owes.
const DB_TRANSACTION_RE = /\btransactions?\s+(?:was\s+|is\s+|were\s+|has\s+been\s+)?rolled[\s-]*back\b/gi;
const PRINT_COMMANDS = new Set(['echo', 'printf', 'log', 'info', 'warn', 'say', 'notice', 'logger']);
const FUNC_DEF_RE = /^\s*(?:function\s+)?([\w-]*(?:rollback|revert)[\w-]*)\s*(?:\(\s*\))?\s*\{/i;
const BACKUP_ARG_RE = /bak|backup|prev|previous|old|rollback|last[-_]?good|\.orig|releases\//i;
const SERVICE_VERBS = new Set(['restart', 'start', 'reload', 'stop', 'up', 'rollback', 'run']);
const SERVICE_TOOLS = new Set(['systemctl', 'service', 'pm2', 'supervisorctl', 'docker', 'docker-compose', 'podman']);

// The action a command performs on deployed state, as a short label, or null.
function rollbackAction(cmd) {
  const c = commandOf(cmd);
  if (!c || PRINT_COMMANDS.has(c.name)) return null;
  const { name, args } = c;
  const label = `${name} ${args.slice(0, 3).join(' ')}`.trim();
  if (name === 'git' && ['checkout', 'reset', 'switch', 'revert', 'restore'].includes(args[0])) return label;
  if (name === 'ln' && args.some((a) => /^-[a-z]*s[a-z]*$/.test(a))) return label;
  if (SERVICE_TOOLS.has(name) && (args.some((a) => SERVICE_VERBS.has(a)) || args.includes('--rollback'))) return label;
  if (name === 'kubectl' && args.some((a) => ['undo', 'apply', 'set'].includes(a))) return label;
  if (['mv', 'cp', 'rsync', 'tar', 'unzip'].includes(name) && args.some((a) => BACKUP_ARG_RE.test(a))) return label;
  if (/^(?:pg_restore|mongorestore|mysqlrestore|restic|borg)$/.test(name)) return label;
  if (['psql', 'mysql', 'sqlite3'].includes(name) && args.some((a) => a.startsWith('<') || a === '-f')) return label;
  if (args.some((a) => /^(?:rollback|undo|revert)$|:rollback$/.test(a))) return label;
  const script = ['bash', 'sh', 'zsh', 'source', '.'].includes(name) ? (args[0] || '') : c.raw;
  if (/(?:rollback|revert|restore)/i.test(script.split('/').pop()) && /(?:^\.{0,2}\/|\.sh$)/.test(script)) return label;
  return null;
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

// The innermost block open at line `idx`, `{ body }` (`body` = first line of the
// branch the line sits in), or null at top level.
function enclosingBlock(lines, idx) {
  const stack = [];
  for (let i = 0; i <= idx; i++) {
    for (const t of blockTokens(lines[i])) {
      const top = stack[stack.length - 1];
      if (OPENERS.has(t) && i < idx) stack.push({ body: i });
      else if (CLOSERS.has(t) && i < idx) stack.pop();
      else if (top && (t === 'then' || t === 'else' || t === 'elif' || t === ';;')) top.body = i;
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

function branchLines(lines, idx, yaml) {
  const blk = enclosingBlock(lines, idx);
  return blk ? [blk.body, branchEnd(lines, idx)] : paragraph(lines, idx, yaml);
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
  let start = i;
  while (start > first && cmds[start].sep !== '||' && !/^(?:then|else|elif|do)$/.test(cmds[start].words[0])) start--;
  return cmds.slice(start, end + 1);
}

function announces(cmd) {
  const c = commandOf(cmd);
  if (!c || !PRINT_COMMANDS.has(c.name)) return false;
  const text = c.args.join(' ').replace(DB_TRANSACTION_RE, 'transaction');
  return ANNOUNCE_RE.test(text) && !NEGATED_RE.test(text);
}

// Every rollback "unit" in a script: each rollback()/revert() function, and each
// announcement outside one, with the commands of its own branch.
function rollbackUnits(content, yaml) {
  const lines = content.split(/\r?\n/);
  const opts = { quotesEndAtEol: yaml };
  const cmds = splitCommands(content, opts);
  const funcs = [];
  lines.forEach((l, i) => {
    const m = FUNC_DEF_RE.exec(l);
    if (m) funcs.push({ name: m[1], start: i, end: functionEnd(lines, i), announce: null });
  });
  const units = [];
  const seen = new Set();
  cmds.forEach((cmd, i) => {
    if (!announces(cmd)) return;
    const idx = cmd.line - 1;
    const fn = funcs.find((f) => idx >= f.start && idx <= f.end);
    if (fn) { fn.announce = fn.announce || cmd.line; return; }
    const chain = chainOf(cmds, i);
    const [a, b] = chain ? [idx, idx] : branchLines(lines, idx, yaml);
    const key = chain ? `c${i}` : `b${a}-${b}`;
    if (seen.has(key)) return;
    seen.add(key);
    units.push({ line: cmd.line, label: 'rollback branch', cmds: chain || splitCommands(lines.slice(a, b + 1).join('\n'), opts) });
  });
  for (const f of funcs) {
    units.push({ line: f.start + 1, label: `${f.name}()`, announced: f.announce, cmds: splitCommands(lines.slice(f.start, f.end + 1).join('\n'), opts) });
  }
  return units;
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
   * any branch that prints "rolled back"/"reverting"/...) must contain an action
   * that changes deployed state. Both outcomes are explicit checks.
   */
  _checkUnits(content, file, rel, result) {
    const units = rollbackUnits(content, /\.ya?ml$/i.test(rel));
    for (const u of units) {
      const actions = [...new Set(u.cmds.map(rollbackAction).filter(Boolean))];
      if (actions.length > 0) {
        result.addCheck(`rollback:performed:${rel}:${u.line}`, true, {
          severity: 'info',
          file,
          message: `${rel}:${u.line}: ${u.label} performs a rollback: ${actions.join('; ')}`,
        });
      } else if (u.announced !== null) {
        result.addCheck(`rollback:announces-without-action:${rel}:${u.announced || u.line}`, false, {
          severity: 'error',
          file,
          line: u.announced || u.line,
          fix: `${rel}:${u.announced || u.line}: announces a rollback (rolled back / reverting / restored) but the same branch performs none: no git checkout/reset to a previous ref, symlink swap, service restart, docker/kubectl/helm rollback, backup restore or database restore.\nA deploy that fails its health check and prints "rolled back" leaves production broken while the log says otherwise.\nFix: perform the rollback in this branch (e.g. git reset --hard "$PREV_SHA" && systemctl restart app), or print what really happened.`,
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
            fix: `${rel}: Rollback block runs the same health check as the failing deploy: "${check.url}"\nIf the URL was wrong in the main deploy, the rollback will also fail — producing a false "rollback succeeded" while production stays broken.\nFix: rollback health check should verify the PREVIOUS version's endpoint, or skip the health check and alert a human instead.`,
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
