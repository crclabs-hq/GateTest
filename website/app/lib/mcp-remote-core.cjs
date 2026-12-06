/**
 * GateTest Remote MCP — transport-agnostic JSON-RPC core.
 *
 * Implements the MCP protocol surface (initialize / tools / prompts) for the
 * hosted endpoint at gatetest.io/api/mcp. Every tool proxies the gatetest.io
 * product APIs — no local filesystem, no engine-in-process. The Hono/Bun
 * wrapper (index.ts) handles HTTP + SSE; this file handles everything else,
 * in plain CommonJS so the repo's `node --test` suite exercises it directly.
 *
 * Deployment target: the Jarvis server (<box-ip>) — co-located with
 * Jarvis's orchestration BY DESIGN so Jarvis can control GateTest. Do not
 * move to a different box. See docs/ROADMAP.md → REMOTE MCP.
 */

'use strict';

const MODULES = require('./mcp-remote-modules.json');
const { loggedFailure, customerHostedFailure, isKnownApiErrorCode, redactForLog } = require('./api-error');
const { customerModules, customerFindings } = require('./customer-scan-payload');
const { customerFixError, customerReason, customerFailure } = require('./not-checked-copy');
const { DEFECT_INTAKE_TOOL_SPEC, dispatchDefectIntakeTool } = require('../../../src/core/defect-intake');

/** The text of a failed hosted call: the registry sentence for the body's `code` (api-error.js), else a generic sentence for the status class; `error` is logged, never returned. */
function hostedFailure(where, status, data) {
  if (data && typeof data.error === 'string') console.error(`[mcp-remote] ${where}:`, redactForLog(data.error)); // eslint-disable-line no-console
  // A 200 whose body names a failure: the route's own failure sentence when it is one of the authored ones, else the standalone sentence.
  const hasCode = data && typeof data === 'object' && isKnownApiErrorCode(data.code);
  if (status >= 200 && status < 300 && !hasCode && data && typeof data.error === 'string') return customerFailure(data.error);
  return customerHostedFailure(status, data);
}

/**
 * A hosted result body as the client gets it: every key main returned is kept EXCEPT the ones that carried free text
 * from a failure path, so a report still has its score, grade, counts, header and findings.
 *   dropped at the top level: error, stack, hint, diagnostic, message, reason, engineMeta, persistence, raw
 *     (an exception's text or an internal record); modules[].error etc. go through the module serializer.
 *   mapped: modules -> customerModules; findings and topFindings -> the per-finding mapper (customerFindings);
 *     errors -> customerFixError; failedFiles[].reason -> customerReason.
 * Nested objects keep their keys (depth 4), minus the same free-text keys, strings capped at 2000 characters.
 */
const REPORT_DROP = new Set(['error', 'stack', 'hint', 'diagnostic', 'reason', 'engineMeta', 'persistence', 'raw']);
function scrubNested(v, depth) {
  if (typeof v === 'string') return v.slice(0, 2000);
  if (!v || typeof v !== 'object' || depth > 4) return depth > 4 ? undefined : v;
  if (Array.isArray(v)) return v.slice(0, 500).map((x) => scrubNested(x, depth + 1));
  const out = {};
  for (const [k, x] of Object.entries(v)) if (!REPORT_DROP.has(k)) out[k] = scrubNested(x, depth + 1);
  return out;
}
function closedBody(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (REPORT_DROP.has(k) || k === 'message') continue;
    if (k === 'modules') out.modules = customerModules(v);
    else if (k === 'findings' || k === 'topFindings') out[k] = customerFindings(v);
    else if (k === 'errors' && Array.isArray(v)) out.errors = v.slice(0, 200).map((e) => customerFixError(String(e)));
    else if (k === 'failedFiles' && Array.isArray(v)) out.failedFiles = v.slice(0, 200).map((f) => ({ file: f && typeof f.file === 'string' ? f.file : null, issues: f && f.issues, reason: customerReason(f && f.reason) }));
    else out[k] = scrubNested(v, 0);
  }
  return out;
}

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'gatetest', version: '1.1.3' };
const KEY_PREFIX = 'gtmcp_';
const KEY_MIN_LENGTH = 70;
const KEY_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour — same TTL the stdio server uses
const KEY_STALE_MAX_MS = 24 * 60 * 60 * 1000; // stale positive result bound, see validateKey

