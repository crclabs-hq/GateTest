'use strict';
/**
 * Java line rules. Matched on the masked line (the C-like grammar in
 * src/core/source-strip.js keeps `"` delimiters and blanks the content), so
 * a literal operand is visible as `"   "` without its words. Planted bugs and
 * quiet idioms: reliability-corpus/language-recall/java/, measured by
 * scripts/language-recall.js.
 */

const { codeMatches, stringLiteralAt } = require('./shared');
const { javaMultilineSqlFlow } = require('../multiline-sql-flow');
const F = require('../const-flow');
const javaFlow = require('../const-flow-java');
const { tokenize, parseTokens } = require('../const-flow-parse');

const CATCH_RE = /\bcatch\s*\(([^)]*)\)\s*\{(.*)$/;

/**
 * Where an empty catch body ends: { line, comment } when the block opened on
 * this line closes with nothing but whitespace or comments inside it, else
 * null. The old rule saw only `catch (…) {}` on ONE line, and the shape
 * real code takes is two lines — `} catch (IOException e) {` then `}`.
 */
function emptyCatchBody(ctx) {
  const m = CATCH_RE.exec(ctx.masked);
  if (!m) return null;
  const afterBrace = ctx.masked.length - m[2].length;
  const rest = m[2];
  if (rest.trim().startsWith('}')) {
    const close = afterBrace + rest.indexOf('}');
    return { comment: /\/\/|\/\*/.test(ctx.raw.slice(afterBrace, close)) };
  }
  if (rest.trim() !== '') return null;
  let comment = false;
  for (let k = ctx.index + 1; k < ctx.maskedLines.length; k += 1) {
    const masked = ctx.maskedLines[k];
    if (!masked.trim()) { if (ctx.rawLines[k].trim()) comment = true; continue; }
    return masked.trim().startsWith('}') ? { comment } : null;
  }
  return null;
}

/**
 * An empty catch that says why is a decision, not an accident. Checkstyle's
 * EmptyCatchBlock allows a commented block by default, and a parameter named
 * `ignored` / `expected` (or Java 22's unnamed `_`) is the convention
 * IntelliJ and Error Prone read the same way.
 */
function emptyCatchIsDeliberate(ctx) {
  const body = emptyCatchBody(ctx);
  if (body && body.comment) return 'the empty block carries a comment saying why';
  const param = CATCH_RE.exec(ctx.masked)[1].trim().split(/\s+/).pop();
  if (/^(?:ignored?|expected|_)$/.test(param)) return `the parameter is named \`${param}\``;
  return null;
}

function splitTopLevelPlus(maskedArg, cleanArg) {
  const out = [];
  let depth = 0;
  let segStart = 0;
  for (let i = 0; i < maskedArg.length; i += 1) {
    const ch = maskedArg[i];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '+' && depth === 0 && maskedArg[i - 1] !== '+' && maskedArg[i + 1] !== '+') {
      out.push({ masked: maskedArg.slice(segStart, i).trim(), clean: cleanArg.slice(segStart, i).trim() });
      segStart = i + 1;
    }
  }
  out.push({ masked: maskedArg.slice(segStart).trim(), clean: cleanArg.slice(segStart).trim() });
  return out.filter((o) => o.masked.length > 0);
}

/**
 * `"SELECT … FROM " + TABLE` concatenates a compile-time constant, which
 * cannot carry input. Walk across continuation lines up to the matching `)`
 * that closes the call (depth 1 → 0); every operand after the literal must be
 * another string/char/numeric literal, a SCREAMING_CASE constant, or proven
 * constant by `const-flow-java` over unmasked (comment-stripped) text.
 */
function onlyConstantsConcatenated(ctx, matchEnd) {
  // The argument runs from the match to the top-level comma or parenthesis
  // that ends the first call argument (depth 1 -> 0), spanning continuation
  // lines (bounded to 24 lines) so multi-line string-literal SQL
  // (`"SELECT … " +\n "FROM …"`) is judged on its full expression.
  let depth = 1;
  const maskedParts = [];
  const rawParts = [];
  const maxLines = Math.min(ctx.maskedLines.length, ctx.index + 24);
  for (let lineIdx = ctx.index; lineIdx < maxLines && depth > 0; lineIdx += 1) {
    const line = ctx.maskedLines[lineIdx];
    const rawLine = ctx.rawLines ? ctx.rawLines[lineIdx] : line;
    const start = lineIdx === ctx.index ? matchEnd : 0;
    let end = line.length;
    for (let pos = start; pos < line.length; pos += 1) {
      const ch = line[pos];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { end = pos; break; }
      } else if (ch === ',' && depth === 1) {
        depth = 0;
        end = pos;
        break;
      }
    }
    maskedParts.push(line.slice(start, end));
    rawParts.push(rawLine.slice(start, end));
  }
  if (depth !== 0) return null;
  const maskedArg = maskedParts.join('\n');
  const cleanArg = javaFlow.withoutComments(rawParts.join('\n'), maskedArg);
  const operands = splitTopLevelPlus(maskedArg, cleanArg);
  if (operands.length === 0) return null;
  const constant = (s) => /^"\s*"$/.test(s)
    || /^'\s*'$/.test(s)
    || /^\d+(?:\.\d+)?[lLfFdD]?$/.test(s)
    || /^(?:[\w$]+\.)*[A-Z][A-Z0-9_]*$/.test(s);
  if (operands.every((o) => constant(o.masked))) return 'only compile-time constants are concatenated';
  try {
    const state = javaFlow.stateBefore(ctx.rawLines, ctx.maskedLines, ctx.index);
    if (!state) return null;
    const allFlowConst = operands.every(({ masked, clean }) => {
      if (constant(masked)) return true;
      const toks = tokenize(clean, 'java');
      const ast = toks ? parseTokens(toks, 'java') : null;
      const v = ast ? F.scalar(F.evalNode(ast, state)) : null;
      return Boolean(v) && v.k === 'c';
    });
    return allFlowConst ? 'every concatenated operand resolves to a compile-time constant' : null;
  } catch { return null; } // error-ok: a proof that cannot run proves nothing, so the finding stays
}

