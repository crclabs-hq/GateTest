'use strict';

// =============================================================================
// GT-F.56 & GT-F.137 deliverables verification with positive/negative controls.
// Every cited proof file and standing metric in GT-F.56 must exist on disk and
// match website/app/data/rule-standing.json + docs/proofs/*.json exactly.
// GT-F.137 must present exactly 3 licensed zero-egress options with zero
// slop-signal primary faces.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CASE_STUDY_DOC = path.join(ROOT, 'docs', 'case-studies', 'GT-F.56-measured-case-studies.md');
const TYPO_DOC = path.join(ROOT, 'docs', 'design', 'GT-F.137-typography-options.md');
const STANDING_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');

const SLOP_SIGNAL_FACES = ['Inter', 'Space Grotesk', 'Plus Jakarta Sans', 'Geist', 'Geist Mono', 'Instrument Serif'];

function validateCaseStudyDoc(markdown, rootDir = ROOT) {
  const errors = [];
  const standingPath = path.join(rootDir, 'website', 'app', 'data', 'rule-standing.json');
  const standing = JSON.parse(fs.readFileSync(standingPath, 'utf8'));
  const ruleMap = new Map(standing.rules.map((r) => [r.ruleId, r]));

  const caseStudyHeaders = markdown.match(/^## Case Study [1-9]:/gm) || [];
  if (caseStudyHeaders.length !== 3) {
    errors.push(`Expected exactly 3 Case Study sections, found ${caseStudyHeaders.length}`);
  }

  const invMatch = /`(\d+)` total rules — `(\d+)` `proven`[^`]+`(\d+)` `warning`[^`]+`(\d+)` `unproven`/.exec(markdown);
  if (!invMatch) {
    errors.push('Missing overall rule inventory line');
  } else {
    const [, total, proven, warning, unproven] = invMatch.map(Number);
    if (total !== standing.counts.total || proven !== standing.counts.proven || warning !== standing.counts.warning || unproven !== standing.counts.unproven) {
      errors.push(`Overall counts mismatch: doc=${total}/${proven}/${warning}/${unproven} vs standing=${standing.counts.total}/${standing.counts.proven}/${standing.counts.warning}/${standing.counts.unproven}`);
    }
  }

  const proofRefs = [...new Set([...markdown.matchAll(/`(docs\/proofs\/[A-Za-z0-9._-]+\.json)`/g)].map((m) => m[1]))];
  if (proofRefs.length < 6) errors.push(`Expected at least 6 pinned proof JSON citations, found ${proofRefs.length}`);
  for (const rel of proofRefs) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) {
      errors.push(`Cited proof file does not exist on disk: ${rel}`);
      continue;
    }
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!parsed || typeof parsed !== 'object') errors.push(`Cited proof JSON is not an object: ${rel}`);
  }

  // Verify every proof bullet's distinct-repo count against the JSON on disk.
  const bulletRe = /^- `(docs\/proofs\/[A-Za-z0-9._-]+\.json)`: `(\d+)` distinct repositories/gm;
  let bulletCount = 0;
  for (const m of markdown.matchAll(bulletRe)) {
    bulletCount += 1;
    const rel = m[1];
    const claimedRepos = Number(m[2]);
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    const j = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const actualRepos = j.distinctRepositories ?? (Array.isArray(j.repositories) ? j.repositories.length : (Array.isArray(j.repos) ? j.repos.length : null));
    if (actualRepos !== claimedRepos) {
      errors.push(`${rel}: claimed ${claimedRepos} distinct repositories, actual ${actualRepos}`);
    }
    const negMatch = /negative controls: `(\d+)` clean repos[^`\n]*`(\d+)` false blocks/.exec(markdown.slice(m.index, markdown.indexOf('\n', m.index) === -1 ? markdown.length : markdown.indexOf('\n', m.index)));
    if (negMatch && j.negativeControls) {
      const [, claimedClean, claimedFalse] = negMatch.map(Number);
      if (j.negativeControls.cleanRepos !== claimedClean || j.negativeControls.falseBlocks !== claimedFalse) {
        errors.push(`${rel}: negative controls mismatch doc=${claimedClean}/${claimedFalse} vs actual=${j.negativeControls.cleanRepos}/${j.negativeControls.falseBlocks}`);
      }
    }
  }
  if (bulletCount < 8) errors.push(`Expected >= 8 verified proof bullets with distinct repo counts, found ${bulletCount}`);

  // Verify every rule row in Markdown tables matches rule-standing.json exactly.
  const rowRe = /^\|\s*`([a-z0-9:-]+)`\s*\|\s*`(proven|warning|unproven)`\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*([0-9.]+)\s*\|$/gm;
  let rowCount = 0;
  for (const m of markdown.matchAll(rowRe)) {
    rowCount += 1;
    const [, ruleId, st, nStr, tpStr, fpStr, lbStr] = m;
    const entry = ruleMap.get(ruleId);
    if (!entry) {
      errors.push(`Unknown ruleId in table: ${ruleId}`);
      continue;
    }
    if (entry.standing !== st) errors.push(`${ruleId}: standing mismatch (${st} vs ${entry.standing})`);
    if (entry.n !== Number(nStr)) errors.push(`${ruleId}: n mismatch (${nStr} vs ${entry.n})`);
    if (entry.tp !== Number(tpStr)) errors.push(`${ruleId}: tp mismatch (${tpStr} vs ${entry.tp})`);
    if (entry.fp !== Number(fpStr)) errors.push(`${ruleId}: fp mismatch (${fpStr} vs ${entry.fp})`);
    if (Math.abs(entry.lowerBound - Number(lbStr)) > 0.0001) {
      errors.push(`${ruleId}: lowerBound mismatch (${lbStr} vs ${entry.lowerBound})`);
    }
  }
  if (rowCount < 25) errors.push(`Expected >= 25 verified rule table rows, found ${rowCount}`);

  // Verify family standing rollups against rule-standing.json.
  const rollupRe = /^\*\*Families:\*\*\s+([^\n]+)\n\*\*Standing rollup \(`website\/app\/data\/rule-standing\.json`\):\*\*\s+`(\d+)` total rules \(`(\d+)` proven, `(\d+)` warning, `(\d+)` unproven\)\. Proven cohort totals `n = (\d+)`, `tp = (\d+)`, `fp = (\d+)` \(lower bounds `([0-9.]+)`–`([0-9.]+)`\)\./gm;
  let rollupCount = 0;
  for (const m of markdown.matchAll(rollupRe)) {
    rollupCount += 1;
    const prefixes = [...m[1].matchAll(/`([a-z0-9-]+)`/g)].map((p) => p[1]);
    const [, , tot, prov, warn, unprov, pn, ptp, pfp, minLb, maxLb] = m;
    const matched = standing.rules.filter((r) => prefixes.includes(r.ruleId.split(':')[0]));
    const proven = matched.filter((r) => r.standing === 'proven');
    const warning = matched.filter((r) => r.standing === 'warning');
    const unproven = matched.filter((r) => r.standing === 'unproven');
    const sum = (k) => proven.reduce((s, r) => s + Number(r[k] || 0), 0);
    const actualMin = Math.min(...proven.map((r) => r.lowerBound));
    const actualMax = Math.max(...proven.map((r) => r.lowerBound));
    if (matched.length !== Number(tot) || proven.length !== Number(prov) || warning.length !== Number(warn) || unproven.length !== Number(unprov)) {
      errors.push(`Rollup [${prefixes.join(',')}]: counts mismatch`);
    }
    if (sum('n') !== Number(pn) || sum('tp') !== Number(ptp) || sum('fp') !== Number(pfp)) {
      errors.push(`Rollup [${prefixes.join(',')}]: n/tp/fp mismatch`);
    }
    if (Math.abs(actualMin - Number(minLb)) > 0.0001 || Math.abs(actualMax - Number(maxLb)) > 0.0001) {
      errors.push(`Rollup [${prefixes.join(',')}]: lowerBound range mismatch`);
    }
  }
  if (rollupCount !== 3) errors.push(`Expected 3 verified family rollups, found ${rollupCount}`);

  // Verify blind holdout baseline numbers against docs/proofs/holdout-precision-2026-11-30.json.
  const holdoutPath = path.join(rootDir, 'docs', 'proofs', 'holdout-precision-2026-11-30.json');
  const holdout = JSON.parse(fs.readFileSync(holdoutPath, 'utf8'));
  const hMatch = /blind audit of `(\d+)` third-party repositories recorded `(\d+)` judged blocking findings across `(\d+)` rules: only `(\d+)` true positives, `(\d+)` debatable findings, and `(\d+)` false positives \(`blockingPrecision = ([0-9.]+)`/.exec(markdown);
  if (!hMatch) {
    errors.push('Missing blind holdout baseline sentence');
  } else {
    const [, repos, judged, rules, tp, deb, fp, prec] = hMatch;
    if (Number(repos) !== holdout.repos.length || Number(judged) !== holdout.overall.blockingFindingsJudged || Number(rules) !== holdout.overall.rulesThatBlocked || Number(tp) !== holdout.overall.true || Number(deb) !== holdout.overall.debatable || Number(fp) !== holdout.overall.false || Math.abs(Number(prec) - holdout.overall.blockingPrecision) > 0.0001) {
      errors.push('Blind holdout baseline numbers mismatch holdout-precision-2026-11-30.json');
    }
  }

  return { ok: errors.length === 0, errors, proofRefsCount: proofRefs.length, verifiedRows: rowCount, verifiedBullets: bulletCount };
}

function validateTypographyDoc(markdown) {
  const errors = [];
  const optionBlocks = markdown.split(/^## Option /m).slice(1);
  if (optionBlocks.length !== 3) {
    errors.push(`Expected exactly 3 typography options, found ${optionBlocks.length}`);
  }
  const primaryFaces = [];
  for (const rawBlock of optionBlocks) {
    const letter = rawBlock[0];
    const body = rawBlock.split(/\n---\n|\n## /)[0];
    const roles = ['Display', 'UI Sans', 'Monospace'];
    for (const role of roles) {
      const m = new RegExp(`^- \\*\\*${role} \\(\`--font-[a-z]+\`\\):\\*\\* \`([^\`]+)\``, 'm').exec(body);
      if (!m) {
        errors.push(`Option ${letter}: missing ${role} declaration`);
      } else {
        const face = m[1].trim();
        primaryFaces.push({ letter, role, face });
        if (SLOP_SIGNAL_FACES.some((s) => s.toLowerCase() === face.toLowerCase())) {
          errors.push(`Option ${letter}: ${role} uses slop-signal face "${face}"`);
        }
      }
    }
    if (!/SIL OFL 1\.1|Commercial webfont/i.test(body)) errors.push(`Option ${letter}: missing licence specification`);
    if (!/Self-hosted WOFF2 payload budget/i.test(body) || !/zero CDN egress/i.test(body)) {
      errors.push(`Option ${letter}: missing self-hosted WOFF2 payload / zero-CDN-egress budget`);
    }
  }
  if (/fonts\.googleapis\.com|fonts\.gstatic\.com|next\/font\/google/i.test(markdown.replace(/`next\/font\/google`/g, ''))) {
    errors.push('Document recommends external Google Fonts CDN egress');
  }
  const displayFaces = new Set(primaryFaces.filter((f) => f.role === 'Display').map((f) => f.face));
  if (displayFaces.size !== 3) errors.push(`Expected 3 distinct Display faces across options, found ${displayFaces.size}`);
  return { ok: errors.length === 0, errors, optionCount: optionBlocks.length, primaryFaces };
}

