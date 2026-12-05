'use strict';

/**
 * Iterative Linear-Time HCL & Terraform JSON AST Parser and Analyzer.
 *
 * Parses Terraform (`.tf`, `.tfvars`, `.hcl`, `.tf.json`) into structured
 * resource/data/locals/variable blocks with O(n) worst-case runtime even on
 * hostile inputs. Evaluates `locals` and `variable` defaults, `jsonencode()`
 * IAM policies per-statement, IPv4/IPv6 security group ingress rules, and
 * modern `aws_vpc_security_group_ingress_rule` resources.
 */

const {
  skipString,
  heredocEnd,
  maskHcl,
  matchDelim,
  lineIndex,
  evalHclExpr,
} = require('./ast-hcl-lexer');

/**
 * Scan the end offset of an HCL attribute value expression starting at `start`.
 */
function scanExpressionEnd(code, docs, start, limit) {
  if (start >= limit) return start;
  const ch = code[start];

  if (ch === '<') {
    const hd = /^<<-?([A-Za-z_]\w*)[ \t]*\r?\n/.exec(docs.slice(start, Math.min(limit, start + 80)));
    if (hd) {
      const end = heredocEnd(docs, start + hd[0].length, hd[1]);
      return Math.min(limit, end.next);
    }
  }
  if (ch === '"') return Math.min(limit, skipString(code, start));
  if (ch === '[') {
    const close = matchDelim(code, start, '[', ']');
    return close >= 0 && close < limit ? close + 1 : limit;
  }
  if (ch === '{') {
    const close = matchDelim(code, start, '{', '}');
    return close >= 0 && close < limit ? close + 1 : limit;
  }

  let j = start;
  while (j < limit) {
    const c = code[j];
    if (c === '\n' || c === '\r') break;
    if (c === '"') { j = skipString(code, j); continue; }
    if (c === '(' || c === '[' || c === '{') {
      const closeCh = c === '(' ? ')' : (c === '[' ? ']' : '}');
      const close = matchDelim(code, j, c, closeCh);
      if (close < 0 || close >= limit) return limit;
      j = close + 1;
      continue;
    }
    if (j > start && /\s/.test(c)) {
      let peek = j;
      while (peek < limit && /[ \t]/.test(code[peek])) peek += 1;
      if (/^[A-Za-z_][A-Za-z0-9_-]*[ \t]*(?:=(?!=)|\{)/.test(code.slice(peek, Math.min(limit, peek + 64)))) {
        return j;
      }
    }
    j += 1;
  }
  return j;
}

/**
 * Parse direct attributes (`key = expr`) and direct nested blocks
 * (`kind ["label"] { ... }`) of an HCL block body slice `[start, end)`.
 */
function parseBlockBody(code, docs, start, end, lineAt) {
  const attrs = new Map();
  const blocks = [];
  let i = start;

  while (i < end) {
    while (i < end && /[\s,]/.test(code[i])) i += 1;
    if (i >= end) break;

    const identMatch = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(code.slice(i, Math.min(end, i + 128)));
    if (!identMatch) {
      if (code[i] === '"') { i = skipString(code, i); continue; }
      i += 1;
      continue;
    }

    const key = identMatch[1];
    const keyLine = lineAt(i);
    let cursor = i + key.length;
    while (cursor < end && /[ \t]/.test(code[cursor])) cursor += 1;

    if (cursor < end && code[cursor] === '=' && code[cursor + 1] !== '=') {
      cursor += 1;
      while (cursor < end && /[ \t]/.test(code[cursor])) cursor += 1;
      const exprEnd = scanExpressionEnd(code, docs, cursor, end);
      attrs.set(key, {
        key,
        line: keyLine,
        raw: code.slice(cursor, exprEnd).trim(),
        docRaw: docs.slice(cursor, exprEnd).trim(),
      });
      i = exprEnd;
      continue;
    }

    const labels = [];
    let scan = cursor;
    let openBrace = -1;
    while (scan < end) {
      while (scan < end && /[ \t]/.test(code[scan])) scan += 1;
      if (scan < end && code[scan] === '"') {
        const strEnd = skipString(code, scan);
        labels.push(code.slice(scan + 1, Math.max(scan + 1, strEnd - 1)));
        scan = strEnd;
      } else if (scan < end && code[scan] === '{') {
        openBrace = scan;
        break;
      } else {
        break;
      }
    }

    if (openBrace >= 0) {
      const closeBrace = matchDelim(code, openBrace, '{', '}');
      if (closeBrace < 0 || closeBrace > end) break;
      const inner = parseBlockBody(code, docs, openBrace + 1, closeBrace, lineAt);
      blocks.push({
        kind: key,
        labels,
        startLine: keyLine,
        endLine: lineAt(closeBrace),
        attrs: inner.attrs,
        blocks: inner.blocks,
        rawBody: code.slice(openBrace + 1, closeBrace),
        docBody: docs.slice(openBrace + 1, closeBrace),
      });
      i = closeBrace + 1;
      continue;
    }

    i = cursor;
  }

  return { attrs, blocks };
}

/**
 * Parse a Terraform `.tf` / `.hcl` / `.tfvars` or `.tf.json` file into AST.
 */
const isIdentStart = (ch) => ch !== undefined && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_');

function parseTerraformAst(content, isJson = false) {
  if (isJson) return parseTerraformJsonAst(content);

  const masked = maskHcl(content);
  const { code, docs } = masked;
  const lineAt = lineIndex(code);
  const resources = [];
  const dataBlocks = [];
  const allBlocks = [];
  const rawLocals = [];
  const rawVars = [];
  const rawProviders = [];

  const TOP_RE = /(resource|data|variable|locals|terraform|provider|module)\b/y;
  let i = 0;
  while (i < code.length) {
    if (code[i] === '"') { i = skipString(code, i); continue; }
    const ch = code[i];
    if ((ch === 'r' || ch === 'd' || ch === 'v' || ch === 'l' || ch === 't' || ch === 'p' || ch === 'm') && !/[\w-]/.test(code[i - 1] || ' ')) {
      TOP_RE.lastIndex = i;
      const kw = TOP_RE.exec(code);
      if (kw) {
        const kind = kw[1];
        let scan = i + kind.length;
        const labels = [];
        let openBrace = -1;
        while (scan < code.length) {
          while (scan < code.length && /[ \t]/.test(code[scan])) scan += 1;
          if (code[scan] === '"') {
            const strEnd = skipString(code, scan);
            labels.push(code.slice(scan + 1, Math.max(scan + 1, strEnd - 1)));
            scan = strEnd;
          } else if (code[scan] === '{') {
            openBrace = scan;
            break;
          } else if (isIdentStart(code[scan])) {
            // HCL allows bare-identifier labels: `resource azurerm_x "name" {` (TerraGoat).
            let end = scan + 1;
            while (end < code.length && /[A-Za-z0-9_-]/.test(code[end])) end += 1;
            labels.push(code.slice(scan, end));
            scan = end;
          } else {
            break;
          }
        }
        if (openBrace >= 0) {
          const closeBrace = matchDelim(code, openBrace, '{', '}');
          if (closeBrace < 0) break;
          const startLine = lineAt(i);
          const openLine = lineAt(openBrace);
          const endLine = lineAt(closeBrace);
          const inner = parseBlockBody(code, docs, openBrace + 1, closeBrace, lineAt);
          const docBody = docs.slice(openBrace + 1, closeBrace);
          allBlocks.push({
            type: kind,
            labels,
            startLine,
            endLine,
            attrs: inner.attrs,
            blocks: inner.blocks,
            docBody,
          });
          if (kind === 'resource' && labels.length >= 2) {
            resources.push({
              type: labels[0],
              name: labels[1],
              startLine,
              attrs: inner.attrs,
              blocks: inner.blocks,
              bodyLines: code.slice(openBrace + 1, closeBrace).split(/\r?\n/).map((line, k) => ({ line, lineNo: openLine + k })),
              docBody,
            });
          } else if (kind === 'data' && labels.length >= 2) {
            dataBlocks.push({
              type: labels[0],
              name: labels[1],
              startLine,
              attrs: inner.attrs,
              blocks: inner.blocks,
              docBody,
            });
          } else if (kind === 'terraform') {
            for (const b of inner.blocks) if (b.kind === 'required_providers') rawProviders.push(b.attrs);
          } else if (kind === 'locals') {
            rawLocals.push(inner.attrs);
          } else if (kind === 'variable' && labels.length >= 1) {
            rawVars.push({ name: labels[0], attrs: inner.attrs });
          }
          i = closeBrace + 1;
          continue;
        }
      }
    }
    i += 1;
  }

  const env = { locals: new Map(), variables: new Map() };
  for (const v of rawVars) {
    const def = v.attrs.get('default');
    if (def) {
      const val = evalHclExpr(def.docRaw, env);
      if (val !== undefined) env.variables.set(v.name, val);
    }
  }
  for (const lMap of rawLocals) {
    for (const [k, entry] of lMap) {
      const val = evalHclExpr(entry.docRaw, env);
      if (val !== undefined) env.locals.set(k, val);
    }
  }

  return { resources, dataBlocks, allBlocks, env, masked, requiredProviders: collectProviderVersions(rawProviders, env) };
}

/**
 * `terraform { required_providers { name = { version = "..." } } }` as Map(name -> [constraint]).
 * A provider with no resolvable `version` string is absent from the map (unknown).
 */
function collectProviderVersions(rawProviders, env) {
  const out = new Map();
  for (const attrs of rawProviders) {
    for (const [name, entry] of attrs) {
      const val = evalHclExpr(entry.docRaw, env);
      const version = typeof val === 'string' ? val : (val && typeof val === 'object' ? val.version : undefined);
      if (typeof version === 'string') out.set(name, (out.get(name) || []).concat(version));
    }
  }
  return out;
}

function parseTerraformJsonAst(content) {
  const empty = { resources: [], dataBlocks: [], allBlocks: [], requiredProviders: new Map(), env: { locals: new Map(), variables: new Map() }, masked: { code: content, docs: content } };
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    return err ? empty : empty;
  }
  if (!parsed || typeof parsed !== 'object') return empty;

  const env = { locals: new Map(), variables: new Map() };
  if (parsed.variable && typeof parsed.variable === 'object') {
    for (const [k, cfg] of Object.entries(parsed.variable)) {
      if (cfg && typeof cfg === 'object' && 'default' in cfg) env.variables.set(k, cfg.default);
    }
  }
  const localGroups = Array.isArray(parsed.locals) ? parsed.locals : (parsed.locals ? [parsed.locals] : []);
  for (const g of localGroups) {
    if (g && typeof g === 'object') {
      for (const [k, v] of Object.entries(g)) env.locals.set(k, v);
    }
  }

  const toNode = (type, name, cfg) => {
    const attrs = new Map();
    const blocks = [];
    if (cfg && typeof cfg === 'object') {
      for (const [k, v] of Object.entries(cfg)) {
        if (k === 'ingress' || k === 'egress') {
          const list = Array.isArray(v) ? v : [v];
          for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const bAttrs = new Map();
            for (const [bk, bv] of Object.entries(item)) {
              bAttrs.set(bk, { key: bk, line: 1, raw: JSON.stringify(bv), docRaw: JSON.stringify(bv), jsonValue: bv });
            }
            blocks.push({ kind: k, labels: [], startLine: 1, attrs: bAttrs, blocks: [], rawBody: JSON.stringify(item), docBody: JSON.stringify(item) });
          }
        } else {
          const raw = JSON.stringify(v);
          attrs.set(k, { key: k, line: 1, raw, docRaw: raw, jsonValue: v });
        }
      }
    }
    const serialized = JSON.stringify(cfg || {});
    return { type, name, startLine: 1, attrs, blocks, bodyLines: [{ line: serialized, lineNo: 1 }], docBody: serialized };
  };

  const resources = [];
  const resGroups = Array.isArray(parsed.resource) ? parsed.resource : (parsed.resource ? [parsed.resource] : []);
  for (const g of resGroups) {
    if (!g || typeof g !== 'object') continue;
    for (const [type, named] of Object.entries(g)) {
      if (!named || typeof named !== 'object') continue;
      for (const [name, cfg] of Object.entries(named)) resources.push(toNode(type, name, cfg));
    }
  }

  const allBlocks = resources.map((r) => ({
    type: 'resource', labels: [r.type, r.name], startLine: r.startLine, endLine: r.startLine,
    attrs: r.attrs, blocks: r.blocks, docBody: r.docBody,
  }));
  return { resources, dataBlocks: [], allBlocks, requiredProviders: new Map(), env, masked: { code: content, docs: content } };
}

