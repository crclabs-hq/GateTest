'use strict';

/**
 * Structural Bash / POSIX Shell Lexer, AST Parser, and Safety Analyzer.
 * Explicit linear-time lexical state machine (`mode = 'plain' | 'single' | 'double' | 'comment'`)
 * producing typed Lists, Pipelines, SimpleCommands, Redirections, Assignments, and
 * nested Command Substitutions with exact 1-based line numbers. Zero external dependencies.
 */

const SHELL_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac', 'select', 'coproc', 'time', '!']);
const WRAPPER_CMDS = new Set(['sudo', 'env', 'nice', 'time', 'builtin', 'nohup']);
const FETCH_CMDS = new Set(['curl', 'wget', 'fetch', 'lynx']);
const SHELL_SINKS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'eval']);
const DANGEROUS_EXP_CMDS = new Set([
  'rm', 'chmod', 'chown', 'chgrp', 'mv', 'cp', 'ln', 'dd', 'eval', 'sh', 'bash', 'zsh', 'dash',
  'ssh', 'scp', 'rsync', 'find', 'xargs', 'kill', 'pkill', 'umount', 'mount', 'tar', 'curl', 'wget', 'sudo', 'docker', 'kubectl', 'systemctl', 'git',
]);
const SAFE_SPECIAL_VARS = new Set([
  '?', '$', '!', '#', '-', '0',
  'RANDOM', 'LINENO', 'SECONDS', 'SHLVL', 'PPID', 'UID', 'EUID', 'BASHPID', 'EPOCHSECONDS', 'EPOCHREALTIME',
]);
const SAFE_NUMERIC_RHS_RE = /^(?:\d+|\$(?:RANDOM|LINENO|SECONDS|SHLVL|PPID|UID|EUID|BASHPID|EPOCHSECONDS|EPOCHREALTIME|\?|\$|!|#)|\$\{(?:RANDOM|LINENO|SECONDS|SHLVL|PPID|UID|EUID|BASHPID|EPOCHSECONDS|EPOCHREALTIME)\})$/;
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const MAX_SUB_DEPTH = 8;
const MAX_DOLLAR_PAREN_DEPTH = 64;
const baseCmd = (raw) => (!raw ? '' : raw.slice(raw.lastIndexOf('/') + 1));
const lineContLen = (src, i) => (src[i] === '\\' && (src[i + 1] === '\n' ? 2 : (src[i + 1] === '\r' && src[i + 2] === '\n' ? 3 : 0))) || 0;

function scanDollarParen(src, start, startLine, callDepth = 0) {
  const isArith = src[start + 2] === '('; const openLen = isArith ? 3 : 2;
  if (callDepth >= MAX_DOLLAR_PAREN_DEPTH) return { end: Math.min(start + openLen, src.length), inner: '', endLine: startLine, isArith };
  let i = start + openLen; let depth = isArith ? 2 : 1; let line = startLine; let mode = 'plain';
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (mode === 'single') { if (ch === "'") mode = 'plain'; i += 1; continue; }
    if (ch === '\\' && i + 1 < src.length) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
    if (mode === 'double') {
      if (ch === '"') { mode = 'plain'; i += 1; continue; }
      if (ch === '$' && src[i + 1] === '(') { const n = scanDollarParen(src, i, line, callDepth + 1); line = n.endLine; i = n.end; continue; }
      i += 1; continue;
    }
    if (ch === "'" || ch === '"') { mode = ch === "'" ? 'single' : 'double'; i += 1; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')' && --depth === 0) return { end: i + 1, inner: src.slice(start + openLen, i), endLine: line, isArith };
    i += 1;
  }
  return { end: i, inner: src.slice(start + openLen, i), endLine: line, isArith };
}

function scanBraceExp(src, start, startLine) {
  let i = start + 2; let depth = 1; let line = startLine;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '\n') line += 1;
    if (ch === '\\' && i + 1 < src.length) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return { end: i + 1, raw: src.slice(start, i + 1), endLine: line };
    i += 1;
  }
  return { end: i, raw: src.slice(start, i), endLine: line };
}

function scanEscapedDelim(src, from, delim, startLine) {
  let j = from; let line = startLine;
  while (j < src.length && src[j] !== delim) {
    if (src[j] === '\\' && j + 1 < src.length) { if (src[j + 1] === '\n') line += 1; j += 2; }
    else { if (src[j] === '\n') line += 1; j += 1; }
  }
  return { end: j < src.length ? j + 1 : j, innerEnd: j, line };
}

