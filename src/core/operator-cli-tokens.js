'use strict';
/**
 * The structural backstop of the operator-run CLI eval proofs' caller step
 * (src/core/operator-cli-python-repo.js, src/core/operator-cli-ruby-repo.js).
 *
 * Reading every way code can start a command — each call form, each layout,
 * each alias — is an enumeration, and review kept finding forms it missed:
 * a subprocess call laid out one argument per line, `MANAGE = "manage.py"`
 * bound in one file and spawned in another, `call_command as cc`,
 * `send(:include, MyCli)`. So the step FAILS CLOSED on the tokens instead
 * (orchestrator, 2026-10-25). In a code file of the repo — not a test, not
 * documentation, not the command's own file, not the framework's own
 * dispatcher named per framework — the proof does not hold when:
 *  1. the PROGRAM (manage.py, django-admin, bin/rails …) appears in code or
 *     in any string, unless the text right after it names ANOTHER command
 *     by a plain word (`"Run 'manage.py migrate'"`, `bin/rails db:migrate`)
 *     or only flags (`./manage.py --help`): such a string can only start
 *     that other command. A bare `"manage.py"`, one followed by a hole, a
 *     quote, a line break or this command is not proven;
 *  2. the COMMAND WORD (shell, runner, query, an alias) is a literal — a
 *     string, a symbol, a heredoc, a %-literal — where a command can be
 *     (the whole literal, its first word, or after a program, path, flag
 *     or hole; not inside a sentence like "open a shell") in a file that
 *     holds any
 *     process-spawn, dispatch or reflection primitive anywhere, in code or
 *     in a string;
 *  3. the framework's dispatcher is named in a way the structural reading
 *     does not read as a direct call (each framework's closure, below).
 * What is NOT code: comments, a Python docstring (a string that is a whole
 * statement, when the file never reads `__doc__`), and the OUTPUT of an ERB
 * or Thor template (.erb/.tt) — text the template writes out, run by the
 * project it is written into, never here; the code inside `<% %>` is read.
 * A file in a format this does not read is taken whole, comments included.
 * Shell-like files (sh, YAML, Procfile, Dockerfile, Makefile) are judged by
 * their command lines: every program token there must name another command
 * or only flags, or start this one on a literal line (operator-cli-shared).
 *
 * Out of reach, stated: a program or command name assembled at run time
 * from pieces (`"manage" + ".py"`, a bare `"rails"` / `"django"` joined to
 * `-m` or a path in another file).
 */

const { literalCommandLine } = require('./operator-cli-shared');

const CODE = 0;
const STRING = 1;
const DEAD = 2; // a comment, a docstring, template output

/** A per-character kind map over `raw` plus the code-only text (strings and dead text blanked). */
function viewOf(raw, kinds) {
  const parts = [];
  const liveParts = [];
  let from = 0;
  for (let k = 0; k <= raw.length; k += 1) {
    if (k < raw.length && kinds[k] === kinds[from]) continue;
    const seg = raw.slice(from, k);
    const blank = seg.includes('\n') ? seg.replace(/[^\n]/g, ' ') : ' '.repeat(seg.length);
    parts.push(kinds[from] === CODE ? seg : blank);
    liveParts.push(kinds[from] === DEAD ? blank : seg);
    from = k;
  }
  return { raw, kinds, code: parts.join(''), live: liveParts.join('') };
}

/**
 * Python: `#` comments, quoted and triple-quoted strings (prefixes, escapes;
 * an unterminated one ends at its line), and docstring statements — a
 * string that is the whole logical line at bracket depth 0 — as DEAD when
 * the file never reads `__doc__`.
 */
function pythonView(raw) {
  const kinds = new Uint8Array(raw.length);
  const docs = [];
  let depth = 0;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '#') {
      let j = raw.indexOf('\n', i); if (j === -1) j = raw.length;
      kinds.fill(DEAD, i, j); i = j; continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1;
    if (ch === '\'' || ch === '"') {
      const triple = raw[i + 1] === ch && raw[i + 2] === ch;
      const open = triple ? ch.repeat(3) : ch;
      let j = i + open.length;
      while (j < raw.length) {
        if (raw[j] === '\\') { j += 2; continue; }
        if (!triple && raw[j] === '\n') break;
        if (raw.startsWith(open, j)) { j += open.length; break; }
        j += 1;
      }
      j = Math.min(j, raw.length);
      kinds.fill(STRING, i, j);
      const ls = raw.lastIndexOf('\n', i - 1) + 1;
      let le = raw.indexOf('\n', j); if (le === -1) le = raw.length;
      if (depth === 0 && /^[ \t]*[rRuUbBfF]{0,2}$/.test(raw.slice(ls, i)) && /^[ \t]*(?:#.*)?$/.test(raw.slice(j, le))) {
        docs.push([ls, j]);
      }
      i = j; continue;
    }
    i += 1;
  }
  const view = viewOf(raw, kinds);
  if (!/\b__doc__\b/.test(view.code)) {
    for (const [a, b] of docs) kinds.fill(DEAD, a, b);
    return viewOf(raw, kinds);
  }
  return view;
}

