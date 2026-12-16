'use strict';
/** Shared schema validator and table builder for website/app/data/head-to-head.json. */

const SCHEMA_VERSION = 1;
const TOOL_TIMEOUT_MS = 10 * 60 * 1000;
const SOURCE = 'scripts/head-to-head.js';
const STALE_AFTER_DAYS = 14;
const PRIORITY = ['express', 'django', 'rails', 'flask', 'fastify', 'zod', 'gin', 'laravel'];

const STATUS = Object.freeze({
  ok: 'ok',
  timedOut: 'timed out',
  failed: 'failed',
  unavailable: 'tool unavailable on this runner',
  notRun: 'not run',
  notMeasured: 'not measured',
});

const TOOL_LABELS = Object.freeze({
  gatetest: 'GateTest',
  semgrep: 'Semgrep',
  eslintSecurity: 'ESLint + eslint-plugin-security',
  sonarqube: 'SonarQube',
  codeql: 'CodeQL',
});

const TOOL_COLUMNS = ['gatetest', 'semgrep', 'eslintSecurity', 'sonarqube', 'codeql'];

const isInt = (v) => Number.isInteger(v) && v >= 0;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isStr = (v) => typeof v === 'string' && v.trim().length > 0;

/** @template {{name: string}} T @param {T[]} repos @param {string[]} [priority] @returns {T[]} */
function orderRepos(repos, priority = PRIORITY) {
  const byName = new Map(repos.map((r) => [r.name, r]));
  const first = priority.filter((n) => byName.has(n)).map((n) => byName.get(n));
  return [...first, ...repos.filter((r) => !priority.includes(r.name))];
}

/** @template {{name: string}} T @param {T[]} repos @param {number|null|undefined} n @returns {T[]} */
function limitRepos(repos, n) {
  const ordered = orderRepos(repos);
  return !Number.isInteger(n) || n <= 0 ? ordered : ordered.slice(0, n);
}

/** @param {bigint} startNs @param {bigint} [endNs] */
function elapsedSeconds(startNs, endNs = process.hrtime.bigint()) {
  return Math.round(Number(endNs - startNs) / 1e8) / 10;
}

function fmtSeconds(s) {
  return `${Number(s).toFixed(1)} s`;
}

/** @param {any} doc @param {Date} [now] @returns {number|null} */
function daysSinceGenerated(doc, now = new Date()) {
  const generatedAt = doc && doc.generatedAt;
  if (!isStr(generatedAt) || Number.isNaN(Date.parse(generatedAt))) return null;
  return Math.floor((now.getTime() - Date.parse(generatedAt)) / (24 * 60 * 60 * 1000));
}

/** @param {any} doc @param {Date} [now] @returns {string|null} */
function stalenessSentence(doc, now = new Date()) {
  const days = daysSinceGenerated(doc, now);
  if (days === null || days <= STALE_AFTER_DAYS) return null;
  return `That is ${days} days ago, and no schedule on the git host re-runs this table today: it is re-measured when the script is run.`;
}

function validateToolBase(obj, key, where, problems) {
  if (!isStr(obj.status)) problems.push(`${where}.${key}.status must be a non-empty string`);
  if (!isNum(obj.seconds)) problems.push(`${where}.${key}.seconds must be a number`);
}

function validateBlockingCounts(obj, key, where, problems) {
  if (!isInt(obj.blocking)) problems.push(`${where}.${key}.blocking must be an integer`);
  if (!isInt(obj.total)) problems.push(`${where}.${key}.total must be an integer`);
  if (isInt(obj.blocking) && isInt(obj.total) && obj.blocking > obj.total) problems.push(`${where}.${key}: blocking exceeds total`);
}

function validateGatetest(g, where, problems) {
  if (!g || typeof g !== 'object') { problems.push(`${where}: gatetest must be an object`); return; }
  validateToolBase(g, 'gatetest', where, problems);
  if (g.status === STATUS.ok) validateBlockingCounts(g, 'gatetest', where, problems);
}

function validateSemgrep(s, where, problems) {
  if (!s || typeof s !== 'object') { problems.push(`${where}: semgrep must be an object`); return; }
  validateToolBase(s, 'semgrep', where, problems);
  if (s.status === STATUS.ok) {
    for (const k of ['error', 'warning', 'info']) if (!isInt(s[k])) problems.push(`${where}.semgrep.${k} must be an integer`);
    if (!Number.isInteger(s.exit)) problems.push(`${where}.semgrep.exit must be an integer exit status`);
  }
}

