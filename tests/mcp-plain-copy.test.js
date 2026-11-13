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
const RETIRED = /eyes[^.\n]{0,60}\bears\b|eyes-ears-hands|EyesEarsHands|\b(?:Eyes|Ears|Hands) —|your eyes on/i;

// Nothing in the walked scope may carry the phrase any more. Dated evidence
// (docs/HISTORY.md, docs/ROADMAP.md, docs/drafts, docs/marketing, the inert
// path string in tests/ignore-file.test.js) lives outside the walked scope.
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

  it('no shipped copy file uses the retired phrase', () => {
    const bad = files.filter((f) => RETIRED.test(read(f)));
    assert.deepStrictEqual(bad, []);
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
});
