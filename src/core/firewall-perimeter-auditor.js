'use strict';
/**
 * Offline Cloud Firewall, Security-Group, NACL & Linux iptables/nftables Perimeter Auditor.
 * Deterministic AST/HCL & host-firewall verification, O_NOFOLLOW bounded reads,
 * four-state honesty (PASSED | BLOCKED | ADVISORY | NOT CHECKED), SARIF 2.1.0, and Ed25519 DSSE v1.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { maskHcl, matchDelim, lineIndex, evalHclExpr, skipString } = require('./ast-hcl-lexer');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const PKG_VERSION = require('../../package.json').version;

const PREDICATE_TYPE = 'https://gatetest.io/attestations/firewall-perimeter/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY || 0;
const MAX_FILE_BYTES = 1024 * 1024;
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SENSITIVE_ADMIN_PORTS = Object.freeze([22, 3389, 5432, 3306, 27017, 6379, 9200, 2375]);
const WORLD_CIDRS = new Set(['0.0.0.0/0', '::/0', '0/0', '*', 'internet', 'any']);
const ALL_PROTOS = new Set(['-1', 'all', '*', 'any']);
const TF_FW_TYPES = new Set(['aws_security_group', 'aws_security_group_rule', 'aws_vpc_security_group_ingress_rule', 'aws_vpc_security_group_egress_rule', 'aws_network_acl', 'aws_network_acl_rule', 'google_compute_firewall', 'azurerm_network_security_group', 'azurerm_network_security_rule']);
const TF_FW_HINT_RE = /\b(?:aws_security_group|aws_vpc_security_group_|aws_network_acl|google_compute_firewall|azurerm_network_security_)/;
const RULES = Object.freeze({
  'security:firewall-world-open-admin-port': Object.freeze({ severity: 'BLOCKING', cwe: 'CWE-284', remediation: 'Restrict sensitive admin/data port ingress to trusted private CIDRs or bastion ranges.' }),
  'security:firewall-world-open-all-ports': Object.freeze({ severity: 'BLOCKING', cwe: 'CWE-284', remediation: 'Replace wildcard/all-port public ingress with explicit least-privilege ports and CIDRs.' }),
  'security:firewall-unrestricted-egress': Object.freeze({ severity: 'ADVISORY', cwe: 'CWE-284', remediation: 'Scope egress rules to required destination CIDRs and ports for sovereign zero-egress control.' }),
  'security:firewall-missing-default-drop': Object.freeze({ severity: 'BLOCKING', cwe: 'CWE-276', remediation: 'Set the host firewall input chain default policy to DROP.' }),
});
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
const safeStrEq = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const decodeStrictB64 = (b64) => (typeof b64 === 'string' && b64.length > 0 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? (() => { const b = Buffer.from(b64, 'base64'); return b.toString('base64') === b64 ? b : null; })() : null);
const toArray = (v) => (v === undefined || v === null ? [] : (Array.isArray(v) ? v : [v]));
const isWorld = (v) => toArray(v).some((x) => typeof x === 'string' && WORLD_CIDRS.has(x.trim().toLowerCase()));
const isAllProto = (p) => p !== undefined && p !== null && ALL_PROTOS.has(String(p).trim().toLowerCase());
const attrVal = (attrs, ...names) => { for (const n of names) if (attrs[n] && attrs[n].value !== undefined) return attrs[n].value; return undefined; };
const addFinding = (findings, rule, file, line, resource, message) => { const m = RULES[rule]; findings.push({ rule, severity: m.severity, cwe: m.cwe, file, line: line || 1, resource, message, remediation: m.remediation }); };

function openNoFollow(targetPath, isDir, maxBytes = MAX_FILE_BYTES) {
  let fd;
  try { fd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW | (isDir ? O_DIRECTORY : 0)); } catch (err) {
    return { ok: false, code: (err && err.code) || 'ERR_OPEN', reason: err && (err.code === 'ELOOP' || err.code === 'EMLINK') ? 'symlink refused by O_NOFOLLOW' : `open failed: ${(err && (err.code || err.message)) || 'unknown'}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (isDir) return st.isDirectory() ? { ok: true, realPath: fs.realpathSync(targetPath) } : { ok: false, code: 'ENOTDIR', reason: 'not a directory' };
    if (!st.isFile()) return { ok: false, code: 'EINVAL', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `file exceeds ${maxBytes} byte ceiling` };
    return { ok: true, text: fs.readFileSync(fd, 'utf8'), size: st.size };
  } finally { fs.closeSync(fd); }
}
const readBoundedNoFollow = (filePath, maxBytes = MAX_FILE_BYTES) => openNoFollow(filePath, false, maxBytes);

function parsePortRanges(spec) {
  const ranges = [];
  for (const raw of toArray(spec)) for (const part of String(raw).split(',')) {
    const s = part.trim().toLowerCase(); if (!s) continue;
    if (s === '*' || s === 'any' || s === 'all') { ranges.push([0, 65535]); continue; }
    const m = /^(\d+)(?:\s*[:-]\s*(\d+))?$/.exec(s);
    if (m) { const a = Number(m[1]); const b = m[2] !== undefined ? Number(m[2]) : a; ranges.push([Math.min(a, b), Math.max(a, b)]); }
  }
  return ranges;
}

function evaluatePorts(ranges, allProto, findings, file, line, resource, direction) {
  const coversAll = allProto || ranges.some(([a, b]) => a <= 1 && b >= 65535);
  if (direction === 'egress') { if (coversAll) addFinding(findings, 'security:firewall-unrestricted-egress', file, line, resource, `${resource} allows unrestricted egress to world CIDR across all ports/protocols`); return; }
  if (coversAll) { addFinding(findings, 'security:firewall-world-open-all-ports', file, line, resource, `${resource} exposes all ports to public CIDR (0.0.0.0/0 or ::/0)`); return; }
  const hit = SENSITIVE_ADMIN_PORTS.filter((p) => ranges.some(([a, b]) => p >= a && p <= b));
  if (hit.length > 0) addFinding(findings, 'security:firewall-world-open-admin-port', file, line, resource, `${resource} exposes sensitive admin/data port(s) [${hit.join(', ')}] to public CIDR`);
}

function parseHclBody(code, start, end, lineAt, env) {
  const attrs = {}; const blocks = []; let i = start;
  while (i < end) {
    while (i < end && /\s/.test(code[i])) i += 1;
    if (i >= end) break;
    const idm = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(code.slice(i, Math.min(end, i + 96)));
    if (!idm) { i += 1; continue; }
    const key = idm[1]; const keyLine = lineAt(i); i += key.length;
    while (i < end && (code[i] === ' ' || code[i] === '\t')) i += 1;
    if (code[i] === '=') {
      i += 1; while (i < end && (code[i] === ' ' || code[i] === '\t')) i += 1;
      const valStart = i;
      if (code[i] === '[' || code[i] === '{' || code[i] === '(') { const close = matchDelim(code, i, code[i], code[i] === '[' ? ']' : (code[i] === '{' ? '}' : ')')); i = close < 0 || close >= end ? end : close + 1; }
      else if (code[i] === '"') { i = Math.min(end, skipString(code, i)); } else {
        while (i < end && code[i] !== '\n' && code[i] !== '\r') {
          if (code[i] === '"') { i = Math.min(end, skipString(code, i)); continue; }
          if (code[i] === '(' || code[i] === '[' || code[i] === '{') { const cl = matchDelim(code, i, code[i], code[i] === '(' ? ')' : (code[i] === '[' ? ']' : '}')); i = cl < 0 || cl >= end ? end : cl + 1; continue; }
          if ((code[i] === ' ' || code[i] === '\t') && /^[ \t]+[A-Za-z_][A-Za-z0-9_-]*[ \t]*=/.test(code.slice(i, Math.min(end, i + 96)))) break;
          i += 1;
        }
      }
      attrs[key] = { value: evalHclExpr(code.slice(valStart, i).trim(), env), line: keyLine }; continue;
    }
    const labels = [];
    while (i < end) { while (i < end && (code[i] === ' ' || code[i] === '\t')) i += 1; if (code[i] === '"') { const sEnd = Math.min(end, skipString(code, i)); labels.push(code.slice(i + 1, Math.max(i + 1, sEnd - 1))); i = sEnd; continue; } break; }
    if (code[i] === '{') { const close = matchDelim(code, i, '{', '}'); if (close < 0 || close >= end) break; const p = parseHclBody(code, i + 1, close, lineAt, env); blocks.push({ type: key, labels, line: keyLine, attrs: p.attrs, blocks: p.blocks }); i = close + 1; }
  }
  return { attrs, blocks };
}

function auditAwsRule(attrs, line, label, direction, findings) {
  if (String(attrVal(attrs, 'rule_action', 'action') || 'allow').toLowerCase() === 'deny') return;
  if (!isWorld(['cidr_blocks', 'ipv6_cidr_blocks', 'cidr_ipv4', 'cidr_ipv6', 'cidr_block', 'ipv6_cidr_block'].flatMap((k) => toArray(attrVal(attrs, k))))) return;
  const proto = attrVal(attrs, 'protocol', 'ip_protocol'); const fromP = attrVal(attrs, 'from_port'); const toP = attrVal(attrs, 'to_port');
  const ranges = fromP !== undefined && toP !== undefined ? [[Math.min(Number(fromP), Number(toP)), Math.max(Number(fromP), Number(toP))]] : (fromP !== undefined ? [[Number(fromP), Number(fromP)]] : []);
  evaluatePorts(ranges, isAllProto(proto) || (ranges.length === 0 && proto !== undefined), findings, label.file, line, label.res, direction);
}

function auditAzureRule(attrs, line, label, findings) {
  if (String(attrVal(attrs, 'access') || 'Allow').toLowerCase() !== 'allow') return;
  const dir = String(attrVal(attrs, 'direction') || 'Inbound').toLowerCase() === 'outbound' ? 'egress' : 'ingress';
  const keys = dir === 'ingress' ? ['source_address_prefix', 'source_address_prefixes'] : ['destination_address_prefix', 'destination_address_prefixes'];
  if (!isWorld(keys.flatMap((k) => toArray(attrVal(attrs, k))))) return;
  const ranges = parsePortRanges([...toArray(attrVal(attrs, 'destination_port_range')), ...toArray(attrVal(attrs, 'destination_port_ranges'))]);
  evaluatePorts(ranges, ranges.length === 0 && isAllProto(attrVal(attrs, 'protocol')), findings, label.file, line, label.res, dir);
}

function auditTerraformFile(rel, text, findings, summary) {
  if (!TF_FW_HINT_RE.test(text)) return false;
  const { code } = maskHcl(text); const lineAt = lineIndex(text); const env = { locals: new Map(), variables: new Map() };
  const top = parseHclBody(code, 0, code.length, lineAt, env);
  for (const b of top.blocks) {
    if (b.type === 'locals') for (const [k, v] of Object.entries(b.attrs)) env.locals.set(k, v.value);
    if (b.type === 'variable' && b.labels[0] && b.attrs.default) env.variables.set(b.labels[0], b.attrs.default.value);
  }
  const parsed = env.locals.size || env.variables.size ? parseHclBody(code, 0, code.length, lineAt, env) : top;
  let matched = false;
  for (const res of parsed.blocks) {
    if (res.type !== 'resource' || res.labels.length < 2 || !TF_FW_TYPES.has(res.labels[0])) continue;
    matched = true; const [rType, rName] = res.labels; const label = { file: rel, res: `${rType}.${rName}` };
    if (rType === 'aws_security_group' || rType === 'aws_network_acl') {
      for (const sub of res.blocks) if (sub.type === 'ingress' || sub.type === 'egress') { summary.terraformRules += 1; auditAwsRule(sub.attrs, sub.line, label, sub.type, findings); }
    } else if (rType.startsWith('aws_')) {
      summary.terraformRules += 1;
      const isEg = rType.includes('egress') || String(attrVal(res.attrs, 'type') || '').toLowerCase() === 'egress' || attrVal(res.attrs, 'egress') === true;
      auditAwsRule(res.attrs, res.line, label, isEg ? 'egress' : 'ingress', findings);
    } else if (rType === 'google_compute_firewall') {
      if (attrVal(res.attrs, 'disabled') === true) continue;
      const dir = String(attrVal(res.attrs, 'direction') || 'INGRESS').toLowerCase() === 'egress' ? 'egress' : 'ingress';
      const cidrs = attrVal(res.attrs, dir === 'ingress' ? 'source_ranges' : 'destination_ranges');
      for (const allow of res.blocks.filter((b) => b.type === 'allow')) {
        summary.terraformRules += 1; if (!isWorld(cidrs)) continue;
        const ranges = parsePortRanges(attrVal(allow.attrs, 'ports'));
        evaluatePorts(ranges, isAllProto(attrVal(allow.attrs, 'protocol')) || ranges.length === 0, findings, rel, allow.line, label.res, dir);
      }
    } else if (rType === 'azurerm_network_security_group') {
      for (const sr of res.blocks.filter((b) => b.type === 'security_rule')) { summary.terraformRules += 1; auditAzureRule(sr.attrs, sr.line, label, findings); }
    } else { summary.terraformRules += 1; auditAzureRule(res.attrs, res.line, label, findings); }
  }
  return matched;
}

function auditIptables(rel, text, findings, summary) {
  summary.hostFirewalls += 1; const lines = text.split(/\r?\n/); let table = 'filter';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/#.*$/, '').trim(); if (!line) continue;
    if (line.startsWith('*')) { table = line.slice(1).trim().toLowerCase(); continue; }
    if (table !== 'filter') continue;
    if (/^:INPUT\s+ACCEPT\b/i.test(line) || /\b-P\s+INPUT\s+ACCEPT\b/i.test(line)) { addFinding(findings, 'security:firewall-missing-default-drop', rel, i + 1, 'iptables:INPUT', 'iptables INPUT chain uses ACCEPT default policy instead of DROP'); continue; }
    const chainM = /(?:^|\s)-(?:A|I)\s+(INPUT|OUTPUT)\b/i.exec(line);
    if (!chainM || !/(?:^|\s)-j\s+ACCEPT\b/i.test(line) || /(?:^|\s)-[io]\s+lo\b/i.test(line) || /\b(?:ESTABLISHED|RELATED)\b/i.test(line)) continue;
    const dir = chainM[1].toUpperCase() === 'OUTPUT' ? 'egress' : 'ingress';
    const protoM = /(?:^|\s)-p\s+(\S+)/i.exec(line); const proto = protoM ? protoM[1].toLowerCase() : 'all';
    if (proto === 'icmp' || proto === 'icmpv6') continue;
    const addrM = (dir === 'ingress' ? /(?:^|\s)(?:-s|--source)\s+(\S+)/i : /(?:^|\s)(?:-d|--destination)\s+(\S+)/i).exec(line);
    if (addrM && !WORLD_CIDRS.has(addrM[1].toLowerCase())) continue;
    const portM = /(?:^|\s)--dports?\s+(\S+)/i.exec(line); const ranges = portM ? parsePortRanges(portM[1]) : [];
    evaluatePorts(ranges, ranges.length === 0 && (dir === 'ingress' || isAllProto(proto)), findings, rel, i + 1, `iptables:${chainM[1].toUpperCase()}`, dir);
  }
}

function auditNftables(rel, text, findings, summary) {
  summary.hostFirewalls += 1; const lines = text.split(/\r?\n/); let chainDir = null; let chainDepth = 0; let depth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/#.*$/, '').trim(); if (!line) continue;
    const chM = /\bchain\s+([A-Za-z0-9_-]+)\s*\{/.exec(line);
    if (chM) { const nm = chM[1].toLowerCase(); chainDir = nm.includes('output') ? 'egress' : (nm.includes('input') ? 'ingress' : null); chainDepth = depth + 1; }
    if (/\btype\s+filter\s+hook\s+input\b/i.test(line)) {
      chainDir = 'ingress';
      if (/\bpolicy\s+accept\b/i.test(line) || !/\bpolicy\s+(?:drop|reject)\b/i.test(line)) addFinding(findings, 'security:firewall-missing-default-drop', rel, i + 1, 'nftables:input', 'nftables input hook lacks default policy drop');
    } else if (/\btype\s+filter\s+hook\s+output\b/i.test(line)) { chainDir = 'egress'; } else if (chainDir && /\baccept\b/i.test(line) && !/\bpolicy\s+accept\b/i.test(line) && !/\b(?:iif|iifname|oif|oifname)\s+"?lo"?\b/i.test(line) && !/\bct\s+state\b/i.test(line) && !/\bicmpv?6?\b/i.test(line)) {
      const addrM = (chainDir === 'ingress' ? /\bip6?\s+saddr\s+(\S+)/i : /\bip6?\s+daddr\s+(\S+)/i).exec(line);
      if (!addrM || WORLD_CIDRS.has(addrM[1].toLowerCase())) {
        const dpSet = /\bdport\s*\{\s*([^}]+)\}/.exec(line); const dpOne = /\bdport\s+(\d+(?:-\d+)?)/.exec(line);
        const ranges = dpSet ? parsePortRanges(dpSet[1]) : (dpOne ? parsePortRanges(dpOne[1]) : []);
        evaluatePorts(ranges, ranges.length === 0, findings, rel, i + 1, `nftables:${chainDir}`, chainDir);
      }
    }
    for (const ch of line) { if (ch === '{') depth += 1; else if (ch === '}') depth = Math.max(0, depth - 1); }
    if (chainDir && depth < chainDepth) chainDir = null;
  }
}

function auditJsonPolicy(rel, text, findings, summary, notChecked) {
  let doc; try { doc = JSON.parse(text); } catch (err) { notChecked.push({ file: rel, reason: `invalid JSON: ${err.message}` }); return false; }
  summary.jsonPolicies += 1;
  if (doc && typeof doc === 'object' && String(doc.defaultInputPolicy || doc.defaultPolicy || '').toUpperCase() === 'ACCEPT') addFinding(findings, 'security:firewall-missing-default-drop', rel, 1, 'json-firewall:default', 'JSON firewall policy specifies ACCEPT default input policy');
  const rules = Array.isArray(doc) ? doc : [...toArray(doc && doc.rules), ...toArray(doc && doc.securityRules), ...toArray(doc && doc.firewallRules), ...toArray(doc && doc.ingress).map((r) => ({ ...r, direction: 'ingress' })), ...toArray(doc && doc.egress).map((r) => ({ ...r, direction: 'egress' }))];
  for (let idx = 0; idx < rules.length; idx += 1) {
    const r = rules[idx]; if (!r || typeof r !== 'object') continue;
    const action = String(r.action || r.access || 'allow').toLowerCase(); if (action !== 'allow' && action !== 'accept') continue;
    const dir = /egress|out/i.test(String(r.direction || r.type || 'ingress')) ? 'egress' : 'ingress';
    if (!isWorld(dir === 'ingress' ? (r.source || r.cidr || r.cidrs || r.sourceRanges) : (r.destination || r.cidr || r.cidrs || r.destinationRanges))) continue;
    const ranges = r.fromPort !== undefined && r.toPort !== undefined ? [[Number(r.fromPort), Number(r.toPort)]] : parsePortRanges(r.ports !== undefined ? r.ports : r.port);
    evaluatePorts(ranges, isAllProto(r.protocol) || ranges.length === 0, findings, rel, idx + 1, r.name || `json-rule[${idx}]`, dir);
  }
  return true;
}

function classifyFile(baseName) {
  const l = baseName.toLowerCase();
  if (l.endsWith('.tf')) return 'tf';
  if (/^iptables.*\.rules$/.test(l) || l === 'rules.v4' || l === 'rules.v6') return 'iptables';
  if (/^nftables.*\.conf$/.test(l) || l.endsWith('.nft')) return 'nftables';
  return l.includes('firewall') && l.endsWith('.json') ? 'json' : null;
}

function processMatchedFile(abs, rel, kind, state) {
  const rd = readBoundedNoFollow(abs, MAX_FILE_BYTES);
  if (!rd.ok) { state.notChecked.push({ file: rel, reason: rd.reason }); return; }
  if (kind === 'tf') { if (auditTerraformFile(rel, rd.text, state.findings, state.summary)) state.summary.filesAudited += 1; }
  else if (kind === 'iptables') { auditIptables(rel, rd.text, state.findings, state.summary); state.summary.filesAudited += 1; }
  else if (kind === 'nftables') { auditNftables(rel, rd.text, state.findings, state.summary); state.summary.filesAudited += 1; }
  else if (kind === 'json') { if (auditJsonPolicy(rel, rd.text, state.findings, state.summary, state.notChecked)) state.summary.filesAudited += 1; }
}

function auditFirewallPerimeter(targetPath, opts = {}) {
  const state = { findings: [], notChecked: [], summary: { filesAudited: 0, terraformRules: 0, hostFirewalls: 0, jsonPolicies: 0, blocking: 0, advisory: 0 } };
  const resolved = path.resolve(String(targetPath || '.'));
  let lst; try { lst = fs.lstatSync(resolved); } catch (err) { state.notChecked.push({ file: '.', reason: `target inaccessible: ${(err && (err.code || err.message)) || 'unknown'}` }); return finalizeReport(resolved, state, opts); }
  if (lst.isSymbolicLink()) { state.notChecked.push({ file: '.', reason: 'symlink refused by O_NOFOLLOW' }); return finalizeReport(resolved, state, opts); }
  if (lst.isFile()) { const k = classifyFile(path.basename(resolved)); if (k) processMatchedFile(resolved, path.basename(resolved), k, state); return finalizeReport(resolved, state, opts); }
  const rootOpen = openNoFollow(resolved, true);
  if (!rootOpen.ok) { state.notChecked.push({ file: '.', reason: rootOpen.reason }); return finalizeReport(resolved, state, opts); }
  const walk = (dir, ancestors) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))) {
      const rel = [...ancestors, ent.name].join('/'); const abs = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) { state.notChecked.push({ file: rel, reason: 'symlink refused by O_NOFOLLOW' }); continue; }
      if (ent.isDirectory()) {
        if (isExcludedDirAt(ancestors, ent.name) || isAuditNonProdDir(ancestors, ent.name)) continue;
        const sub = openNoFollow(abs, true);
        if (!sub.ok || !isContained(rootOpen.realPath, sub.realPath)) { state.notChecked.push({ file: rel, reason: sub.ok ? 'directory escapes root' : sub.reason }); continue; }
        walk(sub.realPath, [...ancestors, ent.name]); continue;
      }
      if (ent.isFile()) { const k = classifyFile(ent.name); if (k) processMatchedFile(abs, rel, k, state); }
    }
  };
  walk(rootOpen.realPath, []);
  return finalizeReport(rootOpen.realPath, state, opts);
}

function finalizeReport(target, state, opts) {
  state.findings.sort((a, b) => `${a.file}|${a.line}|${a.rule}|${a.resource}`.localeCompare(`${b.file}|${b.line}|${b.rule}|${b.resource}`));
  state.notChecked.sort((a, b) => `${a.file}|${a.reason}`.localeCompare(`${b.file}|${b.reason}`));
  state.summary.blocking = state.findings.filter((f) => f.severity === 'BLOCKING').length;
  state.summary.advisory = state.findings.filter((f) => f.severity === 'ADVISORY').length;
  const status = state.summary.filesAudited === 0 ? 'NOT CHECKED' : (state.summary.blocking > 0 ? 'BLOCKED' : (state.summary.advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const digestSha256 = sha256(canonicalJson({ predicateType: PREDICATE_TYPE, status, summary: state.summary, findings: state.findings, notChecked: state.notChecked }));
  const report = { schemaVersion: 1, predicateType: PREDICATE_TYPE, target, status, summary: state.summary, findings: state.findings, notChecked: state.notChecked, digestSha256, dsse: null };
  if (opts && opts.privateKeyPem) report.dsse = signDsse(report, opts.privateKeyPem);
  return report;
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# GateTest Sovereign Firewall Perimeter Audit',
    `- **Status:** \`${report.status}\` | **Files Audited:** ${s.filesAudited} | **Terraform Rules:** ${s.terraformRules} | **Host Firewalls:** ${s.hostFirewalls} | **JSON Policies:** ${s.jsonPolicies}`,
    `- **Blocking:** ${s.blocking} | **Advisory:** ${s.advisory} | **Digest (SHA-256):** \`${report.digestSha256}\``,
    ...(report.findings.length ? ['', '## Findings', ...report.findings.map((f) => `- [${f.severity}] \`${f.rule}\` (${f.cwe}) at \`${f.file}:${f.line}\` — ${f.message}`)] : []),
    ...(report.notChecked.length ? ['', '## Not Checked', ...report.notChecked.map((n) => `- \`${n.file}\`: ${n.reason}`)] : []),
  ];
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const rules = Object.entries(RULES).sort((a, b) => a[0].localeCompare(b[0])).map(([ruleKey, m]) => ({ id: ruleKey, shortDescription: { text: m.remediation }, defaultConfiguration: { level: m.severity === 'BLOCKING' ? 'error' : 'warning' }, properties: { cwe: m.cwe } }));
  const results = (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: String(f.file || '').replace(/\\/g, '/') }, region: { startLine: Math.max(1, Number(f.line) || 1) } } }] }));
  return { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0', runs: [{ tool: { driver: { name: 'GateTest Firewall Perimeter Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules } }, results, properties: { status: report.status, summary: report.summary } }] };
}

function signDsse(report, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: path.basename(report.target || 'perimeter') || 'perimeter', digest: { sha256: report.digestSha256 } }], predicateType: PREDICATE_TYPE, predicate: { status: report.status, summary: report.summary, findings: report.findings, notChecked: report.notChecked, digestSha256: report.digestSha256 } };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ valid: false, ok: false, reason });
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || !publicKeyPem) return fail('Invalid DSSE envelope or missing public key');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType ${envelope.payloadType}`);
  const payloadBuf = decodeStrictB64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Invalid DSSE payload or missing signatures');
  let pubKey; let expectedKeyId;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); expectedKeyId = keyIdForPublicKey(pubKey); } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const sigOk = envelope.signatures.some((s) => s && typeof s === 'object' && safeStrEq(s.keyid, expectedKeyId) && (() => { const sb = decodeStrictB64(s.sig); return Boolean(sb && sb.length === 64 && crypto.verify(null, pae, pubKey, sb)); })());
  if (!sigOk) return fail('Ed25519 DSSE signature verification failed');
  let st; try { st = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  const p = st && st.predicate;
  if (!st || st._type !== IN_TOTO_STATEMENT_TYPE || st.predicateType !== PREDICATE_TYPE || !p || !VALID_STATUSES.has(p.status)) return fail('Invalid in-toto statement structure');
  const recomputed = sha256(canonicalJson({ predicateType: PREDICATE_TYPE, status: p.status, summary: p.summary, findings: p.findings, notChecked: p.notChecked }));
  const subjSha = Array.isArray(st.subject) && st.subject[0] && st.subject[0].digest && st.subject[0].digest.sha256;
  if (!safeStrEq(recomputed, p.digestSha256) || !safeStrEq(recomputed, subjSha)) return fail('Perimeter audit digest mismatch');
  return { valid: true, ok: true, keyId: expectedKeyId, status: p.status, digestSha256: recomputed, statement: st };
}

module.exports = { PREDICATE_TYPE, RULES, SENSITIVE_ADMIN_PORTS, readBoundedNoFollow, auditFirewallPerimeter, formatMarkdown, formatSarif, signDsse, verifyDsse };