function validateEslint(e, where, problems) {
  if (e === null) return;
  if (!e || typeof e !== 'object') { problems.push(`${where}: eslintSecurity must be an object or null`); return; }
  validateToolBase(e, 'eslintSecurity', where, problems);
  if (e.status === STATUS.ok) {
    for (const k of ['error', 'warning', 'fatal']) if (!isInt(e[k])) problems.push(`${where}.eslintSecurity.${k} must be an integer`);
  }
}

function validateCodeql(c, where, problems) {
  if (c === null || c === undefined) return;
  if (typeof c !== 'object') { problems.push(`${where}: codeql must be an object, null or undefined`); return; }
  validateToolBase(c, 'codeql', where, problems);
  if (c.status === STATUS.ok) validateBlockingCounts(c, 'codeql', where, problems);
  else if (!isStr(c.reason)) problems.push(`${where}.codeql: a not-measured result needs a reason`);
}

function validateVersionedTool(v, key, problems) {
  if (!(v.version === null || isStr(v.version))) problems.push(`tools.${key}.version must be a string or null`);
  if (v.version === null && !isStr(v.reason)) problems.push(`tools.${key}: a null version needs a reason`);
}

/** @param {any} doc @returns {string[]} */
function validateHeadToHead(doc) {
  const problems = [];
  if (!doc || typeof doc !== 'object') return ['document must be an object'];
  if (doc.schemaVersion !== SCHEMA_VERSION) problems.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (doc.source !== SOURCE) problems.push(`source must be "${SOURCE}" — the file is generated, not typed`);
  if (!isStr(doc.generatedAt) || Number.isNaN(Date.parse(doc.generatedAt))) problems.push('generatedAt must be an ISO timestamp');
  if (!/^\d+\.\d+\.\d+/.test(String(doc.engineVersion))) problems.push('engineVersion must be a semver string');
  if (!isStr(doc.suite)) problems.push('suite must name the GateTest suite that ran');
  if (!isInt(doc.corpusSize) || doc.corpusSize < 1) problems.push('corpusSize must be the manifest length');

  const tools = doc.tools;
  if (!tools || typeof tools !== 'object') {
    problems.push('tools must be an object');
  } else {
    if (!tools.gatetest || !isStr(tools.gatetest.version)) problems.push('tools.gatetest.version is required');
    for (const t of ['semgrep', 'eslintSecurity']) {
      const v = tools[t];
      if (!v || typeof v !== 'object') problems.push(`tools.${t} must be an object`);
      else validateVersionedTool(v, t, problems);
    }
    const sq = tools.sonarqube;
    if (!sq || typeof sq !== 'object') problems.push('tools.sonarqube must be an object');
    else {
      if (sq.status !== STATUS.notMeasured) problems.push(`tools.sonarqube.status must be "${STATUS.notMeasured}" until it is measured for real`);
      if (!isStr(sq.reason)) problems.push('tools.sonarqube.reason must say why it is not measured');
    }
    const cq = tools.codeql;
    if (!cq || typeof cq !== 'object') problems.push('tools.codeql must be an object');
    else if (cq.status === STATUS.notMeasured) {
      if (!isStr(cq.reason)) problems.push('tools.codeql.reason must say why it is not measured');
    } else validateVersionedTool(cq, 'codeql', problems);
  }

  if (!Array.isArray(doc.repos)) { problems.push('repos must be an array'); return problems; }
  if (doc.repos.length === 0) problems.push('repos must not be empty');
  const seen = new Set();
  doc.repos.forEach((r, i) => {
    const where = `repos[${i}]${r && r.name ? ` (${r.name})` : ''}`;
    if (!r || typeof r !== 'object') { problems.push(`${where} must be an object`); return; }
    if (!isStr(r.name)) problems.push(`${where}.name is required`);
    else if (seen.has(r.name)) problems.push(`${where}: duplicate repo`);
    seen.add(r.name);
    if (!isStr(r.url)) problems.push(`${where}.url is required`);
    if (!/^[0-9a-f]{40}$/.test(String(r.sha))) problems.push(`${where}.sha must be a full 40-hex commit`);
    if (!isStr(r.language)) problems.push(`${where}.language is required`);
    if (!isStr(r.measuredAt) || Number.isNaN(Date.parse(r.measuredAt))) problems.push(`${where}.measuredAt must be an ISO timestamp`);
    validateGatetest(r.gatetest, where, problems);
    validateSemgrep(r.semgrep, where, problems);
    if (!('eslintSecurity' in r)) problems.push(`${where}.eslintSecurity must be present (null when not a JS/TS repo)`);
    else validateEslint(r.eslintSecurity, where, problems);
    if ('codeql' in r) validateCodeql(r.codeql, where, problems);
  });
  return problems;
}

