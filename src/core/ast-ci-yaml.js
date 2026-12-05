'use strict';

/**
 * Structural YAML AST Parser for CI Workflows (GitHub Actions / Merjax).
 *
 * Parses top-level `on:` triggers, top-level & job-level `permissions:`
 * (block mappings, inline/multi-line flow mappings, and `read-all`/`write-all`
 * shorthands), `inputs:` typed parameter declarations, and full `jobs[].steps[]`
 * AST nodes (`uses`, `with`, `run`, `continue-on-error`, `name`) with exact
 * 1-based line numbers — eliminating brittle fixed line-window lookaheads.
 *
 * Zero external dependencies, strictly linear single pass.
 */

const TRIGGER_KEY_RE = /^["']?on["']?\s*:\s*(.*)$/;
const EVENT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const BOUNDED_INPUT_TYPES = new Set(['choice', 'boolean', 'number', 'environment']);

const unquote = (t) => { const s = String(t || '').trim(); return ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'"))) && s.length >= 2 ? s.slice(1, -1) : s; };
const indentOf = (line) => line.length - line.trimStart().length;

/** Strip an unquoted trailing YAML `# comment` from a single line. */
function stripYamlComment(raw) {
  let mode = 'plain';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (mode === 'single') {
      if (ch === "'") mode = 'plain';
      continue;
    }
    if (mode === 'double') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') mode = 'plain';
      continue;
    }
    if (ch === "'") { mode = 'single'; continue; }
    if (ch === '"') { mode = 'double'; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).replace(/\s+$/, '');
    }
  }
  return raw.replace(/\s+$/, '');
}

/** Net open flow delimiters (`[`, `{`) in a YAML line fragment. */
function flowDepth(text) {
  let depth = 0;
  let mode = 'plain';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (mode === 'single') {
      if (ch === "'") mode = 'plain';
      continue;
    }
    if (mode === 'double') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') mode = 'plain';
      continue;
    }
    if (ch === "'") { mode = 'single'; continue; }
    if (ch === '"') { mode = 'double'; continue; }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
  }
  return depth;
}

/** Split top-level comma-separated entries inside a YAML flow `{ ... }` or `[ ... ]`. */
function splitFlowEntries(value) {
  const trimmed = String(value || '').trim();
  const inner = trimmed.replace(/^[[{]/, '').replace(/[\]}]\s*$/, '');
  const entries = [];
  let depth = 0;
  let mode = 'plain';
  let buf = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (mode === 'single') {
      buf += ch;
      if (ch === "'") mode = 'plain';
      continue;
    }
    if (mode === 'double') {
      buf += ch;
      if (ch === '\\') { i += 1; buf += inner[i] || ''; continue; }
      if (ch === '"') mode = 'plain';
      continue;
    }
    if (ch === "'") { mode = 'single'; buf += ch; continue; }
    if (ch === '"') { mode = 'double'; buf += ch; continue; }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) {
      if (buf.trim()) entries.push(buf.trim());
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) entries.push(buf.trim());
  return entries;
}

/** Parse a YAML flow mapping `{ a: b, c: d }` into a Map<string, string>. */
function parseFlowMap(value) {
  const map = new Map();
  const trimmed = String(value || '').trim();
  if (!trimmed.startsWith('{')) return map;
  for (const entry of splitFlowEntries(trimmed)) {
    const colon = entry.indexOf(':');
    if (colon <= 0) continue;
    const k = unquote(entry.slice(0, colon));
    const v = unquote(entry.slice(colon + 1));
    if (k) map.set(k, v);
  }
  return map;
}

function flowEvents(value) {
  const names = [];
  for (const entry of splitFlowEntries(value)) {
    const colon = entry.indexOf(':');
    const name = unquote(colon >= 0 ? entry.slice(0, colon) : entry);
    if (EVENT_NAME_RE.test(name)) names.push(name);
  }
  return names;
}