const SQL_EXEC_RE = /\.(?:executeQuery|executeUpdate|executeLargeUpdate|execute|prepareStatement|prepareCall|addBatch|createQuery|createNativeQuery)\s*\(\s*"[^"\n]*"\s*\+/g;

/** ECB is the default mode for a bare block-cipher name. RSA's "ECB" is a naming artefact, not a block mode. */
const ECB_TRANSFORM_RE = /^(?:AES|DES|DESede|TripleDES|Blowfish|RC2)(?:\/ECB\/[^/]*)?$/;

const JAVA_SPEC = {
  name: 'java',
  displayName: 'Java',
  extensions: ['.java'],
  mask: true,
  patterns: [
    { name: 'sysout', pattern: /^\s*System\.out\.print(ln)?\s*\(/, severity: 'info',
      message: 'System.out in source — use a logger',
      suggestion: 'Replace with SLF4J / java.util.logging.' },
    { name: 'catch-exception', pattern: /catch\s*\(\s*Exception\s+\w+\s*\)/, severity: 'warning',
      message: 'catch (Exception e) swallows too broadly — catches RuntimeExceptions unintentionally',
      suggestion: 'Catch specific exception classes. If truly needed, comment why Exception is correct.' },
    { name: 'empty-catch', detect: (ctx) => emptyCatchBody(ctx) !== null, quietIf: emptyCatchIsDeliberate,
      severity: 'error',
      message: 'Empty catch block silently swallows errors',
      suggestion: 'At minimum log the exception. Re-throw if the caller should know.' },
    { name: 'printstacktrace', pattern: /\.printStackTrace\s*\(\s*\)/, severity: 'warning',
      message: 'e.printStackTrace() writes to stderr without context',
      suggestion: 'Use a logger: log.error("context", e).' },
    // OWASP SQL Injection Prevention Cheat Sheet: a query string built by
    // concatenation and handed to the driver.
    { name: 'sql-concat', severity: 'error',
      detect: (ctx) => codeMatches(ctx, SQL_EXEC_RE).some(({ end }) => !onlyConstantsConcatenated(ctx, end)) || javaMultilineSqlFlow(ctx),
      message: 'SQL built by string concatenation and passed to JDBC/JPA — SQL injection risk (CWE-89)',
      suggestion: 'Use a PreparedStatement with ? placeholders and setString/setInt.' },
    { name: 'object-input-stream', pattern: /\bnew\s+ObjectInputStream\s*\(/, severity: 'warning',
      message: 'ObjectInputStream.readObject on untrusted bytes is remote code execution (CWE-502)',
      suggestion: 'Use a data format (JSON), or an allow-listing stream (ObjectInputFilter / ValidatingObjectInputStream).' },
    { name: 'cipher-ecb', severity: 'warning',
      detect: (ctx) => codeMatches(ctx, /\bCipher\.getInstance\s*\(/g).some(({ end }) => {
        const t = stringLiteralAt(ctx.raw, end);
        return t !== null && ECB_TRANSFORM_RE.test(t.trim());
      }),
      message: 'Block cipher in ECB mode (the default for a bare "AES") leaks plaintext patterns (CWE-327)',
      suggestion: 'Name an authenticated mode: Cipher.getInstance("AES/GCM/NoPadding").' },
    // `==` on a String compares references. The masked line keeps the quote
    // delimiters, so a literal operand is `"…"`; a char literal is `'…'`.
    { name: 'string-reference-eq', pattern: /"\s*(?:==|!=)|(?<![<>=!])(?:==|!=)\s*"/, severity: 'warning',
      message: 'String compared with == / != — compares references, not contents (CWE-597)',
      suggestion: 'Use "literal".equals(value) or Objects.equals(a, b).' },
  ],
};

module.exports = { JAVA_SPEC, emptyCatchBody };
