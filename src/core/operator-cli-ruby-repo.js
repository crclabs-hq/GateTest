'use strict';
/**
 * Reading Ruby for the operator-run CLI eval proof (src/core/
 * operator-cli-ruby.js), and its step 4: does any code the repo ships start
 * the command itself?
 *
 * Ruby is read by indentation on the masked text (strings and comments
 * blanked, src/core/source-strip.js): a line's block header is the nearest
 * line above with a smaller indent, the `end` at the header's indent closes
 * it. That is how railties and every rubocop-formatted codebase is laid out;
 * a file indented otherwise reads as different nesting, and every place
 * nesting decides something (a class's superclass, a mixin's host, the
 * dispatcher's own bodies) then fails to prove and the error stands.
 */

const { maskSource } = require('./source-strip');
const { callerSources, cached, closeOf, splitArgs, escapeRe, spawnsCommand, lineOf } = require('./operator-cli-shared');
const { tokenVerdict, viewFor, STRING } = require('./operator-cli-tokens');
const { RAILS, isRuby } = require('./operator-cli-ruby-tokens');

const indentOf = (text) => /^\s*/.exec(text)[0].length;
// Classes whose methods run only under Thor's argv dispatch.
const THOR_ROOTS = new Set(['Thor', 'Thor::Group', 'Rails::Command::Base', 'Rails::Generators::Base', 'Rails::Generators::NamedBase']);
// Rails' own command aliases (railties commands.rb); repo hash entries add more.
const RAILS_ALIASES = { runner: ['r'], console: ['c'], generate: ['g'], destroy: ['d'], server: ['s'], dbconsole: ['db'], test: ['t'] };

/**
 * Masked lines, joined text and line starts of one Ruby file, plus each
 * line's PARENT — the nearest line above with a smaller indent (its block
 * header) — in one stack pass, so a line's enclosing headers cost its depth.
 */
function buildState(content) {
  const masked = maskSource(content, 'operator.rb').split('\n');
  const starts = [];
  const parent = new Array(masked.length).fill(-1);
  const stack = [];
  let at = 0;
  masked.forEach((l, i) => {
    starts.push(at);
    at += l.length + 1;
    if (!l.trim()) return;
    const ind = indentOf(l);
    while (stack.length && stack[stack.length - 1].ind >= ind) stack.pop();
    parent[i] = stack.length ? stack[stack.length - 1].line : -1;
    stack.push({ ind, line: i });
  });
  return { masked, code: masked.join('\n'), raw: content, starts, parent, memo: new Map() };
}
let stateCache = { content: null, repo: null, state: null };
/**
 * The scanned file's state — built once per file and run, whatever the
 * number of evals. Keyed by the run's repo view too: some answers kept in
 * it (a mixin's) read other files.
 */
function fileState(content, repo) {
  if (stateCache.content !== content || stateCache.repo !== repo) stateCache = { content, repo, state: buildState(content) };
  return stateCache.state;
}
const once = (st, key, fn) => { if (!st.memo.has(key)) st.memo.set(key, fn()); return st.memo.get(key); };

/** Last line of the block whose header is `line` (indent-based: the `end` at its indent) — once per header. */
function blockEnd(st, line) {
  return once(st, `end:${line}`, () => {
    const ind = indentOf(st.masked[line]);
    for (let j = line + 1; j < st.masked.length; j += 1) {
      if (st.masked[j].trim() && indentOf(st.masked[j]) <= ind) return j;
    }
    return st.masked.length - 1;
  });
}

/** The headers enclosing `line`, innermost first: [{ line, text }]. */
function headers(st, line) {
  const out = [];
  for (let j = st.parent[line]; j >= 0; j = st.parent[j]) out.push({ line: j, text: st.masked[j].trim() });
  return out;
}

/** The module/class nesting names above `line` (outermost first), from `module A::B` / `class C` headers. */
function nesting(st, line) {
  const names = [];
  for (const h of headers(st, line)) {
    const m = /^(?:module|class)\s+((?:::)?[A-Z]\w*(?:::[A-Z]\w*)*)/.exec(h.text);
    if (m) names.unshift(...m[1].replace(/^::/, '').split('::'));
  }
  return names;
}

