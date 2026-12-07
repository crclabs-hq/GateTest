/**
 * Race-Condition Module — check-then-act, TOCTOU, get-then-set.
 *
 * Scans JS/TS files for check-then-act patterns within a forward window
 * (bounded to the enclosing function scope for fs TOCTOU):
 *
 *   error:   `fs.exists*`/`fs.stat`/`fs.lstat`/`fs.access` followed by a
 *            mutating `fs.*` call on the same path (CWE-367 TOCTOU).
 *            (rule: `race-condition:fs-toctou:<rel>:<line>`)
 *   warning: find*-then-create / find*-then-update without a transaction,
 *            lock, or unique-constraint guard.
 *            (rule: `race-condition:get-or-create:<rel>:<line>`)
 *   warning: counter-style get-then-set / ORM read-modify-write.
 *            (rule: `race-condition:lost-update:<rel>:<line>`)
 */

const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { execSelfAssign, execUpdateInPlace } = require('../core/dotted-chain');
const { literalKindAt, maskSource } = require('../core/source-strip');

const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);


// fs check patterns — the first argument (the path expression) is read by
// balancedFirstArg from the text after the `(`, NOT by a `[^,)]+` capture:
// that cut `path.join(r.dir, 'node_modules')` down to `path.join(r.dir`,
// which then "matched" a later `fs.writeFileSync(path.join(r.dir, 'src/a.js'))`
// — two different files reported as one TOCTOU (our own scanner on PR #437,
// 2026-09-05).
const FS_CHECK_RES = [
  /\bfs(?:\.promises)?\.(?:exists|existsSync|stat|statSync|lstat|lstatSync|access|accessSync)\s*\(/,
  /\bexistsSync\s*\(/,
];

/**
 * The first call argument in `text` (which starts just after the `(`),
 * balanced across nested parens / brackets / braces on the MASKED twin
 * `code` (a bracket or comma inside a string is not one — the one stripper
 * decides), and sliced from the raw text, so `path.join(a, 'b')` comes back
 * whole. Empty when there is none.
 */
function balancedFirstArg(text, code) {
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) return text.slice(0, i).trim(); depth--; continue; }
    if (ch === ',' && depth === 0) return text.slice(0, i).trim();
  }
  return text.trim();
}

