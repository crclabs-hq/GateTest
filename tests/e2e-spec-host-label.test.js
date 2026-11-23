'use strict';

/**
 * The e2e specs must not expect the git host under its retired display name.
 *
 * Craig renamed the git host Merjax on 2026-11-10. The app's label lives in
 * website/app/lib/sign-in-providers.js (UNAVAILABLE) and website/app/lib/gluecron-door.ts;
 * a spec that still expects the text "Gluecron" fails the Website E2E nightly while every
 * fast-suite test stays green. Identifiers, routes, hosts and env names keep the old word
 * (compatibility names) and are lower-case, so only the capitalised display label is
 * flagged, and only inside a string literal on a code line (comment lines are prose). A line carrying `retired-ok:` is skipped.
 * tests/retired-names.test.js cannot hold this: it lists no entry for the host rename.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const E2E_DIR = path.resolve(__dirname, '..', 'website', 'e2e');
const LABEL = /\bGluecron\b/;
const LITERAL = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`/g;

function specFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...specFiles(p));
    else if (/\.spec\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Lines whose string literals carry the retired display label. */
function findLabelHits(source) {
  const hits = [];
  source.split(/\r?\n/).forEach((line, i) => {
    if (line.includes('retired-ok:') || /^\s*(\/\/|\/\*|\*)/.test(line)) return;
    for (const lit of line.match(LITERAL) || []) {
      if (LABEL.test(lit)) hits.push({ line: i + 1, literal: lit });
    }
  });
  return hits;
}

describe('e2e specs name the git host by its current label', () => {
  it('control: the old spec text is caught, comments and lower-case ids are not', () => {
    const old = 'await expect(glue).toContainText("Gluecron sign-in is not switched on yet.");';
    assert.equal(findLabelHits(old).length, 1);
    assert.equal(findLabelHits('filter({ hasText: `Gluecron` })').length, 1);
    assert.equal(findLabelHits('// Gluecron: listed, unavailable').length, 0);
    assert.equal(findLabelHits(' * 1. the header\'s "Install Gluecron" stays').length, 0);
    assert.equal(findLabelHits('import { X } from "../app/lib/gluecron-door"; goto("/connect/gluecron")').length, 0);
    assert.equal(findLabelHits('toContainText("Gluecron") // retired-ok: a dated record').length, 0);
    assert.equal(findLabelHits('toContainText("Merjax sign-in is not switched on yet.")').length, 0);
  });

  it('the specs are found (a probe that reports silence needs a positive control)', () => {
    assert.ok(specFiles(E2E_DIR).length >= 5);
  });

  it('no spec expects the retired display label in a string literal', () => {
    const bad = [];
    for (const f of specFiles(E2E_DIR)) {
      for (const h of findLabelHits(fs.readFileSync(f, 'utf8'))) {
        bad.push(`${path.relative(E2E_DIR, f)}:${h.line} ${h.literal}`);
      }
    }
    assert.deepEqual(bad, [], 'import the label from app/lib/sign-in-providers.js or use "Merjax"');
  });
});
