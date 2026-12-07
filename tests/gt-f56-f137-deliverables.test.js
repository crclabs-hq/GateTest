'use strict';

// =============================================================================
// GT-F.56 & GT-F.137 deliverables verification with positive/negative controls.
// Immutable docs/proofs/*.json figures are verified by exact equality; live
// website/app/data/rule-standing.json checks enforce monotonic non-regression
// invariants so future standing waves (e.g. 102 -> 103) stay green.
// GT-F.137 must present 3 licensed zero-egress options with zero slop faces.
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
const BLOCKED_FONT_CDN_RE = /fonts\.googleapis\.com|fonts\.gstatic\.com|next\/font\/google|use\.typekit\.net|cdn\.jsdelivr\.net|unpkg\.com/i;

function extractProofCounts(j) {
  const repos = j.distinctRepositories ?? (Array.isArray(j.repositories) ? j.repositories.length : (Array.isArray(j.repos) ? j.repos.length : null));
  const judged = typeof j.totalJudged === 'number' ? j.totalJudged : null;
  let promoted = null;
  let held = null;
  if (Array.isArray(j.ruleSummaries)) {
    promoted = j.ruleSummaries.filter((r) => r.earnsProven === true).length;
    held = j.ruleSummaries.filter((r) => r.earnsProven === false).length
      + (Array.isArray(j.honestlyNotPromoted) ? j.honestlyNotPromoted.length : 0);
  } else if (j.rulesPromoted && typeof j.rulesPromoted === 'object') {
    promoted = Array.isArray(j.rulesPromoted) ? j.rulesPromoted.length : Object.keys(j.rulesPromoted).length;
    held = Array.isArray(j.rulesHonestlyHeld)
      ? j.rulesHonestlyHeld.length
      : (j.rulesHonestlyHeld && typeof j.rulesHonestlyHeld === 'object' ? Object.keys(j.rulesHonestlyHeld).length : 0);
  }
  return { repos, judged, promoted, held };
}

