'use strict';

// Merjax rename (Craig 2026-11-10): customer-facing copy under
// website/app/components says Merjax, not Gluecron. The one allowed
// old-name mention ("formerly Gluecron") lives on the stack page and in the
// legal sub-processor entry, never in components. A line marked
// `retired-ok:` is exempt.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'website', 'app', 'components');
const OLD_NAME = /gluecron/i;

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(tsx|ts|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

// A trailing engine directive (`// gluecron:allow-static-scan — reason`) is
// read by the scanner, never rendered, and keeps its name until the engine
// renames it; it is cut before the line is judged.
const ENGINE_DIRECTIVE = /\/\/\s*gluecron:allow-[\w-]+.*$/;

// Pure: lines that render the old name (comments and identifiers are not
// rendered: a quoted or JSX-text occurrence is).
function renderedOldName(source) {
  return source.split('\n').map((line, i) => ({ line, n: i + 1 })).filter(({ line: raw }) => {
    const line = raw.replace(ENGINE_DIRECTIVE, '');
    if (!OLD_NAME.test(line)) return false;
    if (/retired-ok:/.test(line)) return false;
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return false;
    if (/^import\b/.test(t)) return false;
    return true;
  });
}

test('components render no Gluecron (control: the repo today)', () => {
  const hits = [];
  for (const f of walk(ROOT)) {
    for (const h of renderedOldName(fs.readFileSync(f, 'utf8'))) hits.push(`${path.relative(ROOT, f)}:${h.n}`);
  }
  assert.deepEqual(hits, []);
});

test('control pair: a rendered Gluecron fires; retired-ok and comments stay quiet', () => {
  assert.equal(renderedOldName('<span>Gluecron</span>').length, 1);
  assert.equal(renderedOldName('name: "Gluecron", href: "https://gluecron.com"').length, 1);
  assert.equal(renderedOldName('<span>Gluecron</span> {/* retired-ok: history */}').length, 0);
  assert.equal(renderedOldName(' * Gluecron door notes').length, 0);
  assert.equal(renderedOldName('<span>Merjax</span>').length, 0);
  assert.equal(renderedOldName('{ name: "x", description: "y" }, // gluecron:allow-static-scan — module text').length, 0);
  assert.equal(renderedOldName('{ name: "Gluecron" }, // gluecron:allow-static-scan — module text').length, 1);
});

test('"formerly Gluecron" appears once on the stack page and once in the legal entry', () => {
  const stack = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'stack', 'page.tsx'), 'utf8');
  const facts = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'legal', '_facts.js'), 'utf8');
  assert.equal((stack.match(/formerly Gluecron/g) || []).length, 1);
  assert.equal((facts.match(/formerly Gluecron/g) || []).length, 1);
});
