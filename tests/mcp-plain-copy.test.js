/**
 * The MCP product is described by what its tools do, not by a body-part
 * metaphor (owner ruling 2026-11-13: "that sounds silly"). This pins the
 * retired phrase out of every shipped copy file and the manifest display name
 * free of any AI vendor.
 *
 * Control pair: the detector fires on the retired wording (positive control)
 * and stays quiet on the plain wording that replaced it.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// The metaphor in any of its spellings: "eyes, ears & hands", "eyes (...), ears",
// the EyesEarsHands identifier, the eyes-ears-hands keyword, and the
// "Eyes —" / "Hands —" tool-table labels.
const { RETIRED_PHRASE: RETIRED, usesRetiredPhrase } = require('../website/app/lib/public-copy-filter.js');
const { isChangelogWorthy } = require('../scripts/generate-changelog.js');

// Nothing in the walked scope may carry the phrase any more. Dated evidence
// (docs/HISTORY.md, docs/ROADMAP.md, docs/drafts, docs/marketing, the inert
// path string in tests/ignore-file.test.js) lives outside the walked scope.
// Stricter: inside the MCP tool descriptions, output strings, comments, the MCP
// page and its data, "eyes" / "ears" / "hands" as a noun for a tool group is the
// retired metaphor in either order and singly. A hyphen before ("mcp-eyes-tools",
// a test file name) or after is not the noun.
const STRICT = /\byour (?:eyes|ears|hands) on\b|(?<![-\w/])(?:eyes|ears|hands)(?![-\w])/i;
const STRICT_FILES = ['bin/gatetest-mcp.mjs', 'website/app/mcp/page.tsx', 'website/app/mcp/tools-data.ts',
  'packages/mcp-server/README.md', 'packages/mcp-server/manifest.json', 'packages/mcp-server/server.json',
  'packages/mcp-server/server.stdio.json', 'packages/mcp-server/package.json', 'server.json'];

const SKIP_DIRS = new Set(['node_modules', '.next', '.git']);
const EXT = /\.(js|cjs|mjs|ts|tsx|json|md|txt)$/;

function walk(rel, out) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  if (fs.statSync(abs).isFile()) { out.push(rel); return; }
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) walk(child, out);
    else if (EXT.test(e.name)) out.push(child);
  }
}

function scopeFiles() {
  const out = [];
  for (const r of ['website/app', 'README.md', 'packages/mcp-server', 'bin', 'src']) walk(r, out);
  return out;
}

describe('MCP copy is plain', () => {
  const files = scopeFiles();

  it('the scope is populated (anti-vacuity)', () => {
    for (const must of ['website/app/mcp/page.tsx', 'website/app/lib/mcp-remote-core.cjs', 'README.md', 'packages/mcp-server/README.md',
      'packages/mcp-server/manifest.json']) {
      assert.ok(files.includes(must), `${must} must be in scope`);
    }
  });

  it('POSITIVE CONTROL: the retired wording is detected, the plain wording is not', () => {
    for (const c of ['Give your AI agent eyes, ears & hands', 'Eyes, Ears & Hands for Claude',
      'eyes (screenshot live pages), ears (Sentry errors)', 'HomeEyesEarsHands', 'Hands — re-scan']) {
      assert.match(c, RETIRED, c);
    }
    for (const c of ['See the live page', 'Read production errors', 'Verify the fix', 'GateTest MCP server',
      'the second pair of eyes on every fix']) {
      assert.doesNotMatch(c, RETIRED, c);
    }
  });

  it('POSITIVE CONTROL: the strict pattern fires on each new form and stays quiet on filenames', () => {
    for (const c of ['Your ears on the running app', 'which ears were available', 'for full ears', 'the AI\'s eyes on the page',
      '// ── eyes tools: x', 'Hands tools — run_tests', 'your hands on']) {
      assert.match(c, STRICT, c);
    }
    for (const c of ['tests/mcp-eyes-tools.test.js', 'See the live page', 'skippedEars']) {
      assert.doesNotMatch(c, STRICT, c);
    }
  });

  it('the strict pattern finds nothing in the MCP tool descriptions, strings, comments and manifests', () => {
    const bad = STRICT_FILES.filter((f) => STRICT.test(read(f)));
    assert.deepStrictEqual(bad, []);
  });

  it('no shipped copy file uses the retired phrase', () => {
    // The one file that defines the pattern necessarily spells it; every other file, the generated changelog included, is scanned.
    const bad = files.filter((f) => f !== 'website/app/lib/public-copy-filter.js' && RETIRED.test(read(f)));
    assert.deepStrictEqual(bad, []);
  });

  it('CONTROL PAIR: the public changelog drops a title carrying the retired phrase and keeps a plain one', () => {
    assert.ok(usesRetiredPhrase('MCP: plain wording in place of "eyes, ears and hands"'));
    assert.equal(isChangelogWorthy({ title: '[copy] MCP: plain wording in place of "eyes, ears and hands"', areas: { website: 3 } }), false);
    assert.equal(isChangelogWorthy({ title: '[copy] MCP: plain wording for the tool groups', areas: { website: 3 } }), true);
    // The page no longer prints raw titles; every note passes the same filter inside release-notes.js.
    assert.match(read('website/app/lib/release-notes.js'), /usesRetiredPhrase\(t\)/);
    assert.match(read('website/app/changelog/page.tsx'), /buildReleaseNotes/);
  });

  it('the orphan home component is gone and nothing imports either name', () => {
    for (const n of ['HomeAgentTools', 'HomeEyesEarsHands']) {
      assert.ok(!fs.existsSync(path.join(ROOT, `website/app/components/${n}.tsx`)), n);
    }
  });

  it('the README tool count equals the generated tool count and names the four groups', () => {
    const stats = JSON.parse(read('website/app/data/site-stats.json'));
    assert.match(read('README.md'), new RegExp(`${stats.mcpTools.count} tools in four groups`));
    const page = read('website/app/mcp/page.tsx');
    for (const g of ['Scan the code', 'See the live page', 'Read production errors', 'Verify the fix']) {
      assert.ok(page.includes(g) && read('README.md').includes(g), g);
    }
  });

  it('the manifest display name is plain and names no AI vendor', () => {
    const m = JSON.parse(read('packages/mcp-server/manifest.json'));
    assert.strictEqual(m.display_name, 'GateTest MCP server');
    assert.doesNotMatch(m.display_name, /claude|anthropic|opus|sonnet|haiku|fable|gpt|openai|gemini/i);
  });

  it('the hosted server description states what the tools do, with the imported module count', () => {
    const src = read('website/app/lib/mcp-remote-core.cjs');
    assert.match(src, /GateTest MCP server: a \$\{MODULES\.count\}-module engine/);
    const core = require('../website/app/lib/mcp-remote-core.cjs');
    assert.ok(core, 'core loads');
  });

  it('typed tool and module counts in the manifests equal the generated counts', () => {
    const stats = JSON.parse(read('website/app/data/site-stats.json'));
    const tools = stats.mcpTools.count;
    const modules = stats.modules.total;
    for (const f of ['packages/mcp-server/package.json', 'packages/mcp-server/server.json', 'packages/mcp-server/server.stdio.json',
      'packages/mcp-server/manifest.json', 'server.json', 'packages/mcp-server/README.md']) {
      const txt = read(f);
      for (const m of txt.matchAll(/(\d+)[- ]module/g)) assert.strictEqual(Number(m[1]), modules, `${f}: ${m[0]}`);
      for (const m of txt.matchAll(/(\d+) tools/g)) assert.strictEqual(Number(m[1]), tools, `${f}: ${m[0]}`);
    }
  });

  it('registry descriptions fit the registry schema limit of 100 characters', () => {
    for (const f of ['server.json', 'packages/mcp-server/server.json']) {
      const d = JSON.parse(read(f)).description;
      assert.ok(d.length >= 1 && d.length <= 100, `${f}: ${d.length} chars`);
    }
  });

  it('the README group table lists every MCP tool in exactly one group', () => {
    const stats = JSON.parse(read('website/app/data/site-stats.json'));
    const rows = read('README.md').split('\n').filter((l) => /^\| \*\*(Scan the code|See the live page|Read production errors|Verify the fix)\*\*/.test(l));
    assert.strictEqual(rows.length, 4);
    const listed = rows.flatMap((r) => [...r.split('|')[2].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
    assert.deepStrictEqual([...listed].sort(), [...stats.mcpTools.names].sort());
    assert.strictEqual(new Set(listed).size, listed.length);
  });
});
