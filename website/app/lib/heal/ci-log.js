'use strict';
/**
 * CI log tail — what the medic fixer rung hands the model (KI #119 rung a
 * part 2). Pure string functions, no I/O, no module state.
 *
 * Three bounds, each a named constant:
 *   LOG_TAIL_MAX_CHARS    the most log text a diagnosis may carry. The END
 *                         of a CI log is where the failure is; the start is
 *                         install noise. Cut on a line boundary.
 *   FILE_CANDIDATES_MAX   how many repository paths named by the log the
 *                         fixer may try to read (zero spend — reads only)
 *                         before diagnosing without source.
 * ANSI escapes are stripped so the prompt, heal_log and the PR body never
 * carry terminal colour codes.
 *
 * File candidates go through the ONE path mapping (lib/heal/repo-path.js):
 * a `file://` stack-frame URL loses its scheme first, then the mapping
 * decides. tests/, lib/ and node_modules never qualify (outside website/
 * and src/, or denylisted) — the fixer edits the code under test, not the
 * test, and never a dependency.
 */

const { repoPathFor } = require('./repo-path');

/** The most log text one diagnosis may carry (characters, from the end). */
const LOG_TAIL_MAX_CHARS = 12_000;

/** How many log-named files the fixer may try to read for the prompt's source excerpt. */
const FILE_CANDIDATES_MAX = 3;

/**
 * The `tail_lines` hint sent with the logs request so the host does not
 * ship a whole log; the character cap above is applied again on arrival.
 */
const LOG_TAIL_LINES_HINT = 400;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** A path with a source-ish extension followed by `:line` — the shape a stack frame or a reporter prints. */
const PATH_WITH_LINE = /(?:file:\/\/)?((?:\/|[A-Za-z]:[\\/])?[^\s()'"`:]+?\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|json|ya?ml|css|md))(?::(\d+))(?::\d+)?/g;

function stripAnsi(text) {
  return String(text || '').replace(ANSI, '');
}

/** The last `max` characters of `text`, starting at a line boundary. */
function tailOf(text, max = LOG_TAIL_MAX_CHARS) {
  const s = String(text || '');
  if (s.length <= max) return s;
  const cut = s.slice(s.length - max);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < cut.length - 1 ? cut.slice(nl + 1) : cut;
}

/**
 * Repository paths the log names, mapped through the one mapping, unique,
 * in order of first appearance, with the first line number seen for each.
 * @returns {Array<{ path: string, lineno: number|null }>}
 */
function fileCandidatesFromLog(text, { max = FILE_CANDIDATES_MAX } = {}) {
  const out = [];
  const seen = new Set();
  const src = stripAnsi(text);
  let m;
  PATH_WITH_LINE.lastIndex = 0;
  while ((m = PATH_WITH_LINE.exec(src)) !== null) {
    const mapped = repoPathFor(m[1]);
    if (!mapped.ok || seen.has(mapped.path)) continue;
    seen.add(mapped.path);
    const lineno = Number(m[2]);
    out.push({ path: mapped.path, lineno: Number.isInteger(lineno) && lineno > 0 ? lineno : null });
    if (out.length >= max) break;
  }
  return out;
}

module.exports = {
  LOG_TAIL_MAX_CHARS,
  FILE_CANDIDATES_MAX,
  LOG_TAIL_LINES_HINT,
  stripAnsi,
  tailOf,
  fileCandidatesFromLog,
};
