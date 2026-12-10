'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('packages/mcp-server/package.json'));
const doc = read('docs/distribution/MCP-LISTINGS.md');

// Structural checks lifted from the official 2025-12-11 server.schema.json
// (required fields, name pattern, 100-char description, Package/Remote shape).
function schemaViolations(s) {
  const bad = [];
  for (const k of ['name', 'description', 'version']) if (typeof s[k] !== 'string' || !s[k]) bad.push(`missing ${k}`);
  if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(s.name || '')) bad.push('name pattern');
  if ((s.description || '').length > 100) bad.push('description > 100');
  if (!s.repository || !s.repository.url || !s.repository.source) bad.push('repository needs url+source');
  if (/^[\^~><]|[*x]$/.test(s.version || '')) bad.push('version range');
  for (const p of s.packages || []) {
    for (const k of ['registryType', 'identifier']) if (!p[k]) bad.push(`package ${k}`);
    if (!p.transport || !['stdio', 'streamable-http', 'sse'].includes(p.transport.type)) bad.push('package transport');
    for (const e of p.environmentVariables || []) if (!e.name) bad.push('env name');
  }
  for (const r of s.remotes || []) if (!r.type || !r.url) bad.push('remote type+url');
  if (!(s.packages || []).length && !(s.remotes || []).length) bad.push('no packages or remotes');
  return bad;
}

describe('GT-D.6 MCP registry listing manifests', () => {
  const root = JSON.parse(read('server.json'));

  it('server.json and packages/mcp-server/server.json are one definition (byte-identical)', () => {
    assert.equal(read('packages/mcp-server/server.json'), read('server.json'));
  });

  it('is valid against the official registry schema shape', () => {
    assert.deepEqual(schemaViolations(root), []);
    assert.match(root.$schema, /static\.modelcontextprotocol\.io\/schemas\/.+\/server\.schema\.json$/);
  });

  it('control pair: the validator rejects a broken manifest', () => {
    const broken = { ...root, name: 'no-slash', description: 'x'.repeat(101), packages: [{ registryType: 'npm' }] };
    assert.ok(schemaViolations(broken).length >= 3);
  });

  it('name, version and package entry match packages/mcp-server/package.json', () => {
    assert.equal(root.name, pkg.mcpName);
    assert.equal(root.version, pkg.version);
    const npm = root.packages.find((p) => p.registryType === 'npm');
    assert.equal(npm.identifier, pkg.name);
    assert.equal(npm.version, pkg.version);
    assert.equal(npm.transport.type, 'stdio');
    assert.equal(npm.runtimeHint, 'npx');
  });

  it('legacy "versions" mirrors packages and remotes (no second answer)', () => {
    const npmLegacy = root.versions.find((v) => v.registryType === 'npm');
    const npm = root.packages.find((p) => p.registryType === 'npm');
    assert.equal(npmLegacy.identifier, npm.identifier);
    assert.equal(npmLegacy.version, npm.version);
    assert.deepEqual(npmLegacy.environmentVariables, npm.environmentVariables);
    const remoteLegacy = root.versions.find((v) => v.registryType === 'remote');
    assert.equal(remoteLegacy.transport.url, root.remotes[0].url);
  });

  it('every environment variable, GATETEST_API_KEY included, is optional', () => {
    const envs = root.packages.flatMap((p) => p.environmentVariables || []);
    assert.ok(envs.find((e) => e.name === 'GATETEST_API_KEY'));
    for (const e of envs) assert.equal(e.isRequired, false, e.name);
    for (const h of root.remotes.flatMap((r) => r.headers || [])) assert.equal(h.isRequired, false, h.name);
  });

  it('copy names no AI vendor or model id', () => {
    const copy = JSON.stringify({ ...root, packages: root.packages.map((p) => ({ ...p, environmentVariables: p.environmentVariables.map((e) => e.description) })) });
    assert.doesNotMatch(read('docs/distribution/MCP-LISTINGS.md') + copy.replace(/ANTHROPIC_API_KEY/g, ''), /anthropic|claude|openai|gemini/i);
  });
});

describe('GT-D.6 directory metadata and install links', () => {
  const cfg = { command: 'npx', args: ['-y', pkg.name] };

  it('smithery.yaml (both copies) launches the real package; glama.json parses', () => {
    for (const f of ['smithery.yaml', 'packages/mcp-server/smithery.yaml']) {
      const y = read(f);
      assert.match(y, /startCommand:\s*\n\s+type: stdio/);
      assert.ok(y.includes(`'${pkg.name}'`), f);
    }
    assert.equal(read('smithery.yaml'), read('packages/mcp-server/smithery.yaml'));
    const g = JSON.parse(read('glama.json'));
    assert.ok(Array.isArray(g.maintainers) && g.maintainers.length > 0);
  });

  it('VS Code one-click URLs decode to the real package', () => {
    const m = doc.match(/vscode:mcp\/install\?(\S+)/);
    assert.ok(m, 'vscode link missing');
    const decoded = JSON.parse(decodeURIComponent(m[1]));
    assert.deepEqual(decoded, { name: 'gatetest', ...cfg });
    const w = doc.match(/insiders\.vscode\.dev\/redirect\/mcp\/install\?name=gatetest&config=(\S+)/);
    assert.ok(w, 'web redirect missing');
    assert.deepEqual(JSON.parse(decodeURIComponent(w[1])), cfg);
  });

  it('Cursor deeplink decodes to the real package', () => {
    const m = doc.match(/cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=gatetest&config=([A-Za-z0-9+/=]+)/);
    assert.ok(m, 'cursor link missing');
    assert.deepEqual(JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')), cfg);
  });

  it('doc says publishing waits on GT-F.33 and names every directory', () => {
    assert.match(doc, /GT-F\.33/);
    for (const d of ['Official MCP Registry', 'GitHub MCP Registry', 'VS Code', 'Cursor', 'Smithery', 'Glama']) assert.ok(doc.includes(d), d);
  });
});
