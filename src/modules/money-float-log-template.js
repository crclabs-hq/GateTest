'use strict';

// Arithmetic formatted only into a log line. The line is info only when EVERY
// `*` or `/` on it sits inside a `${...}` hole of a template literal that is the
// direct first argument of a `console.*` / `logger.*` / `log.*` sink, and the hole
// holds no call, await, assignment, `++`/`--` or nested template. Any other
// occurrence (a later `return a*b`, an object argument, a second call) keeps the
// error. Bare `log(...)` / `debug(...)` are NOT sinks: a local one can send anywhere.
const LOG_SINK_OPEN_RE = /(?:\bconsole|\blogger|\blog)\s*\.\s*\w+\s*\(\s*`/g;
const IMPURE_HOLE_RE = /[\w$\])]\s*\(|\bawait\b|\+\+|--|`|(?<![=!<>])=(?![=>])/;
function logTemplateHoles(line, from) {
  const holes = [];
  let i = from;
  while (i < line.length && line[i] !== '`') {
    if (line[i] === '$' && line[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < line.length && depth > 0) {
        if (line[j] === '{') depth += 1;
        else if (line[j] === '}') depth -= 1;
        j += 1;
      }
      holes.push([i + 2, depth === 0 ? j - 1 : line.length]);
      i = j;
    } else i += 1;
  }
  return holes;
}
function isLoggedInTemplate(line) {
  const pure = [];
  for (const m of line.matchAll(LOG_SINK_OPEN_RE)) {
    for (const [s, e] of logTemplateHoles(line, m.index + m[0].length)) {
      if (!IMPURE_HOLE_RE.test(line.slice(s, e))) pure.push([s, e]);
    }
  }
  let seen = false;
  for (let k = 0; k < line.length; k += 1) {
    if (line[k] !== '*' && line[k] !== '/') continue;
    if (!pure.some(([s, e]) => k >= s && k < e)) return false;
    seen = true;
  }
  return seen;
}

module.exports = { isLoggedInTemplate };