/** Lexical resolution of constant `ref` inside `nest` against the repo's known names (`known`), else `ref` itself. */
function resolveConst(ref, nest, known) {
  if (ref.startsWith('::')) return ref.slice(2);
  for (let k = nest.length; k > 0; k -= 1) {
    const cand = `${nest.slice(0, k).join('::')}::${ref}`;
    if (known.has(cand) || THOR_ROOTS.has(cand)) return cand;
  }
  return ref;
}

/** A string or symbol literal at masked `span` (raw beside it), or null. */
function rubyLiteral(span, rawSpan) {
  const t = span.trim();
  const r = rawSpan.trim();
  const sym = /^:([A-Za-z_]\w*[?!]?)$/.exec(t);
  if (sym) return sym[1];
  if (t !== '') return null;
  const s = /^(["'])([^"'\\#\n]*)\1$/.exec(r);
  return s ? s[2] : null;
}

/** The arguments of the call whose `(` is at absolute `open`, or of a paren-less call to the end of its line. */
function callArgs(st, open, parenless) {
  if (!parenless) {
    const close = closeOf(st.code, open);
    return close < 0 ? null : { list: splitArgs(st.code.slice(open + 1, close), true), at: open + 1 };
  }
  const nl = st.code.indexOf('\n', open);
  const text = st.code.slice(open, nl < 0 ? st.code.length : nl).replace(/\s+(?:do|\{)\s*(?:\|[^|]*\|)?\s*$/, '');
  return { list: splitArgs(text, true), at: open };
}


// ---------------------------------------------------------------------------
// Step 4: the rest of the repo
// ---------------------------------------------------------------------------

/**
 * One index of the repo's Ruby per run: each file's raw text, masked on
 * first use only (`masked()`), and the constant names it defines. Names come
 * from the raw `module` / `class` header lines and their indentation — no
 * mask needed — and only steer lexical resolution: a name read wrong can
 * only make an include look like ANOTHER module's, which cliContext treats
 * as this module's unless it resolves to a different defined name.
 */
function rubyIndex(repo, sources) {
  return cached(repo, '_operatorCliRubyIndex', 'all', () => {
    const files = [];
    const known = new Set();
    const modules = new Map(); // module FQN → [{ file, offset }]
    for (const s of sources) {
      if (!isRuby(s.rel)) continue;
      let state = null;
      const file = { rel: s.rel, raw: s.text, state: () => state || (state = buildState(s.text)), view: () => viewFor(s, RAILS) };
      files.push(file);
      const stack = [];
      for (const h of s.text.matchAll(/^([ \t]*)(module|class)[ \t]+((?:::)?[A-Z]\w*(?:::[A-Z]\w*)*)/gm)) {
        while (stack.length && stack[stack.length - 1].indent >= h[1].length) stack.pop();
        const parts = h[3].replace(/^::/, '').split('::');
        const fqn = [...(stack.length ? stack[stack.length - 1].fqn : []), ...parts];
        known.add(fqn.join('::'));
        if (h[2] === 'module') { if (!modules.has(fqn.join('::'))) modules.set(fqn.join('::'), []); modules.get(fqn.join('::')).push({ file, offset: h.index }); }
        stack.push({ indent: h[1].length, fqn });
      }
    }
    return { files, known, modules };
  });
}

/** Is the class whose header is `classLine` in `st` a Thor class (superclass resolving to a Thor root)? */
function inThorClass(st, line, known) {
  for (const h of headers(st, line)) {
    const c = /^class\s+[A-Z]\w*\s*<\s*((?:::)?[A-Z]\w*(?:::[A-Z]\w*)*)/.exec(h.text);
    if (c) return THOR_ROOTS.has(resolveConst(c[1], nesting(st, h.line), known));
    if (/^(?:class|module)\b/.test(h.text)) return false;
  }
  return false;
}

/**
 * Which Ruby files mention each constant name (code or string, never a
 * comment) — built once per run, so a module's mixin sites cost the files
 * that name it, not the repo (4 000 mixin modules: linear, not quadratic).
 */
function mentionIndex(index) {
  if (!index.mentions) {
    const mentions = new Map();
    for (const f of index.files) {
      for (const name of new Set(f.view().live.match(/(?<![\w@$])[A-Z]\w*/g) || [])) {
        if (!mentions.has(name)) mentions.set(name, []);
        mentions.get(name).push(f);
      }
    }
    index.mentions = mentions;
  }
  return index.mentions;
}

/**
 * Each mention of constant `last` in `text`, with the constant path in
 * front of it (`Rails::Generators::Actions`): [{ index, 1: path }]. A path
 * THROUGH it (`Actions::CreateMigration`) names a nested constant, not it.
 * indexOf, then a walk back: linear in the text, whatever the name.
 */
function constantMentions(text, last) {
  const out = [];
  for (let at = text.indexOf(last); at !== -1; at = text.indexOf(last, at + 1)) {
    const end = at + last.length;
    if (/[\w]/.test(text[end] || '') || (text.startsWith('::', end) && /[A-Z]/.test(text[end + 2] || ''))) continue;
    let from = at;
    while (text.startsWith('::', from - 2)) {
      let k = from - 2;
      while (k > 0 && /\w/.test(text[k - 1])) k -= 1;
      if (k === from - 2 || !/[A-Z]/.test(text[k])) { from -= 2; break; }
      from = k;
    }
    if (/[\w@$]/.test(text[from - 1] || '')) continue;
    out.push({ index: from, 1: text.slice(from, end) });
  }
  return out;
}

/**
 * CLI context of a call at `line`: a Thor class, or a module whose EVERY
 * mention in the repo — code or string — is its own header or a plain
 * `include` in a Thor class (railties generators/actions.rb `rails_command`,
 * mixed into Rails::Generators::Base). A mention any other way —
 * `send(:include, MyCli)`, `extend`, `prepend`, a constant handed on, a
 * string — is not proven, and neither is a header whose block exposes the
 * methods (`module_function`, `extend self`).
 */
function cliContext(st, line, index) {
  if (inThorClass(st, line, index.known)) return true;
  const hs = headers(st, line);
  const def = hs.find((h) => /^def\b/.test(h.text));
  if (!def || /^def\s+self\./.test(def.text)) return false;
  const mod = hs.find((h) => /^(?:class|module)\b/.test(h.text));
  if (!mod || !/^module\b/.test(mod.text) || hs.indexOf(mod) !== hs.indexOf(def) + 1) return false;
  const fqn = [...nesting(st, mod.line), ...mod.text.replace(/^module\s+/, '').split(/\s/)[0].split('::')].join('::');
  const last = fqn.split('::').pop();
  return cached(index, '_cliModules', fqn, () => {
    let mixed = 0;
    for (const f of mentionIndex(index).get(last) || []) {
      const fs = f.state();
      const v = f.view();
      for (const m of constantMentions(v.live, last)) {
        const at = lineOf(fs.starts, m.index);
        const ref = m[1];
        const to = resolveConst(ref, nesting(fs, at), index.known);
        // Another module the repo defines, or a longer name that is not this one.
        if ((to !== fqn && index.known.has(to)) || !fqn.endsWith(ref.replace(/^::/, ''))) continue;
        // A string names the module only when it IS the name (`const_get("MyCli")`); prose is not a mention.
        if (v.kinds[m.index] === STRING) {
          if (/^["'`]$/.test(v.raw[m.index - 1] || '') && /^["'`]$/.test(v.raw[m.index + ref.length] || '')) return false;
          continue;
        }
        if (v.raw[m.index - 1] === ':' && /\bautoload\s*\(?\s*$/.test(v.code.slice(fs.starts[at], m.index - 1))) continue;
        const text = fs.masked[at];
        if (/^\s*module\s/.test(text)) {
          const body = fs.code.slice(fs.starts[at], fs.starts[blockEnd(fs, at)]);
          if (/^\s*(?:module_function|extend\s+self)\b/m.test(body)) return false;
          continue;
        }
        if (new RegExp(`^\\s*include\\s*\\(?\\s*${escapeRe(ref)}\\s*\\)?\\s*$`).test(text) && inThorClass(fs, at, index.known)) { mixed += 1; continue; }
        return false;
      }
    }
    return mixed > 0;
  });
}

/** Can namespace literal `v` reach command `name` (or an alias)? */
function namesIt(v, names) {
  const seg = v.toLowerCase().replace(/^rails:/, '').split(':')[0];
  return names.has(seg);
}

/** Top-level code whose name comes from ARGV only (rails commands.rb: `command = ARGV.shift; command = aliases[command] || command`). */
function argvOnly(f, at, expr) {
  if (headers(f, at).length) return false;
  const e = expr.trim();
  if (/^ARGV(?:\s*\.\s*(?:shift|first|last|dup))?$/.test(e)) return true;
  if (!/^[a-z_]\w*$/.test(e)) return false;
  const n = escapeRe(e);
  const binds = [...f.code.matchAll(new RegExp(`^${n}\\s*=(?![=~>])([^\\n]*)$`, 'gm'))];
  if (!binds.length || new RegExp(`(?<![\\w.@$:])${n}\\s*(?:(?:[-+*/|&]|<<)=|<<|\\.\\s*\\w+!)`).test(f.code)) return false;
  return binds.every((b) => {
    const tables = [...b[1].matchAll(/\b([a-z_]\w*)\s*\[/g)].map((m) => m[1]).filter((t) => t !== e);
    if (!tables.every((t) => new RegExp(`^${escapeRe(t)}\\s*=\\s*\\{[\\s=>,]*\\}`, 'm').test(f.code.replace(/\n(?=[\s=>,}])/g, ' ')))) return false;
    return b[1].replace(new RegExp(`\\b(?:${[e, ...tables].map(escapeRe).join('|')})\\b`, 'g'), '').replace(/\bARGV\b|\.\s*(?:shift|first|last|dup)\b|\|\||[[\]\s]/g, '') === '';
  });
}

const SPAWN_RE = /\b(?:system|exec|spawn|popen\w*|capture[23]\w*|Open3|PTY|Process|Kernel|fork|send|public_send|__send__|instance_exec|const_get|method|find_by_namespace|Thor::Util)\b/;

/**
 * Rails' argv front end (railties lib/rails/commands.rb), named per
 * framework: top-level code only, whose every dispatch is
 * `Rails::Command.invoke <name>, ARGV` with the name read from ARGV alone
 * (argvOnly: `ARGV.shift`, through a literal alias table), and nothing that
 * spawns or reflects. The command words in its alias table can only name
 * what ARGV names.
 */
function isArgvFrontEnd(file) {
  if (!file || !file.raw.includes('Rails::Command') || !file.raw.includes('ARGV')) return false;
  const f = file.state();
  if (f.masked.some((l) => /^\s*(?:module|class|def)\b/.test(l)) || file.view().spawns) return false;
  const calls = [...f.code.matchAll(/(?<![\w:])(?:::)?Rails::Command\s*\.\s*invoke\b(\s*\(?)/g)];
  if (!calls.length || SPAWN_RE.test(f.code)) return false;
  return calls.every((m) => {
    const paren = m[1].endsWith('(');
    const args = callArgs(f, m.index + m[0].length - (paren ? 1 : 0), !paren);
    return args && args.list.length === 2 && args.list[1].text === 'ARGV' && argvOnly(f, lineOf(f.starts, m.index), args.list[0].text);
  });
}

/**
 * Rails' app loader (railties lib/rails/app_loader.rb), named per
 * framework: `module Rails::AppLoader`, whose only spawn is
 * `exec RUBY, exe, *ARGV` — the app's own binstub, found from its literal
 * EXECUTABLES list, handed exactly ARGV — and that nothing else in the repo
 * reaches except by `AppLoader.exec_app` (railties cli.rb).
 */
function isAppLoader(file, sources) {
  if (!file || !/^[ \t]*module[ \t]+AppLoader\b/m.test(file.raw)) return false;
  const f = file.state();
  const head = f.masked.findIndex((l) => /^\s*module\s+AppLoader\b/.test(l));
  if (head < 0 || nesting(f, head + 1).join('::') !== 'Rails::AppLoader') return false;
  if (file.view().spawns || /\b(?:Open3|PTY|Process|Kernel|fork|send|public_send|__send__|instance_exec|const_get|method|invoke|find_by_namespace|Thor::Util|Rails::Command)\b/.test(f.code)) return false;
  for (const m of f.code.matchAll(/(?<![\w.:])(?:exec|system|spawn|popen\w*|capture[23]\w*)\b(\s*\(?)/g)) {
    const paren = m[1].endsWith('(');
    const args = callArgs(f, m.index + m[0].length - (paren ? 1 : 0), !paren);
    if (!args || args.list.length < 2 || args.list[args.list.length - 1].text !== '*ARGV') return false;
    if (!args.list.slice(0, -1).every((a) => /^[A-Za-z_]\w*$/.test(a.text))) return false;
  }
  return sources.every((s) => s.rel === file.rel || ![...s.text.matchAll(/\bAppLoader\b(?!\.exec_app\b(?!\s*\())/g)].length);
}

/** Step 4: nothing else in the repo starts the command `cmd` (class `className`). true = proven. */
function nobodyElseStartsIt(repo, relPath, className, cmd) {
  return callerVerdict(repo, relPath, className, cmd).ok;
}

/** Step 4 with its reason: { ok } or { ok: false, rel, reason } — the first file that fails it. */
function callerVerdict(repo, relPath, className, cmd) {
  return cached(repo, '_operatorCliRuby', relPath, () => {
    const sources = callerSources(repo);
    if (!sources) return { ok: false, rel: null, reason: 'repo view missing or blind' };
    const no = (rel, reason) => ({ ok: false, rel, reason });
    const index = rubyIndex(repo, sources);
    const names = new Set([cmd, ...(RAILS_ALIASES[cmd] || [])]);
    for (const s of sources) {
      for (const m of s.text.matchAll(new RegExp(`["']([\\w-]+)["']\\s*=>\\s*["']${escapeRe(cmd)}["']`, 'g'))) names.add(m[1]);
    }
    const word = `(?<![\\w:/.-])(?:${[...names].map(escapeRe).join('|')})(?![\\w:/.-])`;
    const program = String.raw`(?<![\w.-])(?:\.?/?bin/)?rails\b['"]?(?=[\s,'"\]])`;
    const mention = new RegExp(`\\b${escapeRe(className)}\\b`);
    const wordRe = new RegExp(`(?<![\\w:/.-])${escapeRe(cmd)}(?![\\w:/.-])`);
    const lower = new Set([...names].map((x) => x.toLowerCase()));
    const files = new Map(index.files.map((f) => [f.rel, f]));
    for (const s of sources) {
      const ruby = isRuby(s.rel);
      if (spawnsCommand(s.text, program, word, !ruby && s.kind !== 'other')) return no(s.rel, 'a command line or spawn names it');
      if (s.kind === 'prose') continue;
      if (s.rel !== relPath && !(ruby && (isArgvFrontEnd(files.get(s.rel)) || isAppLoader(files.get(s.rel), sources)))) {
        const v = tokenVerdict(s, RAILS, lower, wordRe);
        if (v) return no(v.rel, v.reason);
      }
      if (s.rel !== relPath && mention.test(s.text)) return no(s.rel, 'its class named');
      if (!ruby && !rawDispatchLeavesItAlone(s.text, names)) return no(s.rel, 'a dispatch call not read as another command');
    }
    for (const file of index.files) {
      if (!/\b(?:invoke|find_by_namespace|find_class_and_command_by_namespace|subclasses|descendants)\b/.test(file.raw)) continue;
      const f = file.state();
      const dispatcher = /^\s*def\s+invoke\s*\(/m.test(f.code) && /^\s*def\s+find_by_namespace\s*\(/m.test(f.code) && nestingHasCommand(f);
      // A command found by walking the registry and started on the same line.
      for (const m of f.code.matchAll(/(?<![\w.:])(?:(?:::)?(?:Rails::)?Command\s*\.\s*|Thor::Base\s*\.\s*)?(?:subclasses|descendants)\b[^\n]*\.\s*(?:perform|start|new|invoke|dispatch)\b/g)) {
        const at = lineOf(f.starts, m.index);
        if (!(dispatcher && headers(f, at).some((h) => /^def\s+(?:invoke|find_by_namespace)\b/.test(h.text))) && !cliContext(f, at, index)) return no(file.rel, 'a registry walk started outside a CLI');
      }
      const re = /(?:(?<![\w:])(?:::)?(?:Rails::)?Command\s*\.\s*(?:invoke|find_by_namespace)|Thor::Util\s*\.\s*find_(?:class_and_command_)?by_namespace|(?<![\w.:])find_by_namespace)\b(\s*\(?)/g;
      for (const m of f.code.matchAll(re)) {
        const at = lineOf(f.starts, m.index);
        if (/^\s*def\s/.test(f.masked[at])) continue;
        const bare = !/[.]/.test(m[0]);
        if (bare && !nestingHasCommand(f, at)) continue;
        if (dispatcher && headers(f, at).some((h) => /^def\s+(?:invoke|find_by_namespace)\b/.test(h.text))) continue;
        const paren = m[1].endsWith('(');
        const args = callArgs(f, m.index + m[0].length - (paren ? 1 : 0), !paren);
        if (!args || !args.list.length) return no(file.rel, 'a dispatch call not read');
        const first = args.list[0];
        const v = rubyLiteral(first.text, f.raw.slice(args.at + first.at, args.at + first.at + first.len));
        if (v !== null) { if (namesIt(v, names)) return no(file.rel, 'a dispatch call names it'); continue; }
        if (!cliContext(f, at, index) && !argvOnly(f, at, first.text)) return no(file.rel, 'a computed command name outside a CLI');
      }
    }
    return { ok: true };
  });
}

/**
 * A file that is not Ruby (an ERB template, a workflow, a notebook) read
 * raw: every Rails::Command / Thor::Util lookup must name another command by
 * a plain string or symbol literal. Anything else is not proven.
 */
function rawDispatchLeavesItAlone(raw, names) {
  for (const m of raw.matchAll(/(?:(?:Rails::)?Command\s*\.\s*(?:invoke|find_by_namespace)|Thor::Util\s*\.\s*find_\w*by_namespace)\b\s*\(?\s*/g)) {
    const lit = /^(?::([A-Za-z_]\w*)|(["'])([^"'#\\\n]*)\2)/.exec(raw.slice(m.index + m[0].length, m.index + m[0].length + 200));
    if (!lit || namesIt(lit[1] || lit[3], names)) return false;
  }
  return !/(?:subclasses|descendants)\b[^\n]*\.\s*(?:perform|start|invoke|dispatch)\b/.test(raw);
}

/** Is the file (or the line `at`) nested in module Rails::Command? */
function nestingHasCommand(f, at) {
  if (at === undefined) return /^\s*module\s+(?:Rails::)?Command\b/m.test(f.code);
  return nesting(f, at).join('::').startsWith('Rails::Command');
}

// A framework mixin outside the repo whose source is known to leave argv
// alone: railties command/environment_argument.rb adds a class_option and an
// `initialize(...)` that calls bare `super` and only rewrites `options`.
const INERT_FRAMEWORK_MIXINS = new Set(['Rails::Command::EnvironmentArgument']);

/**
 * Does `include <ref>` on `line` of the command's file add nothing that
 * runs between argv and the command? The module, resolved lexically, must be
 * defined in the repo (or be a known inert framework mixin), and in every
 * definition define no method in `between` — except an `initialize(...)`
 * whose every `super` is bare or `super(...)`, forwarding argv untouched —
 * and nothing that defines or rebinds methods at run time.
 */
function mixinIsInert(repo, st, line, ref, between) {
  const sources = callerSources(repo);
  if (!sources) return false;
  const index = rubyIndex(repo, sources);
  const fqn = resolveConst(ref, nesting(st, line), index.known);
  const defs = index.modules.get(fqn);
  if (!defs) return INERT_FRAMEWORK_MIXINS.has(fqn);
  return defs.every(({ file, offset }) => {
    const f = file.state();
    const head = lineOf(f.starts, offset);
    const body = f.code.slice(f.starts[head], f.starts[blockEnd(f, head)]);
    if (/\b(?:define_method|class_eval|module_eval|instance_eval|alias_method|alias|prepend|prepended|method_missing)\b/.test(body)) return false;
    for (const d of body.matchAll(/^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)\s*(\([^)]*\))?/gm)) {
      if (!between.has(d[1])) continue;
      if (d[1] !== 'initialize' || d[2] !== '(...)') return false;
      const at = lineOf(f.starts, f.starts[head] + d.index + d[0].search(/\S/));
      const init = f.code.slice(f.starts[at], f.starts[blockEnd(f, at)]);
      if ([...init.matchAll(/\bsuper\b(\s*\([^)]*\))?/g)].some((m) => m[1] && m[1].replace(/\s/g, '') !== '(...)')) return false;
    }
    return true;
  });
}

module.exports = { fileState, once, blockEnd, headers, nesting, resolveConst, callArgs, THOR_ROOTS, nobodyElseStartsIt, callerVerdict, mixinIsInert };
