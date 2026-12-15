'use strict';
/**
 * Findings in, bounded context packets out (ADR-034 section 9). Reads SARIF
 * 2.1.0, a GateTest JSON report, or an array of normalised findings. A packet
 * holds the rule, the message, the file, +-40 lines around the finding, and the
 * enclosing function when the JavaScript AST is available. Every line is
 * redacted before it is stored, so what is hashed, quoted and sent is one text.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ParseIndex } = require('../../../src/core/parse-index');
const { ruleIdentity } = require('../../../src/core/rule-identity');
const { redactLine, redactBlock } = require('./redact');

const WINDOW = 40;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ENCLOSING_LINES = 80;
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');

function fromSarif(doc) {
  const out = [];
  for (const run of doc.runs || []) {
    const titles = new Map(((run.tool || {}).driver || {}).rules?.map((r) => [r.id, (r.shortDescription || {}).text || r.name || '']) || []);
    for (const r of run.results || []) {
      const loc = ((r.locations || [])[0] || {}).physicalLocation || {};
      const file = toPosix(((loc.artifactLocation || {}).uri || '').replace(/^file:\/\//, ''));
      if (!r.ruleId || !file) continue;
      out.push({ ruleId: r.ruleId, title: titles.get(r.ruleId) || '', message: (r.message || {}).text || '', file, line: Number((loc.region || {}).startLine) || 1, level: r.level || 'warning' });
    }
  }
  return out;
}

function fromReport(doc) {
  const out = [];
  for (const m of doc.results || []) {
    for (const c of m.checks || []) {
      if (c.passed || !c.file) continue;
      out.push({ ruleId: ruleIdentity({ name: c.name, file: c.file }), module: m.module, title: '', message: c.message || c.details || '', file: toPosix(c.file), line: Number(c.line) || 1, level: c.severity || 'warning' });
    }
  }
  return out;
}

/** Load findings from one report file. @returns {Array<object>} normalised findings */
function loadFindings(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(doc.runs)) return fromSarif(doc);
  if (Array.isArray(doc.results)) return fromReport(doc);
  if (Array.isArray(doc)) return doc.filter((f) => f && f.ruleId && f.file).map((f) => ({ ...f, file: toPosix(f.file), line: Number(f.line) || 1 }));
  throw new Error(`${file}: not SARIF, a GateTest JSON report, or a finding array`);
}

/** One definition of a finding's identity: rule, file, line and message (plus repo when multi-repo). */
const findingIdentity = (f) => sha256((f.repo ? [f.repo, f.ruleId, f.file, f.line, f.message] : [f.ruleId, f.file, f.line, f.message]).join('\u0000')).slice(0, 24);

/** The smallest function (ESTree) containing a 1-based line, or null when no AST. */
function enclosingFunction(root, rel, text, line) {
  let parsed;
  try { parsed = new ParseIndex(root).parse(rel, text); } catch { return null; }
  if (!parsed || !parsed.ok || !parsed.ast || parsed.ast.type !== 'Program') return null;
  const lineStarts = [0];
  for (let i = 0; i < text.length; i += 1) if (text[i] === '\n') lineStarts.push(i + 1);
  const at = lineStarts[Math.min(line, lineStarts.length) - 1] || 0;
  let best = null;
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string') return;
    if (typeof n.start === 'number' && typeof n.end === 'number' && (n.start > at || n.end < at)) return;
    if (/^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type) && typeof n.start === 'number') {
      best = { name: (n.id && n.id.name) || null, start: n.start, end: n.end };
    }
    for (const k of Object.keys(n)) if (k !== 'loc') visit(n[k]);
  };
  visit(parsed.ast.body);
  if (!best) return null;
  const startLine = text.slice(0, best.start).split('\n').length;
  const endLine = text.slice(0, best.end).split('\n').length;
  const lines = text.split('\n').slice(startLine - 1, Math.min(endLine, startLine - 1 + MAX_ENCLOSING_LINES));
  return { name: best.name, startLine, endLine, text: redactBlock(lines.join('\n')).text };
}

/** Resolve a finding's file inside root; refuses anything that escapes it. */
function resolveInside(root, rel) {
  const abs = path.resolve(root, rel);
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const r = real(abs); const base = real(root);
  if (!r || !base || (r !== base && !r.startsWith(base + path.sep))) return null;
  return r;
}

/**
 * Build the packet for one finding.
 * @returns {{ok:true, packet:object}|{ok:false, reason:string}} reason is a NOT CHECKED reason
 */
function buildPacket(finding, root) {
  const abs = resolveInside(root, finding.file);
  if (!abs) return { ok: false, reason: 'file-not-found-in-checkout' };
  let text;
  try { if (fs.statSync(abs).size > MAX_FILE_BYTES) return { ok: false, reason: 'file-too-large' }; text = fs.readFileSync(abs, 'utf8'); } catch { return { ok: false, reason: 'file-unreadable' }; }
  const all = text.split('\n');
  const line = Math.min(Math.max(1, finding.line), all.length);
  const startLine = Math.max(1, line - WINDOW); const endLine = Math.min(all.length, line + WINDOW);
  let redactions = 0;
  const code = [];
  for (let n = startLine; n <= endLine; n += 1) {
    const r = redactLine(all[n - 1].replace(/\r$/, '')); redactions += r.count;
    code.push({ n, text: r.text });
  }
  const codeText = code.map((c) => `${c.n === line ? '>' : ' '}${String(c.n).padStart(5)}| ${c.text}`).join('\n');
  const msg = redactBlock(finding.message || ''); redactions += msg.count;
  const enclosing = enclosingFunction(root, finding.file, text, line);
  const packet = { identity: findingIdentity(finding), ruleId: finding.ruleId, title: finding.title || '', message: msg.text.slice(0, 600), file: finding.file, line, startLine, endLine, code, codeText, enclosing, redactions, codeHash: sha256(codeText + (enclosing ? enclosing.text : '')) };
  return { ok: true, packet };
}

/** The rule family a calibration is keyed on: `module:rule` -> module, `a-b-c` -> `a-b`. */
function familyOf(ruleId) {
  const id = String(ruleId || '');
  if (id.includes(':')) return id.split(':')[0];
  return id.split('-').slice(0, 2).join('-');
}

module.exports = { WINDOW, loadFindings, buildPacket, findingIdentity, familyOf, enclosingFunction };
