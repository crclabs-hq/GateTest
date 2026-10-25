'use strict';
/**
 * ruby:eval inside a Rails command (Rails::Command::Base, a Thor command),
 * evaluating the command's OWN input — its argv or its piped stdin. The
 * decision and the downgrade are src/core/operator-cli-python.js's: the
 * operator running their own code; the finding stays a WARNING.
 *
 * Verdicts on main a4056b18, all fp:
 *   #86 railties/lib/rails/commands/runner/runner_command.rb:38
 *       eval($stdin.read, TOPLEVEL_BINDING, "stdin")   (`rails runner -`)
 *   #84 railties/lib/rails/commands/query/query_command.rb:84 and
 *   #85 :166  eval(expression, TOPLEVEL_BINDING, "(query)", 1), where
 *       expression = resolve_expression(<perform's argv>) — the argument,
 *       or `$stdin.read.strip` when it is "-" (`rails query EXPR`).
 *
 * Proven from structure; anything unread answers "not proven":
 *
 *  1. The eval's first argument (parenthesised) is `$stdin.read` /
 *     `STDIN.read` (optionally .strip/.chomp/…), or a local whose every
 *     binding is operator input:
 *       - a positional parameter of a PUBLIC command method (Thor hands a
 *         command method its argv; one inside `no_commands` is not a command);
 *       - `x.first` / `x.last` / `x[n]` / `.strip`… of operator input;
 *       - `x = <operator input>` — any other binding form (`||=`, `+=`,
 *         `<<`, a bang method, a multiple assignment, a block parameter,
 *         `rescue => x`, an index write) is not proven;
 *       - a parameter of a PRIVATE method of the class whose every mention
 *         in the file is a direct call passing operator input there;
 *       - the result of a private method whose body only returns one of its
 *         own parameters or the stdin read, under conditions that assign
 *         nothing and call no bang method (railties resolve_expression).
 *     ENV, a model, Net::HTTP, a block parameter, a method we do not
 *     summarise: not proven.
 *  2. The method sits directly in the body (or a `no_commands` block) of a
 *     class whose superclass resolves lexically to Rails::Command::Base;
 *     the class sets no `namespace`, has no `class << self`, `extend` or
 *     `prepend`, defines no class methods and overrides nothing between
 *     argv and the command (initialize, invoke_command, dispatch,
 *     method_missing); every module it includes is defined in the repo (or
 *     is railties' EnvironmentArgument) and adds none of those nor `perform`
 *     — save an `initialize(...)` whose every `super` forwards argv
 *     untouched — and defines no methods at run time; the file reaches
 *     methods only by name — a `send` / `method` / `define_method` /
 *     `alias` that is not a symbol naming none of the class's methods is
 *     not proven.
 *  3. The file never replaces $stdin / STDIN (assignment, reopen, const_set).
 *  4. No non-test file — the command's own included; each kind of file
 *     read as src/core/operator-cli-shared.js says — starts THIS command:
 *     a mention of its class (subclass, `.new.perform`, `.start`); a
 *     Rails::Command.invoke /
 *     find_by_namespace / Thor::Util lookup naming it (or `rails:<name>`,
 *     an alias — Rails' own `r` for runner, or any `"x" => "<name>"` hash
 *     entry in the repo) or naming a command computed at run time outside a
 *     CLI context; or a command line running `rails` / `bin/rails` with it
 *     that is not the operator's own literal (a workflow piping a webhook
 *     into `bin/rails runner -`, any `system("bin/rails", "runner", code)`
 *     in code). CLI context, for a computed name: inside a Thor
 *     class (superclass resolving to Thor, Thor::Group, Rails::Command::Base,
 *     Rails::Generators::Base or NamedBase), inside a module included or
 *     extended ONLY into such classes and exposing no module functions
 *     (rails generators/actions.rb:397 `rails_command` — a generator action
 *     run by `rails generate`), or a script's top level whose name comes
 *     from ARGV (rails commands.rb). Rails' dispatcher — the file defining
 *     `invoke` and `find_by_namespace` in Rails::Command — forwards its
 *     callers' names inside those two bodies.
 *     Beneath that reading, the step FAILS CLOSED on tokens
 *     (src/core/operator-cli-tokens.js, PR #6991 review): any other code
 *     file naming the program (`bin/rails`, `exe/rails`, `"rails <word>"`, a
 *     bare `"rails"` beside a spawn) unless another command's name follows
 *     it, holding the command word as a literal where a command can be (or
 *     as a symbol) beside a spawn, dispatch or reflection primitive, or
 *     naming Rails::Command / Thor::Util other than by a read or a dispatch
 *     call, is not proven. Named per framework and proven to forward ARGV:
 *     railties commands.rb (top level only, `Rails::Command.invoke <name
 *     from ARGV>, ARGV`, nothing that spawns) and app_loader.rb (only
 *     `exec RUBY, exe, *ARGV`, reached only by `AppLoader.exec_app`).
 *
 * Out of reach, stated: an application outside the repo invoking the
 * command with request data (its injection, into a code-running API), and a
 * value handed to another call being mutated in place by it (Ruby strings
 * are mutable; railties hands `expression` to a notification payload).
 * Generic Thor CLIs and ARGV scripts are not covered: their eval still
 * blocks.
 */

