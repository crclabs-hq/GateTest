// =============================================================================
// PUBLIC COPY NEVER NAMES VERCEL (Craig 2026-11-24: "i dont want customers to
// see vercel").
// =============================================================================
// Scope: every source a customer can read as a page, a static file, a listing
// or a module description. NOT in scope, on purpose:
//   - website/app/lib, api, admin: internal code; engine detection of a
//     customer's vercel.json or @vercel/* packages must keep working.
//   - website/app/legal: sub-processor disclosures must name vendors.
//   - website/app/data/changelog.json: generated commit titles, history.
//   - docs/: dated evidence.
// The three generated module-description files are listed explicitly because
// they render on /how-it-works and through the hosted MCP list_modules tool.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const SCOPE_DIRS = ['website/app', 'website/public'];
const SCOPE_FILES = [
  'README.md',
  'integrations/marketplace/listing.md',
  'website/app/lib/mcp-remote-modules.json',
  'src/core/module-manifest.js',
  'bin/gatetest.js', // CLI --help text a customer reads
  'bin/gatetest-mcp.mjs',
];
const EXCLUDE = [
  /^website\/app\/lib\//,
  /^website\/app\/api\//,
  /^website\/app\/admin\//,
  /^website\/app\/legal\//,
  /^website\/app\/data\/changelog\.json$/,
  /\.(png|jpg|jpeg|ico|svg|woff2?|lock)$/,
];
const SCAN_EXT = /\.(tsx?|jsx?|mjs|cjs|md|txt|json|html|xml)$/;

function walk(dir, out) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.name === 'node_modules' || e.name === '.next') continue;
    if (e.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
}

function scopedFiles() {
  const all = [];
  for (const d of SCOPE_DIRS) if (fs.existsSync(path.join(ROOT, d))) walk(d, all);
  const files = all.filter((f) => SCAN_EXT.test(f) && !EXCLUDE.some((re) => re.test(f)));
  for (const f of SCOPE_FILES) if (fs.existsSync(path.join(ROOT, f))) files.push(f);
  return files;
}

function hits(text) {
  const found = [];
  text.split('\n').forEach((line, i) => { if (/vercel/i.test(line)) found.push(i + 1); });
  return found;
}

describe('public copy never names Vercel', () => {
  it('the control: the matcher flags a line that names it and passes one that does not', () => {
    assert.deepStrictEqual(hits('a\nruns on Vercel edge\nb'), [2]);
    assert.deepStrictEqual(hits('route declares runtime=edge'), []);
  });

  it('the scope is not empty (a guard that scans nothing proves nothing)', () => {
    const files = scopedFiles();
    assert.ok(files.length > 50, `only ${files.length} files in scope`);
    assert.ok(files.includes('website/app/components/howitworks/modules-data.ts'));
    assert.ok(files.includes('website/app/trust/trust-content.ts'));
  });

  it('no rendered public source contains the word', () => {
    const bad = [];
    for (const f of scopedFiles()) {
      for (const n of hits(fs.readFileSync(path.join(ROOT, f), 'utf8'))) bad.push(`${f}:${n}`);
    }
    assert.deepStrictEqual(bad, [], `Vercel named in public copy:\n  ${bad.join('\n  ')}`);
  });
});