// fs mutating operations that, when called on the same path, are
// TOCTOU-risky. Restricted to DESTRUCTIVE / SECURITY-SENSITIVE ops:
// - unlink/rm/rmdir/rename: ENOENT if the file disappeared
// - chmod/chown: privilege-escalation vector if swapped for a symlink
// - copyFile: can overwrite the destination in the window
// - truncate: data loss if the file changed
// - open(without wx): races with create
//
// We deliberately EXCLUDE mkdir/writeFile/appendFile because the
// `if (!exists) mkdir/write` pattern is idempotent-setup — the
// worst case is a redundant operation, not a bug.
const FS_MUTATE_RE = /\bfs(?:\.promises)?\.(?:unlink|unlinkSync|rename|renameSync|rmdir|rmdirSync|rm|rmSync|chmod|chmodSync|chown|chownSync|copyFile|copyFileSync|truncate|truncateSync)\s*\(/;

// A `stat`/`lstat` followed by ANY mutating op (including writeFile)
// IS dangerous — the common shape is "check it's a file, then write"
// which is susceptible to symlink-race attacks. Broader set here.
const FS_MUTATE_STAT_RE = /\bfs(?:\.promises)?\.(?:writeFile|writeFileSync|unlink|unlinkSync|rename|renameSync|rmdir|rmdirSync|rm|rmSync|chmod|chmodSync|chown|chownSync|copyFile|copyFileSync|truncate|truncateSync|appendFile|appendFileSync|open|openSync)\s*\(/;

// DB find patterns — capture model name + a simple "key identifier".
const DB_FIND_RES = [
  // Prisma: prisma.user.findFirst / findUnique
  /\b(prisma\.[A-Za-z_$][\w$]*)\.(?:findFirst|findUnique|findMany)\s*\(/,
  // Sequelize / Mongoose / TypeORM: Model.findOne / findByPk / findOneBy
  /\b([A-Z][\w$]*)\.(?:findOne|findOneBy|findByPk|findFirst|findUnique)\s*\(/,
  // Repo.findOneBy
  /(?<![\w$])\$*([A-Za-z_][\w$]*)\.(?:findOne|findOneBy)\s*\(/,
];

// DB mutate patterns on the SAME model.
// `upsert` is deliberately absent: it is the atomic fix, so `findFirst` then
// `upsert` on the same model is not a get-or-create race.
const DB_MUTATE_METHODS = [
  'create', 'createMany', 'save', 'insert',
  'update', 'updateOne', 'updateMany',
  'delete', 'deleteOne', 'deleteMany', 'destroy', 'remove',
];

// An exemption rests on the operation itself, never on a keyword nearby
// (a comment saying "FOR UPDATE not used" once exempted the finding).
//   - the find sits lexically inside a transaction callback;
//   - the find call carries `transaction:` / `lock:` (Sequelize);
//   - a SQL lock / ON CONFLICT / SERIALIZABLE string literal (comments do not
//     count) names the same model's table;
//   - a unique-violation code is handled in a catch.
const TX_OPENER_RE = /(?:\$transaction|\.transaction|\bwithTransaction)\s*\(/g;
const FIND_OPTION_RE = /\b(?:transaction|lock)\s*:/;
const SQL_GUARD_RES = [/\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/i, /\bON\s+CONFLICT\b/i];
const SESSION_GUARD_RE = /\bSERIALIZABLE\b/i;
const UNIQUE_CODE_RES = [/\bP2002\b/, /\bER_DUP_ENTRY\b/, /\b23505\b/];

/** Words naming a model's table: `prisma.userAccount` -> user_account / useraccount, singular and plural. */
function tableNames(modelExpr) {
  const last = modelExpr.split('.').pop();
  const snake = last.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return [...new Set([snake, snake.replace(/_/g, '')])];
}

/** Is line `i`, column `col` inside the callback of a transaction opener? Balanced on masked text. */
function insideTransaction(masked, i, col) {
  const from = Math.max(0, i - 80);
  const text = masked.slice(from, i + 1).map((l, k) => (from + k === i ? l.slice(0, col) : l)).join('\n');
  TX_OPENER_RE.lastIndex = 0;
  let m;
  while ((m = TX_OPENER_RE.exec(text)) !== null) {
    let depth = 0;
    for (let k = m.index + m[0].length - 1; k < text.length; k += 1) {
      if (text[k] === '(') depth += 1;
      else if (text[k] === ')' && --depth === 0) break;
      if (k === text.length - 1 && depth > 0) return true;
    }
  }
  return false;
}

/** The string/template literal of `text` that contains offset `idx`, or '' when idx sits in code. */
function literalAround(text, idx) {
  // In the canonical mask a string keeps its delimiters and loses its interior, so a literal is a delimiter, blanks, the same delimiter.
  const blanked = maskSource(text);
  for (const m of blanked.matchAll(/(["'`])([ \r\n]*)\1/g)) {
    if (idx > m.index && idx < m.index + m[0].length - 1) return text.slice(m.index, m.index + m[0].length);
  }
  return '';
}

/** Window lines with comments blanked and string contents kept (SQL text is string content). */
function commentFreeWindow(lines, masked, start, count) {
  const out = [];
  for (let k = start; k < Math.min(lines.length, start + count); k += 1) {
    let text = '';
    for (let c = 0; c < lines[k].length; c += 1) {
      const kind = masked[k][c] === lines[k][c] ? 'code' : literalKindAt(lines, masked, k, c);
      text += kind === 'comment' ? ' ' : lines[k][c];
    }
    out.push(text);
  }
  return out.join('\n');
}

// `a.b.n = a.b.n + 1` / `a.b.n += 1` / `a.b.n++`: the object that is later saved. Read one chain at a time (../core/dotted-chain.js).
const LOST_UPDATE_FINDERS = [execSelfAssign, execUpdateInPlace];

// `const acct = await prisma.account.findUnique(...)` -- a row read into a variable, to be written back with a
// value computed from it (`data: { balance: acct.balance + 10 }`).
const ROW_READ_RE = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?((?:prisma\.)?[A-Za-z_$][\w$]*)\.(?:findUnique|findFirst|findOne|findByPk|findById|findOneBy)\s*\(/;

class RaceConditionModule extends BaseModule {
  constructor() {
    super(
      'raceCondition',
      'Race-condition / check-then-act detector — fs TOCTOU, get-or-create anti-pattern, lost-update on counters',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const files = this._findFiles(projectRoot);

    if (files.length === 0) {
      result.addCheck('race-condition:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('race-condition:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s) for check-then-act races`,
    });

    let issues = 0;
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('race-condition:summary', true, {
      severity: 'info',
      message: `Race-condition scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  // KI #104: the shared walk replaces a private readdir copy so `--diff` /
  // `--pr` scans only touch changed files. `.terraform` is the one exclude
  // not in the shared defaults.
  _findFiles(projectRoot) {
    return this._collectFiles(projectRoot, [...SOURCE_EXTS], ['.terraform']);
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    const isTestFile = this._isTestPath(rel);
    const lines = content.split(/\r?\n/);
    // Every call is matched on the masked line (BaseModule._maskedLines:
    // strings, regexes and comments blanked, offsets kept); the path
    // ARGUMENTS are read from the raw line at the same offsets, because a
    // quoted path is string content. Masked line k is cut to raw line k's
    // length: the stripper blanks a `\r` that sits inside a comment, and the
    // two forward windows below are joined from both arrays and
    // cross-referenced by offset.
    const masked = this._maskedLines(content).map((l, k) => l.slice(0, lines[k].length));
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];      // raw: path expressions, SQL / error-code markers
      const code = masked[i] || ''; // masked: every call match
      if (!code.trim()) continue;

      // --- fs TOCTOU ---
      for (const checkRe of FS_CHECK_RES) {
        const m = checkRe.exec(code);
        if (!m) continue;
        const pathExpr = balancedFirstArg(line.slice(m.index + m[0].length), code.slice(m.index + m[0].length));
        if (!pathExpr) continue;

        // A test's own cleanup is not a race: `assert.ok(!fs.existsSync(fp))`
        // then `fs.rmSync(fp, { force: true })` in a `finally`, or `existsSync(fp)
        // ? readFileSync(fp) : []`, acts on a temp path the test created, with no
        // other process to swap it (our own scanner on #969/#971, 2026-10-05).
        // Scoped to what the idiom is: an exists-check on a bare local variable,
        // in a file the engine already classifies as test code. A computed path,
        // a `stat` check, and every non-test file keep their findings.
        if (isTestFile && /\bexists(?:Sync)?\s*\(/.test(m[0]) && /^[A-Za-z_$][\w$]*$/.test(pathExpr)) break;

        // `stat`/`lstat` broadens the mutation set (symlink-race
        // vector); other checks use the narrow destructive set.
        const isStatCheck = /\b(?:stat|statSync|lstat|lstatSync)\b/.test(m[0]);
        const mutateRe = isStatCheck ? FS_MUTATE_STAT_RE : FS_MUTATE_RE;

        // Include the tail of the current line (anything after the
        // check expression) so single-line `if (exists(p)) unlink(p)`
        // patterns are caught, stopping at the enclosing function boundary.
        const tailAt = m.index + m[0].length + pathExpr.length;
        const fwd = this._scopedForwardWindow(lines, masked, i, m.index, 15);
        const window = `${line.slice(tailAt)}\n${fwd.raw}`;
        const windowCode = `${code.slice(tailAt)}\n${fwd.code}`;

        // Find a mutate call whose FIRST ARGUMENT actually references
        // the same path expression. This avoids false-positives when
        // the window also contains an unrelated mutate on a different
        // path (e.g. a nearby function).
        const normalizedPath = pathExpr.replace(/['"`]/g, '').trim();
        if (!normalizedPath) break;
        const mutateRegexGlobal = new RegExp(mutateRe.source, 'g');
        let mutateMatch = null;
        let gm;
        while ((gm = mutateRegexGlobal.exec(windowCode)) !== null) {
          // Compare the whole balanced first argument so a parent-dir check
          // (`existsSync(dir)`) never matches a child file (`rmSync(path.join(dir, f))`).
          const after = window.slice(gm.index + gm[0].length, gm.index + gm[0].length + 200);
          const afterCode = windowCode.slice(gm.index + gm[0].length, gm.index + gm[0].length + 200);
          if (/\bopen(?:Sync)?\s*\($/.test(gm[0]) && this._isReadOnlyOpen(after, afterCode)) continue;
          const firstArg = balancedFirstArg(after, afterCode).replace(/['"`]/g, '').trim();
          if (firstArg === normalizedPath) {
            mutateMatch = gm;
            break;
          }
        }
        if (!mutateMatch) break;

        issues += this._flag(result, `race-condition:fs-toctou:${rel}:${i + 1}`, {
          severity: isTestFile ? 'warning' : 'error',
          file: rel,
          line: i + 1,
          check: m[0].slice(0, 60),
          mutate: mutateMatch[0].slice(0, 60),
          message: `${rel}:${i + 1} fs TOCTOU — \`${m[0].trim()}\` followed by \`${mutateMatch[0].trim()}\` on \`${normalizedPath.slice(0, 40)}\`; between the check and the act another process can change the file (CWE-367)`,
          suggestion: 'Use atomic primitives: `fs.open(path, "wx")` creates-if-absent atomically; `fs.writeFile(path, data, { flag: "wx" })` for exclusive write. For deletes, catch ENOENT instead of pre-checking.',
        });
        break;
      }

      issues += this._lostUpdate(lines, masked, i, rel, result);
      issues += this._ormLostUpdate(lines, masked, i, rel, result);

      // --- DB get-or-create / get-then-update races ---
      for (const findRe of DB_FIND_RES) {
        const m = findRe.exec(code);
        if (!m) continue;
        const modelExpr = m[1];
        if (!modelExpr) continue;

        // Is there a mutating call on the same model? A call, so masked.
        const mutateRe = new RegExp(
          `\\b${modelExpr.replace(/[.$]/g, (c) => `\\${c}`)}\\.(?:${DB_MUTATE_METHODS.join('|')})\\s*\\(`,
        );
        const mutateMatch = this._forwardWindow(masked, i, 15).match(mutateRe);
        if (!mutateMatch) continue;
        if (this._dbRaceGuarded(lines, masked, i, m, modelExpr)) continue;

        issues += this._flag(result, `race-condition:get-or-create:${rel}:${i + 1}`, {
          severity: 'warning',
          file: rel,
          line: i + 1,
          model: modelExpr,
          check: m[0].slice(0, 60),
          mutate: mutateMatch[0].slice(0, 60),
          message: `${rel}:${i + 1} get-or-create race — \`${m[0].trim()}\` then \`${mutateMatch[0].trim()}\` on \`${modelExpr}\` with no \`$transaction\`/\`FOR UPDATE\`/upsert visible; two concurrent requests will both see "not found" and both create`,
          suggestion: 'Replace with an atomic upsert (`prisma.user.upsert({...})`), or wrap in `$transaction` with a unique constraint + try/catch on the duplicate-key error. For read-modify-write, use `SELECT ... FOR UPDATE` or optimistic-locking with a version column.',
        });
        break;
      }
    }

    return issues;
  }

  /** True when the find itself runs under a transaction, lock or conflict guard on the same model. */
  _dbRaceGuarded(lines, masked, i, findMatch, modelExpr) {
    if (insideTransaction(masked, i, findMatch.index)) return true;
    const args = balancedFirstArg(
      masked[i].slice(findMatch.index + findMatch[0].length) + '\n' + this._forwardWindow(masked, i, 6),
      masked[i].slice(findMatch.index + findMatch[0].length) + '\n' + this._forwardWindow(masked, i, 6),
    );
    if (FIND_OPTION_RE.test(args)) return true;
    const text = commentFreeWindow(lines, masked, i, 16);
    if (SESSION_GUARD_RE.test(text)) return true;
    const tables = tableNames(modelExpr);
    const guardNearTable = SQL_GUARD_RES.some((re) => {
      const hit = re.exec(text);
      if (!hit) return false;
      const around = literalAround(text, hit.index).toLowerCase();
      return tables.some((t) => new RegExp(`(?:^|[^a-z0-9])${t}s?(?:[^a-z0-9]|$)`).test(around));
    });
    if (guardNearTable) return true;
    const handled = /\bcatch\b/.test(this._forwardWindow(masked, i, 15));
    return handled && UNIQUE_CODE_RES.some((re) => re.test(text));
  }

  /** `const acct = await db.account.findUnique(..); db.account.update({ data: { balance: acct.balance + 10 } })`. */
  _ormLostUpdate(lines, masked, i, rel, result) {
    const read = ROW_READ_RE.exec(masked[i]);
    if (!read) return 0;
    const [, row, model] = read;
    const esc = (t) => t.replace(/[.$]/g, (c) => `\\${c}`);
    const window = this._forwardWindow(masked, i, 12);
    const update = new RegExp(`\\b${esc(model)}\\.(?:update|updateOne|updateMany)\\s*\\(`).exec(window);
    if (!update) return 0;
    const call = window.slice(update.index, update.index + 500);
    const derived = new RegExp(`\\b${esc(row)}\\s*\\??\\.\\s*[A-Za-z_$][\\w$]*\\s*[-+*]\\s*[\\w$(]`).exec(call);
    if (!derived || this._dbRaceGuarded(lines, masked, i, read, model)) return 0;
    return this._flag(result, `race-condition:lost-update:${rel}:${i + 1}`, {
      severity: 'warning',
      file: rel,
      line: i + 1,
      message: `${rel}:${i + 1} lost-update race — \`${row}\` is read, then \`${update[0].trim()}\` writes a value computed from it (\`${derived[0].trim()}\`); two concurrent requests read the same value and one change is lost`,
      suggestion: 'Use an atomic update (`{ increment: n }`, `UPDATE ... SET n = n + $1`, `{ $inc: ... }`) or read with `FOR UPDATE` inside a transaction.',
    });
  }

  /** `row.count = row.count + 1; await row.save()` -- the in-memory read-modify-write (lost update). */
  _lostUpdate(lines, masked, i, rel, result) {
    const code = masked[i];
    const m = LOST_UPDATE_FINDERS.map((find) => find(code)).find(Boolean);
    if (!m) return 0;
    const row = m[1];
    const saveRe = new RegExp(`\\b${row.replace(/[.$]/g, (c) => `\\${c}`)}\\.(?:save|update)\\s*\\(`);
    const save = this._forwardWindow(masked, i, 8).match(saveRe);
    if (!save || insideTransaction(masked, i, m.index)) return 0;
    return this._flag(result, `race-condition:lost-update:${rel}:${i + 1}`, {
      severity: 'warning',
      file: rel,
      line: i + 1,
      message: `${rel}:${i + 1} lost-update race — \`${m[0].trim()}\` then \`${save[0].trim()}\`; two concurrent requests read the same value and one increment is lost`,
      suggestion: 'Use an atomic increment (`row.increment("field")`, `UPDATE ... SET n = n + 1`, `{ $inc: ... }`, Prisma `{ increment: 1 }`) or lock the row (`SELECT ... FOR UPDATE`) inside a transaction.',
    });
  }

  _forwardWindow(lines, startLine, count) {
    return lines.slice(startLine + 1, Math.min(lines.length, startLine + 1 + count)).join('\n');
  }

  /** Forward window bounded to the enclosing function scope so a sibling function's fs mutate never blames this check. */
  _scopedForwardWindow(lines, masked, startLine, checkCol, count) {
    const before = (masked[startLine] || '').slice(0, checkCol);
    const arrowIdx = before.lastIndexOf('=>');
    if (arrowIdx !== -1) {
      let inExprArrow = true, pd = 0;
      for (const ch of before.slice(arrowIdx + 2)) {
        if (ch === '{' || ch === ';' || (pd === 0 && ch === ',')) { inExprArrow = false; break; }
        if (ch === '(' || ch === '[') pd += 1;
        else if ((ch === ')' || ch === ']') && --pd < 0) { inExprArrow = false; break; }
      }
      if (inExprArrow) return { raw: '', code: '' };
    }
    let depth = 0, fnDepth = 0;
    for (let k = startLine; k >= Math.max(0, startLine - 120); k -= 1) {
      const txt = k === startLine ? before : (masked[k] || '');
      for (let c = txt.length - 1; c >= 0; c -= 1) {
        if (txt[c] === '}') depth += 1;
        else if (txt[c] === '{') {
          if (depth > 0) { depth -= 1; continue; }
          fnDepth += 1;
          const head = ((masked[k - 1] || '') + '\n' + txt.slice(0, c)).slice(-160);
          const ctrl = /(?:^|[;{}])\s*(?:\}\s*)?(?:if|for|while|switch|try|catch|else|do|finally|with)\b[^;{}]*$/.test(head);
          if (!ctrl && (/\bfunction\b|=>/.test(head) || /(?:^|[;{}])\s*(?:(?:static|async|public|private|protected)\s+)*\*?\s*[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::\s*[^={]+)?\s*$/.test(head))) { k = -1; break; }
        }
      }
    }
    let cur = fnDepth;
    const rawOut = [], codeOut = [];
    for (const ch of (masked[startLine] || '').slice(checkCol)) {
      if (ch === '{') cur += 1;
      else if (ch === '}' && --cur <= 0 && fnDepth > 0) return { raw: '', code: '' };
    }
    for (let k = startLine + 1, end = Math.min(lines.length, startLine + 1 + count); k < end; k += 1) {
      const mc = masked[k] || '';
      if (fnDepth === 0 && /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\b/.test(mc)) break;
      let cut = -1;
      for (let c = 0; c < mc.length; c += 1) {
        if (mc[c] === '{') cur += 1;
        else if (mc[c] === '}' && --cur <= 0 && fnDepth > 0) { cut = c; break; }
      }
      if (cut !== -1) { rawOut.push(lines[k].slice(0, cut)); codeOut.push(mc.slice(0, cut)); break; }
      rawOut.push(lines[k]); codeOut.push(mc);
    }
    return { raw: rawOut.join('\n'), code: codeOut.join('\n') };
  }

  /** True when `fs.open(p)` / `fs.openSync(p, 'r')` opens read-only (default `'r'` or explicit read-only flag). */
  _isReadOnlyOpen(after, afterCode) {
    let depth = 0, comma = -1;
    for (let i = 0; i < afterCode.length; i += 1) {
      const ch = afterCode[i];
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) break; depth -= 1; }
      else if (ch === ',' && depth === 0) { comma = i; break; }
    }
    if (comma === -1) return true;
    const flag = balancedFirstArg(after.slice(comma + 1), afterCode.slice(comma + 1));
    return /^(?:['"`](?:r|rs|sr)['"`]|(?:[A-Za-z_$][\w$]*\.)*O_RDONLY)$/.test(flag)
      || (/\bO_RDONLY\b/.test(flag) && !/\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/.test(flag));
  }

  _escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = RaceConditionModule;