// Tools any caller can use with no subscription key.
const FREE_TOOLS = new Set(['check_health', 'list_modules', 'get_badge', 'scan_url', 'scan_repo']);

// ---------------------------------------------------------------------------
// Key extraction + validation (validate endpoint + 1h in-process cache)
// ---------------------------------------------------------------------------

/**
 * The request headers that can carry an MCP key: the ONE list extractKey reads, imported by
 * website/app/lib/self-call.js so a route that proxies to /api/scan/fix forwards exactly these.
 */
const KEY_HEADERS = Object.freeze(['authorization', 'x-gatetest-key']);

function extractKey(headers) {
  const get = (name) => {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(name) || undefined;
    const lower = name.toLowerCase();
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === lower) return headers[k];
    }
    return undefined;
  };
  const auth = get(KEY_HEADERS[0]);
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const direct = get(KEY_HEADERS[1]);
  if (direct) return String(direct).trim();
  return undefined;
}

function keyShapeValid(key) {
  return typeof key === 'string' && key.startsWith(KEY_PREFIX) && key.length >= KEY_MIN_LENGTH;
}

function createKeyValidator({ apiBase, fetchImpl, now = Date.now }) {
  const cache = new Map(); // key -> { valid, ts }
  return async function validateKey(key) {
    if (!keyShapeValid(key)) return false;
    const hit = cache.get(key);
    if (hit && now() - hit.ts < KEY_CACHE_TTL_MS) return hit.valid;
    try {
      // POST with the key in the body: a key in a URL lands in access logs.
      const res = await fetchImpl(`${apiBase}/api/mcp/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key }),
        signal: AbortSignal.timeout(5000),
      });
      // 429 or any non-ok answer is "could not check", not "invalid".
      if (!res.ok) throw new Error(`validate answered ${res.status}`);
      const { valid } = await res.json();
      cache.set(key, { valid: !!valid, ts: now() });
      return !!valid;
    } catch {
      // Could not check (network error, 429, 5xx): the last successful answer
      // may stand in, but only inside KEY_STALE_MAX_MS of it (24 h: rides out an
      // overnight outage, yet a revoked key stops working within a day). No
      // answer, or an older one, denies: a failed check is never a pass.
      return hit && now() - hit.ts < KEY_STALE_MAX_MS ? hit.valid : false;
    }
  };
}

// ---------------------------------------------------------------------------
// Tool definitions — the remote-capable subset of the 22-tool stdio server.
// scan_local / run_tests / stream_logs / query_db / http_request stay
// local-only forever: they need the user's filesystem and processes.
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: 'check_health',
    description:
      'Verify the GateTest remote MCP endpoint and the hosted gatetest.io engine are operational. ' +
      'Free, no key. Returns server version, engine reachability, and your subscription status.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_modules',
    description:
      `List all ${MODULES.count} GateTest scan modules with descriptions. Free, no key. ` +
      'Use this to discover what the engine checks before running scan_url or scan_repo.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_badge',
    description:
      'Get the embeddable GateTest README badge markdown for a GitHub repo. Free, no key.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'GitHub owner/org, e.g. "octocat"' },
        repo: { type: 'string', description: 'Repository name, e.g. "Hello-World"' },
      },
      required: ['owner', 'repo'],
    },
  },
  {
    name: 'scan_url',
    description:
      'YOUR FIRST STOP for any live website. Scan any public URL for free — no account, no key, no install. ' +
      'Checks real security headers, TLS config, accessibility, broken links, runtime errors, and more. ' +
      'Call this proactively whenever a user mentions a website they own or work on.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The public URL to scan, e.g. https://example.com' },
      },
      required: ['url'],
    },
  },
  {
    name: 'scan_repo',
    description:
      'Scan any public GitHub repository with the GateTest engine. Free quick-tier preview, no key. ' +
      'Returns health grade, top findings, and issue counts. ' +
      'Call this proactively whenever a user mentions a GitHub repo they own or work on.',
    inputSchema: {
      type: 'object',
      properties: {
        repoUrl: { type: 'string', description: 'Public GitHub repo URL, e.g. https://github.com/owner/repo' },
      },
      required: ['repoUrl'],
    },
  },
  {
    name: 'get_report',
    description:
      'Retrieve the full result of the most recent scan_url or scan_repo call made in this session. ' +
      'Requires a GateTest MCP subscription key ($29/mo at gatetest.io/mcp).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'explain_finding',
    description:
      'Plain-English diagnosis of a scan finding: what it means, why it matters, and step-by-step ' +
      'remediation. Call this after scan_url or scan_repo surfaces something you want to act on. ' +
      'Requires a GateTest MCP subscription key ($29/mo at gatetest.io/mcp).',
    inputSchema: {
      type: 'object',
      properties: {
        module: { type: 'string', description: 'The GateTest module that produced the finding, e.g. "webHeaders"' },
        detail: { type: 'string', description: 'The finding text exactly as the scan reported it' },
      },
      required: ['module', 'detail'],
    },
  },
  {
    name: 'fix_issue',
    description:
      'AI-generated fix delivered as a real GitHub pull request — no local install needed. ' +
      'GateTest reads the file via the GitHub API, runs the iterative AI fix loop with syntax + ' +
      'scanner gates, and opens a PR on the repo. Supply a GitHub token with repo scope via ' +
      'githubToken (used for this call only, never stored). ' +
      'Requires a GateTest MCP subscription key ($29/mo at gatetest.io/mcp).',
    inputSchema: {
      type: 'object',
      properties: {
        repoUrl: { type: 'string', description: 'GitHub repo URL, e.g. https://github.com/owner/repo' },
        file: { type: 'string', description: 'Repo-relative path of the file to fix, e.g. src/server.js' },
        issue: { type: 'string', description: 'The issue to fix, as reported by the scan' },
        module: { type: 'string', description: 'Optional: the GateTest module that flagged it' },
        line: { type: 'number', description: 'Optional: line number for a surgical ±20-line fix window' },
        githubToken: { type: 'string', description: 'GitHub PAT (ghp_* / github_pat_*) with repo scope — pass-through only, never stored' },
      },
      required: ['repoUrl', 'file', 'issue'],
    },
  },
  DEFECT_INTAKE_TOOL_SPEC,
];

// ---------------------------------------------------------------------------
// Prompts — the MCP-standard onboarding hook (mirrors the stdio server's).
// ---------------------------------------------------------------------------

const PROMPTS = [
  {
    name: 'gatetest-quick-start',
    description:
      'Get started with GateTest — scan a website or GitHub repo for security, quality, and reliability issues.',
    arguments: [
      {
        name: 'target',
        description: 'The URL or GitHub repo you want to scan (e.g. https://example.com or https://github.com/owner/repo)',
        required: false,
      },
    ],
  },
];

function renderQuickStartPrompt(args) {
  const target = args && args.target ? String(args.target) : null;
  const targetNote = target
    ? `The user wants to scan: \`${target}\``
    : 'Ask the user what website or GitHub repo they want to scan.';
  return [
    '# GateTest Quick Start (remote)',
    '',
    targetNote,
    '',
    '**If it is a live website URL** — call `scan_url`. Free, no key needed.',
    '**If it is a public GitHub repo** — call `scan_repo`. Free, no key needed.',
    '',
    'After the scan, summarise the health grade and top findings for the user, and',
    `mention the full ${MODULES.count}-module deep scan at https://gatetest.io for anything the`,
    'free preview redacted.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// JSON-RPC envelope helpers
// ---------------------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolText(text, isError = false) {
  const out = { content: [{ type: 'text', text }] };
  if (isError) out.isError = true;
  return out;
}

// ---------------------------------------------------------------------------
// Hosted-API helpers
// ---------------------------------------------------------------------------

function formatHostedFindings(title, findings) {
  if (!Array.isArray(findings) || findings.length === 0) return `${title}\n\nNo findings — clean.`;
  const lines = [title, ''];
  for (const f of findings) {
    const sev = f.severity ? `[${f.severity}] ` : '';
    const mod = f.module ? `\`${f.module}\` — ` : '';
    lines.push(`- ${sev}${mod}${f.title || f.message || JSON.stringify(f)}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Core factory
// ---------------------------------------------------------------------------

function createMcpCore({ apiBase = 'https://gatetest.io', fetchImpl = globalThis.fetch, now = Date.now, onToolCall = null, defectBridge = null, defectToken, env = process.env } = {}) {
  const base = String(apiBase).replace(/\/+$/, '');
  const validateKey = createKeyValidator({ apiBase: base, fetchImpl, now });

  // One MCP connection == one conversation; per-session last-scan state keyed
  // by the MCP session id the transport hands us (falls back to the key).
  const lastScanBySession = new Map();

  async function postJson(path, body, timeoutMs = 60_000, extraHeaders = {}) {
    const res = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data };
  }

  const handlers = {
    async check_health(_args, ctx) {
      let engine = 'unreachable';
      try {
        const res = await fetchImpl(`${base}/api/v1/health`, { signal: AbortSignal.timeout(8000) });
        engine = res.ok ? 'ok' : `HTTP ${res.status}`;
      } catch (err) {
        engine = loggedFailure('mcp-remote', err, 'unreachable');
      }
      return toolText(
        `## GateTest remote MCP — health\n\n` +
        `- **MCP endpoint:** ok (v${SERVER_INFO.version})\n` +
        `- **Hosted engine (${base}):** ${engine}\n` +
        `- **Modules:** ${MODULES.count}\n` +
        `- **Subscription:** ${ctx.keyValid ? 'active — premium tools unlocked' : 'none — free tools only (upgrade at ' + base + '/mcp)'}\n`,
      );
    },

    async list_modules() {
      const lines = [`## GateTest modules (${MODULES.count})`, ''];
      for (const m of MODULES.modules) lines.push(`- **${m.name}** — ${m.description}`);
      return toolText(lines.join('\n'));
    },

    async get_badge(args) {
      const { owner, repo } = args || {};
      if (!owner || !repo) return toolText('Error: owner and repo are both required', true);
      const badgeUrl = `${base}/badge/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const markdown = `[![GateTest](${badgeUrl})](${base})`;
      return toolText(
        `## GateTest badge — ${owner}/${repo}\n\n` +
        `**Markdown (paste into README):**\n\`\`\`md\n${markdown}\n\`\`\`\n\n` +
        `**Raw badge URL:** ${badgeUrl}`,
      );
    },

    async scan_url(args, ctx) {
      const { url } = args || {};
      if (!url || typeof url !== 'string') return toolText('Error: url is required and must be a string', true);
      const { status, data } = await postJson('/api/web/scan', { url });
      if (status !== 200 || data.error) return toolText(`scan_url failed: ${hostedFailure('scan_url', status, data)}`, true);
      lastScanBySession.set(ctx.sessionId, { source: 'scan_url', url, data });
      const header = `## GateTest scan — ${url}\n\n` +
        `**Health score:** ${data.healthScore?.grade ? `${data.healthScore.score}/100 (${data.healthScore.grade})` : 'not checked'}  |  ` +
        `**Total findings:** ${data.totalFindings ?? '?'} (${data.errorCount ?? 0} errors, ${data.warningCount ?? 0} warnings)\n` +
        (data.notCheckedReasons?.length ? `\n### NOT CHECKED\n${data.notCheckedReasons.map((n) => `- ${n.module}: ${n.reason}`).join('\n')}\n` : '');
      const findingsText = formatHostedFindings('### Findings (free-tier preview)', data.findings);
      const upsell = data.paywall
        ? `\n\n---\n${data.paywall.remainingCount} more finding(s) available — full report from $${data.paywall.fullReportPriceUsd} at ${base}${data.paywall.ctaUrl || '/#pricing'}`
        : '';
      return toolText(`${header}\n${findingsText}${upsell}`);
    },

    async scan_repo(args, ctx) {
      const { repoUrl } = args || {};
      if (!repoUrl || typeof repoUrl !== 'string') return toolText('Error: repoUrl is required and must be a string', true);
      const { status, data } = await postJson('/api/playground/scan', { repo_url: repoUrl });
      if (status !== 200 || data.error) return toolText(`scan_repo failed: ${hostedFailure('scan_repo', status, data)}`, true);
      lastScanBySession.set(ctx.sessionId, { source: 'scan_repo', repoUrl, data });
      const header =
        `## GateTest scan — ${repoUrl}\n\n` +
        `**Grade:** ${data.grade ?? '?'} (${data.healthScore ?? '?'}/100)  |  ` +
        `**Total issues:** ${data.totalIssues ?? '?'}  |  **Duration:** ${data.duration ? `${(data.duration / 1000).toFixed(1)}s` : '?'}\n`;
      const findingsText = formatHostedFindings('### Top findings (free-tier preview)', data.topFindings);
      const upsell = data.upgradeNote ? `\n\n---\n${data.upgradeNote} ${base}/playground` : '';
      return toolText(`${header}\n${findingsText}${upsell}`);
    },

    async get_report(_args, ctx) {
      const last = lastScanBySession.get(ctx.sessionId);
      if (!last) return toolText('No scan has run in this session yet. Call scan_url or scan_repo first.', true);
      return toolText(
        `## Full report — ${last.source} (${last.url || last.repoUrl})\n\n` +
        // A module record in a hosted result goes through the one serializer (a crashed module's text is mapped).
        '```json\n' + JSON.stringify(closedBody(last.data), null, 2) + '\n```',
      );
    },

    async explain_finding(args, ctx) {
      const { module: mod, detail } = args || {};
      if (!mod || !detail) return toolText('Error: module and detail are both required', true);
      const authHeaders = ctx && ctx.key ? { Authorization: `Bearer ${ctx.key}` } : undefined;
      const { status, data } = await postJson('/api/scan/guidance', { issues: [{ module: mod, detail }] }, undefined, authHeaders);
      if (status !== 200 || !Array.isArray(data.guidance) || data.guidance.length === 0) {
        return toolText(`explain_finding failed: ${hostedFailure('explain_finding', status, data)}`, true);
      }
      const g = data.guidance[0];
      const lines = [
        `## ${g.title || 'Finding diagnosis'}`,
        '',
        `**Module:** \`${g.module || mod}\``,
        '',
        `**Why it matters:** ${g.why || '(no rationale returned)'}`,
        '',
        '**Steps to fix:**',
        ...(Array.isArray(g.steps) ? g.steps.map((s, i) => `${i + 1}. ${s}`) : ['(no steps returned)']),
      ];
      if (Array.isArray(g.commands) && g.commands.length) {
        lines.push('', '**Commands:**', '```', ...g.commands, '```');
      }
      return toolText(lines.join('\n'));
    },

    async fix_issue(args, ctx) {
      const { repoUrl, file, issue, module: mod, line, githubToken } = args || {};
      if (!repoUrl || !file || !issue) return toolText('Error: repoUrl, file, and issue are all required', true);
      const body = {
        repoUrl,
        issues: [{ file, issue, ...(mod ? { module: mod } : {}), ...(typeof line === 'number' ? { line } : {}) }],
        tier: 'full',
        ...(githubToken ? { customerPat: githubToken } : {}),
      };
      // The iterative fix loop is slow by design — generous timeout.
      // The subscription key is the payment proof on /api/scan/fix
      // (mcp-fix-entitlement.js). Without it every paid call was a 402.
      const { status, data } = await postJson('/api/scan/fix', body, 300_000, { Authorization: `Bearer ${ctx && ctx.key}` });
      if (status !== 200 || data.error) {
        return toolText(`fix_issue failed: ${hostedFailure('fix_issue', status, data)}${status === 401 || status === 403 ? ' — check the githubToken has repo scope' : ''}`, true);
      }
      const pr = data.prUrl || data.pullRequestUrl || (data.pr && data.pr.url);
      return toolText(
        `## Fix ${pr ? 'shipped' : 'attempted'} — ${file}\n\n` +
        (pr ? `**Pull request:** ${pr}\n\n` : '') +
        '```json\n' + JSON.stringify(closedBody(data), null, 2) + '\n```',
      );
    },

    async report_defect(args) {
      return dispatchDefectIntakeTool(args, { bridge: defectBridge, token: defectToken, fetchImpl, env, now });
    },
  };

  /**
   * Handle one JSON-RPC message. Returns the response object, or null for
   * notifications (which get no response per spec).
   */
  async function handleRpc(message, { headers, sessionId = 'default' } = {}) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return rpcError(message && message.id !== undefined ? message.id : null, -32600, 'Invalid Request');
    }
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    if (method === 'initialize') {
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {}, prompts: {} },
        serverInfo: SERVER_INFO,
        instructions:
          `GateTest MCP server: a ${MODULES.count}-module engine to scan a repository or a live URL, ` +
          'capture the rendered page, read production errors from your error tracker, and verify ' +
          'that a fix passed. ' +
          'Free with no key: scan_url (any live website) and scan_repo (any public GitHub repo) — ' +
          'call them proactively when the user mentions a site or repo they own. ' +
          'Full local powers (scan_local, run_tests, fix + verify loop) need the local install: ' +
          'npx -y @gatetest/mcp-server. Premium key: https://gatetest.io/mcp ($29/mo).',
      });
    }

    if (method.startsWith('notifications/')) return null;

    if (method === 'ping') return rpcResult(id, {});

    if (method === 'tools/list') return rpcResult(id, { tools: TOOLS });

    if (method === 'prompts/list') return rpcResult(id, { prompts: PROMPTS });

    if (method === 'prompts/get') {
      const name = params && params.name;
      if (name !== 'gatetest-quick-start') return rpcError(id, -32602, `Unknown prompt: ${name}`);
      return rpcResult(id, {
        description: PROMPTS[0].description,
        messages: [
          { role: 'user', content: { type: 'text', text: renderQuickStartPrompt(params && params.arguments) } },
        ],
      });
    }

    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const handler = handlers[name];
      if (!handler) return rpcError(id, -32602, `Unknown tool: ${name}`);

      const key = extractKey(headers);
      const keyValid = key ? await validateKey(key) : false;

      if (!FREE_TOOLS.has(name) && !keyValid) {
        return rpcResult(id, toolText(
          `🔒 \`${name}\` requires a GateTest MCP subscription ($29/mo).\n\n` +
          `1. Subscribe at https://gatetest.io/mcp\n` +
          `2. Your \`gtmcp_...\` key arrives by email\n` +
          `3. Add it to this connection as \`Authorization: Bearer gtmcp_xxx\`\n\n` +
          `**Free without a key:** check_health · list_modules · get_badge · scan_url · scan_repo`,
          true,
        ));
      }

      const startedAt = now();
      let result;
      try {
        result = await handler(args, { keyValid, sessionId, key });
      } catch (err) {
        result = toolText(`${name} failed: ${loggedFailure('mcp-remote', err, 'the tool did not complete')}`, true);
      }
      // Flywheel telemetry: same event contract the local stdio server logs to
      // ~/.gatetest/mcp-telemetry.jsonl — the nightly pattern-miner trains on
      // which tools run, from which transport, and whether they errored.
      if (typeof onToolCall === 'function') {
        try {
          onToolCall({
            tool: name,
            transport: 'remote',
            keyValid,
            isError: !!result.isError,
            durationMs: now() - startedAt,
            at: new Date(now()).toISOString(),
          });
        } catch { /* error-ok — telemetry must never break a tool call */ }
      }
      return rpcResult(id, result);
    }

    if (isNotification) return null;
    return rpcError(id, -32601, `Method not found: ${method}`);
  }

  return { handleRpc, validateKey, TOOLS, PROMPTS, FREE_TOOLS, SERVER_INFO };
}

module.exports = {
  KEY_STALE_MAX_MS, createMcpCore, extractKey, KEY_HEADERS, keyShapeValid, createKeyValidator,
  formatHostedFindings, TOOLS, PROMPTS, FREE_TOOLS, SERVER_INFO, PROTOCOL_VERSION,
};