const PCT_OPEN = { '(': ')', '[': ']', '{': '}', '<': '>' };

/** `#{…}` inside a Ruby string [from, to) is code: mark it CODE (braces nest). */
function interpolationIsCode(raw, kinds, from, to) {
  for (let k = raw.indexOf('#{', from); k !== -1 && k < to; k = raw.indexOf('#{', k + 1)) {
    let depth = 0;
    let e = k + 1;
    for (; e < to; e += 1) {
      if (raw[e] === '{') depth += 1;
      else if (raw[e] === '}' && --depth === 0) break;
    }
    kinds.fill(CODE, k + 2, Math.min(e, to));
    k = e;
  }
}

/**
 * Ruby: `#` comments and `=begin`/`=end`, quoted and backtick strings, `%`
 * literals (%w %i %q %Q %x %( …), and heredoc bodies — all STRING (a
 * heredoc or %-literal is where a command word hides as easily as in
 * quotes). `#{}` inside a string stays STRING: the word rule counts it.
 */
function rubyView(raw) {
  const kinds = new Uint8Array(raw.length);
  const heredocs = [];
  let spawns = false; // a backtick string, %x or a backtick heredoc runs a shell
  let i = 0;
  let lineStart = true;
  while (i < raw.length) {
    const ch = raw[i];
    if (lineStart && raw.startsWith('=begin', i)) {
      const end = raw.indexOf('\n=end', i);
      const j = end === -1 ? raw.length : (raw.indexOf('\n', end + 1) === -1 ? raw.length : raw.indexOf('\n', end + 1));
      kinds.fill(DEAD, i, j); i = j; continue;
    }
    lineStart = false;
    if (ch === '\n') {
      lineStart = true;
      if (heredocs.length) {
        let j = i + 1;
        for (const { id, quoted } of heredocs) {
          const from = j;
          for (;;) {
            let nl = raw.indexOf('\n', j); if (nl === -1) nl = raw.length;
            const done = raw.slice(j, nl).trim() === id;
            kinds.fill(STRING, j, nl);
            j = nl + 1;
            if (done || nl >= raw.length) break;
          }
          if (!quoted) interpolationIsCode(raw, kinds, from, Math.min(j, raw.length));
        }
        heredocs.length = 0;
        i = Math.min(j - 1, raw.length); continue;
      }
      i += 1; continue;
    }
    if (ch === '#') {
      let j = raw.indexOf('\n', i); if (j === -1) j = raw.length;
      kinds.fill(DEAD, i, j); i = j; continue;
    }
    // `<<~ID` / `<<-ID` always open a heredoc; a bare `<<ID` only with an
    // upper-case or quoted id (`a <<b` is a shift).
    const doc = ch === '<' ? (/^<<[~-](["'`]?)([A-Za-z_]\w*)\1/.exec(raw.slice(i, i + 80)) || /^<<(["'`]?)([A-Z_][A-Z0-9_]*)\1(?![\w])/.exec(raw.slice(i, i + 80))) : null;
    if (doc) {
      if (doc[1] === '`') spawns = true;
      heredocs.push({ id: doc[2], quoted: doc[1] === "'" });
      kinds.fill(STRING, i, i + doc[0].length); i += doc[0].length; continue;
    }
    if (ch === '%') {
      // `%w[` `%x(` … always; a bare `%(` only where an operand starts (`a %(b)` is modulo).
      const m = /^%[qQwWiIsxr]([([{<|!/])/.exec(raw.slice(i, i + 3))
        || (!/[\w)\]}]\s*$/.test(raw.slice(Math.max(0, i - 2), i)) ? /^%([([{<|!])/.exec(raw.slice(i, i + 2)) : null);
      if (m) {
        if (m[0][1] === 'x') spawns = true;
        const regex = m[0][1] === 'r';
        const open = m[1];
        const close = PCT_OPEN[open] || open;
        let depth = 0;
        let j = i + m[0].length - 1;
        for (; j < raw.length; j += 1) {
          if (raw[j] === '\\') { j += 1; continue; }
          if (raw[j] === open && close !== open) depth += 1;
          else if (raw[j] === close && (close === open || --depth === 0)) break;
        }
        j = Math.min(j + 1, raw.length);
        kinds.fill(regex ? DEAD : STRING, i, j); i = j; continue;
      }
    }
    // A regex literal where an operand starts: it matches text, it starts nothing (DEAD).
    if (ch === '/' && /(?:^|[(,=~!{[|&;?:]|\b(?:when|return|if|unless|and|or|not|split|scan|match\??|sub!?|gsub!?|grep|index))\s*$/.test(raw.slice(raw.lastIndexOf('\n', i - 1) + 1, i))) {
      let j = i + 1;
      let cls = false;
      for (; j < raw.length && raw[j] !== '\n'; j += 1) {
        if (raw[j] === '\\') { j += 1; continue; }
        if (raw[j] === '[') cls = true; else if (raw[j] === ']') cls = false;
        else if (raw[j] === '/' && !cls) break;
      }
      if (raw[j] === '/') { kinds.fill(DEAD, i, j + 1); i = j + 1; continue; }
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      if (ch === '`') spawns = true;
      let j = i + 1;
      // Ruby strings may span lines; one read too long only makes more text a literal.
      while (j < raw.length && raw[j] !== ch) j += raw[j] === '\\' ? 2 : 1;
      j = Math.min(j + 1, raw.length);
      kinds.fill(STRING, i, j);
      if (ch !== '\'') interpolationIsCode(raw, kinds, i + 1, j - 1);
      i = j; continue;
    }
    i += 1;
  }
  return { ...viewOf(raw, kinds), spawns };
}

/**
 * A template that writes a file for ANOTHER project or a page: an ERB or
 * Thor template (.erb, .tt), or a Django startproject/startapp template
 * (`*-tpl`). Only its tags run here — `<% %>` (not `<%#`), or `{% %}` /
 * `{{ }}` — and they are read whole; the rest is output (DEAD).
 */
function templateView(raw, rel) {
  const kinds = new Uint8Array(raw.length).fill(DEAD);
  const tags = /-tpl$/i.test(rel) ? /\{%[\s\S]*?(?:%\}|$)|\{\{[\s\S]*?(?:\}\}|$)/g : /<%(?!#)[\s\S]*?(?:%>|$)/g;
  for (const m of raw.matchAll(tags)) kinds.fill(STRING, m.index, m.index + m[0].length);
  return { ...viewOf(raw, kinds), opaque: true };
}

/** A format not read: every character counts, as code and as a literal. */
function opaqueView(raw) {
  return { raw, kinds: new Uint8Array(raw.length).fill(STRING), code: raw, live: raw, opaque: true };
}

const TEMPLATE_RE = /\.(?:erb|tt|rhtml)$|-tpl$/i;

/**
 * Is the command word at `at` (a STRING position) where a command can be —
 * the whole literal, the first word of its line in the literal, or the word
 * after a program, a path, a flag or a hole (`bin/rails runner`, `#{exe}
 * runner`, `rails runner`) — rather than inside a sentence ("open a
 * shell")? Read on the literal's own line.
 */
function atCommandPosition(view, at) {
  let k = at;
  while (k > 0 && view.kinds[k - 1] === STRING && view.raw[k - 1] !== '\n') k -= 1;
  // A word of its own: glued to `(` or `.` (`execute(query)`) it is not a command.
  if (at > k && !/[\s"'`([{<|!]/.test(view.raw[at - 1])) return false;
  const tokens = view.raw.slice(k, at).split(/\s+/).map((t) => t.replace(/^[%\w]?[%qQwWiI]?["'`([{<|!]+/, '')).filter(Boolean);
  if (!tokens.length) return true;
  const last = tokens[tokens.length - 1];
  // After a flag, a path, a hole, an assignment, a script file or a program.
  return /^-/.test(last) || /[/$#{}%=\\]/.test(last) || /\.\w{1,4}$/.test(last)
    || /^(?:rails|ruby|jruby|bundle|exec|python[\d.]*|env|sudo|nohup|django-admin)$/.test(last);
}

/**
 * The text right after a program token at absolute `end` of `text` (to its
 * line end): does it name ANOTHER command by a plain word, or carry only
 * flags? `names` is this command and its aliases (lower case).
 */
function namesAnother(text, end, names, kinds = null) {
  let le = text.indexOf('\n', end); if (le === -1) le = text.length;
  let rest = text.slice(end, le);
  // Prose wrapped inside one literal: the program ends its line, the
  // command heads the next (`bin/rails\n# db:schema:load` in a heredoc).
  if (!rest.trim() && kinds && kinds[end - 1] === STRING && le < text.length && kinds[le + 1] === STRING) {
    let ne = text.indexOf('\n', le + 1); if (ne === -1) ne = text.length;
    rest = ` ${text.slice(le + 1, ne).replace(/^\s*(?:#+|\/\/+|\*+)?/, '')}`;
  }
  // The command's head: a plain word ending at a boundary, or a namespace
  // ending at `:` (`db:migrate:#{name}` is the db namespace).
  const word = /^[ \t]+([A-Za-z][\w.-]*)(?::|(?=$|[\s"'`)\],;|&>]))/.exec(rest);
  if (word) {
    const w = word[1].replace(/[.-]+$/, '').toLowerCase();
    return !names.has(w);
  }
  // Only flags to the end of the string or line (help, version).
  return /^(?:[ \t]+-{1,2}[A-Za-z][\w-]*)+[ \t]*(?:["'`]|#.*)?[ \t]*$/.test(rest);
}

/**
 * Judge one file of the repo for the command whose names are `names`, under
 * framework `fw` ({ isLang, langView, program (global regex), primitive,
 * wordLiteral(view, re) extra literal forms, closure(view, rel) → reason
 * or null, entryOk(text, match) }). Returns null (nothing here starts it)
 * or { rel, reason } — the first token that fails the proof.
 */
function tokenVerdict(source, fw, names, wordRe) {
  // wordRe: the command's own word (no aliases); fw.wordLiteral reads the rest.
  const { rel, text, kind } = source;
  if (kind === 'prose') return null;
  if (kind === 'shell' && !TEMPLATE_RE.test(rel)) {
    for (const m of text.matchAll(fw.program)) {
      const end = m.index + m[0].length;
      if (namesAnother(text, end, names)) continue;
      if (thisCommandOnLiteralLine(text, m.index, end, wordRe)) continue;
      return { rel, reason: `program \`${m[0].trim()}\` not followed by another command's name` };
    }
    return null;
  }
  const view = viewFor(source, fw);
  for (const m of view.live.matchAll(fw.program)) {
    const end = m.index + m[0].length;
    if (namesAnother(view.live, end, names, view.kinds) || (fw.entryOk && fw.entryOk(view.live, m))) continue;
    return { rel, reason: `program \`${m[0].trim()}\` not followed by another command's name` };
  }
  // "Anywhere in the file": code or strings (`getattr(m, "call_command")`).
  const extra = fw.wordLiteral ? fw.wordLiteral(view, names, wordRe) : null;
  if (extra) return { rel, reason: extra };
  if (view.spawns || fw.primitive.test(view.live)) {
    const word = new RegExp(wordRe.source, 'g');
    for (const m of view.live.matchAll(word)) {
      if (view.kinds[m.index] === STRING && atCommandPosition(view, m.index)) return { rel, reason: `command word \`${m[0]}\` as a literal (${snippet(view.raw, m.index)}), with a spawn or dispatch primitive in the file` };
    }
  }
  const closed = fw.closure ? fw.closure(view, rel) : null;
  return closed ? { rel, reason: closed } : null;
}

/** The view of one source under `fw`, kept on the source object for the run (a file is judged once per command). */
function viewFor(source, fw) {
  const key = fw.isLang(source.rel) ? `_view_${fw.name}` : '_view_other';
  if (!source[key]) {
    const { rel, text } = source;
    source[key] = fw.isLang(rel) ? fw.langView(text) : TEMPLATE_RE.test(rel) ? templateView(text, rel) : opaqueView(text);
  }
  return source[key];
}

/** The source line around `at`, for a reason. */
function snippet(raw, at) {
  const ls = raw.lastIndexOf('\n', at) + 1;
  let le = raw.indexOf('\n', at); if (le === -1) le = raw.length;
  return `line ${raw.slice(0, ls).split('\n').length}: ${raw.slice(Math.max(ls, at - 40), Math.min(le, at + 40)).trim()}`;
}

/** In a shell-like file: the program followed by THIS command on a line that is all the operator's own literal input. */
function thisCommandOnLiteralLine(text, at, end, wordRe) {
  let le = text.indexOf('\n', end); if (le === -1) le = text.length;
  const next = /^[ \t]+(\S+)/.exec(text.slice(end, le));
  if (!next || !new RegExp(`^(?:${wordRe.source})$`).test(next[1].replace(/["'`]+$/, ''))) return false;
  const ls = text.lastIndexOf('\n', at) + 1;
  return literalCommandLine(text, ls, le, at, end) >= 0;
}

module.exports = { snippet, CODE, STRING, DEAD, pythonView, rubyView, templateView, opaqueView, tokenVerdict, namesAnother, atCommandPosition, viewFor };
