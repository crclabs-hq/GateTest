'use strict';

// GT-S.27: the audit tools must be reachable through the real MCP server,
// not only exported by src/mcp/audit-tools.js. The server starts on import,
// so it is spawned and driven over stdio (newline-delimited JSON-RPC).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AUDIT_TOOLS, handleListAuditKinds, handleRunAudit } = require('../src/mcp/audit-tools.js');

const SERVER = path.join(__dirname, '..', 'bin', 'gatetest-mcp.mjs');
const TIMEOUT_MS = 30000;

function startServer(home) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let buffer = '';
  let stderr = '';
  let nextId = 1;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('exit', (code) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`server exited with ${code}: ${stderr}`));
    }
    pending.clear();
  });

  function send(message) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} timed out: ${stderr}`));
      }, TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }

  return { child, request, send };
}

describe('MCP server: audit tools (GT-S.27)', () => {
  let tmp;
  let server;

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-mcp-audit-'));
    server = startServer(tmp);
    const init = await server.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'audit-tools-test', version: '0.0.0' },
    });
    assert.ok(init.result, JSON.stringify(init.error));
    server.send({ method: 'notifications/initialized' });
  });

  after(() => {
    if (server) server.child.kill();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('exports tool specs and both handlers', () => {
    assert.ok(Array.isArray(AUDIT_TOOLS));
    assert.ok(AUDIT_TOOLS.length > 0);
    assert.equal(typeof handleListAuditKinds, 'function');
    assert.equal(typeof handleRunAudit, 'function');
    for (const tool of AUDIT_TOOLS) {
      assert.equal(typeof tool.name, 'string');
      assert.ok(tool.description.length > 0, `${tool.name} needs a description`);
      assert.equal(tool.inputSchema.type, 'object');
    }
  });

  it('advertises every audit tool exactly once, with the same schema', async () => {
    const response = await server.request('tools/list', {});
    const listed = response.result.tools;
    for (const expected of AUDIT_TOOLS) {
      const matches = listed.filter((tool) => tool.name === expected.name);
      assert.equal(matches.length, 1, `${expected.name} listed ${matches.length} times`);
      assert.equal(matches[0].description, expected.description);
      assert.deepEqual(matches[0].inputSchema, expected.inputSchema);
    }
  });

  it('dispatches the list-kinds tool and returns text content', async () => {
    const listTool = AUDIT_TOOLS.find((tool) => /list/i.test(tool.name));
    assert.ok(listTool, 'expected a list-audit-kinds tool');

    const response = await server.request('tools/call', { name: listTool.name, arguments: {} });

    assert.ok(response.result, JSON.stringify(response.error));
    assert.notEqual(response.result.isError, true);
    assert.equal(response.result.content[0].type, 'text');
    assert.ok(response.result.content[0].text.length > 0);
  });

  it('rejects an unknown audit kind and keeps serving', async () => {
    const runTool = AUDIT_TOOLS.find((tool) => /run/i.test(tool.name));
    assert.ok(runTool, 'expected a run-audit tool');
    const properties = Object.keys(runTool.inputSchema.properties || {});
    const kindKey = properties.find((key) => /kind/i.test(key));
    assert.ok(kindKey, 'run-audit schema should accept a kind');
    const args = { [kindKey]: 'definitely-not-an-audit-kind' };
    if (properties.includes('path')) args.path = tmp;

    const response = await server.request('tools/call', { name: runTool.name, arguments: args });

    assert.ok(
      response.error || response.result.isError === true,
      `unknown kind must not look like a successful audit: ${JSON.stringify(response.result)}`,
    );
    const next = await server.request('tools/list', {});
    assert.ok(next.result.tools.length > 0);
  });
});
