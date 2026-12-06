'use strict';

/**
 * Structural SQL DDL AST Parser.
 *
 * Zero-dependency, strictly linear-time SQL lexer and statement-level DDL/DML
 * AST parser. Uses an explicit lexical state machine (`plain`, `single`,
 * `double`, `backtick`, `dollar`, `line-comment`, `block-comment`) to split
 * top-level `;`-delimited statements while ignoring semicolons and keywords
 * inside string literals, comments, and `$$ ... $$` / `$tag$ ... $tag$` bodies.
 */

const NON_COLUMN_ADD_TARGETS = new Set([
  'COLUMN', 'CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'INDEX',
  'KEY', 'FULLTEXT', 'SPATIAL', 'PARTITION', 'EXCLUDE', 'PERIOD', 'SYSTEM', 'IF',
]);
const CREATE_MODIFIERS = new Set(['OR', 'REPLACE', 'UNIQUE', 'TEMP', 'TEMPORARY', 'UNLOGGED', 'GLOBAL', 'LOCAL']);
const COPY_FILTER_WORDS = new Set(['WHERE', 'LIMIT', 'JOIN', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT']);

const isIdentStart = (ch) => (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_';
const isIdentPart = (ch) => isIdentStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
const isWord = (tok, ...words) => Boolean(tok && tok.type === 'word' && (words.length === 0 || words.includes(tok.upper)));
const isPunct = (tok, ch) => Boolean(tok && tok.type === 'punct' && tok.value === ch);

function readDollarTag(src, start) {
  if (src[start] !== '$') return null;
  if (src[start + 1] === '$') return '$$';
  const maxEnd = Math.min(src.length, start + 65);
  let j = start + 1;
  if (j >= maxEnd || !isIdentStart(src[j])) return null;
  for (j += 1; j < maxEnd; j += 1) {
    const c = src[j];
    if (c === '$') return src.slice(start, j + 1);
    if (!isIdentStart(c) && !(c >= '0' && c <= '9')) return null;
  }
  return null;
}

/** Linear-time SQL lexical state machine preserving exact 1-based line numbers. */
function tokenizeSqlDdl(source) {
  const src = String(source || '');
  const n = src.length;
  const tokens = [];
  let mode = 'plain';
  let line = 1; let start = 0; let startLine = 1; let dollarTag = '';

  for (let i = 0; i < n; ) {
    const ch = src[i];
    if (mode === 'line-comment') { if (ch === '\n') { line += 1; mode = 'plain'; } i += 1; continue; }
    if (mode === 'block-comment') {
      if (ch === '*' && src[i + 1] === '/') { mode = 'plain'; i += 2; continue; }
      if (ch === '\n') line += 1;
      i += 1; continue;
    }
    if (mode === 'single') {
      if (ch === "'" && src[i + 1] === "'") { i += 2; continue; }
      if (ch === "'") { tokens.push({ type: 'string', value: src.slice(start, i).replace(/''/g, "'"), line: startLine, endLine: line }); mode = 'plain'; i += 1; continue; }
      if (ch === '\n') line += 1;
      i += 1; continue;
    }
    if (mode === 'double') {
      if (ch === '"' && src[i + 1] === '"') { i += 2; continue; }
      if (ch === '"') { tokens.push({ type: 'ident', value: src.slice(start, i).replace(/""/g, '"'), quoted: true, line: startLine }); mode = 'plain'; i += 1; continue; }
      if (ch === '\n') line += 1;
      i += 1; continue;
    }
    if (mode === 'backtick') {
      if (ch === '`' && src[i + 1] === '`') { i += 2; continue; }
      if (ch === '`') { tokens.push({ type: 'ident', value: src.slice(start, i).replace(/``/g, '`'), quoted: true, line: startLine }); mode = 'plain'; i += 1; continue; }
      if (ch === '\n') line += 1;
      i += 1; continue;
    }
    if (mode === 'dollar') {
      if (ch === '$' && src.startsWith(dollarTag, i)) { tokens.push({ type: 'dollar-string', tag: dollarTag, value: src.slice(start, i), line: startLine, endLine: line }); mode = 'plain'; i += dollarTag.length; continue; }
      if (ch === '\n') line += 1;
      i += 1; continue;
    }
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') { i += 1; continue; }
    if (ch === '-' && src[i + 1] === '-') { mode = 'line-comment'; i += 2; continue; }
    if (ch === '/' && src[i + 1] === '*') { mode = 'block-comment'; i += 2; continue; }
    if (ch === "'") { mode = 'single'; start = i + 1; startLine = line; i += 1; continue; }
    if (ch === '"') { mode = 'double'; start = i + 1; startLine = line; i += 1; continue; }
    if (ch === '`') { mode = 'backtick'; start = i + 1; startLine = line; i += 1; continue; }
    if (ch === '[') {
      const m = /^\[([A-Za-z_][\w ]{0,127})\]/.exec(src.slice(i, i + 130));
      if (m) { tokens.push({ type: 'ident', value: m[1], quoted: true, line }); i += m[0].length; continue; }
    }
    if (ch === '$') {
      const tag = readDollarTag(src, i);
      if (tag) { dollarTag = tag; mode = 'dollar'; start = i + tag.length; startLine = line; i += tag.length; continue; }
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < n && isIdentPart(src[j]) && !(src[j] === '$' && readDollarTag(src, j))) j += 1;
      const value = src.slice(i, j);
      tokens.push({ type: 'word', value, upper: value.toUpperCase(), line });
      i = j; continue;
    }
    if (ch >= '0' && ch <= '9') {
      let j = i + 1;
      while (j < n && ((src[j] >= '0' && src[j] <= '9') || src[j] === '.')) j += 1;
      tokens.push({ type: 'number', value: src.slice(i, j), line });
      i = j; continue;
    }
    tokens.push({ type: 'punct', value: ch, line });
    i += 1;
  }
  return tokens;
}

/** Split tokenized SQL into top-level `;`-delimited statements. */
function splitSqlStatements(tokens) {
  const statements = [];
  let cur = [];
  let depth = 0;
  const flush = () => {
    if (!cur.length) return;
    statements.push({ tokens: cur, startLine: cur[0].line, endLine: cur[cur.length - 1].endLine || cur[cur.length - 1].line });
    cur = [];
  };
  for (const tok of tokens) {
    if (isPunct(tok, '(')) depth += 1;
    else if (isPunct(tok, ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isPunct(tok, ';')) { flush(); continue; }
    cur.push(tok);
  }
  flush();
  return statements;
}

function readQualifiedName(tokens, start) {
  const parts = [];
  let j = start;
  while (j < tokens.length && tokens[j] && (tokens[j].type === 'word' || tokens[j].type === 'ident')) {
    parts.push(tokens[j].value);
    j += 1;
    if (isPunct(tokens[j], '.')) j += 1;
    else break;
  }
  if (!parts.length) return null;
  return { parts, schema: parts.length > 1 ? parts.slice(0, -1).join('.') : null, table: parts[parts.length - 1], qualifiedName: parts.join('.'), next: j };
}

function hasTopLevelWord(tokens, start, ...words) {
  for (let i = start, depth = 0; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], '(')) depth += 1;
    else if (isPunct(tokens[i], ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isWord(tokens[i], ...words)) return true;
  }
  return false;
}

function hasWordSeq(tokens, ...seq) {
  for (let i = 0, depth = 0; i <= tokens.length - seq.length; i += 1) {
    if (isPunct(tokens[i], '(')) { depth += 1; continue; }
    if (isPunct(tokens[i], ')')) { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && seq.every((w, k) => isWord(tokens[i + k], w))) return true;
  }
  return false;
}

function splitAlterActions(tokens, start) {
  const actions = [];
  let cur = [];
  for (let i = start, depth = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (isPunct(tok, '(')) depth += 1;
    else if (isPunct(tok, ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isPunct(tok, ',')) { if (cur.length) actions.push(cur); cur = []; continue; }
    cur.push(tok);
  }
  if (cur.length) actions.push(cur);
  return actions;
}

function parseAlterActions(tbl, actions) {
  const nodes = [];
  const base = { table: tbl.table, schema: tbl.schema, qualifiedName: tbl.qualifiedName };

  for (const act of actions) {
    const head = act[0];
    const line = head.line;
    const endLine = act[act.length - 1].endLine || act[act.length - 1].line;

    if (isWord(head, 'DROP') && isWord(act[1], 'COLUMN')) {
      const ifExists = isWord(act[2], 'IF') && isWord(act[3], 'EXISTS');
      const col = readQualifiedName(act, ifExists ? 4 : 2);
      nodes.push({ type: 'DropColumn', ...base, column: col ? col.table : '', ifExists, line, endLine });
    } else if (isWord(head, 'ADD') && isWord(act[1], 'CONSTRAINT')) {
      const constraintName = act[2] && (act[2].type === 'word' || act[2].type === 'ident') ? act[2].value : '';
      const rest = act.slice(2);
      const constraintKind = hasTopLevelWord(act, 2, 'CHECK') ? 'CHECK'
        : hasWordSeq(rest, 'FOREIGN', 'KEY') ? 'FOREIGN KEY'
          : hasTopLevelWord(act, 2, 'UNIQUE') ? 'UNIQUE'
            : hasWordSeq(rest, 'PRIMARY', 'KEY') ? 'PRIMARY KEY'
              : hasTopLevelWord(act, 2, 'EXCLUDE') ? 'EXCLUDE' : 'OTHER';
      const notValid = hasWordSeq(act, 'NOT', 'VALID');
      const validatesExistingRows = !notValid && (constraintKind === 'CHECK' || constraintKind === 'FOREIGN KEY' || constraintKind === 'UNIQUE');
      nodes.push({ type: 'AddConstraint', ...base, constraintName, constraintKind, notValid, validatesExistingRows, line, endLine });
    } else if (isWord(head, 'ADD')) {
      const hasColKw = isWord(act[1], 'COLUMN');
      if (!hasColKw && (!act[1] || (act[1].type === 'word' && NON_COLUMN_ADD_TARGETS.has(act[1].upper)))) continue;
      let j = hasColKw ? 2 : 1;
      if (isWord(act[j], 'IF') && isWord(act[j + 1], 'NOT') && isWord(act[j + 2], 'EXISTS')) j += 3;
      const col = readQualifiedName(act, j);
      if (!col) continue;
      const def = act.slice(col.next);
      const notNull = hasWordSeq(def, 'NOT', 'NULL');
      const hasImplicitDefault = def.some((t) => isWord(t) && /^(?:SMALL|BIG)?SERIAL[248]?$/.test(t.upper))
        || hasWordSeq(def, 'GENERATED', 'ALWAYS', 'AS', 'IDENTITY') || hasWordSeq(def, 'GENERATED', 'BY', 'DEFAULT', 'AS', 'IDENTITY');
      let hasDefault = false;
      for (let k = 0, depth = 0; k < def.length; k += 1) {
        if (isPunct(def[k], '(')) depth += 1;
        else if (isPunct(def[k], ')')) depth = Math.max(0, depth - 1);
        else if (depth === 0 && isWord(def[k], 'DEFAULT') && !isWord(def[k - 1], 'BY')) { hasDefault = true; break; }
      }
      nodes.push({ type: 'AddColumn', ...base, column: col.table, notNull, hasDefault, hasImplicitDefault, missingDefault: notNull && !hasDefault && !hasImplicitDefault, line, endLine });
    } else if (isWord(head, 'ALTER')) {
      const col = readQualifiedName(act, isWord(act[1], 'COLUMN') ? 2 : 1);
      if (!col) continue;
      const k = col.next;
      if (isWord(act[k], 'SET') && isWord(act[k + 1], 'NOT') && isWord(act[k + 2], 'NULL')) nodes.push({ type: 'SetNotNull', ...base, column: col.table, line, endLine });
      else if (isWord(act[k], 'TYPE') || (isWord(act[k], 'SET') && isWord(act[k + 1], 'DATA') && isWord(act[k + 2], 'TYPE'))) nodes.push({ type: 'AlterColumnType', ...base, column: col.table, line, endLine });
    } else if (isWord(head, 'RENAME')) {
      if (isWord(act[1], 'TO')) {
        const target = readQualifiedName(act, 2);
        nodes.push({ type: 'AlterRename', ...base, renameKind: 'table', target: target ? target.table : '', line, endLine });
      } else {
        const isConstraint = isWord(act[1], 'CONSTRAINT');
        const oldRef = readQualifiedName(act, (isConstraint || isWord(act[1], 'COLUMN')) ? 2 : 1);
        const target = oldRef && isWord(act[oldRef.next], 'TO') ? readQualifiedName(act, oldRef.next + 1) : null;
        nodes.push({ type: 'AlterRename', ...base, renameKind: isConstraint ? 'constraint' : 'column', column: oldRef ? oldRef.table : '', target: target ? target.table : '', line, endLine });
      }
    }
  }
  return nodes;
}

function parseInsertSelect(stmt) {
  const toks = stmt.tokens;
  let j = 1;
  if (isWord(toks[j], 'OR') && isWord(toks[j + 1])) j += 2;
  else if (isWord(toks[j], 'IGNORE')) j += 1;
  if (isWord(toks[j], 'INTO')) j += 1;
  const target = readQualifiedName(toks, j);
  if (!target) return null;
  j = target.next;
  if (isPunct(toks[j], '(')) {
    for (let depth = 0; j < toks.length; j += 1) {
      if (isPunct(toks[j], '(')) depth += 1;
      else if (isPunct(toks[j], ')') && --depth === 0) { j += 1; break; }
    }
  }
  if (!isWord(toks[j], 'SELECT')) return null;
  let hasDistinct = false; let fromIdx = -1;
  for (let k = j + 1, depth = 0; k < toks.length; k += 1) {
    if (isPunct(toks[k], '(')) depth += 1;
    else if (isPunct(toks[k], ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && isWord(toks[k], 'DISTINCT')) hasDistinct = true;
    else if (depth === 0 && isWord(toks[k], 'FROM')) { fromIdx = k; break; }
  }
  const source = fromIdx >= 0 ? readQualifiedName(toks, fromIdx + 1) : null;
  if (!source) return null;
  let hasFilterOrJoin = false;
  for (let k = source.next, depth = 0; k < toks.length; k += 1) {
    if (isPunct(toks[k], '(')) depth += 1;
    else if (isPunct(toks[k], ')')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ((toks[k].type === 'word' && COPY_FILTER_WORDS.has(toks[k].upper)) || (isWord(toks[k], 'GROUP') && isWord(toks[k + 1], 'BY')))) { hasFilterOrJoin = true; break; }
  }
  return { type: 'InsertSelect', targetTable: target.table, sourceTable: source.table, isUnconditionalCopy: !hasDistinct && !hasFilterOrJoin, line: stmt.startLine, endLine: stmt.endLine };
}

function findRebuiltTablesFromAst(nodes) {
  const rebuilt = new Set();
  const renames = nodes.filter((n) => n.type === 'AlterRename' && n.renameKind === 'table' && n.target);
  const copies = nodes.filter((n) => n.type === 'InsertSelect' && n.isUnconditionalCopy);
  for (const r of renames) {
    const from = r.table.toLowerCase(); const to = r.target.toLowerCase();
    if (from !== to && copies.some((c) => c.targetTable.toLowerCase() === from && c.sourceTable.toLowerCase() === to)) rebuilt.add(to);
  }
  // Postgres/MySQL swap-then-drop rebuild: original table X (whose rows were unconditionally copied into X_p
  // and replaced by RENAME X_p TO X) is renamed X -> X_legacy before DROP TABLE X_legacy.
  for (const r of renames) {
    if (rebuilt.has(r.table.toLowerCase())) rebuilt.add(r.target.toLowerCase());
  }
  const shadows = new Set();
  for (const n of nodes) {
    const m = n.type === 'CreateTable' && /^(?:__new_|new_)([A-Za-z_][\w]*)$/i.exec(n.table);
    if (m) shadows.add(m[1].toLowerCase());
  }
  for (const r of renames) {
    const m = /^(?:__new_|new_)([A-Za-z_][\w]*)$/i.exec(r.table);
    if (m && m[1].toLowerCase() === r.target.toLowerCase() && shadows.has(m[1].toLowerCase())) rebuilt.add(r.target.toLowerCase());
  }
  return rebuilt;
}

/** Parse SQL migration text into statements, DDL/DML AST nodes, and rebuilt tables. */
function parseSqlDdlAst(source) {
  const statements = splitSqlStatements(tokenizeSqlDdl(source));
  const nodes = [];
  const tx = { inTransaction: false, startLine: 0 };

  for (const stmt of statements) {
    const toks = stmt.tokens;
    const t0 = toks[0];
    if (!isWord(t0)) continue;
    const { startLine: line, endLine } = stmt;

    if (t0.upper === 'BEGIN' || (t0.upper === 'START' && isWord(toks[1], 'TRANSACTION'))) {
      tx.inTransaction = true; tx.startLine = line;
      nodes.push({ type: 'Transaction', action: 'begin', keyword: t0.upper, line, endLine });
    } else if (t0.upper === 'COMMIT' || t0.upper === 'END' || t0.upper === 'ROLLBACK' || t0.upper === 'ABORT') {
      tx.inTransaction = false; tx.startLine = 0;
      nodes.push({ type: 'Transaction', action: (t0.upper === 'ROLLBACK' || t0.upper === 'ABORT') ? 'rollback' : 'commit', keyword: t0.upper, line, endLine });
    } else if (t0.upper === 'DROP' && isWord(toks[1], 'TABLE')) {
      const ifExists = isWord(toks[2], 'IF') && isWord(toks[3], 'EXISTS');
      const tbl = readQualifiedName(toks, ifExists ? 4 : 2) || { table: '', schema: null, qualifiedName: '', next: ifExists ? 4 : 2 };
      nodes.push({ type: 'DropTable', table: tbl.table, schema: tbl.schema, qualifiedName: tbl.qualifiedName, ifExists, cascade: hasTopLevelWord(toks, tbl.next, 'CASCADE'), line, endLine });
    } else if (t0.upper === 'DROP' && isWord(toks[1], 'INDEX')) {
      let j = 2;
      const concurrently = isWord(toks[j], 'CONCURRENTLY'); if (concurrently) j += 1;
      const ifExists = isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS'); if (ifExists) j += 2;
      const idx = readQualifiedName(toks, j);
      if (idx) {
        const onTbl = isWord(toks[idx.next], 'ON') ? readQualifiedName(toks, idx.next + 1) : null;
        nodes.push({ type: 'DropIndex', indexName: idx.qualifiedName, table: onTbl ? onTbl.qualifiedName : '', concurrently, ifExists, line, endLine });
      }
    } else if (t0.upper === 'TRUNCATE') {
      let j = 1;
      if (isWord(toks[j], 'TABLE')) j += 1;
      if (isWord(toks[j], 'ONLY')) j += 1;
      const tbl = !isPunct(toks[j], '(') ? readQualifiedName(toks, j) : null;
      if (tbl) nodes.push({ type: 'Truncate', table: tbl.table, schema: tbl.schema, qualifiedName: tbl.qualifiedName, line, endLine });
    } else if (t0.upper === 'CREATE') {
      let j = 1; let unique = false; let temporary = false;
      while (isWord(toks[j]) && CREATE_MODIFIERS.has(toks[j].upper)) {
        if (toks[j].upper === 'UNIQUE') unique = true;
        if (toks[j].upper === 'TEMP' || toks[j].upper === 'TEMPORARY') temporary = true;
        j += 1;
      }
      if (isWord(toks[j], 'TABLE')) {
        j += 1;
        const ifNotExists = isWord(toks[j], 'IF') && isWord(toks[j + 1], 'NOT') && isWord(toks[j + 2], 'EXISTS');
        const tbl = readQualifiedName(toks, ifNotExists ? j + 3 : j);
        if (tbl) nodes.push({ type: 'CreateTable', table: tbl.table, schema: tbl.schema, qualifiedName: tbl.qualifiedName, ifNotExists, temporary, line, endLine });
      } else if (isWord(toks[j], 'INDEX')) {
        j += 1;
        const concurrently = isWord(toks[j], 'CONCURRENTLY'); if (concurrently) j += 1;
        const ifNotExists = isWord(toks[j], 'IF') && isWord(toks[j + 1], 'NOT') && isWord(toks[j + 2], 'EXISTS'); if (ifNotExists) j += 3;
        const idx = !isWord(toks[j], 'ON') ? readQualifiedName(toks, j) : null;
        let onTbl = null;
        for (let k = idx ? idx.next : j; k < toks.length; k += 1) {
          if (isWord(toks[k], 'ON')) { onTbl = readQualifiedName(toks, k + (isWord(toks[k + 1], 'ONLY') ? 2 : 1)); break; }
        }
        nodes.push({ type: 'CreateIndex', indexName: idx ? idx.qualifiedName : '', table: onTbl ? onTbl.qualifiedName : '', unique, concurrently, ifNotExists, inTransaction: tx.inTransaction, transactionStartLine: tx.startLine, line, endLine });
      }
    } else if (t0.upper === 'ALTER' && isWord(toks[1], 'TABLE')) {
      let j = 2;
      if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS')) j += 2;
      if (isWord(toks[j], 'ONLY')) j += 1;
      const tbl = readQualifiedName(toks, j);
      if (tbl) nodes.push(...parseAlterActions(tbl, splitAlterActions(toks, tbl.next)));
    } else if (t0.upper === 'DELETE' || t0.upper === 'UPDATE') {
      let j = 1;
      if (t0.upper === 'DELETE' && isWord(toks[j], 'FROM')) j += 1;
      if (isWord(toks[j], 'ONLY')) j += 1;
      const tbl = readQualifiedName(toks, j);
      if (tbl) nodes.push({ type: t0.upper === 'DELETE' ? 'Delete' : 'Update', table: tbl.table, schema: tbl.schema, qualifiedName: tbl.qualifiedName, hasWhere: hasTopLevelWord(toks, tbl.next, 'WHERE'), line, endLine });
    } else if (t0.upper === 'INSERT') {
      const ins = parseInsertSelect(stmt);
      if (ins) nodes.push(ins);
    }
  }
  return { statements, nodes, rebuiltTables: findRebuiltTablesFromAst(nodes) };
}

module.exports = { tokenizeSqlDdl, splitSqlStatements, parseSqlDdlAst, findRebuiltTablesFromAst };
