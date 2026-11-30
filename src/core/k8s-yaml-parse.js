'use strict';

/**
 * Lightweight Deterministic Multi-Document Indent-Aware YAML AST Parser.
 *
 * Supports Kubernetes manifests and Docker Compose files: multi-document
 * `---`/`...` streams, `#` comments, block/flow mappings & sequences, block
 * scalars (`|`/`>`), and exact 1-based line numbers. Zero external dependencies,
 * strictly linear O(N) pass, bounded recursion depth.
 */

const MAX_YAML_DEPTH = 64;

function scanUnquoted(text, onChar) {
  let mode = 0; // 0=plain, 1=single, 2=double
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (mode === 1) { if (ch === "'") mode = 0; continue; }
    if (mode === 2) { if (ch === '\\') { i += 1; continue; } if (ch === '"') mode = 0; continue; }
    if (ch === "'") { mode = 1; continue; }
    if (ch === '"') { mode = 2; continue; }
    if (onChar(ch, i) === true) return i;
  }
  return -1;
}

function stripYamlComment(raw) {
  const cut = scanUnquoted(raw, (ch, i) => ch === '#' && (i === 0 || /\s/.test(raw[i - 1])));
  return (cut >= 0 ? raw.slice(0, cut) : raw).replace(/\s+$/, '');
}

function indentOf(raw) {
  let n = 0;
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === ' ') n += 1;
    else if (raw[i] === '\t') n += 2;
    else break;
  }
  return n;
}

function unquoteScalar(str) {
  const t = str.trim();
  if (t.length >= 2 && t[0] === "'" && t[t.length - 1] === "'") {
    return { value: t.slice(1, -1).replace(/''/g, "'"), quoted: true };
  }
  if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') {
    const value = t.slice(1, -1).replace(/\\(["\\nrt])/g, (_, c) => (
      c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c
    ));
    return { value, quoted: true };
  }
  return { value: t, quoted: false };
}

function makeScalar(raw, line) {
  const { value: str, quoted } = unquoteScalar(raw);
  if (quoted) return { type: 'scalar', line, raw: raw.trim(), value: str, quoted: true };
  if (str === '' || str === '~' || /^null$/i.test(str)) return { type: 'scalar', line, raw: str, value: null, quoted: false };
  if (/^true$/i.test(str)) return { type: 'scalar', line, raw: str, value: true, quoted: false };
  if (/^false$/i.test(str)) return { type: 'scalar', line, raw: str, value: false, quoted: false };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(str)) return { type: 'scalar', line, raw: str, value: Number(str), quoted: false };
  return { type: 'scalar', line, raw: str, value: str, quoted: false };
}

function flowBalance(text) {
  let depth = 0;
  scanUnquoted(text, (ch) => {
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
  });
  return depth;
}

function splitFlowItems(inner) {
  const items = [];
  let depth = 0;
  let start = 0;
  scanUnquoted(inner, (ch, i) => {
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      const part = inner.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
  });
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function splitMappingLine(text) {
  const idx = scanUnquoted(text, (ch, i) => ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1])));
  if (idx <= 0) return null;
  const rawKey = text.slice(0, idx).trim();
  return rawKey ? { key: unquoteScalar(rawKey).value, val: text.slice(idx + 1).trim() } : null;
}

function parseFlow(raw, line, depth) {
  const t = raw.trim();
  if (depth > MAX_YAML_DEPTH) return makeScalar(t, line);
  if (t.startsWith('[') && t.endsWith(']')) {
    return { type: 'seq', line, items: splitFlowItems(t.slice(1, -1)).map((p) => parseFlow(p, line, depth + 1)) };
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const map = Object.create(null);
    for (const part of splitFlowItems(t.slice(1, -1))) {
      const kv = splitMappingLine(part);
      if (kv) map[kv.key] = parseFlow(kv.val, line, depth + 1);
    }
    return { type: 'map', line, map };
  }
  return makeScalar(t, line);
}

function splitYamlDocuments(source) {
  const rawLines = source.split(/\r?\n/);
  const docs = [];
  let cur = [];
  let blockIndent = -1;
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i];
    const lineNo = i + 1;
    const trimmed = raw.trim();
    const indent = indentOf(raw);
    if (blockIndent >= 0) {
      if (trimmed === '' || indent > blockIndent) {
        cur.push({ line: lineNo, indent, raw, text: trimmed, isBlockBody: true });
        continue;
      }
      blockIndent = -1;
    }
    if (indent === 0 && (/^---(?:\s|$)/.test(trimmed) || /^\.\.\.(?:\s|$)/.test(trimmed))) {
      if (cur.length > 0) { docs.push(cur); cur = []; }
      continue;
    }
    const text = stripYamlComment(raw).trim();
    if (!text) continue;
    cur.push({ line: lineNo, indent, raw, text, isBlockBody: false });
    const kv = splitMappingLine(text.startsWith('- ') ? text.slice(2).trimStart() : text);
    if (kv && /^[|>][+-]?\d*$/.test(kv.val)) blockIndent = indent;
  }
  if (cur.length > 0) docs.push(cur);
  return docs;
}