/** @typedef {{ text: string, detail?: string, kind: 'measured'|'clean'|'unavailable'|'not-measured'|'not-run'|'failed' }} Cell */

function statusCell(status, seconds) {
  if (status === STATUS.timedOut) return { text: `timed out after ${fmtSeconds(seconds)}`, kind: 'failed' };
  if (status === STATUS.unavailable) return { text: STATUS.unavailable, kind: 'unavailable' };
  if (typeof status === 'string' && status.startsWith(STATUS.failed)) {
    return { text: status, detail: isNum(seconds) ? fmtSeconds(seconds) : undefined, kind: 'failed' };
  }
  return { text: isStr(status) ? status : STATUS.notMeasured, kind: 'not-measured' };
}

/** @returns {Cell} */
function gatetestCell(g) {
  if (!g || typeof g !== 'object') return { text: STATUS.notMeasured, kind: 'not-measured' };
  if (g.status !== STATUS.ok) return statusCell(g.status, g.seconds);
  return { text: `${g.blocking} blocking / ${g.total} findings`, detail: fmtSeconds(g.seconds), kind: g.blocking === 0 ? 'clean' : 'measured' };
}

/** @returns {Cell} */
function semgrepCell(s) {
  if (!s || typeof s !== 'object') return { text: STATUS.notMeasured, kind: 'not-measured' };
  if (s.status !== STATUS.ok) return statusCell(s.status, s.seconds);
  const labels = Array.isArray(s.otherSeverities) && s.otherSeverities.length ? ` (${s.otherSeverities.join(', ')})` : '';
  const other = isInt(s.other) && s.other > 0 ? ` / ${s.other} other${labels}` : '';
  return { text: `${s.error} error / ${s.warning} warning / ${s.info} info${other}`, detail: fmtSeconds(s.seconds), kind: s.error === 0 ? 'clean' : 'measured' };
}

/** @returns {Cell} */
function eslintCell(e) {
  if (e === null || e === undefined) return { text: `${STATUS.notRun} — not a JavaScript/TypeScript repository`, kind: 'not-run' };
  if (typeof e !== 'object') return { text: STATUS.notMeasured, kind: 'not-measured' };
  if (e.status !== STATUS.ok) return statusCell(e.status, e.seconds);
  const fatal = isInt(e.fatal) && e.fatal > 0 ? ` / ${e.fatal} parse failures` : '';
  return { text: `${e.error} error / ${e.warning} warning${fatal}`, detail: fmtSeconds(e.seconds), kind: e.error === 0 ? 'clean' : 'measured' };
}

function notMeasuredCell(tool) {
  const reason = tool && isStr(tool.reason) ? tool.reason : 'no measurement has been run';
  return { text: `${STATUS.notMeasured} — ${reason}`, kind: 'not-measured' };
}

/** @returns {Cell} */
function codeqlCell(c) {
  if (!c || typeof c !== 'object') return { text: STATUS.notMeasured, kind: 'not-measured' };
  if (c.status !== STATUS.ok) return notMeasuredCell(c);
  return { text: `${c.blocking} blocking-equivalent / ${c.total} results`, detail: fmtSeconds(c.seconds), kind: c.blocking === 0 ? 'clean' : 'measured' };
}

/**
 * @param {any} doc
 * @returns {{ columns: Array<{key: string, label: string, version: string|null}>, rows: Array<{name: string, url: string, sha: string, language: string, cells: Cell[]}> }}
 */
function buildTable(doc) {
  const tools = (doc && doc.tools) || {};
  const columns = TOOL_COLUMNS.map((key) => ({
    key,
    label: TOOL_LABELS[key],
    version: tools[key] && isStr(tools[key].version) ? tools[key].version : null,
  }));
  const rows = ((doc && doc.repos) || []).map((r) => ({
    name: r.name,
    url: r.url,
    sha: r.sha,
    language: isStr(r.language) ? r.language : 'unknown',
    cells: [
      gatetestCell(r.gatetest),
      semgrepCell(r.semgrep),
      eslintCell(r.eslintSecurity),
      notMeasuredCell(tools.sonarqube),
      codeqlCell(r.codeql),
    ],
  }));
  return { columns, rows };
}

module.exports = {
  SCHEMA_VERSION,
  SOURCE,
  TOOL_TIMEOUT_MS,
  STALE_AFTER_DAYS,
  PRIORITY,
  STATUS,
  TOOL_LABELS,
  TOOL_COLUMNS,
  orderRepos,
  limitRepos,
  elapsedSeconds,
  fmtSeconds,
  validateHeadToHead,
  buildTable,
  daysSinceGenerated,
  stalenessSentence,
};