describe('GT-F.56 measured case studies deliverable', () => {
  it('exists and every proof file, repo count, negative control, and rule metric matches disk', () => {
    assert.ok(fs.existsSync(CASE_STUDY_DOC), 'GT-F.56 doc is missing');
    assert.ok(fs.existsSync(STANDING_PATH), 'rule-standing.json is missing');
    const md = fs.readFileSync(CASE_STUDY_DOC, 'utf8');
    const res = validateCaseStudyDoc(md, ROOT);
    assert.equal(res.ok, true, `Validation failed:\n${res.errors.join('\n')}`);
    assert.ok(res.proofRefsCount >= 9, `Expected >= 9 proof files, got ${res.proofRefsCount}`);
    assert.ok(res.verifiedRows >= 30, `Expected >= 30 verified rule rows, got ${res.verifiedRows}`);
  });

  it('control pair: rejects nonexistent proof file and fabricated rule count', () => {
    const md = fs.readFileSync(CASE_STUDY_DOC, 'utf8');
    const fakeProof = md.replace('p2-1d-real-world-oss-2026-12-05.json', 'p2-99-nonexistent-2099-01-01.json');
    const r1 = validateCaseStudyDoc(fakeProof, ROOT);
    assert.equal(r1.ok, false, 'Validator must reject nonexistent proof JSON');
    assert.ok(r1.errors.some((e) => e.includes('does not exist on disk')));

    const fakeCount = md.replace('| `ci-security:tag-pin` | `proven` | 470 | 470 | 0 | 0.9919 |', '| `ci-security:tag-pin` | `proven` | 999 | 999 | 0 | 0.9919 |');
    const r2 = validateCaseStudyDoc(fakeCount, ROOT);
    assert.equal(r2.ok, false, 'Validator must reject fabricated rule counts');
    assert.ok(r2.errors.some((e) => e.includes('ci-security:tag-pin: n mismatch')));
  });
});

