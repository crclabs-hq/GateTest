'use strict';
/**
 * Subscription-agent mode for the two-judge harness (ADR-034). Admin and
 * internal judging runs on the admin subscription through Claude Code agents,
 * with no API key: `export` writes the same redacted packets and the same two
 * different prompts the API path sends; `import` reads the agents' answers back
 * as ordinary judgements, so calibration, agreement, kappa, the review queue and
 * the calibration gate run exactly as they do for the API path. Customers keep
 * bring-your-own API keys; this path is never offered to them.
 *
 * Files in the export directory:
 *   judge-a.jsonl, judge-b.jsonl   a header {"judge","promptVersion"}, then one {id, prompt, schema} per line
 *   judge-a.out.jsonl, ...         the agent's answers: the same header echoed first, then one answer per line
 *   manifest.json                  prompt version, counts, mode (no truth labels)
 *   .private/state.json            packets and the truth labels, kept for import; never beside the judge files
 * The id is the finding's opaque fingerprint: no path, no repo name. A state.json beside
 * the judge files, or an answer file whose header does not echo its own judge, is NOT CHECKED.
 */
const fs = require('node:fs');
const path = require('node:path');
const { SYSTEM, PROMPT_VERSION, userMessage, parseJudgement } = require('./prompts');
const { LABELS } = require('./stats');
const { notChecked, ROLES } = require('./client');
const { familyOf } = require('./packet');

const FILES = Object.freeze({ 'ai-a': 'judge-a', 'ai-b': 'judge-b' });
const SIDE = Object.freeze({ 'ai-a': 'a', 'ai-b': 'b' });
const PRIVATE_DIR = '.private';
const MODEL_RE = /^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

const SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'label', 'reason'],
  properties: {
    id: { type: 'string', description: 'the id of the line you answer, copied unchanged' },
    label: { enum: [...LABELS] },
    evidence: { type: 'string', description: 'one line copied exactly from the code; required for TP and FP' },
    reason: { type: 'string', maxLength: 300 },
  },
});

/** A refusal that reads NOT CHECKED (exit 3), never an error and never a guess. */
const refuse = (message) => Object.assign(new Error(message), { notChecked: true });
const headerOf = (role) => ({ judge: SIDE[role], promptVersion: PROMPT_VERSION });

const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, `${JSON.stringify(v, null, 1)}\n`); };

/** Models are recorded as given and must say they are agents: never mistaken for an API model id. */
function agentModels(chosen) {
  const out = {};
  for (const role of ROLES) {
    const m = chosen[role];
    if (!m || !MODEL_RE.test(m)) throw new Error(`--model and --model-b must name the agents as agent:<model> (got ${m || 'nothing'}): the calibration records the models as given`);
    out[role] = m;
  }
  return out;
}

/**
 * Write the export.
 * @param {{dir:string, packets:Array<object>, mode:string, extra:object, date:string}} o
 * @returns {{count:number, byFamily:object}}
 */
function exportPackets({ dir, packets, mode, extra, date }) {
  fs.mkdirSync(dir, { recursive: true });
  for (const role of ROLES) {
    const lines = [JSON.stringify(headerOf(role))].concat(packets.map((p) => JSON.stringify({ id: p.identity, prompt: `${SYSTEM[role]}\n\n${userMessage(p)}`, schema: SCHEMA })));
    fs.writeFileSync(path.join(dir, `${FILES[role]}.jsonl`), `${lines.join('\n')}\n`);
  }
  const byFamily = {};
  for (const p of packets) { const f = familyOf(p.ruleId); byFamily[f] = (byFamily[f] || 0) + 1; }
  writeJson(path.join(dir, 'manifest.json'), { promptVersion: PROMPT_VERSION, mode, packets: packets.length, byFamily, exportedOn: date, judges: { 'ai-a': 'judge-a.jsonl', 'ai-b': 'judge-b.jsonl' } });
  writeJson(path.join(dir, PRIVATE_DIR, 'state.json'), { promptVersion: PROMPT_VERSION, mode, packets, ...extra });
  return { count: packets.length, byFamily };
}

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()) : null);
const validShape = (o) => o && typeof o === 'object' && !Array.isArray(o) && typeof o.id === 'string' && LABELS.includes(o.label) && typeof o.reason === 'string' && (o.evidence === undefined || typeof o.evidence === 'string');

