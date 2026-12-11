'use strict';

// Protocol-level tests for bin/gatetest-mcp.mjs: the real server is spawned and
// driven over stdio with newline-delimited JSON-RPC.
//
// Not covered here: rule-standing enforcement in the scan tools. These tests
// cover the handshake, tool schemas, prompts and version reporting only.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'bin', 'gatetest-mcp.mjs');
const pkg = require('../package.json');
const { BUILT_IN_MODULES } = require('../src/core/registry.js');
const { allowedModelIds } = require('../src/core/engine-models.js');

function startServer(extraEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mcp-test-'));
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.GATETEST_MCP_PACKAGE_VERSION;
  delete env.GATETEST_API_KEY;
  Object.assign(env, extraEnv);

  const child = spawn(process.execPath, [SERVER], { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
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
      const message = JSON.parse(line);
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
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timed out waiting for ${method}: ${stderr}`));
      }, 30000);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }

  async function initialize() {
    const response = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '0.0.0' },
    });
    send({ method: 'notifications/initialized' });
    return response.result;
  }

  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }

  return { request, initialize, stop };
}

describe('gatetest-mcp protocol surface', () => {
  let server;
  let init;
  let tools;

  before(async () => {
    server = startServer();
    init = await server.initialize();
    const response = await server.request('tools/list');
    tools = new Map(response.result.tools.map((tool) => [tool.name, tool]));
  });

  after(async () => {
    await server.stop();
  });

  it('reports the engine version when no MCP package version is set', () => {
    assert.equal(init.serverInfo.version, pkg.version);
  });

  it('lists the core local tools with their required arguments', () => {
    assert.deepEqual(tools.get('scan_local').inputSchema.required, ['path']);
    assert.deepEqual(tools.get('run_module').inputSchema.required, ['module', 'path']);
    assert.deepEqual(tools.get('fix_issue').inputSchema.required, ['file', 'issue']);
    assert.deepEqual(tools.get('compose_pr').inputSchema.required, ['fixes']);
  });

  it('quotes the registry module count in the list_modules description', () => {
    const count = Object.keys(BUILT_IN_MODULES).length;
    assert.ok(tools.get('list_modules').description.includes(`all ${count} GateTest modules`));
  });

  it('offers every allowed model id on fix_issue', () => {
    const offered = tools.get('fix_issue').inputSchema.properties.model.enum;
    for (const id of allowedModelIds()) {
      assert.ok(offered.includes(id), `missing model id ${id}`);
    }
  });

  it('exposes both prompt templates', async () => {
    const response = await server.request('prompts/list');
    const names = response.result.prompts.map((prompt) => prompt.name);
    assert.ok(names.includes('gatetest-quick-start'));
    assert.ok(names.includes('gatetest-scan-and-fix'));
  });

  it('puts the requested target into the quick-start prompt', async () => {
    const response = await server.request('prompts/get', {
      name: 'gatetest-quick-start',
      arguments: { target: 'https://example.org/app' },
    });
    const text = response.result.messages.map((message) => message.content.text).join('\n');
    assert.ok(text.includes('The user wants to scan: **https://example.org/app**'));
  });

  it('puts the project path into the scan-and-fix prompt', async () => {
    const response = await server.request('prompts/get', {
      name: 'gatetest-scan-and-fix',
      arguments: { path: '/tmp/example-project' },
    });
    const text = response.result.messages.map((message) => message.content.text).join('\n');
    assert.ok(text.includes('/tmp/example-project'));
    assert.ok(text.includes('verify_fix'));
  });
});

describe('gatetest-mcp package version override', () => {
  async function versionFor(value) {
    const server = startServer({ GATETEST_MCP_PACKAGE_VERSION: value });
    try {
      const init = await server.initialize();
      return init.serverInfo.version;
    } finally {
      await server.stop();
    }
  }

  it('reports a well-formed GATETEST_MCP_PACKAGE_VERSION', async () => {
    assert.equal(await versionFor('9.8.7'), '9.8.7');
  });

  it('falls back to the engine version for a malformed value', async () => {
    assert.equal(await versionFor('latest'), pkg.version);
  });
});
