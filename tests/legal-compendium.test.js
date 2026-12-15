'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installTsRequire } = require('./helpers/route-harness');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const P = require(path.join(APP, 'legal', '_pages.js'));

function renderedText(doc) {
  const out = [doc.title, doc.intro || ''];
  for (const s of doc.sections) {
    out.push(s.heading);
    for (const b of s.body) {
      if ('p' in b) out.push(b.p);
      else if ('h3' in b) out.push(b.h3);
      else if ('list' in b) out.push(...b.list);
      else out.push(...b.table.headers, ...b.table.rows.flat());
    }
  }
  return out.join('\n');
}

before(() => {
  installTsRequire();
});

describe('/legal-compendium word-for-word legal review hub', () => {
  it('renders every published policy plus the Enterprise MSA and zero-keylogging disclosure with zero placeholders', () => {
    const compendiumSrc = fs.readFileSync(path.join(APP, 'legal-compendium', 'page.tsx'), 'utf8');
    const legalIndexSrc = fs.readFileSync(path.join(APP, 'legal', 'page.tsx'), 'utf8');
    assert.match(legalIndexSrc, /href="\/legal-compendium"/);
    for (const p of P.publishedLegalPages()) {
      assert.ok(compendiumSrc.includes(`href: "${p.href}"`), `compendium missing ${p.href}`);
    }

    const { ENTERPRISE_MSA_DOC } = require(path.join(APP, 'legal-compendium', 'enterprise-msa-doc.ts'));
    const { EVIDENCE_LEDGER_DOC } = require(path.join(APP, 'legal-compendium', 'evidence-ledger-doc.ts'));
    const msaText = renderedText(ENTERPRISE_MSA_DOC);
    const evText = renderedText(EVIDENCE_LEDGER_DOC);

    assert.match(msaText, /Consumer Guarantees Act 1993 \(section 43\)/);
    assert.match(msaText, /Fair Trading Act 1986 \(section 5D\)/);
    assert.match(evText, /Zero Keystroke Logging/i);
    assert.match(evText, /never records raw keystrokes/i);

    for (const text of [msaText, evText]) {
      const withoutLinks = text.replace(/\[[^\]]+\]\([^)]+\)/g, '');
      assert.doesNotMatch(withoutLinks, /\[[^\]]*\]/, 'compendium document left an unfilled bracket');
      assert.doesNotMatch(text, /\bDRAFT\b|\bTBD\b|requires attorney review/i);
    }
  });
});