function getAttrValue(node, key, env) {
  const entry = node.attrs.get(key);
  if (!entry) return { found: false, value: undefined, line: node.startLine };
  if ('jsonValue' in entry) return { found: true, value: entry.jsonValue, line: entry.line };
  return { found: true, value: evalHclExpr(entry.docRaw, env), line: entry.line };
}

function isWildcardPrincipal(principal) {
  if (principal === '*') return true;
  if (principal && typeof principal === 'object') {
    for (const val of Object.values(principal)) {
      if (val === '*') return true;
      if (Array.isArray(val) && val.includes('*')) return true;
    }
  }
  return false;
}

/**
 * Evaluate IAM policy statements on a resource (`policy` / `assume_role_policy`)
 * across `jsonencode({...})`, JSON heredocs, and `.tf.json`.
 */
function hasWildcardAllowStatement(res, env) {
  const policyAttr = res.attrs.get('policy') || res.attrs.get('assume_role_policy');
  if (!policyAttr) return false;

  let doc = 'jsonValue' in policyAttr ? policyAttr.jsonValue : evalHclExpr(policyAttr.docRaw, env);
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch (err) {
      doc = err ? null : null;
    }
  }

  if (doc && typeof doc === 'object' && doc.Statement) {
    const stmts = Array.isArray(doc.Statement) ? doc.Statement : [doc.Statement];
    return stmts.some((s) => s && typeof s === 'object'
      && String(s.Effect || '').toLowerCase() === 'allow'
      && isWildcardPrincipal(s.Principal));
  }

  const raw = policyAttr.docRaw || '';
  return /"Effect"\s*:\s*"Allow"/.test(raw)
    && (/"Principal"\s*:\s*"\*"/.test(raw) || /"Principal"\s*:\s*\{\s*"[^"]+"\s*:\s*"\*"/.test(raw));
}

function isWorldCidr(val) {
  if (typeof val === 'string') return val === '0.0.0.0/0' || val === '::/0';
  if (Array.isArray(val)) return val.some((c) => c === '0.0.0.0/0' || c === '::/0');
  return false;
}

module.exports = {
  parseTerraformAst,
  getAttrValue,
  evalHclExpr,
  hasWildcardAllowStatement,
  isWorldCidr,
  maskHcl,
};