describe('GT-F.137 typography options deliverable', () => {
  it('presents exactly 3 distinct licensed zero-egress options with zero slop-signal primary faces', () => {
    assert.ok(fs.existsSync(TYPO_DOC), 'GT-F.137 doc is missing');
    const md = fs.readFileSync(TYPO_DOC, 'utf8');
    const res = validateTypographyDoc(md);
    assert.equal(res.ok, true, `Validation failed:\n${res.errors.join('\n')}`);
    assert.equal(res.optionCount, 3);
  });

  it('control pair: rejects slop-signal primary face or external font CDN recommendation', () => {
    const md = fs.readFileSync(TYPO_DOC, 'utf8');
    const withSlop = md.replace('`Red Hat Display`', '`Space Grotesk`');
    const r1 = validateTypographyDoc(withSlop);
    assert.equal(r1.ok, false, 'Validator must reject Space Grotesk primary face');
    assert.ok(r1.errors.some((e) => e.includes('slop-signal face')));

    const withCdn = `${md}\nLoad from https://fonts.googleapis.com/css2?family=Inter\n`;
    const r2 = validateTypographyDoc(withCdn);
    assert.equal(r2.ok, false, 'Validator must reject external Google Fonts CDN egress');
    assert.ok(r2.errors.some((e) => e.includes('external Google Fonts CDN')));
  });
});