function describeExp(raw, line) {
  if (raw.startsWith('${') && raw.endsWith('}')) {
    const body = raw.slice(2, -1);
    const guarded = body.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*:?[?]/.test(body);
    const name = (/^(?:[#!]?)([A-Za-z_][A-Za-z0-9_]*|[0-9@*?#$-])/.exec(body) || [])[1] || body;
    return { name, raw, line, guarded: guarded || SAFE_SPECIAL_VARS.has(name) };
  }
  const name = raw.slice(1);
  return { name, raw, line, guarded: SAFE_SPECIAL_VARS.has(name) };
}

function skipHeredocs(src, startIdx, startLine, delimiters) {
  let i = startIdx; let line = startLine;
  for (const delim of delimiters) {
    while (i < src.length) {
      const eol = src.indexOf('\n', i); const end = eol === -1 ? src.length : eol;
      const text = src.slice(i, end).replace(/\r$/, '');
      i = end < src.length ? end + 1 : src.length; line += 1;
      if ((delim.stripTabs ? text.replace(/^\t+/, '') : text) === delim.word) break;
    }
  }
  return { nextIdx: i, nextLine: line };
}

/** Split a shell command segment into raw words preserving quotes via explicit state machine. */
function splitShellWords(text) {
  const input = String(text || ''); const out = []; let cur = ''; let mode = 'plain';
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (mode === 'single') { cur += ch; if (ch === "'") mode = 'plain'; continue; }
    if (mode === 'double') { cur += ch; if (ch === '\\' && i + 1 < input.length) cur += input[++i]; else if (ch === '"') mode = 'plain'; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += ch;
    if (ch === '\\' && i + 1 < input.length) cur += input[++i];
    else if (ch === "'" || ch === '"') mode = ch === "'" ? 'single' : 'double';
  }
  if (cur) out.push(cur);
  return out;
}

/** Tokenize shell source with explicit state machine (`mode = 'plain' | 'single' | 'double' | 'comment'`). */
function tokenizeShell(source, startLine = 1) {
  const src = String(source || ''); const tokens = []; const pendingHeredocs = [];
  let mode = 'plain'; let line = startLine; let i = 0; let w = null; let awaitingHeredoc = null;

  const ensureWord = () => (w || (w = { raw: '', value: '', line, quoted: false, unquotedExpansions: [], quotedExpansions: [], commandSubs: [] }));
  const flushWord = () => {
    if (!w) return;
    if (awaitingHeredoc) { pendingHeredocs.push({ word: w.value, stripTabs: awaitingHeredoc.stripTabs }); awaitingHeredoc = null; }
    tokens.push({ type: 'WORD', ...w, endLine: line }); w = null;
  };
  const scanBacktick = (word) => {
    const subLine = line; const sc = scanEscapedDelim(src, i + 1, '`', line);
    const slice = src.slice(i, sc.end); word.raw += slice; word.value += slice;
    word.commandSubs.push({ text: src.slice(i + 1, sc.innerEnd), line: subLine, endLine: sc.line });
    line = sc.line; i = sc.end;
  };
  const scanDollar = (word, inDouble) => {
    const next = src[i + 1] || '';
    if (next === '(') {
      const subLine = line; const sc = scanDollarParen(src, i, line); const slice = src.slice(i, sc.end);
      word.raw += slice; word.value += slice;
      if (!sc.isArith) word.commandSubs.push({ text: sc.inner, line: subLine, endLine: sc.endLine });
      line = sc.endLine; i = sc.end; return true;
    }
    if (next === '{' && src[i + 2] === '{') {
      const close = src.indexOf('}}', i + 3); const endIdx = close >= 0 ? close + 2 : i + 3;
      const slice = src.slice(i, endIdx); word.raw += slice; word.value += slice; i = endIdx; return true;
    }
    if (next === '{') {
      const sc = scanBraceExp(src, i, line); word.raw += sc.raw; word.value += sc.raw;
      (inDouble ? word.quotedExpansions : word.unquotedExpansions).push(describeExp(sc.raw, line));
      line = sc.endLine; i = sc.end; return true;
    }
    const vm = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*?#$-])/.exec(src.slice(i));
    if (!vm) return false;
    word.raw += vm[0]; word.value += vm[0];
    (inDouble ? word.quotedExpansions : word.unquotedExpansions).push(describeExp(vm[0], line));
    i += vm[0].length; return true;
  };
  const onNewline = () => {
    tokens.push({ type: 'NEWLINE', raw: '\n', value: '\n', line, endLine: line }); line += 1; i += 1;
    if (pendingHeredocs.length) { const sk = skipHeredocs(src, i, line, pendingHeredocs.splice(0)); i = sk.nextIdx; line = sk.nextLine; }
  };

  while (i < src.length) {
    const ch = src[i]; const next = src[i + 1] || '';
    if (mode === 'comment') { if (ch === '\n') { mode = 'plain'; onNewline(); } else i += 1; continue; }
    if (mode === 'single') { if (ch === '\n') line += 1; w.raw += ch; if (ch === "'") mode = 'plain'; else w.value += ch; i += 1; continue; }
    const cont = lineContLen(src, i);
    if (cont) { line += 1; i += cont; continue; }
    if (mode === 'double') {
      if (ch === '\\' && i + 1 < src.length) { w.raw += ch + next; w.value += next; i += 2; continue; }
      if (ch === '"') { w.raw += ch; mode = 'plain'; i += 1; continue; }
      if (ch === '`') { scanBacktick(w); continue; }
      if (ch === '$' && scanDollar(w, true)) continue;
      if (ch === '\n') line += 1;
      w.raw += ch; w.value += ch; i += 1; continue;
    }
    if (ch === '\\' && i + 1 < src.length) { const wd = ensureWord(); wd.raw += ch + next; wd.value += next; i += 2; continue; }
    if (ch === '#' && !w) { mode = 'comment'; i += 1; continue; }
    if (ch === '\n') { flushWord(); onNewline(); continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { flushWord(); i += 1; continue; }
    if (ch === "'" || ch === '"') { const wd = ensureWord(); wd.quoted = true; wd.raw += ch; mode = ch === "'" ? 'single' : 'double'; i += 1; continue; }
    if (ch === '$' && next === "'") {
      const wd = ensureWord(); wd.quoted = true; const sc = scanEscapedDelim(src, i + 2, "'", line);
      wd.raw += src.slice(i, sc.end); wd.value += src.slice(i + 2, sc.innerEnd); line = sc.line; i = sc.end; continue;
    }
    if (ch === '`') { scanBacktick(ensureWord()); continue; }
    if (ch === '$' && scanDollar(ensureWord(), false)) continue;
    if (ch === '|' || ch === ';' || ch === '(' || ch === ')' || (ch === '&' && next === '&')) {
      flushWord(); const two = ch + next;
      const op2 = { '||': 'OR_IF', '&&': 'AND_IF', '|&': 'PIPE', ';;': 'DSEMI' }[two];
      if (op2) { tokens.push({ type: op2, raw: two, value: two, line, endLine: line }); i += 2; continue; }
      tokens.push({ type: { '|': 'PIPE', ';': 'SEMI', '(': 'LPAREN', ')': 'RPAREN' }[ch], raw: ch, value: ch, line, endLine: line });
      i += 1; continue;
    }
    if (ch === '>' || ch === '<' || (ch === '&' && next === '>')) {
      let fd = '';
      if (w && /^\d+$/.test(w.raw)) { fd = w.raw; w = null; } else flushWord();
      let op = ch; let step = 1;
      if (ch === '&' && next === '>') { op = src[i + 2] === '>' ? '&>>' : '&>'; step = op.length; }
      else if (ch === '<' && next === '<') {
        if (src[i + 2] === '<') { op = '<<<'; step = 3; }
        else { op = src[i + 2] === '-' ? '<<-' : '<<'; step = op.length; awaitingHeredoc = { stripTabs: op === '<<-' }; }
      } else if (next === '>' || next === '&' || next === '|') { op = ch + next; step = 2; }
      tokens.push({ type: 'REDIR', fd, op, raw: fd + op, value: fd + op, line, endLine: line }); i += step; continue;
    }
    if (ch === '&') { flushWord(); tokens.push({ type: 'AMP', raw: '&', value: '&', line, endLine: line }); i += 1; continue; }
    const wd = ensureWord(); wd.raw += ch; wd.value += ch; i += 1;
  }
  flushWord();
  return tokens;
}

/** Parse a `set` SimpleCommand node into structured flag toggles (`-e`, `-u`, `-o pipefail`, `+e`). */
function analyzeSetCommand(cmd) {
  if (!cmd || cmd.head !== 'set') return null;
  const enabled = []; const disabled = []; const optionsOn = []; const optionsOff = [];
  const args = cmd.words.slice(1);
  for (let i = 0; i < args.length; i += 1) {
    const val = args[i].value;
    if (val === '--') break;
    if ((val === '-o' || val === '+o') && args[i + 1]) { (val[0] === '-' ? optionsOn : optionsOff).push(args[++i].value); continue; }
    if (/^[-+][a-zA-Z]+$/.test(val)) {
      const on = val[0] === '-';
      for (const f of val.slice(1)) {
        if (f === 'o' && args[i + 1]) (on ? optionsOn : optionsOff).push(args[++i].value);
        else (on ? enabled : disabled).push(f);
      }
    }
  }
  return {
    line: cmd.line, enabled, disabled, optionsOn, optionsOff,
    disablesErrexit: disabled.includes('e') || optionsOff.includes('errexit'),
    enablesErrexit: enabled.includes('e') || optionsOn.includes('errexit'),
    enablesNounset: enabled.includes('u') || optionsOn.includes('nounset'),
    enablesPipefail: optionsOn.includes('pipefail'),
  };
}

function finalizeCommand(cmd) {
  const { words } = cmd; let hi = 0;
  while (hi < words.length && WRAPPER_CMDS.has(words[hi].value) && hi + 1 < words.length) {
    const w = words[hi++].value;
    if (w === 'env') while (hi < words.length && (words[hi].value.startsWith('-') || ASSIGN_RE.test(words[hi].raw))) hi += 1;
    else if (w === 'sudo' || w === 'nice') while (hi < words.length && words[hi].value.startsWith('-')) hi += 1;
  }
  const rawHead = words[0] ? words[0].value : null; const head = words[hi] ? words[hi].value : rawHead;
  const isDevNull = (r, fds) => (fds.includes(r.fd) || r.op === '&>' || r.op === '&>>') && r.op.includes('>') && r.target === '/dev/null';
  return {
    kind: 'SimpleCommand', line: cmd.line, endLine: cmd.endLine, assignments: cmd.assignments, words, redirections: cmd.redirections,
    rawHead, head, subcommands: words.slice(hi, hi + 3).map((x) => x.value),
    hasDevNullStderr: cmd.redirections.some((r) => isDevNull(r, ['2'])), hasDevNullStdout: cmd.redirections.some((r) => isDevNull(r, ['', '1'])), inSubstitution: cmd.inSubstitution,
  };
}

function buildAstFromTokens(tokens, inSubstitution = false) {
  const lists = []; const functions = [];
  let curList = []; let curPipe = []; let curCmd = null; let negated = false;
  const ensureCmd = (tok) => {
    if (!curCmd) curCmd = { line: tok.line, endLine: tok.endLine, assignments: [], words: [], redirections: [], inSubstitution };
    else if (tok.endLine > curCmd.endLine) curCmd.endLine = tok.endLine;
    return curCmd;
  };
  const closeCmd = () => { if (curCmd && (curCmd.words.length || curCmd.assignments.length || curCmd.redirections.length)) curPipe.push(finalizeCommand(curCmd)); curCmd = null; };
  const closePipe = (nextOp, nextOpLine) => {
    closeCmd();
    if (!curPipe.length) return;
    curList.push({ pipeline: { kind: 'Pipeline', line: curPipe[0].line, endLine: curPipe[curPipe.length - 1].endLine, negated, commands: curPipe, inSubstitution }, nextOp: nextOp || null, nextOpLine: nextOpLine || null });
    curPipe = []; negated = false;
  };
  const closeList = () => {
    closePipe(null, null);
    if (curList.length) { lists.push({ kind: 'List', line: curList[0].pipeline.line, endLine: curList[curList.length - 1].pipeline.endLine, entries: curList, inSubstitution }); curList = []; }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'NEWLINE' || tok.type === 'DSEMI') { closeList(); continue; }
    if (tok.type === 'SEMI' || tok.type === 'AND_IF' || tok.type === 'OR_IF' || tok.type === 'AMP') { closePipe(tok.value, tok.line); continue; }
    if (tok.type === 'PIPE') { closeCmd(); continue; }
    if (tok.type === 'LPAREN' || tok.type === 'RPAREN') {
      if (tok.type === 'LPAREN' && tokens[i + 1] && tokens[i + 1].type === 'RPAREN' && curCmd && curCmd.words.length === 1) {
        functions.push({ name: curCmd.words[0].value, line: curCmd.line }); curCmd = null; i += 1; continue;
      }
      closeList(); continue;
    }
    if (tok.type === 'REDIR') {
      const cmd = ensureCmd(tok); const nx = tokens[i + 1]; let target = null;
      if (nx && nx.type === 'WORD') { target = nx.value; cmd.endLine = Math.max(cmd.endLine, nx.endLine); i += 1; }
      cmd.redirections.push({ fd: tok.fd, op: tok.op, target, raw: tok.raw + (target || ''), line: tok.line }); continue;
    }
    if (tok.type === 'WORD') {
      if (!curCmd && (tok.value === '{' || tok.value === '}')) { closeList(); continue; }
      if (!curCmd && tok.value === 'function' && tokens[i + 1] && tokens[i + 1].type === 'WORD') { functions.push({ name: tokens[++i].value, line: tok.line }); continue; }
      if (!curCmd && tok.value === '!') { negated = true; continue; }
      if (!curCmd && SHELL_KEYWORDS.has(tok.value) && tok.value !== 'time') { closeList(); continue; }
      const cmd = ensureCmd(tok);
      if (cmd.words.length === 0 && ASSIGN_RE.test(tok.raw)) {
        const m = ASSIGN_RE.exec(tok.raw);
        cmd.assignments.push({ name: m[1], raw: tok.raw, value: tok.value.slice(m[0].length), line: tok.line, commandSubs: tok.commandSubs });
      } else cmd.words.push(tok);
    }
  }
  closeList();
  return { lists, functions };
}

function appendAll(dst, src) {
  for (let i = 0; i < src.length; i += 1) dst.push(src[i]);
}

/** Parse a shell script into a typed AST plus structural security findings. */
function parseBashScript(source, options = {}) {
  const { startLine = 1, depth = 0, inSubstitution = false } = options;
  const { lists, functions } = buildAstFromTokens(tokenizeShell(source, startLine), Boolean(inSubstitution));
  const commands = []; const pipelines = []; const setFlags = [];
  const pipeToShellSinks = []; const unquotedExpansions = []; const errorSwallows = [];
  const safeNumericVars = new Set();

  const collectSub = (sub) => {
    if (depth >= MAX_SUB_DEPTH || !sub.text || !sub.text.trim()) return;
    const c = parseBashScript(sub.text, { startLine: sub.line, depth: depth + 1, inSubstitution: true });
    appendAll(commands, c.commands); appendAll(pipelines, c.pipelines); appendAll(setFlags, c.setFlags);
    appendAll(pipeToShellSinks, c.pipeToShellSinks); appendAll(unquotedExpansions, c.unquotedExpansions); appendAll(errorSwallows, c.errorSwallows);
  };

  for (const list of lists) {
    for (let idx = 0; idx < list.entries.length; idx += 1) {
      const entry = list.entries[idx]; const nextEntry = list.entries[idx + 1] || null; const pipe = entry.pipeline;
      pipelines.push(pipe);
      if (pipe.commands.length >= 2) {
        const src = pipe.commands.find((c) => FETCH_CMDS.has(baseCmd(c.head)));
        const sink = pipe.commands.find((c, ci) => ci > 0 && SHELL_SINKS.has(baseCmd(c.head)));
        if (src && sink) pipeToShellSinks.push({ line: pipe.line, endLine: pipe.endLine, sourceCommand: baseCmd(src.head), sinkCommand: baseCmd(sink.head), stages: pipe.commands.map((c) => c.head).filter(Boolean) });
      }
      for (let ci = 0; ci < pipe.commands.length; ci += 1) {
        const cmd = pipe.commands[ci]; commands.push(cmd);
        const setInfo = analyzeSetCommand(cmd);
        if (setInfo) {
          setFlags.push(setInfo);
          if (setInfo.disablesErrexit) errorSwallows.push({ kind: 'set-plus-e', ruleCode: 'set-e-disabled', line: cmd.line, endLine: cmd.endLine, guardedCommand: cmd, guardedPipeline: pipe, swallowMarker: '+e', inSubstitution: Boolean(inSubstitution) });
        }
        for (const a of cmd.assignments) {
          const rhs = String(a.value || '');
          const varRef = /^\$(?:\{)?([A-Za-z_][A-Za-z0-9_]*)(?:\})?$/.exec(rhs);
          if (SAFE_NUMERIC_RHS_RE.test(rhs) || (varRef && safeNumericVars.has(varRef[1]))) safeNumericVars.add(a.name);
          else safeNumericVars.delete(a.name);
        }
        const headName = baseCmd(cmd.head);
        if (DANGEROUS_EXP_CMDS.has(headName)) {
          for (const wd of cmd.words.slice(1)) {
            for (const exp of wd.unquotedExpansions) {
              if (!exp.guarded && !safeNumericVars.has(exp.name)) unquotedExpansions.push({ line: exp.line, command: headName, variable: exp.name, raw: exp.raw });
            }
          }
        }
        if (cmd.hasDevNullStderr && !(ci === pipe.commands.length - 1 && entry.nextOp === '||')) {
          errorSwallows.push({ kind: 'devnull-only', ruleCode: 'devnull-only', line: cmd.endLine, endLine: cmd.endLine, guardedCommand: cmd, guardedPipeline: pipe, swallowMarker: '2>/dev/null', inSubstitution: Boolean(inSubstitution) });
        }
        for (const a of cmd.assignments) for (const s of a.commandSubs) collectSub(s);
        for (const wd of cmd.words) for (const s of wd.commandSubs) collectSub(s);
      }
      const nextHead = nextEntry && nextEntry.pipeline.commands.length === 1 ? nextEntry.pipeline.commands[0].rawHead : null;
      const lastCmd = pipe.commands[pipe.commands.length - 1];
      if (entry.nextOp === '||' && (nextHead === 'true' || nextHead === ':')) {
        const hasDevNull = Boolean(lastCmd && lastCmd.hasDevNullStderr);
        const kind = hasDevNull ? (nextHead === ':' ? 'devnull-or-colon' : 'devnull-or-true') : (nextHead === ':' ? 'or-colon' : 'or-true');
        errorSwallows.push({ kind, ruleCode: hasDevNull ? 'devnull-swallow' : 'pipe-true', line: entry.nextOpLine || nextEntry.pipeline.line, endLine: nextEntry.pipeline.endLine, guardedCommand: lastCmd, guardedPipeline: pipe, swallowMarker: nextHead, inSubstitution: Boolean(inSubstitution) });
      } else if (entry.nextOp === ';' && nextHead === 'true' && nextEntry.pipeline.commands[0].words.length === 1) {
        const afterNext = list.entries[idx + 2];
        if (!afterNext || afterNext.nextOp === null || nextEntry.nextOp === ';') {
          errorSwallows.push({ kind: 'semi-true', ruleCode: 'semicolon-true', line: entry.nextOpLine || nextEntry.pipeline.line, endLine: nextEntry.pipeline.endLine, guardedCommand: lastCmd, guardedPipeline: pipe, swallowMarker: 'true', inSubstitution: Boolean(inSubstitution) });
        }
      }
    }
  }
  return { kind: 'Program', lists, commands, pipelines, setFlags, pipeToShellSinks, unquotedExpansions, errorSwallows, functions };
}

/** Extract the structural pipeline and command guarded by `|| true` or `|| :`. */
function extractGuardedCommand(commandText) {
  const ast = parseBashScript(commandText);
  const matches = ast.errorSwallows.filter((s) => s.kind === 'or-true' || s.kind === 'devnull-or-true' || s.kind === 'or-colon' || s.kind === 'devnull-or-colon');
  const swallow = matches.find((s) => !s.inSubstitution) || matches[matches.length - 1];
  if (!swallow || !swallow.guardedCommand) return null;
  const cmd = swallow.guardedCommand; const subs = cmd.subcommands || [];
  return {
    head: cmd.head, rawHead: cmd.rawHead, twoWordHead: subs.length >= 2 ? `${subs[0]} ${subs[1]}` : null,
    threeWordHead: subs.length >= 3 ? `${subs[0]} ${subs[1]} ${subs[2]}` : null,
    stages: swallow.guardedPipeline.commands.map((c) => c.words.map((x) => x.value).join(' ')), command: cmd, pipeline: swallow.guardedPipeline,
  };
}

const findPipeToShellSinks = (src) => (typeof src === 'string' ? parseBashScript(src) : src).pipeToShellSinks;
const findUnquotedExpansions = (src) => (typeof src === 'string' ? parseBashScript(src) : src).unquotedExpansions;
const findErrorSwallows = (src) => (typeof src === 'string' ? parseBashScript(src) : src).errorSwallows;

module.exports = { tokenizeShell, splitShellWords, analyzeSetCommand, parseBashScript, extractGuardedCommand, findPipeToShellSinks, findUnquotedExpansions, findErrorSwallows };
