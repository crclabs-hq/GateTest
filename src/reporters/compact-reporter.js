/**
 * Compact reporter (issue #19547): a scan result an agent can afford to read.
 *
 * One line per finding, `module:rule file:line message` (message capped at
 * MESSAGE_MAX), grouped by module, then totals and the not-checked list
 * (Doctrine 6: a compact answer still says what was not checked). Blocking
 * findings are never dropped; non-blocking ones are capped with the exact
 * call that returns the rest.
 */
const { normalizeFindings } = require('../core/finding-registry');
const { licenseNotCheckedEntries } = require('../core/gate-status');
const { formatStandingLines } = require('../core/standing-summary-line');

const MESSAGE_MAX = 160;
const NON_BLOCKING_CAP = 60;

function clip(text, max) {
  const one = String(text || '').replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function line(f) {
  const loc = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ''}` : '';
  return `  ${f.id}${loc} ${clip(f.message, MESSAGE_MAX)}`;
}

function group(findings) {
  const byModule = new Map();
  for (const f of findings) {
    const key = f.module || String(f.id).split(':')[0];
    if (!byModule.has(key)) byModule.set(key, []);
    byModule.get(key).push(f);
  }
  return byModule;
}

/**
 * @param {object} result  a scan result ({ results, gateStatus, duration, deferred })
 * @param {{ fullToolHint?: string }} [opts]
 * @returns {string}
 */
function formatCompact(result, opts = {}) {
  const hint = opts.fullToolHint || 'the full report';
  const results = result.results || [];
  const errors = results.reduce((s, r) => s + (r.errors || 0), 0);
  const warnings = results.reduce((s, r) => s + (r.warnings || 0), 0);
  const out = [];
  out.push(`GateTest ${result.gateStatus || 'UNKNOWN'} | modules ${results.length} | errors ${errors} | warnings ${warnings}`);

  const findings = normalizeFindings(results).filter((f) => f.blocking || f.severity !== 'info');
  const blocking = findings.filter((f) => f.blocking);
  const rest = findings.filter((f) => !f.blocking);
  if (blocking.length) {
    out.push(`BLOCKING (${blocking.length}):`);
    for (const [mod, list] of group(blocking)) {
      out.push(` ${mod} (${list.length})`);
      for (const f of list) out.push(line(f));
    }
  }
  if (rest.length) {
    out.push(`NON-BLOCKING (${rest.length}):`);
    for (const [mod, list] of group(rest.slice(0, NON_BLOCKING_CAP))) {
      out.push(` ${mod} (${list.length})`);
      for (const f of list) out.push(line(f));
    }
    if (rest.length > NON_BLOCKING_CAP) {
      out.push(`  ${rest.length - NON_BLOCKING_CAP} more not listed; ask for ${hint}. No blocking finding is omitted.`);
    }
  }
  const deferred = Array.isArray(result.deferred) ? result.deferred : [];
  if (deferred.length) {
    out.push(`NOT CHECKED (${deferred.length}): ${deferred.map((d) => `${d.module} (runs in: ${d.runsIn})`).join('; ')}`);
  }
  const crashed = Array.isArray(result.notCheckedModules) ? result.notCheckedModules : [];
  if (crashed.length) {
    out.push(`NOT CHECKED, module crashed/failed to load (${crashed.length}): ${crashed.map((c) => `${c.module} (${clip(c.error || 'crashed', 80)})`).join('; ')}`);
  }
  const skippedNotChecked = Array.isArray(result.skippedNotChecked) ? result.skippedNotChecked : [];
  if (skippedNotChecked.length) {
    out.push(`NOT CHECKED, module skipped (${skippedNotChecked.length}): ${skippedNotChecked.map((s) => `${s.module} (${clip(s.reason || 'not checked', 80)})`).join('; ')}`);
  }
  const unreadFiles = Array.isArray(result.notChecked) ? result.notChecked : [];
  if (unreadFiles.length) {
    out.push(`NOT CHECKED, unread files (${unreadFiles.length}): ${unreadFiles.slice(0, 5).map((f) => f.path || f.module || 'unknown').join(', ')}${unreadFiles.length > 5 ? ` (+${unreadFiles.length - 5} more)` : ''}`);
  }
  const unlicensed = licenseNotCheckedEntries(result);
  if (unlicensed.length) {
    out.push(`NOT CHECKED, licensed module did not run (${unlicensed.length}): ${unlicensed.map((l) => `${l.module} (${l.reason})${l.requested ? ' [requested; not a pass]' : ''}`).join('; ')}`);
  }
  if (!deferred.length && !crashed.length && !skippedNotChecked.length && !unreadFiles.length && !unlicensed.length) {
    out.push('NOT CHECKED: none reported');
  }
  for (const s of formatStandingLines(result.standing)) out.push(s.text);
  return out.join('\n');
}

module.exports = { formatCompact, MESSAGE_MAX };