const isSeqText = (text) => text === '-' || /^-\s/.test(text);

function parseInlineOrBlock(lines, state, keyIndent, lineNo, inlineVal, depth) {
  if (/^[|>][+-]?\d*$/.test(inlineVal)) {
    const parts = [];
    while (state.i < lines.length && (lines[state.i].isBlockBody || lines[state.i].indent > keyIndent)) {
      parts.push(lines[state.i].raw);
      state.i += 1;
    }
    return { type: 'scalar', line: lineNo, raw: parts.join('\n'), value: parts.join('\n'), quoted: true };
  }
  if (inlineVal) {
    let buf = inlineVal;
    if ((buf[0] === '[' || buf[0] === '{') && flowBalance(buf) > 0) {
      while (state.i < lines.length && flowBalance(buf) > 0) {
        buf += ' ' + lines[state.i].text;
        state.i += 1;
      }
    }
    return parseFlow(buf, lineNo, depth + 1);
  }
  const next = lines[state.i];
  if (!next || depth >= MAX_YAML_DEPTH) return makeScalar('', lineNo);
  if (next.indent > keyIndent || (next.indent === keyIndent && isSeqText(next.text))) {
    return parseNode(lines, state, next.indent, depth + 1);
  }
  return makeScalar('', lineNo);
}

function parseMapInto(lines, state, mapIndent, mapNode, depth) {
  while (state.i < lines.length) {
    const cur = lines[state.i];
    if (cur.isBlockBody || cur.indent > mapIndent) { state.i += 1; continue; }
    if (cur.indent < mapIndent || isSeqText(cur.text)) break;
    const kv = splitMappingLine(cur.text);
    state.i += 1;
    if (!kv) continue;
    const valNode = parseInlineOrBlock(lines, state, cur.indent, cur.line, kv.val, depth);
    valNode.keyLine = cur.line;
    mapNode.map[kv.key] = valNode;
  }
  return mapNode;
}

function parseSeq(lines, state, seqIndent, depth) {
  const seqNode = { type: 'seq', line: lines[state.i].line, items: [] };
  while (state.i < lines.length) {
    const cur = lines[state.i];
    if (cur.isBlockBody) { state.i += 1; continue; }
    if (cur.indent !== seqIndent || !isSeqText(cur.text)) break;
    state.i += 1;
    const afterDash = cur.text.length === 1 ? '' : cur.text.slice(1);
    const contentIndent = cur.indent + 1 + (afterDash.length - afterDash.trimStart().length);
    const rest = afterDash.trim();
    if (!rest) {
      const next = lines[state.i];
      seqNode.items.push(next && next.indent > cur.indent && depth < MAX_YAML_DEPTH
        ? parseNode(lines, state, next.indent, depth + 1) : makeScalar('', cur.line));
    } else if (rest[0] === '[' || rest[0] === '{') {
      seqNode.items.push(parseInlineOrBlock(lines, state, cur.indent, cur.line, rest, depth));
    } else {
      const kv = splitMappingLine(rest);
      if (kv) {
        const itemMap = { type: 'map', line: cur.line, map: Object.create(null) };
        const valNode = parseInlineOrBlock(lines, state, contentIndent, cur.line, kv.val, depth + 1);
        valNode.keyLine = cur.line;
        itemMap.map[kv.key] = valNode;
        parseMapInto(lines, state, contentIndent, itemMap, depth + 1);
        seqNode.items.push(itemMap);
      } else {
        seqNode.items.push(makeScalar(rest, cur.line));
      }
    }
  }
  return seqNode;
}

function parseNode(lines, state, indent, depth) {
  const cur = lines[state.i];
  if (!cur) return makeScalar('', 1);
  if (isSeqText(cur.text)) return parseSeq(lines, state, indent, depth);
  return parseMapInto(lines, state, indent, { type: 'map', line: cur.line, map: Object.create(null) }, depth);
}

function parseYamlDocuments(source) {
  return splitYamlDocuments(source).map((docLines) => parseNode(docLines, { i: 0 }, docLines[0].indent, 0));
}

module.exports = { parseYamlDocuments, stripYamlComment };
