'use strict';

/**
 * Per-Agent MCP & Tool Diet Auditor and Context-Savings Estimator (GT-F.139).
 * Enforces minimal tool surfaces per role, flags browser/mail/media MCP servers
 * and forbidden merge tools, and reports three-state honesty (passed/blocked/not_checked).
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TOKENS_PER_TOOL = 180;

const DISALLOWED_MCP_SERVERS = Object.freeze(new Set([
  'playwright', 'chrome-devtools', 'chrome_devtools', 'puppeteer', 'browser',
  'browserbase', 'selenium', 'mail', 'gmail', 'email', 'outlook', 'imap',
  'smtp', 'slack', 'media', 'image-generator', 'image_generator', 'audio',
  'video', 'figma', 'canvas',
]));

const WRITE_TOOLS = Object.freeze(new Set([
  'write', 'edit', 'multiedit', 'notebookedit', 'bash-write', 'bash_write',
  'bashwrite', 'write_file', 'edit_file', 'delete_file', 'apply_patch',
  'str_replace_editor', 'create_file',
]));

const FORBIDDEN_MERGE_TOOLS = Object.freeze(new Set([
  'merjax_merge_pr', 'merjax_arm_auto_merge', 'merjax_approve_pr',
  'merjax_release_hold', 'merjax_submit_review', 'github_merge_pull_request',
  'gh_pr_merge', 'merge_pull_request', 'approve_pull_request', 'arm_auto_merge',
]));

const MAX_TOOLS_BY_ROLE = Object.freeze({ scout: 5, reviewer: 5, builder: 8, marketer: 8, orchestrator: 12, unknown: 10 });
const LIST_FIELD_KEYS = Object.freeze(new Set(['tools', 'mcpservers', 'mcp_servers', 'disallowedtools', 'disallowed_tools']));

function stripQuotes(value) {
  const s = String(value || '').trim();
  const quoted = (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"));
  return s.length >= 2 && quoted ? s.slice(1, -1).trim() : s;
}

function parseInlineList(raw) {
  const trimmed = String(raw || '').trim();
  const startsBracket = trimmed.startsWith('[');
  if (startsBracket !== trimmed.endsWith(']')) return null;
  const inner = startsBracket ? trimmed.slice(1, -1).trim() : trimmed;
  return inner ? inner.split(',').map(stripQuotes).filter(Boolean) : [];
}

function extractFrontmatter(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return { status: 'missing_frontmatter', error: 'empty or non-string markdown' };
  const clean = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
  const lines = clean.split(/\r?\n/);
  if (lines[0].trim() !== '---') return { status: 'missing_frontmatter', error: 'missing opening frontmatter delimiter' };
  const closeIdx = lines.findIndex((line, idx) => idx > 0 && line.trim() === '---');
  if (closeIdx === -1) return { status: 'unparseable_frontmatter', error: 'unclosed frontmatter block' };
  return { status: 'ok', lines: lines.slice(1, closeIdx), body: lines.slice(closeIdx + 1).join('\n') };
}

function parseFrontmatterLines(lines) {
  const fields = {};
  let activeListKey = null;
  let mapIndent = -1;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent > 0 && activeListKey) {
      if (trimmed.startsWith('- ')) {
        const item = stripQuotes(trimmed.slice(2));
        if (item) fields[activeListKey].push(item);
        continue;
      }
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) return { ok: false, error: `malformed indented line: ${trimmed.slice(0, 60)}` };
      if (mapIndent === -1 || indent === mapIndent) {
        mapIndent = indent;
        fields[activeListKey].push(stripQuotes(trimmed.slice(0, colonIdx)));
      }
      continue;
    }
    activeListKey = null;
    mapIndent = -1;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) return { ok: false, error: `malformed frontmatter line: ${trimmed.slice(0, 60)}` };
    const key = line.slice(0, colonIdx).trim();
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) return { ok: false, error: `invalid key: ${key}` };
    const normKey = key.toLowerCase();
    const rawVal = line.slice(colonIdx + 1).trim();
    if (LIST_FIELD_KEYS.has(normKey)) {
      if (!rawVal) { fields[normKey] = []; activeListKey = normKey; continue; }
      const parsed = parseInlineList(rawVal);
      if (parsed === null) return { ok: false, error: `unclosed list in field: ${key}` };
      fields[normKey] = parsed;
    } else {
      fields[normKey] = stripQuotes(rawVal);
    }
  }
  return { ok: true, fields };
}

function parseAgentDefinition(markdown, filePath = null) {
  const empty = (body, parseStatus, parseError) => ({
    filePath, name: null, model: null, description: null,
    tools: [], mcpServers: [], disallowedTools: [], hasExplicitTools: false, body, parseStatus, parseError,
  });
  const extracted = extractFrontmatter(markdown);
  if (extracted.status !== 'ok') return empty(typeof markdown === 'string' ? markdown : '', extracted.status, extracted.error);
  const parsed = parseFrontmatterLines(extracted.lines);
  if (!parsed.ok) return empty(extracted.body, 'unparseable_frontmatter', parsed.error);
  const f = parsed.fields;
  const name = f.name || null;
  return {
    filePath, name, model: f.model || null, description: f.description || null, tools: f.tools || [],
    mcpServers: [...(f.mcpservers || []), ...(f.mcp_servers || [])],
    disallowedTools: [...(f.disallowedtools || []), ...(f.disallowed_tools || [])],
    hasExplicitTools: Object.prototype.hasOwnProperty.call(f, 'tools'),
    body: extracted.body, parseStatus: name ? 'ok' : 'unparseable_frontmatter', parseError: name ? null : 'missing required agent name',
  };
}

function classifyAgentRole(agentDef) {
  const baseName = agentDef && agentDef.filePath ? path.basename(agentDef.filePath, '.md') : '';
  const hint = [agentDef && agentDef.role, agentDef && agentDef.name, baseName].filter(Boolean).join(' ').toLowerCase();
  if (hint.includes('scout') || hint.includes('recon') || hint.includes('explorer')) return 'scout';
  if (hint.includes('reviewer') || hint.includes('auditor') || hint.includes('verifier')) return 'reviewer';
  if (hint.includes('builder') || hint.includes('implement') || hint.includes('fixer')) return 'builder';
  if (hint.includes('marketer') || hint.includes('marketing') || hint.includes('copywriter')) return 'marketer';
  if (hint.includes('orchestrator') || hint.includes('coordinator') || hint.includes('lead')) return 'orchestrator';
  return 'unknown';
}

function extractMcpServerName(token) {
  const lower = String(token || '').trim().toLowerCase();
  if (lower.startsWith('mcp__')) return lower.slice(5).split('__')[0] || '';
  if (lower.startsWith('mcp:')) return lower.slice(4).split(':')[0] || '';
  return lower.includes(':') ? (lower.split(':')[0] || '') : lower;
}

function isForbiddenMergeTool(token) {
  const lower = String(token || '').trim().toLowerCase();
  const base = lower.startsWith('mcp__') ? lower.split('__').slice(2).join('__') : lower;
  if (FORBIDDEN_MERGE_TOOLS.has(lower) || FORBIDDEN_MERGE_TOOLS.has(base)) return true;
  return (base.startsWith('merjax_') || base.startsWith('github_'))
    && (base.includes('merge') || base.includes('approve') || base.includes('release_hold'));
}

function collectDietViolations(role, tools, mcpServers, hasExplicitTools) {
  const violations = [];
  const seen = new Set();
  const add = (ruleId, subject, message) => {
    const key = `${ruleId}:${String(subject).toLowerCase()}`;
    if (!seen.has(key)) { seen.add(key); violations.push({ ruleId, severity: 'error', subject, message }); }
  };
  const checkHeavyMcp = role === 'scout' || role === 'reviewer' || role === 'builder';
  for (const server of mcpServers) {
    if (checkHeavyMcp && DISALLOWED_MCP_SERVERS.has(extractMcpServerName(server))) {
      add('agent-diet:disallowed-mcp-server', server, `${role} agent must not carry browser/mail/media MCP server "${server}"`);
    }
  }
  for (const tool of tools) {
    const norm = String(tool || '').trim().toLowerCase();
    if (checkHeavyMcp && DISALLOWED_MCP_SERVERS.has(extractMcpServerName(tool))) {
      add('agent-diet:disallowed-mcp-server', tool, `${role} agent must not carry browser/mail/media MCP tool "${tool}"`);
    }
    if (role !== 'orchestrator' && isForbiddenMergeTool(tool)) {
      add('agent-diet:forbidden-merge-tool', tool, `${role} agent must not carry PR merge/approval tool "${tool}"`);
    }
    if ((role === 'scout' || role === 'reviewer') && WRITE_TOOLS.has(norm)) {
      add('agent-diet:excessive-tool-surface', tool, `read-only ${role} agent must not declare mutating tool "${tool}"`);
    }
  }
  const maxTools = MAX_TOOLS_BY_ROLE[role] || MAX_TOOLS_BY_ROLE.unknown;
  if (!hasExplicitTools) {
    add('agent-diet:excessive-tool-surface', 'tools', `${role} agent omits explicit tools allowlist and inherits full session surface`);
  } else if (tools.length > maxTools) {
    add('agent-diet:excessive-tool-surface', 'tools', `${role} agent declares ${tools.length} tools (budget <= ${maxTools})`);
  }
  return violations;
}

function auditAgentToolDiet(agentDef) {
  if (!agentDef || (agentDef.parseStatus && agentDef.parseStatus !== 'ok') || !agentDef.name) {
    return {
      name: (agentDef && agentDef.name) || null, filePath: (agentDef && agentDef.filePath) || null,
      role: 'unknown', status: 'not_checked',
      reason: (agentDef && agentDef.parseError) || 'missing or unparseable agent frontmatter',
      violations: [], toolCount: 0, mcpServerCount: 0,
    };
  }
  const role = classifyAgentRole(agentDef);
  const tools = Array.isArray(agentDef.tools) ? agentDef.tools : [];
  const mcpServers = Array.isArray(agentDef.mcpServers) ? agentDef.mcpServers : [];
  const hasExplicitTools = agentDef.hasExplicitTools !== undefined ? Boolean(agentDef.hasExplicitTools) : tools.length > 0;
  const violations = collectDietViolations(role, tools, mcpServers, hasExplicitTools);
  return {
    name: agentDef.name, filePath: agentDef.filePath || null, role,
    status: violations.length > 0 ? 'blocked' : 'passed',
    reason: violations.length > 0 ? `${violations.length} diet violation(s)` : 'within minimal tool diet',
    violations, toolCount: tools.length, mcpServerCount: mcpServers.length,
  };
}

function normalizeToolCount(input, label) {
  if (Array.isArray(input)) return new Set(input.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)).size;
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) return input;
  throw new RangeError(`${label} must be a non-negative number or tool list`);
}

function estimateContextSavings({ beforeTools, afterTools, tokensPerTool = DEFAULT_TOKENS_PER_TOOL } = {}) {
  if (typeof tokensPerTool !== 'number' || !Number.isFinite(tokensPerTool) || tokensPerTool <= 0) {
    throw new RangeError('tokensPerTool must be a positive finite number');
  }
  const beforeToolCount = normalizeToolCount(beforeTools, 'beforeTools');
  const afterToolCount = normalizeToolCount(afterTools, 'afterTools');
  const beforeTokens = beforeToolCount * tokensPerTool;
  const afterTokens = afterToolCount * tokensPerTool;
  const savedTokens = beforeTokens - afterTokens;
  const reductionPct = beforeTokens > 0 ? Number(((savedTokens / beforeTokens) * 100).toFixed(2)) : 0;
  return { beforeToolCount, afterToolCount, tokensPerTool, beforeTokens, afterTokens, savedTokens, reductionPct };
}

function auditAgentDirectory(dirPath) {
  const notChecked = (reason) => ({
    directory: dirPath || null, status: 'not_checked', reason,
    totalAgents: 0, passed: 0, blocked: 0, notChecked: 0, totalViolations: 0, agents: [],
  });
  if (typeof dirPath !== 'string' || !dirPath.trim()) return notChecked('invalid directory path');
  let entries;
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); }
  catch (err) { return notChecked(`cannot read directory: ${err && err.code ? err.code : 'unknown'}`); }
  const mdFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  if (mdFiles.length === 0) return notChecked('no_agent_definitions');
  const agents = mdFiles.map((name) => {
    const fullPath = path.join(dirPath, name);
    try { return auditAgentToolDiet(parseAgentDefinition(fs.readFileSync(fullPath, 'utf8'), fullPath)); }
    catch (err) {
      return { name: path.basename(name, '.md'), filePath: fullPath, role: 'unknown', status: 'not_checked', reason: `read error: ${err && err.code ? err.code : 'unknown'}`, violations: [], toolCount: 0, mcpServerCount: 0 };
    }
  });
  const passed = agents.filter((a) => a.status === 'passed').length;
  const blocked = agents.filter((a) => a.status === 'blocked').length;
  const notCheckedCount = agents.filter((a) => a.status === 'not_checked').length;
  const totalViolations = agents.reduce((sum, a) => sum + a.violations.length, 0);
  const status = blocked > 0 ? 'blocked' : (notCheckedCount > 0 ? 'not_checked' : 'passed');
  return { directory: dirPath, status, totalAgents: agents.length, passed, blocked, notChecked: notCheckedCount, totalViolations, agents };
}

module.exports = {
  DEFAULT_TOKENS_PER_TOOL, DISALLOWED_MCP_SERVERS, FORBIDDEN_MERGE_TOOLS, MAX_TOOLS_BY_ROLE,
  parseAgentDefinition, classifyAgentRole, auditAgentToolDiet, estimateContextSavings, auditAgentDirectory,
};