/** Parse top-level `on:` trigger events across scalar, list, and mapping forms. */
function parseTriggers(lines) {
  const events = new Set();
  let inOn = false;
  let childIndent = -1;
  let flowBuf = null;
  for (const raw of lines) {
    const line = stripYamlComment(raw);
    if (!line.trim()) continue;
    if (flowBuf !== null) {
      flowBuf += ' ' + line.trim();
      if (flowDepth(flowBuf) <= 0) {
        flowEvents(flowBuf).forEach((e) => events.add(e));
        flowBuf = null;
      }
      continue;
    }
    const indent = indentOf(line);
    if (indent === 0) {
      const m = TRIGGER_KEY_RE.exec(line);
      inOn = Boolean(m);
      childIndent = -1;
      const value = m ? m[1].trim() : '';
      if (/^[[{]/.test(value)) {
        if (flowDepth(value) > 0) flowBuf = value;
        else flowEvents(value).forEach((e) => events.add(e));
      } else if (value) {
        const name = unquote(value);
        if (EVENT_NAME_RE.test(name)) events.add(name);
      }
      continue;
    }
    if (!inOn) continue;
    if (childIndent < 0) childIndent = indent;
    if (indent !== childIndent) continue;
    const t = line.trim();
    const entry = /^-\s*(.*)$/.exec(t) || /^([^:\s]+)\s*:/.exec(t);
    if (entry) {
      const name = unquote(entry[1]);
      if (EVENT_NAME_RE.test(name)) events.add(name);
    }
  }
  return events;
}

/** Collect a permissions node starting at `startIdx` (`permissions: ...`). */
function parsePermissionsAt(lines, startIdx, baseIndent) {
  const line = stripYamlComment(lines[startIdx]);
  const m = /^\s*permissions\s*:\s*(.*)$/.exec(line);
  const scopes = new Map();
  const node = { present: true, shorthand: null, scopes, line: startIdx + 1, endIdx: startIdx };
  if (!m) return node;
  let val = m[1].trim();

  if (val.startsWith('{')) {
    let idx = startIdx;
    while (flowDepth(val) > 0 && idx + 1 < lines.length) {
      idx += 1;
      val += ' ' + stripYamlComment(lines[idx]).trim();
    }
    node.endIdx = idx;
    for (const [k, v] of parseFlowMap(val)) scopes.set(k.toLowerCase(), v.toLowerCase());
    return node;
  }

  if (val) {
    const clean = unquote(val).toLowerCase();
    if (clean === 'read-all' || clean === 'write-all') node.shorthand = clean;
    return node;
  }

  // Block mapping under `permissions:`
  let childIndent = -1;
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const l = stripYamlComment(lines[j]);
    if (!l.trim()) continue;
    const ind = indentOf(l);
    if (ind <= baseIndent) break;
    if (childIndent < 0) childIndent = ind;
    if (ind !== childIndent) continue;
    const kv = /^["']?([A-Za-z0-9_-]+)["']?\s*:\s*(.+)$/.exec(l.trim());
    if (kv) scopes.set(kv[1].toLowerCase(), unquote(kv[2]).toLowerCase());
    node.endIdx = j;
  }
  return node;
}

/** Collect a YAML block scalar (`|` / `>`) or inline value starting at `startIdx`. */
function collectScalar(lines, startIdx, keyIndent, inlineValue) {
  const val = inlineValue.trim();
  if (!/^[|>][+-]?\d*$/.test(val)) {
    return { text: unquote(val), endIdx: startIdx };
  }
  const body = [];
  let endIdx = startIdx;
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const raw = lines[j];
    if (!raw.trim()) {
      body.push('');
      endIdx = j;
      continue;
    }
    if (indentOf(raw) <= keyIndent) break;
    body.push(raw);
    endIdx = j;
  }
  return { text: body.join('\n'), endIdx };
}

/** Parse a `with:` mapping (block or flow) inside a step. */
function parseWithAt(lines, startIdx, keyIndent, inlineValue) {
  const map = new Map();
  let val = inlineValue.trim();
  if (val.startsWith('{')) {
    let idx = startIdx;
    while (flowDepth(val) > 0 && idx + 1 < lines.length) {
      idx += 1;
      val += ' ' + stripYamlComment(lines[idx]).trim();
    }
    for (const [k, v] of parseFlowMap(val)) map.set(k, { value: v, line: startIdx + 1 });
    return { map, endIdx: idx };
  }
  let endIdx = startIdx;
  let childIndent = -1;
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const l = stripYamlComment(lines[j]);
    if (!l.trim()) continue;
    const ind = indentOf(l);
    if (ind <= keyIndent) break;
    if (childIndent < 0) childIndent = ind;
    if (ind !== childIndent) continue;
    const kv = /^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*(.*)$/.exec(l.trim());
    if (kv) {
      const scalar = collectScalar(lines, j, ind, kv[2]);
      map.set(kv[1], { value: scalar.text, line: j + 1 });
      j = scalar.endIdx;
    }
    endIdx = j;
  }
  return { map, endIdx };
}

