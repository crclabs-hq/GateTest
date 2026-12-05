'use strict';

/**
 * Turns one `analyzeSsrfAst` result into the ssrf module's checks: a finding per
 * line not already flagged, and a partial not-checked entry when the analysis
 * stopped at its work budget (never silence for the loops it did not finish).
 */

const MAX_LINES_NAMED = 5;

function notCheckedMessage(where, notChecked) {
  const named = notChecked.lines.slice(0, MAX_LINES_NAMED).join(', ');
  const more = notChecked.lines.length > MAX_LINES_NAMED ? ` and ${notChecked.lines.length - MAX_LINES_NAMED} more` : '';
  return `${where}: SSRF data flow NOT CHECKED to completion for ${notChecked.lines.length} loop/switch statement(s) (line ${named}${more}): the file reached the analysis work budget (${notChecked.limit} steps). Findings reported for this file stand; a flow that needs further loop iterations was not followed.`;
}

function astSsrfChecks(astRes, { rel, isTestFile, flaggedLines }) {
  const checks = [];
  if (!astRes || astRes.status !== 'analyzed') return checks;
  for (const f of astRes.findings) {
    if (flaggedLines.has(f.line)) continue;
    flaggedLines.add(f.line);
    checks.push({
      name: `ssrf:tainted-url:${rel}:${f.line}`,
      passed: false,
      details: {
        severity: isTestFile ? 'info' : 'error',
        file: rel,
        line: f.line,
        kind: 'tainted-url',
        message: `${rel}:${f.line} HTTP call \`${f.callee}\` receives tainted URL from \`${f.source}\` (line ${f.sourceLine}) with no AST-verified allowlist/validator guard — SSRF (OWASP A10)`,
        suggestion: 'Parse the URL with `new URL(input)`, enforce a hostname allowlist and `https:` protocol, and reject private/link-local IP ranges before making the request.',
      },
    });
  }
  if (astRes.notChecked) {
    checks.push({
      name: `ssrf:not-checked:${rel}`,
      passed: true,
      details: { severity: 'info', notChecked: true, partial: true, file: rel, lines: astRes.notChecked.lines, message: notCheckedMessage(rel, astRes.notChecked) },
    });
  }
  return checks;
}

module.exports = { astSsrfChecks, notCheckedMessage };
