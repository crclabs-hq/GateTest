'use strict';
/**
 * The Rails half of the caller step's token backstop
 * (src/core/operator-cli-tokens.js, for src/core/operator-cli-ruby-repo.js):
 * what the program is, which primitives count, which literals name the
 * command, and how Rails::Command / Thor::Util may be mentioned.
 */

const { rubyView, snippet, STRING } = require('./operator-cli-tokens');
const { escapeRe } = require('./operator-cli-shared');

// Ruby source: read structurally; every other file is read by its kind.
const RUBY_FILE_RE = /\.(?:rb|rake|ru|thor|gemspec|builder|jbuilder)$|(?:^|\/)(?:Rakefile|Gemfile|Capfile|Thorfile|Guardfile)$/;
const isRuby = (rel) => RUBY_FILE_RE.test(rel);

// The Rails program, for operator-cli-tokens' rule 1: a binstub or gem
// executable path, or a bare `rails` heading a command line in a string.
const RAILS_PROGRAM = /(?<![\w.-])(?:bin|exe|script)\/rails(?![\w./-])|(?<=["'`\s])rails(?=[ \t]+[A-Za-z-])/g;
// Rule 2's primitives: process spawn, Rails/Thor dispatch, reflection (a
// backtick, %x or backtick heredoc is recorded by rubyView itself).
const RB_PRIMITIVE = /\b(?:send|public_send|__send__|instance_exec|const_get|method|invoke|find_by_namespace|Thor::Util|Rails::Command)\b/;
// Rails::Command's module methods that only return a value (railties
// command.rb: ENV, a Pathname, the command list) or register a subclass;
// `.invoke` / `.find_by_namespace` are read by the dispatch step.
const COMMAND_READS = /^\s*\.\s*(?:(?:environment|root|application_root|printing_commands)\b(?!\s*\()|(?:hidden_commands|subclasses)\s*<<|(?:invoke|find_by_namespace)\b)/;
const THOR_UTIL_READS = /^\s*\.\s*(?:find_by_namespace|find_class_and_command_by_namespace|ruby_command|snake_case|camel_case|namespace_from_thor_class|user_home)\b/;

/**
 * Rule 3 for Rails: every mention of `Rails::Command` or `Thor::Util` — in
 * code or in a string — is a module header, a constant path into it, one of
 * the reads above, or a dispatch call the step below reads.
 */
function railsClosure(view) {
  const code = view.opaque ? view.live : view.code;
  for (const m of view.live.matchAll(/(?<![\w:])(?:::)?(Rails::Command|Thor::Util)\b(?!::)/g)) {
    if (!view.opaque && view.kinds[m.index] === STRING) return `\`${m[1]}\` named in a string`;
    const rest = code.slice(m.index + m[0].length, m.index + m[0].length + 200);
    const before = code.slice(code.lastIndexOf('\n', m.index) + 1, m.index);
    if (/^\s*(?:module|class)\s+$/.test(before)) continue;
    if ((m[1] === 'Thor::Util' ? THOR_UTIL_READS : COMMAND_READS).test(rest)) continue;
    return `\`${m[1]}\` used other than by a read or a dispatch call`;
  }
  return null;
}

// A process spawn: Kernel's system/exec/spawn/fork called bare or on
// Kernel/Process/PTY, IO.popen, Open3, or a send of one of them. A
// receiver's own `.exec` (a database connection's) is not a spawn.
const RB_SPAWN = /(?<![\w.:@$])(?<!def\s+)(?:system|exec|spawn|fork)\b(?![?!=.]|\s*=[^=~])|\b(?:Kernel|Process|PTY)\s*\.\s*(?:system|exec|spawn|fork)\b|\bIO\s*\.\s*popen\b|\bOpen3\b|\b(?:send|public_send|__send__)\s*\(?\s*:(?:system|exec|spawn|`)/;
// In a format not read (a JavaScript file, a template's tags): a spawn call.
const CALL_SPAWN = /\b(?:system|exec\w*|spawn\w*|popen\w*|fork)\s*\(/;

/**
 * The Rails literals rule 2 reads besides the command word in a string:
 *  - a symbol (`:runner`) names a command only through dispatch
 *    (Rails::Command, Thor) or a spawn — `send(:runner)` calls a method;
 *  - a bare `"rails"` string beside a spawn is the program itself
 *    (`PTY.spawn("rails", "r", code)` — an alias names a command only as
 *    argv to a spawned rails: railties commands.rb resolves aliases,
 *    Rails::Command.invoke does not; with the program token it is rule 1's).
 */
function railsWordLiteral(view, names, wordRe) {
  const spawn = view.spawns || (view.opaque ? CALL_SPAWN : RB_SPAWN).test(view.live);
  const own = new RegExp(`^(?:${wordRe.source})$`);
  const words = [...names].filter((n) => own.test(n));
  if (!view.opaque && (spawn || /\b(?:invoke|find_by_namespace|Thor::Util|Rails::Command)\b/.test(view.live))
    && new RegExp(`(?<![:\\w]):(?:${words.map(escapeRe).join('|')})(?![\\w?!=])`).test(view.code)) {
    return 'command word as a symbol, with a dispatch or spawn primitive in the file';
  }
  if (!spawn) return null;
  for (const m of view.live.matchAll(/(["'`])rails\1/g)) {
    // Consumed where it stands: `require "rails"`, `gem "rails"`, `load "rails"`.
    if (/\b(?:require|gem|load)\s*\(?\s*$/.test(view.live.slice(Math.max(0, m.index - 20), m.index))) continue;
    if (view.kinds[m.index] === STRING) return `program \`"rails"\` as a bare string, beside a spawn (${snippet(view.raw, m.index)})`;
  }
  return null;
}

const RAILS = {
  name: 'rails',
  isLang: isRuby,
  langView: rubyView,
  program: RAILS_PROGRAM,
  primitive: { test: (text) => RB_SPAWN.test(text) || RB_PRIMITIVE.test(text) },
  closure: railsClosure,
  wordLiteral: railsWordLiteral,
};

module.exports = { RAILS, isRuby };
