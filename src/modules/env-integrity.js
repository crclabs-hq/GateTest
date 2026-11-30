/**
 * Env-File Integrity Module — scans .env, .env.*, .env.example files for:
 *   1. Non-ASCII / Unicode leading bytes on variable lines (U+2248, BOM, etc.)
 *   2. Smart / curly quotes in values ('...' "..." « »)
 *   3. Trailing whitespace on value lines
 *   4. Unterminated quotes in values (a quoted value that spans lines and is
 *      closed later is one value, not a finding)
 *   5. Variable names with invalid characters
 *   6. Duplicate keys (the later one silently wins)
 *   7. Malformed lines (not a comment, not blank, no `=`)
 * Every problem is its own finding with its line number.
 * Provides auto-fix suggestions.
 */

const BaseModule = require('./base-module');
const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { isExcludedDir } = require('../core/walk-excludes');

const SMART_QUOTE_RE   = /[‘’“”«»‹›`]/;
const NON_ASCII_LEAD   = /^[^\x00-\x7F]/;
const TRAILING_SPACE   = /[^\S\n]\r?$/;
const VALID_VAR_NAME   = /^[A-Za-z_][A-Za-z0-9_]*$/;
const COMMENT_LINE     = /^\s*#/;
const BLANK_LINE       = /^\s*$/;
const CONTINUATION     = /\\$/;
const ASSIGNMENT_START = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=/;
// How far a quoted value may run before it is called unterminated.
const MAX_VALUE_LINES  = 200;

// The line (index) that closes a quoted value opened on line `idx`, or -1. A
// closing line ends with the quote and does not itself start a new assignment,
// so `A="x` followed by `B="y"` leaves A unterminated.
function closingLine(lines, idx, quote) {
  const last = Math.min(lines.length - 1, idx + MAX_VALUE_LINES);
  for (let i = idx + 1; i <= last; i++) {
    if (ASSIGNMENT_START.test(lines[i])) return -1;
    if (lines[i].trimEnd().endsWith(quote)) return i;
  }
  return -1;
}

// Does the quoted value that starts `text` close on the same line? Anything after
// the closing quote (`A="v" # comment`, `B='a=b' # c`) is not part of the value.
function closesOnLine(text, quote) {
  for (let i = 1; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') { i++; continue; }
    if (text[i] === quote) return true;
  }
  return false;
}

class EnvIntegrityModule extends BaseModule {
  constructor() { super('envIntegrity', 'Env-File Integrity Linter'); }

  async run(result, config) {
    const root = config.projectRoot;
    const envFiles = this._findEnvFiles(root);

    if (envFiles.length === 0) {
      // Nothing to inspect: NOT CHECKED (not applicable), never a silent pass (Doctrine 1).
      result.addCheck('env-integrity-no-files', true, { severity: 'info', notApplicable: true, message: 'no .env files in this repository' });
      return;
    }

    let totalIssues = 0;
    for (const file of envFiles) {
      const count = this._lintFile(file, repoRelative(root, file), result);
      totalIssues += count;
    }

    // Inspected: always say so. A diff-scoped run drops findings in files the change did not touch, and
    // without this record the module left no check at all and was filed "produced no checks" (audit A5).
    result.addCheck('env-integrity-inspected', true, { severity: 'info', evidence: true, message: `${envFiles.length} env file(s) inspected${totalIssues ? `, ${totalIssues} finding(s)` : ''}` });
  }

  _lintFile(file, rel, result) {
    let content;
    try {
      const raw = fs.readFileSync(file);

      // Check for BOM (EF BB BF) at file start
      if (raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
        result.addCheck(`env-bom:${rel}`, false, {
          severity: 'error',
          file,
          fix: `${rel}: File has UTF-8 BOM at start — many parsers will include the BOM in the first variable name. Remove with: sed -i '1s/^\\xef\\xbb\\xbf//' ${rel}`,
        });
      }
      content = raw.toString('utf8');
    } catch { return 0; }

    let issues = 0;
    // Split on \r?\n, not bare \n — a CRLF-encoded file (common on Windows,
    // and the default for git checkouts with core.autocrlf) would otherwise
    // leave a trailing \r on every line, which TRAILING_SPACE below then
    // misreads as real trailing whitespace on every single value line.
    const lines = content.split(/\r\n|\r|\n/);
    const firstSeen = new Map(); // key -> line of its first definition

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (COMMENT_LINE.test(line) || BLANK_LINE.test(line) || CONTINUATION.test(line)) continue;
      const ctx = { file, rel, lineNum: idx + 1, result };

      const eqIdx = line.indexOf('=');
      if (eqIdx === -1) { // not a key=value line
        // The line number only: a line with no key can be a bare secret or the body of a private key.
        this._flag(ctx, 'env-malformed-line', 'warning', `${rel}:${ctx.lineNum} — not a comment, not blank and not KEY=value. dotenv, docker and systemd skip or reject it.\nFix: make it KEY=value, or comment it out with #.`);
        issues++;
        continue;
      }

      const varName = line.slice(0, eqIdx).trim().replace(/^export\s+/, '');
      const value   = line.slice(eqIdx + 1);
      // Findings name the KEY only when it is a clean identifier; text before an
      // `=` that is not one (a base64 body line `MIIB...==`) can be secret material.
      ctx.key = VALID_VAR_NAME.test(varName) ? varName : 'this variable';
      issues += this._lintAssignment(ctx, varName, value, firstSeen);

      const close = this._quoteProblem(lines, idx, value);
      if (close === 'unterminated') {
        this._flag(ctx, 'env-unpaired-quote', 'warning', `${rel}:${ctx.lineNum} — value for ${ctx.key} has an unterminated quote. The parser may read beyond this line or misparse the value.`);
        issues++;
      } else if (typeof close === 'number') idx = close; // a multi-line quoted value: skip its body
    }

    return issues;
  }

  _flag(ctx, name, severity, fix) {
    ctx.result.addCheck(`${name}:${ctx.rel}:${ctx.lineNum}`, false, { severity, file: ctx.file, fix });
  }

  // 'unterminated' | line index of the closing line | null (balanced / unquoted)
  _quoteProblem(lines, idx, value) {
    const trimVal = value.trim();
    const quote = trimVal[0];
    if ((quote !== '"' && quote !== "'") || closesOnLine(trimVal, quote)) return null;
    const close = closingLine(lines, idx, quote);
    return close === -1 ? 'unterminated' : close;
  }

  // Checks 1-3 and the duplicate key for one KEY=value line; returns the count.
  _lintAssignment(ctx, varName, value, firstSeen) {
    const { rel, lineNum } = ctx;
    let issues = 0;

    // 1. Non-ASCII leading byte on variable name
    if (NON_ASCII_LEAD.test(varName)) {
      const codePoint = varName.codePointAt(0).toString(16).padStart(4, '0').toUpperCase();
      this._flag(ctx, 'env-non-ascii', 'error', `${rel}:${lineNum} — variable name starts with non-ASCII character U+${codePoint} (a Unicode lookalike of an ASCII letter). systemd/dotenv will silently ignore this line.\nFix: delete and retype the variable name using only ASCII characters.`);
      issues++;
    }

    // 2. Invalid variable name characters
    if (varName && VALID_VAR_NAME.test(varName) === false && !NON_ASCII_LEAD.test(varName)) {
      this._flag(ctx, 'env-invalid-name', 'warning', `${rel}:${lineNum} — variable name contains invalid characters. Use only [A-Za-z0-9_] starting with a letter or underscore.`);
      issues++;
    }

    // 2b. Duplicate key: the later definition silently wins
    if (VALID_VAR_NAME.test(varName)) {
      if (firstSeen.has(varName)) {
        this._flag(ctx, 'env-duplicate-key', 'warning', `${rel}:${lineNum} — ${ctx.key} is already defined on line ${firstSeen.get(varName)}; the later value silently wins and the earlier one is dead.\nFix: delete one of the two definitions.`);
        issues++;
      } else firstSeen.set(varName, lineNum);
    }

    // 3. Smart / curly quotes in value
    if (SMART_QUOTE_RE.test(value)) {
      const chars = [...value].filter(c => SMART_QUOTE_RE.test(c)).map(c => `U+${c.codePointAt(0).toString(16).padStart(4, '0').toUpperCase()}`).join(', ');
      this._flag(ctx, 'env-smart-quote', 'error', `${rel}:${lineNum} — value for ${ctx.key} contains smart/curly quotes (${chars}). These look like normal quotes but are different characters — parsers will include them in the value.\nFix: retype the quotes using " or ' (ASCII).`);
      issues++;
    }

    // 4. Trailing whitespace in value
    if (TRAILING_SPACE.test(value)) {
      this._flag(ctx, 'env-trailing-space', 'warning', `${rel}:${lineNum} — value for ${ctx.key} has trailing whitespace. Some parsers include it in the value, causing subtle mismatches.\nFix: remove trailing whitespace: sed -i 's/[[:space:]]*$//' ${rel}`);
      issues++;
    }
    return issues;
  }

  _findEnvFiles(root) {
    const results = [];
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return results; }

    for (const e of entries) {
      if (e.isDirectory()) continue;
      const name = e.name;
      // Match: .env, .env.local, .env.production, .env.example, .env.*.example, etc.
      if (/^\.env(\.|$)/.test(name) || name === '.env') {
        results.push(path.join(root, name));
      }
    }

    // Also scan one level deep (apps/web/.env, packages/api/.env, etc.)
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (isExcludedDir(e.name)) continue;
      const sub = path.join(root, e.name);
      try {
        for (const se of fs.readdirSync(sub, { withFileTypes: true })) {
          if (!se.isDirectory() && /^\.env(\.|$)/.test(se.name)) {
            results.push(path.join(sub, se.name));
          }
        }
      } catch { /* error-ok — unreadable subdirectory — its .env files are not scanned */ }
    }

    return results;
  }
}

module.exports = EnvIntegrityModule;
