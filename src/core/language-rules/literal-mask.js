'use strict';
/**
 * String-and-comment masking for the five raw-line languages (ruby, php,
 * csharp, kotlin, swift), so their rules read CODE and never the words inside
 * a literal — the same contract src/core/source-strip.js gives python, go,
 * rust and java. Offset-preserving: every blanked character becomes a space
 * (`\n` and `\r` stay), string delimiters stay, so a rule can still see
 * `"   "` as a literal operand.
 *
 * What differs from source-strip is the literal syntax, and one rule above
 * all: INTERPOLATED CODE IS KEPT. `echo "hi $_GET[x]"` and
 * `system("rm #{params[:f]}")` are the defects those rules exist for, so only
 * the literal text between the holes is blanked, never the hole itself.
 *
 * Grammars (each is the language's own, not a C-alike guess):
 *   php     '…' "…" (holes `$v`, `$v[k]`, `$v->p`, `{$…}`), <<<ID heredoc and
 *           <<<'ID' nowdoc, line and block comments (`#[` is an attribute), and
 *           the HTML outside <?php … ?> (blanked; the tags stay)
 *   ruby    '…' "…" `…` (hole `#{…}`), %q %Q %w %i %r %x %() literals,
 *           <<~ID <<-ID <<ID heredocs, # comments and =begin/=end
 *   csharp  "…" @"…" (verbatim, `""` escape) $"…" (hole `{…}`, `{{` literal)
 *           """…""" raw, '…' chars, line and block comments
 *   kotlin  "…" """…""" (holes `$name` and `${…}`), '…' chars, line comments
 *           and nested block comments
 *   swift   "…" """…""" and #"…"# raw strings (hole `\(…)`), line comments
 *           and nested block comments
 */

const NAMES = new Set(['php', 'ruby', 'csharp', 'kotlin', 'swift']);
const CLOSERS = { '(': ')', '[': ']', '{': '}', '<': '>' };
const IDENT_START = /[A-Za-z_]/;
const IDENT_CHAR = /[A-Za-z0-9_]/;

function blank(out, from, to) {
  for (let k = from; k < to; k += 1) {
    if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  }
}

/** Index just past the bracket that closes the one already opened at `from - 1`, or -1. Strings inside the hole are not parsed. */
function holeClose(src, from, open, close) {
  return matchTable(src, open, close).get(from - 1) ?? -1;
}

// Opener index → index just past its closer, for one bracket pair, built in ONE
// pass over the source with a stack that a newline empties (a hole never spans
// lines). Per-hole scanning made 50,000 unclosed holes quadratic.
let tableSrc = null;
let tables = new Map();
function matchTable(src, open, close) {
  if (tableSrc !== src) { tableSrc = src; tables = new Map(); }
  const key = open + close;
  let table = tables.get(key);
  if (table) return table;
  table = new Map();
  const stack = [];
  for (let k = 0; k < src.length; k += 1) {
    const c = src[k];
    if (c === '\n') stack.length = 0;
    else if (c === open) stack.push(k);
    else if (c === close && stack.length) table.set(stack.pop(), k + 1);
  }
  tables.set(key, table);
  return table;
}

function identEnd(src, from) {
  let k = from;
  while (k < src.length && IDENT_CHAR.test(src[k])) k += 1;
  return k;
}

/** A PHP `$name`, optionally followed by one `[…]` or `->prop`, as it interpolates in a double-quoted string. */
function phpVarHole(src, j) {
  if (src[j] !== '$' || !IDENT_START.test(src[j + 1] || '')) return -1;
  let k = identEnd(src, j + 1);
  if (src[k] === '[') {
    const m = /^\[[^\]\n]{0,200}\]/.exec(src.slice(k, k + 204));
    if (m) k += m[0].length;
  } else if (src[k] === '-' && src[k + 1] === '>' && IDENT_START.test(src[k + 2] || '')) {
    k = identEnd(src, k + 2);
  }
  return k;
}

/** Where the code of an interpolation hole starting at `j` ends (exclusive), or -1 when `j` opens none. */
function holeAt(src, j, d) {
  switch (d.hole) {
    case 'ruby': return src.startsWith('#{', j) ? holeClose(src, j + 2, '{', '}') : -1;
    case 'swift': return src.startsWith(d.holeOpen, j) ? holeClose(src, j + d.holeOpen.length, '(', ')') : -1;
    case 'csharp':
      return src[j] === '{' && src[j + 1] !== '{' ? holeClose(src, j + 1, '{', '}') : -1;
    case 'kotlin':
      if (src.startsWith('${', j)) return holeClose(src, j + 2, '{', '}');
      return src[j] === '$' && IDENT_START.test(src[j + 1] || '') ? identEnd(src, j + 1) : -1;
    case 'php':
      if (src.startsWith('{$', j)) return holeClose(src, j + 1, '{', '}');
      return phpVarHole(src, j);
    default: return -1;
  }
}