/** Parse the `steps:` list of a job slice `[startIdx, endExclusive)`. */
function parseSteps(lines, startIdx, endExclusive) {
  const steps = [];
  const stepsAt = lines.findIndex((l, i) => i >= startIdx && i < endExclusive && /^\s*steps\s*:\s*(?:#.*)?$/.test(l));
  if (stepsAt < 0) return steps;
  const stepsKeyIndent = indentOf(lines[stepsAt]);
  let itemIndent = -1;
  const spans = [];

  for (let i = stepsAt + 1; i < endExclusive; i += 1) {
    const l = stripYamlComment(lines[i]);
    if (!l.trim()) continue;
    const ind = indentOf(l);
    if (ind < stepsKeyIndent || (ind === stepsKeyIndent && !l.trim().startsWith('-'))) break;
    if (itemIndent < 0) itemIndent = ind;
    if (ind === itemIndent && l.trim().startsWith('-')) {
      spans.push({ start: i, end: endExclusive });
    }
  }
  for (let k = 0; k + 1 < spans.length; k += 1) spans[k].end = spans[k + 1].start;

  for (const span of spans) {
    const step = {
      startLine: span.start + 1,
      endLine: span.end,
      name: null,
      ifExpr: null,
      uses: null,
      usesLine: null,
      withMap: new Map(),
      run: null,
      runLine: null,
      continueOnError: false,
      continueOnErrorLine: null,
    };
    const baseKeyIndent = itemIndent + 2;
    for (let i = span.start; i < span.end; i += 1) {
      const clean = stripYamlComment(lines[i]);
      if (!clean.trim()) continue;
      const isFirst = i === span.start;
      const normalized = isFirst ? clean.replace(/^(\s*)-\s+/, (_, sp) => sp + '  ') : clean;
      const ind = indentOf(normalized);
      if (!isFirst && ind > baseKeyIndent + 2) continue;
      const kv = /^["']?([A-Za-z0-9_-]+)["']?\s*:\s*(.*)$/.exec(normalized.trim());
      if (!kv) continue;
      const key = kv[1];
      const val = kv[2];
      if (key === 'name') {
        step.name = unquote(val);
      } else if (key === 'if') {
        const sc = collectScalar(lines, i, ind, val);
        step.ifExpr = sc.text;
        i = sc.endIdx;
      } else if (key === 'uses') {
        step.uses = unquote(val);
        step.usesLine = i + 1;
      } else if (key === 'continue-on-error') {
        if (/^true$/i.test(unquote(val))) {
          step.continueOnError = true;
          step.continueOnErrorLine = i + 1;
        }
      } else if (key === 'run') {
        const sc = collectScalar(lines, i, ind, val);
        step.run = sc.text;
        step.runLine = i + 1;
        i = sc.endIdx;
      } else if (key === 'with') {
        const w = parseWithAt(lines, i, ind, val);
        step.withMap = w.map;
        i = w.endIdx;
      }
    }
    steps.push(step);
  }
  return steps;
}

/** Parse `inputs:` typed declarations under `workflow_dispatch` / `workflow_call`. */
function parseBoundedInputs(lines) {
  const names = new Set();
  const stack = [];
  for (const raw of lines) {
    const clean = stripYamlComment(raw);
    const m = /^(\s*)([\w-]+)\s*:\s*(.*)$/.exec(clean);
    if (!m) continue;
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (m[2] === 'type' && stack.length >= 2 && stack[stack.length - 2].key === 'inputs'
      && BOUNDED_INPUT_TYPES.has(unquote(m[3]))) {
      names.add(stack[stack.length - 1].key);
    }
    stack.push({ indent, key: m[2] });
  }
  return names;
}

/**
 * Parse a GitHub Actions / Merjax workflow into a typed structural AST.
 */
function parseWorkflowAst(lines) {
  const triggers = parseTriggers(lines);
  const boundedInputs = parseBoundedInputs(lines);
  let topPermissions = { present: false, shorthand: null, scopes: new Map(), line: null };
  const jobs = [];

  for (let i = 0; i < lines.length; i += 1) {
    const clean = stripYamlComment(lines[i]);
    if (!clean.trim()) continue;
    if (indentOf(clean) !== 0) continue;
    if (/^permissions\s*:/.test(clean)) {
      topPermissions = parsePermissionsAt(lines, i, 0);
      i = topPermissions.endIdx;
    }
  }

  const jobsAt = lines.findIndex((l) => /^jobs\s*:\s*(?:#.*)?$/.test(l));
  if (jobsAt >= 0) {
    let jobIndent = -1;
    let jobsEnd = lines.length;
    const jobSpans = [];
    for (let i = jobsAt + 1; i < lines.length; i += 1) {
      const clean = stripYamlComment(lines[i]);
      if (!clean.trim()) continue;
      const ind = indentOf(clean);
      if (ind === 0) { jobsEnd = i; break; }
      if (jobIndent < 0) jobIndent = ind;
      if (ind === jobIndent) {
        const m = /^\s*["']?([\w-]+)["']?\s*:/.exec(clean);
        if (m) jobSpans.push({ id: m[1], start: i, end: jobsEnd });
      }
    }
    for (let k = 0; k + 1 < jobSpans.length; k += 1) jobSpans[k].end = jobSpans[k + 1].start;

    for (const span of jobSpans) {
      let jobPerms = { present: false, shorthand: null, scopes: new Map(), line: null };
      let jobIf = null;
      let childIndent = -1;
      for (let i = span.start + 1; i < span.end; i += 1) {
        const clean = stripYamlComment(lines[i]);
        if (!clean.trim()) continue;
        const ind = indentOf(clean);
        if (ind <= jobIndent) break;
        if (childIndent < 0) childIndent = ind;
        if (ind !== childIndent) continue;
        if (/^\s*permissions\s*:/.test(clean)) {
          jobPerms = parsePermissionsAt(lines, i, ind);
          i = jobPerms.endIdx;
        } else if (/^\s*if\s*:/.test(clean)) {
          const m = /^\s*if\s*:\s*(.*)$/.exec(clean);
          const sc = collectScalar(lines, i, ind, m ? m[1] : '');
          jobIf = sc.text;
          i = sc.endIdx;
        }
      }
      jobs.push({
        id: span.id,
        line: span.start + 1,
        ifExpr: jobIf,
        permissions: jobPerms,
        steps: parseSteps(lines, span.start, span.end),
      });
    }
  }

  return { triggers, boundedInputs, topPermissions, jobs };
}

const SAFE_NOT_FORK_RE = /^!\s*github\.event\.pull_request\.head\.repo\.fork$/i;
const TRUSTED_ACTOR_RE = /^(?:(?:github\.actor|github\.event\.pull_request\.user\.login)\s*==\s*(?:['"][^'"]+['"]|github\.repository_owner)|github\.event\.pull_request\.user\.id\s*==\s*49699333)$/i;
const NON_FORK_RE = /^(?:github\.event\.pull_request\.head\.repo\.fork\s*(?:==\s*false|!=\s*true)|github\.event\.pull_request\.head\.repo\.full_name\s*==\s*github\.repository|github\.event\.pull_request\.merged(?:\s*(?:==\s*true|!=\s*false))?)$/i;
const EXCLUDES_PRT_RE = /^(?:github\.event_name\s*!=\s*['"]pull_request_target['"]|github\.event_name\s*==\s*['"](?:push|pull_request|workflow_dispatch|schedule|release)['"])$/i;

function splitTopLevelOp(expr, op) {
  const parts = []; let depth = 0, q = null, start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (q) { if (ch === q) q = null; } else if (ch === "'" || ch === '"') q = ch;
    else if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (depth === 0 && expr.startsWith(op, i)) { parts.push(expr.slice(start, i).trim()); i += op.length - 1; start = i + 1; }
  }
  return [...parts, expr.slice(start).trim()].filter(Boolean);
}
function stripOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0, q = null;
    for (let i = 0; i < s.length - 1; i += 1) {
      const ch = s[i];
      if (q) { if (ch === q) q = null; } else if (ch === "'" || ch === '"') q = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') { depth -= 1; if (depth === 0) return s; }
    }
    if (depth !== 1) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}
function isSafeBranch(branch) {
  const b = stripOuterParens(branch);
  if (!b) return false;
  const ors = splitTopLevelOp(b, '||');
  if (ors.length > 1) return ors.every(isSafeBranch);
  return splitTopLevelOp(b, '&&').some((conj) => {
    const c = stripOuterParens(conj);
    if (!c || c.startsWith('!')) return SAFE_NOT_FORK_RE.test(c);
    if (c !== conj.trim() && (splitTopLevelOp(c, '||').length > 1 || splitTopLevelOp(c, '&&').length > 1)) return isSafeBranch(c);
    return EXCLUDES_PRT_RE.test(c) || NON_FORK_RE.test(c) || TRUSTED_ACTOR_RE.test(c);
  });
}
/** True when an `if:` guard provably prevents untrusted fork execution under `pull_request_target`. */
function isSafePrTargetCheckoutGuard(jobIf, stepIf) {
  return [jobIf, stepIf].some((raw) => {
    const expr = raw ? String(raw).replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, '').replace(/\s+/g, ' ').trim() : '';
    const branches = expr ? splitTopLevelOp(expr, '||') : [];
    return branches.length > 0 && branches.every(isSafeBranch);
  });
}

/** True when `job` effectively grants `id-token: write` under GitHub Actions scope inheritance. */
function jobGrantsIdTokenWrite(job, topPermissions) {
  const eff = job && job.permissions && job.permissions.present ? job.permissions : topPermissions;
  return Boolean(eff && eff.present && (eff.scopes.get('id-token') === 'write' || eff.shorthand === 'write-all'));
}

module.exports = { parseWorkflowAst, parseTriggers, parseBoundedInputs, parseFlowMap, stripYamlComment, isSafePrTargetCheckoutGuard, jobGrantsIdTokenWrite };