const { splitArgs, lineOf } = require('./operator-cli-shared');
const { fileState, once, blockEnd, headers, nesting, resolveConst, callArgs, nobodyElseStartsIt, mixinIsInert } = require('./operator-cli-ruby-repo');

const MAX_DEPTH = 12;
const COMMAND_ROOT = 'Rails::Command::Base';
const NOT_BETWEEN = new Set(['initialize', 'invoke_command', 'dispatch', 'method_missing', 'respond_to_missing?']);
// What a mixin must not define: NOT_BETWEEN plus the command method itself.
const NOT_IN_MIXIN = new Set([...NOT_BETWEEN, 'perform']);
const STDIN_RE = /^(?:\$stdin|STDIN)\s*\.\s*read(?:\s*\.\s*(?:strip|chomp|rstrip|lstrip|to_s|dup))*$/;
const PART_RE = /^(.+?)\s*(?:\.\s*(?:first|last|strip|chomp|rstrip|lstrip|to_s|dup)|\[\s*-?\d+\s*\])$/;

/** The class a def at `defLine` belongs to: { classLine, superRef, noCommands } or null. */
function classOf(st, defLine) {
  let noCommands = false;
  for (const h of headers(st, defLine)) {
    if (/^(?:private|protected|public)$/.test(h.text)) continue;
    if (/^no_commands\s*(?:do|\{)\s*$/.test(h.text) && !noCommands) { noCommands = true; continue; }
    const c = /^class\s+([A-Z]\w*)\s*<\s*((?:::)?[A-Z]\w*(?:::[A-Z]\w*)*)\s*(?:#.*)?$/.exec(h.text);
    return c ? { classLine: h.line, name: c[1], superRef: c[2], noCommands } : null;
  }
  return null;
}

/**
 * Every `def` directly in the class body or in its `no_commands` blocks, in
 * one pass: name → { line, params, private, noCommands }, null for a class
 * method or a second definition. Visibility is the last bare `private` /
 * `protected` / `public` at body level before the def, `private def`, or a
 * `private :name` anywhere in the body.
 */
function classMethods(st, cls) {
  return once(st, `methods:${cls.classLine}`, () => {
    const out = new Map();
    const end = blockEnd(st, cls.classLine);
    const named = new Set();
    let vis = 'public';
    for (let j = cls.classLine + 1; j < end; j += 1) {
      const t = st.masked[j];
      if (!t.trim()) continue;
      const p = st.parent[j];
      const nc = p !== cls.classLine && /^no_commands\s*(?:do|\{)\s*$/.test(st.masked[p].trim()) && st.parent[p] === cls.classLine;
      if (p !== cls.classLine && !nc && !(p >= 0 && /^(?:private|protected|public)$/.test(st.masked[p].trim()) && st.parent[p] === cls.classLine)) continue;
      const v = /^\s*(private|protected|public)\s*(.*)$/.exec(t);
      if (v && !v[2]) { if (!nc) vis = v[1]; continue; }
      if (v && v[1] !== 'public') for (const sym of v[2].matchAll(/:([A-Za-z_]\w*[?!=]?)/g)) named.add(sym[1]);
      const d = /^\s*(?:(private|protected)\s+)?def\s+(self\.)?([A-Za-z_]\w*[?!=]?)\s*(\(([^)]*)\)|[^\n;=]*)?\s*$/.exec(t);
      if (!d) continue;
      if (d[2] || out.has(d[3])) { out.set(d[3], null); continue; }
      const paramText = (d[5] !== undefined ? d[5] : (d[4] || '')).trim();
      out.set(d[3], { name: d[3], line: j, params: parseParams(paramText), private: Boolean(d[1]) || (!nc && vis !== 'public'), noCommands: nc });
    }
    for (const [name, meth] of out) if (meth && named.has(name)) meth.private = true;
    return out;
  });
}

/** `a, b = nil, *rest, k:, j: 1, &blk` → [{ name, kind: 'pos'|'opt'|'splat'|'key'|'block', def }]. */
function parseParams(text) {
  if (!text) return [];
  return text.split(',').map((p) => p.trim()).filter(Boolean).map((p) => {
    let m;
    if ((m = /^&(\w+)$/.exec(p))) return { name: m[1], kind: 'block' };
    if ((m = /^\*\*(\w*)$/.exec(p))) return { name: m[1], kind: 'kwsplat' };
    if ((m = /^\*(\w*)$/.exec(p))) return { name: m[1], kind: 'splat' };
    if ((m = /^(\w+):\s*(.*)$/.exec(p))) return { name: m[1], kind: 'key', def: m[2] };
    if ((m = /^(\w+)\s*=\s*(.*)$/.exec(p))) return { name: m[1], kind: 'opt', def: m[2] };
    return { name: p, kind: /^\w+$/.test(p) ? 'pos' : 'other' };
  });
}

/** The body lines of method `meth` (exclusive of def/end). */
const bodyRange = (st, meth) => [meth.line + 1, blockEnd(st, meth.line) - 1];
/** The method of `cls` whose body holds `line`, or null (binary search over the class's disjoint method bodies). */
function methodAt(st, cls, line) {
  const spans = once(st, `spans:${cls.classLine}`, () => [...classMethods(st, cls).values()].filter(Boolean)
    .map((meth) => [...bodyRange(st, meth), meth]).sort((x, y) => x[0] - y[0]));
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [a, b, meth] = spans[mid];
    if (line < a) hi = mid - 1;
    else if (line > b) lo = mid + 1;
    else return meth;
  }
  return null;
}

/**
 * Is masked expression `expr` (inside method `meth`) operator input? An
 * answer is kept for the file unless reaching it leaned on a cycle
 * (`seen`), which only holds inside the proof that opened it.
 */
function opValue(st, cls, meth, expr, depth, seen) {
  const e = expr.trim();
  if (depth > MAX_DEPTH || !e) return false;
  const key = `op:${meth.line}:${e}`;
  if (st.memo.has(key)) return st.memo.get(key);
  const cycles = st.cycles || 0;
  const answer = opValueOnce(st, cls, meth, e, depth, seen);
  if ((st.cycles || 0) === cycles) st.memo.set(key, answer);
  return answer;
}

function opValueOnce(st, cls, meth, e, depth, seen) {
  if (STDIN_RE.test(e)) return true;
  const part = PART_RE.exec(e);
  if (part) return opValue(st, cls, meth, part[1], depth + 1, seen);
  if (/^[a-z_]\w*$/.test(e)) return localOp(st, cls, meth, e, depth + 1, seen);
  const call = /^([a-z_]\w*[?!]?)\s*\(([\s\S]*)\)$/.exec(e);
  if (call) return returnsOp(st, cls, meth, call[1], splitArgs(call[2]), depth + 1, seen);
  return false;
}

const LOCAL = '[a-z_]\\w*';
const lone = (t, k) => t[k] === '=' && !/[=~>]/.test(t[k + 1] || '') && !/[=!<>]/.test(t[k - 1] || '');

/**
 * How `meth`'s body binds each local, in one pass: name → { unsafe, assigns }.
 * `assigns` are the right-hand sides of `x = <expr>` alone on a line; every
 * other binding form makes the name `unsafe` — a block parameter, `rescue
 * => x` (and, failing closed, any `=> x`), `for x`, an index write, an
 * operator-assignment, `<<`, a bang method, a multiple assignment, an
 * assignment that is not the line's whole statement.
 */
function bindingTable(st, meth) {
  return once(st, `bind:${meth.line}`, () => {
    const table = new Map();
    const entry = (n) => { if (!table.has(n)) table.set(n, { unsafe: false, assigns: [] }); return table.get(n); };
    const [a, b] = bodyRange(st, meth);
    for (let j = a; j <= b; j += 1) {
      const t = st.masked[j];
      if (!t.trim()) continue;
      for (const m of t.matchAll(/\|([^|]*)\|/g)) for (const n of m[1].match(new RegExp(LOCAL, 'g')) || []) entry(n).unsafe = true;
      for (const m of t.matchAll(new RegExp(`=>\\s*(${LOCAL})|\\bfor\\s+(${LOCAL}(?:\\s*,\\s*${LOCAL})*)`, 'g'))) for (const n of (m[1] || m[2]).match(new RegExp(LOCAL, 'g'))) entry(n).unsafe = true;
      for (const m of t.matchAll(new RegExp(`(?<![\\w.@$:])(${LOCAL})\\s*(?:\\[[^\\]]*\\]\\s*=(?![=~>])|(?:\\|\\||&&|[-+*/%|&^]|<<|>>)=|<<|\\.\\s*\\w+!)`, 'g'))) entry(m[1]).unsafe = true;
      const plain = new RegExp(`^\\s*(${LOCAL})\\s*=(?![=~>])\\s*(.+)$`).exec(t);
      if (plain) entry(plain[1]).assigns.push(plain[2]);
      for (const m of t.matchAll(new RegExp(`(?<![\\w.@$:])(${LOCAL})(?![\\w?!])`, 'g'))) {
        const after = m.index + m[0].length;
        const rest = t.slice(after);
        const eq = /^\s*=/.exec(rest);
        if (eq && lone(t, after + eq[0].length - 1) && !(plain && m.index === t.search(/\S/))) entry(m[1]).unsafe = true;
        // `a, x = …` / `x, a = …`: a comma beside the name, then the line's first `=` is a lone one.
        const before = t.slice(0, m.index);
        if (/,\s*$/.test(before) || /^\s*,/.test(rest)) {
          const k = t.indexOf('=', after);
          if (k >= 0 && lone(t, k)) entry(m[1]).unsafe = true;
        }
      }
    }
    return table;
  });
}

/** Every binding of local `name` in `meth` is operator input. */
function localOp(st, cls, meth, name, depth, seen) {
  const key = `${meth.line}:${name}`;
  if (seen.has(key)) { st.cycles = (st.cycles || 0) + 1; return true; }
  seen.add(key);
  const info = bindingTable(st, meth).get(name) || { unsafe: false, assigns: [] };
  if (info.unsafe) return false;
  for (const expr of info.assigns) if (!opValue(st, cls, meth, expr, depth + 1, seen)) return false;
  const param = meth.params.find((p) => p.name === name);
  if (param) return paramOp(st, cls, meth, param, depth + 1, seen);
  return info.assigns.length > 0;
}

/** A parameter of `meth` receives only operator input. */
function paramOp(st, cls, meth, param, depth, seen) {
  if (!['pos', 'opt', 'splat', 'key'].includes(param.kind)) return false;
  if ((param.kind === 'opt' || param.kind === 'key') && param.def && !/^(?:nil|-?\d+|true|false)$/.test(param.def.trim())) return false;
  // A public command method's argv comes from Thor; any call the file makes
  // to it directly must pass operator input too. A private method has no
  // other caller, so it needs at least one.
  if (!meth.private && (meth.noCommands || param.kind === 'key')) return false;
  const calls = callsOf(st, cls, meth);
  if (calls === null) return false;
  if (!calls.length) return !meth.private;
  const positional = meth.params.filter((p) => p.kind === 'pos' || p.kind === 'opt' || p.kind === 'splat');
  const idx = positional.indexOf(param);
  for (const c of calls) {
    const kw = c.list.filter((x) => /^[a-z_]\w*:(?!:)/.test(x.text));
    const pos = c.list.filter((x) => !/^[a-z_]\w*:(?!:)/.test(x.text));
    if (pos.some((x) => /^[*&]/.test(x.text)) || kw.some((x) => /^\*\*/.test(x.text))) return false;
    let given;
    if (param.kind === 'key') {
      const k = kw.find((x) => x.text.startsWith(`${param.name}:`));
      given = k ? [k.text.slice(param.name.length + 1).trim() || param.name] : [];
    } else given = param.kind === 'splat' ? pos.slice(idx).map((x) => x.text) : (pos[idx] ? [pos[idx].text] : []);
    for (const g of given) if (!opValue(st, cls, c.caller, g, depth + 1, seen)) return false;
  }
  return true;
}

/**
 * Every in-file call of `meth` by name: [{ caller, list }], or null when a
 * mention is not a direct call from a method of the class (a receiver call,
 * a call outside the class, an unclosed argument list). Once per method.
 */
function callsOf(st, cls, meth) {
  return once(st, `calls:${meth.line}`, () => {
    const calls = [];
    for (const at of identifierIndex(st).get(meth.name) || []) {
      const line = lineOf(st.starts, at);
      if (line === meth.line) continue;
      const before = st.code.slice(Math.max(0, at - 40), at);
      if (/[@$:]$/.test(before)) continue; // @x, $x, :x are other names (a symbol is judged by classIsPlainCommand)
      if (/\.\s*$/.test(before) && !/(?<![\w.@$:])self\s*\.\s*$/.test(before)) return null;
      const caller = methodAt(st, cls, line);
      const end = at + meth.name.length;
      const args = caller && callArgs(st, end, st.code[end] !== '(');
      if (!args) return null;
      calls.push({ caller, list: args.list });
    }
    return calls;
  });
}

/** Offsets of every identifier in the masked file, by name — one pass per file. */
function identifierIndex(st) {
  return once(st, 'identifiers', () => {
    const ids = new Map();
    for (const m of st.code.matchAll(/(?<![\w])[A-Za-z_]\w*(?:[?!](?!=))?/g)) {
      if (!ids.has(m[0])) ids.set(m[0], []);
      ids.get(m[0]).push(m.index);
    }
    return ids;
  });
}

/** A call to private method `name` of the class returns only operator input, given `args` from `meth`. */
function returnsOp(st, cls, meth, name, args, depth, seen) {
  const target = classMethods(st, cls).get(name);
  if (!target || !target.private) return false;
  const [a, b] = bodyRange(st, target);
  const pos = target.params.filter((p) => p.kind === 'pos' || p.kind === 'opt');
  if (pos.length !== target.params.length || args.length > pos.length) return false;
  for (let j = a; j <= b; j += 1) {
    let t = st.masked[j].trim();
    if (!t || /^(?:else|end|begin|ensure)$/.test(t) || /^(?:raise|fail)\b/.test(t)) continue;
    const cond = /^(?:if|elsif|unless|while|until|case|when)\b(.*)$/.exec(t);
    if (cond) {
      if (/(?<![=!<>])=(?![=~>])|\w!(?!=)/.test(cond[1])) return false;
      continue;
    }
    t = t.replace(/^return\s+/, '');
    if (STDIN_RE.test(t)) continue;
    const p = pos.findIndex((x) => x.name === t.replace(PART_RE, '$1'));
    if (p < 0) return false;
    const given = args[p] ? args[p].text : null;
    if (given === null) { if (!/^(?:nil|-?\d+)$/.test((pos[p].def || 'x').trim())) return false; continue; }
    if (!opValue(st, cls, meth, given, depth + 1, seen)) return false;
  }
  return true;
}

/** Step 2 (rest): the class is a Rails command reached only through Thor, by name. */
function classIsPlainCommand(st, cls, repo) {
  return once(st, `plain:${cls.classLine}`, () => {
    const methods = classMethods(st, cls);
    for (const [name, meth] of methods) if (meth === null || NOT_BETWEEN.has(name)) return false;
    const body = st.code.slice(st.starts[cls.classLine], st.starts[blockEnd(st, cls.classLine)]);
    if (/^\s*(?:namespace\b|class\s*<<|extend\b|prepend\b)/m.test(body)) return false;
    // An included module sits below the class, but can still add what the
    // class does not define (an initialize, an invoke_command).
    for (const m of body.matchAll(/^\s*include\b\s*\(?([^\n]*)$/gm)) {
      const at = lineOf(st.starts, st.starts[cls.classLine] + m.index + m[0].search(/\S/));
      for (const ref of m[1].replace(/\)\s*$/, '').split(',').map((r) => r.trim())) {
        if (!/^(?:::)?[A-Z]\w*(?:::[A-Z]\w*)*$/.test(ref) || !mixinIsInert(repo, st, at, ref, NOT_IN_MIXIN)) return false;
      }
    }
    for (const m of st.code.matchAll(/(?<![\w.@$:])(?:send|public_send|__send__|method|instance_method|public_method|define_method|alias_method|instance_variable_set|alias)\b(\s*\(?\s*)(:?[A-Za-z_]\w*[?!=]?)?/g)) {
      const sym = m[2] && m[2].startsWith(':') ? m[2].slice(1) : null;
      if (!sym || methods.has(sym)) return false;
    }
    return !/\$stdin\s*=(?![=~>])|\bSTDIN\s*=(?![=~>])|(?:\$stdin|STDIN)\s*\.\s*reopen\b|\bconst_set\b/.test(st.code);
  });
}


/**
 * The downgrade proof for ruby:eval: a reason string when the eval at the
 * matched column is a Rails command evaluating its own argv or stdin
 * (steps 1–4 above), else null.
 */
function railsCommandOwnInput(line, lines, index, m, content, relPath, repo) {
  if (!m || !content || !relPath || !/^eval\s*\(/.test(m[0])) return null;
  const st = fileState(content, repo);
  const open = st.starts[index] + m.index + m[0].indexOf('(');
  const args = callArgs(st, open, false);
  if (!args || !args.list.length) return null;
  const hs = headers(st, index);
  const defH = hs.find((h) => /^def\b/.test(h.text));
  if (!defH) return null;
  const cls = classOf(st, defH.line);
  if (!cls) return null;
  const known = once(st, 'known', () => {
    const names = new Set();
    st.masked.forEach((t, i) => { const h = /^\s*(?:module|class)\s+((?:::)?[A-Z]\w*(?:::[A-Z]\w*)*)/.exec(t); if (h) names.add([...nesting(st, i), ...h[1].replace(/^::/, '').split('::')].join('::')); });
    return names;
  });
  if (resolveConst(cls.superRef, nesting(st, cls.classLine), known) !== COMMAND_ROOT || !classIsPlainCommand(st, cls, repo)) return null;
  const meth = methodAt(st, cls, index);
  if (!meth || meth.line !== defH.line) return null;
  if (!opValue(st, cls, meth, args.list[0].text, 0, new Set())) return null;
  const cmd = cls.name.replace(/Command$/, '').replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase();
  if (!cmd || !nobodyElseStartsIt(repo, relPath, cls.name, cmd)) return null;
  return `the operator's own code: \`rails ${cmd}\` evaluating its own argv or piped stdin, and nothing in the repo starts it with anything else`;
}

module.exports = { railsCommandOwnInput };