/**
 * Blank the literal text of [from, to) except interpolation holes; returns
 * where scanning stopped (the closing delimiter, a newline for a one-line
 * string, or `to`).
 */
function scanBody(src, from, d, out, to = src.length) {
  let j = from;
  let seg = from;
  while (j < to) {
    const hole = d.hole ? holeAt(src, j, d) : -1;
    if (hole !== -1) { blank(out, seg, j); j = hole; seg = hole; continue; }
    if (d.hole === 'csharp' && src.startsWith('{{', j)) { j += 2; continue; }
    if (d.esc && src.startsWith(d.esc, j)) { j += d.esc.length + 1; continue; }
    if (d.close && src.startsWith(d.close, j)) {
      if (d.doubled && src.startsWith(d.close + d.close, j)) { j += 2 * d.close.length; continue; }
      break;
    }
    if (!d.multi && src[j] === '\n') break;
    j += 1;
  }
  j = Math.min(j, to);
  blank(out, seg, j);
  return j;
}

/** Descriptor of a string literal opening at `i`, or null. { len, close, esc, doubled, multi, hole, holeOpen }. */
const OPENERS = {
  csharp(src, i) {
    if (!'"\'$@'.includes(src[i])) return null;
    const m = /^(\$@|@\$|\$|@)?"/.exec(src.slice(i, i + 3));
    if (m) {
      const prefix = m[1] || '';
      const verbatim = prefix.includes('@');
      const hole = prefix.includes('$') ? 'csharp' : null;
      if (src.startsWith('"""', i + prefix.length)) return { len: prefix.length + 3, close: '"""', multi: true, hole };
      return { len: prefix.length + 1, close: '"', esc: verbatim ? null : '\\', doubled: verbatim, multi: verbatim, hole };
    }
    return src[i] === "'" ? { len: 1, close: "'", esc: '\\' } : null;
  },
  kotlin(src, i) {
    if (src.startsWith('"""', i)) return { len: 3, close: '"""', multi: true, hole: 'kotlin' };
    if (src[i] === '"') return { len: 1, close: '"', esc: '\\', hole: 'kotlin' };
    return src[i] === "'" ? { len: 1, close: "'", esc: '\\' } : null;
  },
  swift(src, i) {
    if (src[i] !== '"' && src[i] !== '#') return null;
    const hashes = /^#*/.exec(src.slice(i, i + 16))[0];
    if (src[i + hashes.length] !== '"') return null;
    const triple = src.startsWith('"""', i + hashes.length);
    const q = triple ? '"""' : '"';
    return {
      len: hashes.length + q.length, close: q + hashes, multi: triple,
      esc: `\\${hashes}`, hole: 'swift', holeOpen: `\\${hashes}(`,
    };
  },
  php(src, i) {
    if (src[i] === "'") return { len: 1, close: "'", esc: '\\', multi: true };
    return src[i] === '"' ? { len: 1, close: '"', esc: '\\', multi: true, hole: 'php' } : null;
  },
  ruby(src, i) {
    if (src[i] === "'") return { len: 1, close: "'", esc: '\\', multi: true };
    if (src[i] === '"' || src[i] === '`') return { len: 1, close: src[i], esc: '\\', multi: true, hole: 'ruby' };
    return null;
  },
};

