'use strict';
/**
 * EU AI Act and EU Cyber Resilience Act readiness scorecards (GT-C.19).
 *
 * READINESS EVIDENCE, NOT LEGAL CERTIFICATION. Each item cites its article
 * or annex and is judged from evidence GateTest already produces. Four
 * states, never a pass from missing evidence (Doctrine 1):
 *   PASSED       every input ran/was present and found nothing wrong
 *   BLOCKED      a blocking finding, or an artifact present but invalid
 *   ADVISORY     only unproven warnings / partial records
 *   NOT CHECKED  an input did not run or no artifact exists (reason given)
 * Precedence across an item's inputs: BLOCKED > NOT CHECKED > ADVISORY > PASSED.
 *
 * Reuses bucketOf and the CRA vulnerability-handling log from
 * compliance-evidence.js; no mapping is redefined here.
 */

const fs = require('fs');
const path = require('path');
const { AI_ACT, CRA, ITEMS, ARTIFACT_PATHS } = require('./eu-readiness-catalog');

const STATES = Object.freeze(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const RANK = { BLOCKED: 3, 'NOT CHECKED': 2, ADVISORY: 1, PASSED: 0 };
const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const NOTICE = 'Readiness evidence only. This is not legal advice and does not certify conformity with Regulation (EU) 2024/1689 or Regulation (EU) 2024/2847.';

function readJsonNoFollow(root, rel) {
  try {
    const rootReal = fs.realpathSync(root);
    const candidate = path.join(rootReal, rel);
    const st = fs.lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ARTIFACT_BYTES) return { found: false };
    return { found: true, text: fs.readFileSync(candidate, 'utf8') };
  } catch { return { found: false }; } // error-ok — absent artifact is reported as NOT CHECKED
}

function validateArtifact(kind, text) {
  if (kind === 'signing') return text.trim().length > 0 ? null : 'file is empty';
  let doc;
  try { doc = JSON.parse(text); } catch { return 'not valid JSON'; } // error-ok — surfaced as BLOCKED reason
  if (!doc || typeof doc !== 'object') return 'not a JSON object';
  if (doc.bomFormat !== 'CycloneDX') return 'bomFormat is not CycloneDX';
  if (kind === 'sbom' && (!Array.isArray(doc.components) || doc.components.length === 0)) return 'no components listed';
  if (kind === 'aibom' && !Array.isArray(doc.components)) return 'no components array';
  if (kind === 'vex' && !Array.isArray(doc.vulnerabilities)) return 'no vulnerabilities array';
  return null;
}

function findArtifact(root, kind) {
  if (!root) return { state: 'NOT CHECKED', reason: 'no project root supplied' };
  for (const rel of ARTIFACT_PATHS[kind]) {
    const r = readJsonNoFollow(root, rel);
    if (!r.found) continue;
    const bad = validateArtifact(kind, r.text);
    return bad
      ? { state: 'BLOCKED', reason: `${rel}: ${bad}`, source: rel }
      : { state: 'PASSED', reason: null, source: rel };
  }
  return { state: 'NOT CHECKED', reason: `no ${kind} artifact found (looked for ${ARTIFACT_PATHS[kind].join(', ')})` };
}

function judgeModules(modules, summary, bucketOf) {
  const results = Array.isArray(summary && summary.results) ? summary.results : [];
  const threshold = summary && typeof summary.confidenceThreshold === 'number' ? summary.confidenceThreshold : undefined;
  const ran = []; const notRun = []; const findings = [];
  let blocking = 0; let soft = 0;
  for (const m of modules) {
    const r = results.find((x) => x && x.module === m && x.status !== 'skipped');
    if (!r) { notRun.push(m); continue; }
    ran.push(m);
    for (const c of r.checks || []) {
      const b = bucketOf(c, threshold);
      if (b !== 'blocking' && b !== 'soft' && b !== 'warning') continue;
      if (b === 'blocking') blocking++; else soft++;
      findings.push({ id: `${m}:${c.name}`, module: m, file: c.file || null, line: c.line || null, severity: b });
    }
  }
  let state = 'PASSED'; let reason = null;
  if (blocking > 0) state = 'BLOCKED';
  else if (notRun.length > 0) { state = 'NOT CHECKED'; reason = `modules did not run: ${notRun.join(', ')}`; }
  else if (soft > 0) state = 'ADVISORY';
  return { state, reason, findings, ran, notRun };
}