function validateCaseStudyDoc(markdown, rootDir = ROOT, standingOverride = null) {
  const errors = [];
  const standing = standingOverride || JSON.parse(fs.readFileSync(path.join(rootDir, 'website', 'app', 'data', 'rule-standing.json'), 'utf8'));
  const ruleMap = new Map(standing.rules.map((r) => [r.ruleId, r]));

  if (!/^\*\*Snapshot date:\*\*\s+`\d{4}-\d{2}-\d{2}`\s*\|\s*\*\*Status:\*\*\s+Draft for Owner review \(`D-O`\)/m.test(markdown)) {
    errors.push('Missing dated measurement snapshot / Owner review header');
  }

  const caseStudyHeaders = markdown.match(/^## Case Study [1-9]:/gm) || [];
  if (caseStudyHeaders.length !== 3) {
    errors.push(`Expected exactly 3 Case Study sections, found ${caseStudyHeaders.length}`);
  }

  const invMatch = /`(\d+)` total rules — `(\d+)` `proven`[^`]+`(\d+)` `warning`[^`]+`(\d+)` `unproven`/.exec(markdown);
  if (!invMatch) {
    errors.push('Missing overall rule inventory line');
  } else {
    const [, total, proven, warning, unproven] = invMatch.map(Number);
    if (total !== proven + warning + unproven) {
      errors.push(`Overall inventory internally inconsistent: ${total} != ${proven}+${warning}+${unproven}`);
    }
    if (standing.counts.total < total || standing.counts.proven < proven) {
      errors.push(`Live standing regressed below snapshot: live=${standing.counts.total}/${standing.counts.proven} < doc=${total}/${proven}`);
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

  // Exact verification of immutable docs/proofs/*.json bullets (fail-closed).
  const bulletRe = /^- `(docs\/proofs\/[A-Za-z0-9._-]+\.json)`: `(\d+)` distinct repositories/gm;
  let bulletCount = 0;
  for (const m of markdown.matchAll(bulletRe)) {
    bulletCount += 1;
    const rel = m[1];
    const claimedRepos = Number(m[2]);
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    const j = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const actual = extractProofCounts(j);
    const lineEnd = markdown.indexOf('\n', m.index);
    const line = markdown.slice(m.index, lineEnd === -1 ? markdown.length : lineEnd);

    if (actual.repos !== claimedRepos) {
      errors.push(`${rel}: claimed ${claimedRepos} distinct repositories, actual ${actual.repos}`);
    }
    const judgedMatch = /`(\d+)` judged findings/.exec(line);
    if (judgedMatch || actual.judged !== null) {
      if (!judgedMatch || actual.judged !== Number(judgedMatch[1])) {
        errors.push(`${rel}: totalJudged mismatch doc=${judgedMatch ? judgedMatch[1] : 'missing'} vs actual=${actual.judged}`);
      }
    }
    const promotedMatch = /`(\d+)`(?: [A-Za-z0-9/ -]+)? promoted/.exec(line);
    if (!promotedMatch || actual.promoted !== Number(promotedMatch[1])) {
      errors.push(`${rel}: promoted count mismatch doc=${promotedMatch ? promotedMatch[1] : 'missing'} vs actual=${actual.promoted}`);
    }
    const heldMatch = /`(\d+)` (?:rules )?(?:honestly )?held/.exec(line);
    if (!heldMatch || actual.held !== Number(heldMatch[1])) {
      errors.push(`${rel}: held count mismatch doc=${heldMatch ? heldMatch[1] : 'missing'} vs actual=${actual.held}`);
    }
    if (/negative[- ]control/i.test(line)) {
      const negCtrl = /negative controls: `(\d+)` clean repos[^\n]*?`(\d+)` false blocks/.exec(line);
      const negHoldout = /negative-control holdout scanned `(\d+)` repos with `(\d+)` false positives/.exec(line);
      if (negCtrl) {
        if (!j.negativeControls || typeof j.negativeControls !== 'object') {
          errors.push(`${rel}: negative controls cited in doc but j.negativeControls is missing`);
        } else if (j.negativeControls.cleanRepos !== Number(negCtrl[1]) || j.negativeControls.falseBlocks !== Number(negCtrl[2])) {
          errors.push(`${rel}: negative controls mismatch doc=${negCtrl[1]}/${negCtrl[2]} vs actual=${j.negativeControls.cleanRepos}/${j.negativeControls.falseBlocks}`);
        }
      } else if (negHoldout) {
        if (!j.negativeControlHoldout20 || !Array.isArray(j.negativeControlHoldout20.results)) {
          errors.push(`${rel}: negative-control holdout cited in doc but j.negativeControlHoldout20 is missing`);
        } else {
          const sumFp = j.negativeControlHoldout20.results.reduce((s, r) => s + Number(r.falsePositives || 0), 0);
          if (j.negativeControlHoldout20.reposScanned !== Number(negHoldout[1]) || sumFp !== Number(negHoldout[2])) {
            errors.push(`${rel}: negativeControlHoldout20 mismatch doc=${negHoldout[1]}/${negHoldout[2]} vs actual=${j.negativeControlHoldout20.reposScanned}/${sumFp}`);
          }
        }
      } else {
        errors.push(`${rel}: unparseable negative-control citation`);
      }
    }
  }
  if (bulletCount < 8) errors.push(`Expected >= 8 verified proof bullets with distinct repo counts, found ${bulletCount}`);

  // Anti-Deaf-Scanner: every 0-false-block / 0-false-positive line must disclose unparsedFiles.
  for (const line of markdown.split('\n')) {
    if (/`0`\s+false\s+(?:blocks|positives)/i.test(line) && !/unparsedFiles/i.test(line)) {
      errors.push(`Missing unparsedFiles disclosure on zero-false-block line: ${line.slice(0, 80)}`);
    }
  }

  // Monotonic non-regression invariants on tabled rules against live rule-standing.json.
  const rowRe = /^\|\s*`([a-z0-9:-]+)`\s*\|\s*`(proven|warning|unproven)`\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*([0-9.]+)\s*\|$/gm;
  let rowCount = 0;
  for (const m of markdown.matchAll(rowRe)) {
    rowCount += 1;
    const [, ruleId, st, nStr, tpStr, fpStr, lbStr] = m;
    const docN = Number(nStr);
    const docTp = Number(tpStr);
    const docFp = Number(fpStr);
    const docLb = Number(lbStr);
    const entry = ruleMap.get(ruleId);
    if (!entry) {
      errors.push(`Unknown ruleId in table: ${ruleId}`);
      continue;
    }
    if (docN !== docTp + docFp) errors.push(`${ruleId}: snapshot n != tp + fp (${docN} != ${docTp}+${docFp})`);
    if (entry.n < docN) errors.push(`${ruleId}: doc n (${docN}) exceeds live rule-standing n (${entry.n})`);
    if (st === 'proven' && docLb < 0.95) errors.push(`${ruleId}: doc proven lowerBound ${docLb} < 0.95`);
    if (st === 'proven' && entry.standing === 'proven' && entry.lowerBound < 0.95) {
      errors.push(`${ruleId}: live proven lowerBound ${entry.lowerBound} < 0.95`);
    }
  }
  if (rowCount < 25) errors.push(`Expected >= 25 verified rule table rows, found ${rowCount}`);

  // Monotonic non-regression invariants on family rollups against live rule-standing.json.
  const rollupRe = /^\*\*Families:\*\*\s+([^\n]+)\n\*\*Standing rollup \(`website\/app\/data\/rule-standing\.json`, \d{4}-\d{2}-\d{2} snapshot\):\*\*\s+`(\d+)` total rules \(`(\d+)` proven, `(\d+)` warning, `(\d+)` unproven\)\. Proven cohort totals `n = (\d+)`, `tp = (\d+)`, `fp = (\d+)` \(lower bounds `([0-9.]+)`–`([0-9.]+)`\)\./gm;
  let rollupCount = 0;
  for (const m of markdown.matchAll(rollupRe)) {
    rollupCount += 1;
    const prefixes = [...m[1].matchAll(/`([a-z0-9-]+)`/g)].map((p) => p[1]);
    const [, , tot, prov, warn, unprov, pn, ptp, pfp, minLb, maxLb] = m;
    const matched = standing.rules.filter((r) => prefixes.includes(r.ruleId.split(':')[0]));
    const proven = matched.filter((r) => r.standing === 'proven');
    const sumN = proven.reduce((s, r) => s + Number(r.n || 0), 0);
    if (Number(tot) !== Number(prov) + Number(warn) + Number(unprov) || Number(pn) !== Number(ptp) + Number(pfp)) {
      errors.push(`Rollup [${prefixes.join(',')}]: snapshot totals internally inconsistent`);
    }
    if (Number(minLb) < 0.95 || Number(maxLb) < Number(minLb)) {
      errors.push(`Rollup [${prefixes.join(',')}]: invalid proven lowerBound range`);
    }
    if (matched.length < Number(tot) || proven.length < Number(prov) || sumN < Number(pn)) {
      errors.push(`Rollup [${prefixes.join(',')}]: live cohort regressed below snapshot`);
    }
  }
  if (rollupCount !== 3) errors.push(`Expected 3 verified family rollups, found ${rollupCount}`);

  // Exact verification of immutable blind holdout baseline + unparsedFiles disclosure.
  const holdout = JSON.parse(fs.readFileSync(path.join(rootDir, 'docs', 'proofs', 'holdout-precision-2026-11-30.json'), 'utf8'));
  const hMatch = /blind audit of `(\d+)` third-party repositories recorded `(\d+)` judged blocking findings across `(\d+)` rules: only `(\d+)` true positives, `(\d+)` debatable findings, and `(\d+)` false positives \(`blockingPrecision = ([0-9.]+)`[^)\n]*\)/.exec(markdown);
  if (!hMatch) {
    errors.push('Missing blind holdout baseline sentence');
  } else {
    const [fullMatch, repos, judged, rules, tp, deb, fp, prec] = hMatch;
    if (Number(repos) !== holdout.repos.length || Number(judged) !== holdout.overall.blockingFindingsJudged || Number(rules) !== holdout.overall.rulesThatBlocked || Number(tp) !== holdout.overall.true || Number(deb) !== holdout.overall.debatable || Number(fp) !== holdout.overall.false || Math.abs(Number(prec) - holdout.overall.blockingPrecision) > 0.0001) {
      errors.push('Blind holdout baseline numbers mismatch holdout-precision-2026-11-30.json');
    }
    if (!/unparsedFiles/i.test(fullMatch)) {
      errors.push('Blind holdout baseline missing unparsedFiles disclosure');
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
    for (const role of ['Display', 'UI Sans', 'Monospace']) {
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
  if (BLOCKED_FONT_CDN_RE.test(markdown)) {
    errors.push('Document references external font CDN or next/font/google egress');
  }
  const displayFaces = new Set(primaryFaces.filter((f) => f.role === 'Display').map((f) => f.face));
  if (displayFaces.size !== 3) errors.push(`Expected 3 distinct Display faces across options, found ${displayFaces.size}`);
  return { ok: errors.length === 0, errors, optionCount: optionBlocks.length, primaryFaces };
}

describe('GT-F.56 measured case studies deliverable', () => {
  it('verifies immutable proof bundles exactly and live rule-standing monotonically', () => {
    assert.ok(fs.existsSync(CASE_STUDY_DOC), 'GT-F.56 doc is missing');
    assert.ok(fs.existsSync(STANDING_PATH), 'rule-standing.json is missing');
    const md = fs.readFileSync(CASE_STUDY_DOC, 'utf8');
    const res = validateCaseStudyDoc(md, ROOT);
    assert.equal(res.ok, true, `Validation failed:\n${res.errors.join('\n')}`);
    assert.ok(res.proofRefsCount >= 10, `Expected >= 10 proof files, got ${res.proofRefsCount}`);
    assert.ok(res.verifiedRows >= 30, `Expected >= 30 verified rule rows, got ${res.verifiedRows}`);

    // Forward-compatibility: simulated Wave 49 (102 -> 103 proven) stays green.
    const live = JSON.parse(fs.readFileSync(STANDING_PATH, 'utf8'));
    const nextWave = {
      ...live,
      counts: { ...live.counts, total: live.counts.total + 1, proven: live.counts.proven + 1 },
      rules: [...live.rules.map((r) => (r.ruleId === 'ci-security:tag-pin' ? { ...r, n: r.n + 5, tp: r.tp + 5 } : r)), { ruleId: 'python:future-wave-49', standing: 'proven', n: 80, tp: 80, fp: 0, lowerBound: 0.9542 }],
    };
    const rWave = validateCaseStudyDoc(md, ROOT, nextWave);
    assert.equal(rWave.ok, true, `Future standing wave broke validator:\n${rWave.errors.join('\n')}`);
  });

  it('control pairs: rejects fabricated rules, inflated n, proof contradictions, bad negative controls, and missing unparsedFiles', () => {
    const md = fs.readFileSync(CASE_STUDY_DOC, 'utf8');
    const cases = [
      ['nonexistent proof', md.replace('p2-1d-real-world-oss-2026-12-05.json', 'p2-99-nonexistent-2099-01-01.json'), 'does not exist on disk'],
      ['unknown ruleId', md.replace('`ci-security:tag-pin`', '`ci-security:fabricated-rule`'), 'Unknown ruleId'],
      ['inflated n', md.replace('| `ci-security:tag-pin` | `proven` | 470 | 470 | 0 | 0.9919 |', '| `ci-security:tag-pin` | `proven` | 999999 | 999999 | 0 | 0.9919 |'), 'exceeds live rule-standing n'],
      ['held mismatch', md.replace('`1` honestly held (`dockerfile:apt-no-cleanup`', '`0` held (`dockerfile:apt-no-cleanup`'), 'held count mismatch'],
      ['promoted mismatch', md.replace('`5` promoted cloud IaC rules', '`6` promoted cloud IaC rules'), 'promoted count mismatch'],
      ['totalJudged mismatch', md.replace('`635` judged findings', '`999` judged findings'), 'totalJudged mismatch'],
      ['negative control count mismatch', md.replace('negative controls: `10` clean repos (`5` k8s, `5` systemd), `0` false blocks', 'negative controls: `99` clean repos (`5` k8s, `5` systemd), `0` false blocks'), 'negative controls mismatch'],
      ['missing negativeControls field', md.replace('`5` honestly held.', '`5` honestly held, negative controls: `10` clean repos, `0` false blocks (`unparsedFiles: not recorded in these proof bundles`).'), 'j.negativeControls is missing'],
      ['blind holdout mismatch', md.replace('`949` judged blocking findings', '`950` judged blocking findings'), 'Blind holdout baseline numbers mismatch'],
      ['missing unparsedFiles disclosure', md.replace('`0` false blocks (`unparsedFiles: not recorded in these proof bundles`)', '`0` false blocks'), 'Missing unparsedFiles disclosure'],
    ];
    for (const [label, mutated, expectedErr] of cases) {
      assert.notEqual(mutated, md, `Test setup failed to mutate doc for: ${label}`);
      const r = validateCaseStudyDoc(mutated, ROOT);
      assert.equal(r.ok, false, `Validator must reject ${label}`);
      assert.ok(r.errors.some((e) => e.includes(expectedErr)), `${label}: expected "${expectedErr}" in [${r.errors.join('; ')}]`);
    }
  });
});

describe('GT-F.137 typography options deliverable', () => {
  it('presents 3 distinct licensed zero-egress options with zero slop-signal primary faces', () => {
    assert.ok(fs.existsSync(TYPO_DOC), 'GT-F.137 doc is missing');
    const res = validateTypographyDoc(fs.readFileSync(TYPO_DOC, 'utf8'));
    assert.equal(res.ok, true, `Validation failed:\n${res.errors.join('\n')}`);
    assert.equal(res.optionCount, 3);
  });

  it('control pairs: rejects slop-signal primary faces and all external font CDN/egress references', () => {
    const md = fs.readFileSync(TYPO_DOC, 'utf8');
    const rSlop = validateTypographyDoc(md.replace('`Red Hat Display`', '`Space Grotesk`'));
    assert.equal(rSlop.ok, false);
    assert.ok(rSlop.errors.some((e) => e.includes('slop-signal face')));

    for (const badRef of ['https://fonts.googleapis.com/css2', '`next/font/google`', 'https://use.typekit.net/abc.css', 'https://cdn.jsdelivr.net/font', 'https://unpkg.com/font']) {
      const rCdn = validateTypographyDoc(`${md}\n${badRef}\n`);
      assert.equal(rCdn.ok, false, `Validator must reject ${badRef}`);
      assert.ok(rCdn.errors.some((e) => e.includes('external font CDN')));
    }
  });
});