/** Ruby `%q(…)`-family literal at `i` (only where `%` cannot be the modulo operator), or null. */
function rubyPercentLiteral(src, i, prevSig) {
  if (src[i] !== '%') return null;
  const m = /^%([qQwWiIrsx]?)([([{<|!/^])/.exec(src.slice(i, i + 3));
  if (!m) return null;
  if (!m[1] && !/[=(,[{|&!:?\n]/.test(prevSig)) return null;
  if (m[1] && IDENT_CHAR.test(src[i - 1] || ' ')) return null;
  const open = m[2];
  const close = CLOSERS[open] || open;
  return { len: m[0].length, close, esc: '\\', multi: true, nest: CLOSERS[open] ? open : null, hole: /[QWIrx]|^$/.test(m[1]) ? 'ruby' : null };
}

const RUBY_HEREDOC_CALL_BEFORE = /(?:\.|::)[A-Za-z_]\w*[?!]?[ \t]+$|(?:^|[^\w.@$:])(?:return|yield|raise|puts|print|warn|eval|instance_eval|class_eval|module_eval)[ \t]+$/;

let termSrc = null;
let termLastPos = null;

/** True when a matching unindented heredoc closing line (`^ID\r?$`) exists after the current line (O(n) once per file). */
function hasUnindentedHeredocTerminator(src, from, id) {
  const nl = src.indexOf('\n', from);
  if (nl === -1) return false;
  if (termSrc !== src) {
    termSrc = src;
    termLastPos = new Map();
    let p = 0;
    while (p < src.length) {
      let e = src.indexOf('\n', p);
      if (e === -1) e = src.length;
      const lineEnd = e > p && src[e - 1] === '\r' ? e - 1 : e;
      if (lineEnd > p && IDENT_CHAR.test(src[p]) && lineEnd - p <= 64) {
        const tok = src.slice(p, lineEnd);
        if (/^\w+$/.test(tok)) termLastPos.set(tok, p);
      }
      p = e + 1;
    }
  }
  return (termLastPos.get(id) ?? -1) > nl;
}

/** A heredoc introducer at `i` — `<<<ID` (php) or `<<~ID` / `<<-ID` / `<<ID` (ruby) — as { end, id, hole, indented }, or null. */
function heredocAt(lang, src, i, prevSig) {
  const head = src.slice(i, i + 80);
  if (lang === 'php') {
    const m = /^<<<[ \t]*(?:(['"])([A-Za-z_]\w*)\1|([A-Za-z_]\w*))[ \t]*(?:\r?\n)/.exec(head);
    return m ? { end: i + m[0].length - 1, id: m[2] || m[3], hole: m[1] === "'" ? null : 'php', indented: true } : null;
  }
  const m = /^<<([~-]?)(?:(['"`])(\w+)\2|([A-Z_]\w*))/.exec(head);
  if (!m) return null;
  const id = m[3] || m[4];
  if (!m[1] && /[\w)\]}]/.test(prevSig)) {
    // Unindented `<<ID` after a word character is a heredoc argument (not the
    // `<<` append/shift operator) when separated by horizontal whitespace after
    // a dotted/scoped method call (`interp._eval <<EOS`) or Ruby keyword/command
    // (`puts <<EOS`), AND its exact closing terminator line exists later in the
    // file (fail-closed so a stray `<<` never blanks to EOF).
    const prev = i > 0 ? src[i - 1] : '';
    if ((prev !== ' ' && prev !== '\t') || /[)\]}]/.test(prevSig)) return null;
    const lineStart = src.lastIndexOf('\n', i - 1) + 1;
    if (!RUBY_HEREDOC_CALL_BEFORE.test(src.slice(lineStart, i))) return null;
    if (!hasUnindentedHeredocTerminator(src, i + m[0].length, id)) return null;
  }
  return { end: i + m[0].length, id, hole: m[2] === "'" ? null : 'ruby', indented: Boolean(m[1]) };
}

/** Blank a heredoc body that starts at `from`; returns the offset of its terminator line. */
function scanHeredoc(src, from, h, out) {
  const d = { hole: h.hole, multi: true };
  const term = new RegExp(h.indented ? `^[ \\t]*${h.id}\\b` : `^${h.id}\\b`);
  let p = from;
  while (p < src.length) {
    let e = src.indexOf('\n', p);
    if (e === -1) e = src.length;
    if (term.test(src.slice(p, e))) return p;
    scanBody(src, p, d, out, e);
    p = e + 1;
  }
  return src.length;
}

function skipBlockComment(src, i, nested) {
  let depth = 1;
  let j = i + 2;
  while (j < src.length) {
    if (src.startsWith('*/', j)) { j += 2; depth -= 1; if (depth === 0 || !nested) break; continue; }
    if (nested && src.startsWith('/*', j)) { depth += 1; j += 2; continue; }
    j += 1;
  }
  return j;
}

/** End of the comment opening at `i` (exclusive), or -1 when none does. */
function commentEnd(lang, src, i) {
  const c = src[i];
  const slashes = lang !== 'ruby' && c === '/';
  const lineStart = c === '#' && (lang === 'ruby' || (lang === 'php' && src[i + 1] !== '['));
  if (slashes && src[i + 1] === '*') return skipBlockComment(src, i, lang === 'kotlin' || lang === 'swift');
  if (slashes && src[i + 1] !== '/') return -1;
  if (slashes || lineStart) {
    let e = src.indexOf('\n', i);
    if (e === -1) e = src.length;
    const close = lang === 'php' ? src.slice(i, e).indexOf('?>') : -1;
    return close !== -1 ? i + close : e;
  }
  if (lang === 'ruby' && c === '=' && src.startsWith('=begin', i) && (i === 0 || src[i - 1] === '\n')) {
    const e = src.indexOf('\n=end', i);
    if (e === -1) return src.length;
    const nl = src.indexOf('\n', e + 1);
    return nl === -1 ? src.length : nl;
  }
  return -1;
}

/** Ruby `%…` literal body: nesting-aware close, then the shared body scan. */
function scanPercent(src, i, d, out) {
  let depth = 1;
  let j = i + d.len;
  const seg = j;
  const plain = { ...d, close: null, hole: d.hole };
  while (j < src.length) {
    if (src[j] === '\\') { j += 2; continue; }
    if (d.nest && src[j] === d.nest) depth += 1;
    else if (src[j] === d.close && (depth -= 1) === 0) break;
    j += 1;
  }
  scanBody(src, seg, plain, out, Math.min(j, src.length));
  return Math.min(j, src.length) + 1;
}

/** A PHP file's text outside `<?php … ?>` is HTML, not code: blank it, keep the tags. Returns the next index. */
function phpHtmlSpan(src, i, out) {
  const open = /<\?(?:php\b|=)?/g;
  open.lastIndex = i;
  const m = open.exec(src);
  const to = m ? m.index : src.length;
  blank(out, i, to);
  return m ? to + m[0].length : src.length;
}

const CHAR_LITERAL = /^\?(?:\\(?:[CM]-(?:\\.|[^\\\s])|x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{4}|u\{[^}\n]*\}|[0-7]{1,3}|.)|[^\s\\])(?![A-Za-z0-9_])/;

// A command word and its space right before the `?`: `puts ?'` passes a
// character to a method (a command word cannot be a local variable there).
const COMMAND_BEFORE = /(?:^|[^\w.@$])(?:puts|print|p|pp|return|yield|when|and|or|not|raise)[ \t]+$/;

/**
 * Length of a Ruby character literal (`?'`, `?"`, `?\'`, `?\n`, `?a`) at `i`, or 0.
 * Ruby reads `?x` as a character where an expression can start (after `=`, `(`,
 * `,`, an operator, a line start) and x is a single character or escape not
 * followed by an identifier character. After a value (`cond ?'a':'b'`,
 * `x ? y : z`, `empty?`) it is the ternary, and so it is here: the shape
 * `ident ?'` is ambiguous in Ruby itself (a local variable makes it a ternary,
 * a method a character), and we take the ternary, which keeps the strings
 * masked as before.
 */
function rubyCharLiteral(src, i, prevSig) {
  const afterCommand = COMMAND_BEFORE.test(src.slice(Math.max(0, i - 12), i));
  if (!afterCommand && (!/[=(,[{|&!~?:;+\-*/%<>^\n]/.test(prevSig) || /[\w)\]}?!]/.test(src[i - 1] || ' '))) return 0;
  const m = CHAR_LITERAL.exec(src.slice(i, i + 16));
  return m ? m[0].length : 0;
}

function maskLanguage(lang, src) {
  if (!NAMES.has(lang)) return src;
  const out = src.split('');
  const opener = OPENERS[lang];
  const pending = [];
  let prevSig = '\n';
  // A PHP file starts as HTML: text before the first open tag (or a file with
  // no tag at all) is output, not code.
  let i = lang === 'php' ? phpHtmlSpan(src, 0, out) : 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '\n' && pending.length) {
      i += 1;
      for (const h of pending.splice(0)) i = scanHeredoc(src, i, h, out);
      prevSig = '\n';
      continue;
    }
    if (lang === 'php' && c === '?' && src[i + 1] === '>') { i = phpHtmlSpan(src, i + 2, out); prevSig = ';'; continue; }
    const cend = commentEnd(lang, src, i);
    if (cend !== -1) { blank(out, i, cend); i = cend; continue; }
    const h = (lang === 'php' || lang === 'ruby') && c === '<' ? heredocAt(lang, src, i, prevSig) : null;
    if (h) { pending.push(h); i = h.end; prevSig = ')'; continue; }
    const pct = lang === 'ruby' ? rubyPercentLiteral(src, i, prevSig) : null;
    if (pct) { i = scanPercent(src, i, pct, out); prevSig = ')'; continue; }
    // Ruby's special globals `$"`, `$'` and `` $` `` (pre/post-match, loaded
    // features) are variables, not string openers: rails
    // railties/test/isolation/abstract_unit.rb `$` + $1 + "\n#{str}\n" + $'`
    // opened a string at the `'` and blanked 200 lines of code after it.
    if (lang === 'ruby' && c === '$' && /["'`]/.test(src[i + 1] || '')) { i += 2; prevSig = ')'; continue; }
    const chr = lang === 'ruby' && c === '?' ? rubyCharLiteral(src, i, prevSig) : 0;
    if (chr) { i += chr; prevSig = ')'; continue; }
    const d = (lang === 'ruby' && c === '/' && /[=(,[{|&!~?:;\n]/.test(prevSig))
      ? { len: 1, close: '/', esc: '\\', hole: 'ruby' } : opener(src, i);
    if (d) {
      const end = scanBody(src, i + d.len, d, out);
      i = src.startsWith(d.close, end) ? end + d.close.length : end;
      prevSig = ')';
      continue;
    }
    if (c > ' ') prevSig = c;
    i += 1;
  }
  return out.join('');
}

module.exports = { maskLanguage, MASKED_LANGUAGES: NAMES };