/** Read one judge's answers: id -> answer | 'malformed' | 'duplicate', plus the lines that cannot be attributed. */
function readAnswers(file, known, role) {
  const lines = readLines(file);
  const answers = new Map(); const unknown = []; let unattributed = 0;
  if (!lines) return { answers, unknown, unattributed, missingFile: true };
  let head = null;
  try { head = JSON.parse(lines[0]); } catch { head = null; }
  const want = headerOf(role);
  if (!head || head.judge !== want.judge || head.promptVersion !== want.promptVersion) throw refuse(`${path.basename(file)} does not echo its header ${JSON.stringify(want)}: a swapped, edited or headerless answer file is NOT CHECKED`);
  for (const line of lines.slice(1)) {
    let obj = null;
    try { obj = JSON.parse(line); } catch { unattributed += 1; continue; }
    const id = obj && typeof obj.id === 'string' ? obj.id : null;
    if (!id) { unattributed += 1; continue; }
    if (!known.has(id)) { unknown.push(id); continue; }
    if (answers.has(id)) { answers.set(id, 'duplicate'); continue; }
    answers.set(id, validShape(obj) ? obj : 'malformed');
  }
  return { answers, unknown, unattributed, missingFile: false };
}

/**
 * Turn the agents' answer files into the rows judgeAll would have produced.
 * A malformed line, a missing answer, a duplicate or an unknown id is NOT CHECKED, never a guess.
 * @returns {{state:object, rows:Array, rejected:object}}
 */
function importJudgements({ dir, models }) {
  if (fs.existsSync(path.join(dir, 'state.json'))) throw refuse(`${path.join(dir, 'state.json')} sits beside the judge files: it holds the truth labels, so a judge may have read it. NOT CHECKED; export again`);
  const stateFile = path.join(dir, PRIVATE_DIR, 'state.json');
  if (!fs.existsSync(stateFile)) throw new Error(`${stateFile} not found: run --export-packets first`);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (state.promptVersion !== PROMPT_VERSION) throw new Error(`export was made with prompt ${state.promptVersion}, this harness is ${PROMPT_VERSION}: export again`);
  const known = new Set(state.packets.map((p) => p.identity));
  const read = {}; const rejected = { unknownIds: [], unattributedLines: 0, missingFiles: [] };
  for (const role of ROLES) {
    read[role] = readAnswers(path.join(dir, `${FILES[role]}.out.jsonl`), known, role);
    rejected.unknownIds.push(...read[role].unknown);
    rejected.unattributedLines += read[role].unattributed;
    if (read[role].missingFile) rejected.missingFiles.push(`${FILES[role]}.out.jsonl`);
  }
  const judgeOf = (role, packet) => {
    const ans = read[role].answers.get(packet.identity);
    const tag = { model: models[role], role, cached: false };
    if (ans === undefined) return { ...notChecked('missing-answer'), ...tag };
    if (ans === 'malformed' || ans === 'duplicate') return { ...notChecked(`${ans}-line`), ...tag };
    return { ...parseJudgement({ label: ans.label, evidence: ans.evidence, reason: ans.reason }, packet), ...tag };
  };
  const rows = state.packets.map((packet) => ({ id: packet.identity, packet, a: judgeOf('ai-a', packet), b: judgeOf('ai-b', packet) }));
  return { state, rows, rejected };
}

module.exports = { SCHEMA, MODEL_RE, agentModels, exportPackets, importJudgements };