function judgeHandling(kind, log) {
  if (kind === 'contact') {
    return log.disclosureContact.status === 'recorded'
      ? { state: 'PASSED', reason: null }
      : { state: 'NOT CHECKED', reason: log.disclosureContact.reason };
  }
  if (log.records.length === 0) return { state: 'NOT CHECKED', reason: 'no vulnerability-handling records supplied' };
  const bad = log.records.some((r) => r.status !== 'recorded');
  return bad
    ? { state: 'ADVISORY', reason: 'one or more records have fields that remain not checked' }
    : { state: 'PASSED', reason: null };
}

function evalItem(item, ctx) {
  const parts = [];
  const evidence = { findings: [], artifacts: [], modulesRan: [], modulesNotRun: [] };
  if (item.modules.length) {
    const j = judgeModules(item.modules, ctx.summary, ctx.bucketOf);
    parts.push(j);
    evidence.findings = j.findings; evidence.modulesRan = j.ran; evidence.modulesNotRun = j.notRun;
  }
  for (const kind of item.artifacts) {
    const a = ctx.artifact(kind);
    parts.push(a);
    evidence.artifacts.push({ kind, state: a.state, source: a.source || null });
  }
  if (item.handling) parts.push(judgeHandling(item.handling, ctx.log));
  let state = 'PASSED';
  for (const p of parts) if (RANK[p.state] > RANK[state]) state = p.state;
  const reasons = parts.filter((p) => p.state !== 'PASSED' && p.reason).map((p) => p.reason);
  if (state === 'PASSED' && parts.length === 0) { state = 'NOT CHECKED'; reasons.push('no evidence source defined'); }
  return { id: item.id, cite: item.cite, title: item.title, state, reasons, evidence };
}

/**
 * @param {object} summary runner suite:end summary (may be null: every module-fed item is then NOT CHECKED)
 * @param {{projectRoot?:string, craLogOptions?:object}} [opts]
 */
function buildEuReadiness(summary, opts = {}) {
  const { bucketOf, buildCraVulnerabilityHandlingLog } = require('./compliance-evidence'); // lazy: avoids a load cycle
  const root = opts.projectRoot || null;
  const cache = new Map();
  const artifact = (k) => { if (!cache.has(k)) cache.set(k, findArtifact(root, k)); return cache.get(k); };
  const log = buildCraVulnerabilityHandlingLog(root, opts.craLogOptions || {});
  const ctx = { summary, bucketOf, artifact, log };
  const scorecards = {};
  for (const fw of [AI_ACT, CRA]) {
    const items = ITEMS.filter((i) => i.framework === fw.key).map((i) => evalItem(i, ctx));
    const totals = { items: items.length };
    for (const s of STATES) totals[s] = items.filter((i) => i.state === s).length;
    scorecards[fw.key] = { name: fw.name, regulation: fw.regulation, items, totals };
  }
  return { notice: NOTICE, scorecards };
}

function renderEuReadinessMarkdown(report) {
  const lines = ['# EU readiness scorecards', '', `_${report.notice}_`, ''];
  for (const sc of Object.values(report.scorecards)) {
    lines.push(`## ${sc.name} (${sc.regulation})`, '');
    lines.push('| Item | Citation | Status | Finding ids | Reason |', '|---|---|---|---|---|');
    for (const i of sc.items) {
      const ids = i.evidence.findings.map((f) => f.id).join(', ') || '—';
      lines.push(`| ${i.id} | ${i.cite} | ${i.state} | ${ids} | ${i.reasons.join('; ') || '—'} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

module.exports = { buildEuReadiness, renderEuReadinessMarkdown, STATES, NOTICE };
