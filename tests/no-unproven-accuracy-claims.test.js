// Public copy may not claim completeness, superiority or accuracy that no
// measurement backs (Craig 2026-11-25: public pages show only real,
// reproducible data). Add a phrase here when a claim is found that a
// measurement contradicts; scope a line with `claim-ok:` plus a reason only
// when it is a quotation or a denial ("we do not claim ...").
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// The TypeScript compiler API reads the copy: only string, template and JSX
// text nodes are judged, so comments are never rendered text and JSX text
// that starts with `*` is still seen.
const ts = require(require.resolve('typescript', { paths: [path.join(__dirname, '..', 'website')] }));

const ROOT = path.join(__dirname, '..', 'website', 'app');
const BANNED = [
  /covers everything/i,
  /all the security patterns/i,
  /zero false positives?/i,
  /catches every/i,
  /nothing ships unchecked/i,
  /includes everything \w+ does/i,
  /replace [\w ]{1,30} entirely/i,
  /invisible to (a )?(linters?|eslint|snyk|codeql|sonarqube|semgrep|static analysis|pattern)/i,
  /no other (security )?tool covers/i,
  /no linter can touch/i,
  /any issue type/i,
  /no rule covers/i,
  /zero coverage/i,
  /not pattern-matched/i,
  /can['’]?t find any/i,
  /\d+\+?\s*more (dimensions|failure modes|modules|checks|categories|rules)/i,
  /(plus|and|for) everything (else|outside|ESLint|[\w' ]{0,20} can['’]?t)/i,
  /anything nobody/i,
  /same (security|attack) classes/i,
  /better choice/i,
];

// Ranking and speed words are banned only on the comparison and for/ pages, where the
// claim is against a rival and needs a generated measurement. A genuine
// exception (a rival's own documented behaviour) carries `claim-ok: <reason>`.
const COMPARE_ONLY = [
  /\bfaster\b/i,
  /\bin (seconds|minutes)\b/i,
  /\bminutes,? not\b/i,
  /\b(better|wins?|beats?|replaces?|replacements?|outperforms?|superior)\b/i,
  /\b(nobody|no other|no static analy[sz]er|miss(es)?)\b/i,
  /\bmore than\b/i,
  /\bonly tool\b/i,
  /\b(beyond|wider)\b/i,
  /explicitly (requires|forbids|lists|calls out)/i,
  /most (often|commonly) cited|commonly cites|successive .{0,30}decisions/i,
  /(assessors?|auditors?|testers?) (actually )?(look|ask|care|check)/i,
  /(audit|certification)s? (still )?(needs?|requires?)\b/i,
  /assessors? (run|certif)|certified assessor|recognised assessor|self-assessed/i,
  /\bnot just\b|\bfurther\b|\bmost teams\b|highest-signal/i,
  /tuned for [\w ]{0,30}compliance|\w+ compliance`/i,
  /\bcompliance\b(?<!not a compliance)(?<!not a compliance assessment)(?<!compliance auditor)(?<!SOC 2 compliance)(?<!compliance scan)/i,
  /auditors? (collect|expect|require)|audits? ask/i,
  /(GDPR|HIPAA|CCPA|NIS2|DORA|PIPEDA|PDPA|IM8|NZISM|CCSPA|CNIL|ICO|OAIC|Essential Eight|Article \d+|Privacy Act|SOX|PCI)[^.]{0,50}\b(requires|calls out|treats [^.]{0,40} as)\b/i,
  /-defensible|lowest bar|\barticle \d+ is about|\bis about\b/i,
  /\bgate failure\b[^.]{0,60}tsconfig|tsconfig[^.]{0,60}(\bgate failure\b|\bblocks the (gate|PR))/i,
  /\b(all|each) (of )?(the )?(four|users|projects|JS\/TS projects|ecosystems|repos?)\b/i,
  /\b(goes further|gaps?|dramatically|switching|impossible|complete picture|beginning|built for 2026)\b/i,
  /ship(ping)? (\w+ )?with confidence/i,
  /\bcan['\u2019]?t do\b/i,
  /\bno [\w-]+ (covers|catches|finds|sees)\b/i,
  /\bunlike\b|\binstead of (a )?(sonarqube|snyk|eslint|semgrep|codeql|deepsource)/i,
];

// Applied to compare/ and for/ pages; technical code idioms like `.every(` and `: any` stay allowed.
const COMPETITORS = '(sonarqube|snyk|eslint|semgrep|codeql|deepsource|github (code scanning|cs)|ghas|dependabot)';
const COMPARE_STRICT = [
  // A competitor named in the same sentence as a lack, limit or versus.
  new RegExp(COMPETITORS + "[^.!?]{0,80}\\b(lacks?|doesn['\u2019]?t|does not|cannot|can['\u2019]?t|no|without|only|limited)\\b|\\b(lacks?|doesn['\u2019]?t|does not|cannot|can['\u2019]?t|without|limited)\\b[^.!?]{0,80}" + COMPETITORS, 'i'),
  /\b(modules|categories|checks|focus|dimensions)\s+(vs\.?|versus)\b|\b(vs\.?|versus)\s+(\d+|one|1)\b/i,
  /&#10007;|&#x2717;|&#10005;|\u2717|\u2715/,
  /\bdanger\/70\b/,
  /(?<!\.)(?<!as )(?<!: )\b(any|every)(thing|one)?\b(?![ -](push|PR\b|pull request|module that applies|type|leak|\())/i,
];

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(tsx|ts|js|json)$/.test(e.name)) out.push(p);
  }
  return out;
}

// A reason of at least ten characters must follow `claim-ok:`.
const CLAIM_OK = /claim-ok:\s*\S[^\n]{9,}/;

// Text of a JSX element with its child elements' text spliced in, so
// `covers <em>everything</em>` reads as one phrase.
function jsxFlat(n, sf) {
  return n.children.map((c) => {
    if (c.kind === ts.SyntaxKind.JsxText) return c.getText(sf);
    if (c.kind === ts.SyntaxKind.JsxElement || c.kind === ts.SyntaxKind.JsxFragment) return ' ' + jsxFlat(c, sf) + ' ';
    return ' ';
  }).join('');
}

// Pure: the rendered-text pieces of a source file as { text, pos }.
function textNodes(source, name = 'x.tsx') {
  if (/\.json$/.test(name)) return [{ text: source, pos: 0 }];
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, /\.(tsx|jsx)$/.test(name) ? ts.ScriptKind.TSX : undefined);
  const out = [];
  (function visit(n) {
    const k = n.kind;
    // Class names, keys and import paths are not copy; title/alt/label attributes are.
    const skip = k === ts.SyntaxKind.StringLiteral && n.parent
      && ((n.parent.kind === ts.SyntaxKind.JsxAttribute && !/^(title|alt|aria-label|placeholder|description|label|content)$/.test(n.parent.name.getText(sf)))
        || n.parent.kind === ts.SyntaxKind.ImportDeclaration || n.parent.kind === ts.SyntaxKind.ExportDeclaration);
    if (!skip && (k === ts.SyntaxKind.StringLiteral || k === ts.SyntaxKind.NoSubstitutionTemplateLiteral
      || k === ts.SyntaxKind.TemplateHead || k === ts.SyntaxKind.TemplateMiddle
      || k === ts.SyntaxKind.TemplateTail || k === ts.SyntaxKind.JsxText)) {
      out.push({ text: n.getText(sf), pos: n.getStart(sf) });
    }
    if (k === ts.SyntaxKind.JsxElement || k === ts.SyntaxKind.JsxFragment) {
      const flat = jsxFlat(n, sf);
      const first = n.children.find((c) => c.kind === ts.SyntaxKind.JsxText && c.getText(sf).trim());
      if (flat.trim() && first) out.push({ text: flat, pos: first.getStart(sf) });
    }
    ts.forEachChild(n, visit);
  })(sf);
  return out;
}

// Pure: the 1-based lines of `source` where a banned claim starts. Whitespace
// runs (newlines, JSX indentation) collapse so a wrapped claim is one phrase.
function claimLines(source, rels = BANNED, name = 'x.tsx') {
  const lines = new Set();
  for (const { text, pos } of textNodes(source, name)) {
    const flat = text.replace(/&(rsquo|apos|#39);/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ');
    for (const re of rels) {
      const g = new RegExp(re.source, 'gi');
      let m;
      while ((m = g.exec(flat))) {
        // Map the hit back to a line: first line whose text holds the match's first word run.
        const probe = m[0].split(' ')[0];
        const rel = text.indexOf(probe);
        const at = pos + (rel < 0 ? 0 : rel);
        const start = source.lastIndexOf('\n', at) + 1;
        const end = source.indexOf('\n', at);
        const line = source.slice(start, end < 0 ? source.length : end);
        if (!CLAIM_OK.test(line)) lines.add(source.slice(0, at).split('\n').length);
      }
    }
  }
  return [...lines].sort((x, y) => x - y);
}

test('website copy makes no unproven accuracy or completeness claim (control: the repo today)', () => {
  const hits = [];
  for (const f of walk(ROOT)) {
    const src = fs.readFileSync(f, 'utf8');
    const isCompare = /[\\/](compare|for)[\\/]/.test(f);
    for (const n of claimLines(src, isCompare ? BANNED.concat(COMPARE_ONLY, COMPARE_STRICT) : BANNED, f)) hits.push(`${path.relative(ROOT, f)}:${n}`);
  }
  assert.deepEqual(hits, []);
});

test('control pair: each banned claim fires; the scoped true statement stays quiet', () => {
  const cmp = BANNED.concat(COMPARE_ONLY, COMPARE_STRICT);
  const q = (src, rels) => claimLines(src, rels).length;
  assert.equal(q('const a = "GateTest covers everything SonarQube does";'), 1);
  assert.equal(q('const a = "covers all the security patterns CodeQL finds";'), 1);
  assert.equal(q('<h1>Nothing ships unchecked.</h1>'), 1);
  assert.equal(q('const a = "zero false positives on every repo";'), 1);
  assert.equal(q('const a = "it catches every bug";'), 1);
  assert.equal(q('const a = "GateTest has modules in the same areas SonarQube works in";'), 0);
  assert.equal(q('const a = "recall on fixtures GateTest wrote itself, not real-world code";'), 0);
  assert.equal(q('const a = "covers everything"; // claim-ok: quoting a competitor'), 0);
  assert.equal(q('const a = "covers everything"; // claim-ok: x'), 1, 'a reason under 10 characters does not exempt');
  // Multi-line JSX text: caught; the scoped twin is not.
  assert.equal(q('const a = <p>\n  and zero\n      coverage of accessibility</p>;'), 1);
  assert.equal(q('const a = <p>Bugs are invisible\n   to linters</p>;'), 1);
  assert.equal(q('const a = <p>outside ESLint core rules</p>;'), 0);
  assert.equal(q('const a = "adds (+66 more dimensions)";'), 1);
  assert.equal(q('const a = "Auto-fix PRs for any issue type";'), 1);
  assert.equal(q('const a = "finds bugs no rule covers";'), 1);
  assert.equal(q("const a = \"ESLint can't find any of those\";"), 1);
  assert.equal(q('const a = "adds 60+ more failure modes";'), 1);
  assert.equal(q('const a = "for everything outside security";'), 1);
  assert.equal(q('const a = "the gap is anything nobody wrote a rule for";'), 1);
  assert.equal(q('const a = "does the same security classes plus more";'), 1);
  assert.equal(q('const a = "GateTest is the better choice";'), 1);
  // Comments are not copy; JSX text beginning with `*` is.
  assert.equal(q('// the better choice, in a code comment\nconst a = 1;', cmp), 0);
  assert.equal(q('/* faster, better than */ const a = 1;', cmp), 0);
  assert.equal(q('const a = <p>\n  * Ship faster\n</p>;', cmp), 1, 'JSX text starting with * is copy');
  // Compare-only families.
  assert.equal(q('const a = "a scan that is faster";', cmp), 1);
  assert.equal(q('const a = "a scan that is faster";'), 0, 'faster is only banned on compare pages');
  assert.equal(q('const a = <p>complete in\n   seconds</p>;', cmp), 1);
  assert.equal(q('const a = "done in minutes";', cmp), 1);
  for (const w of ['better', 'wins', 'beats', 'replaces', 'outperforms', 'superior', 'nobody', 'no other tool', 'misses', 'more than', 'only tool']) {
    assert.equal(q(`const a = "GateTest ${w} it";`, cmp), 1, w);
  }
  assert.equal(q('const a = "scan time depends on repository size";', cmp), 0);
  // Competitor lack / versus, and red-cross glyphs (the "SonarQube lacks AI CodeFix" mutation).
  assert.equal(q('const a = "SonarQube lacks AI CodeFix and has 1 focus";', cmp), 1);
  assert.equal(q('const a = "Semgrep does not have taint analysis";', cmp), 1);
  assert.equal(q('const a = "Only GateTest handles this, unlike Snyk";', cmp), 1);
  assert.equal(q('const a = "limited in Snyk";', cmp), 1);
  assert.equal(q('const a = "N modules vs 1 focus";', cmp), 1);
  assert.equal(q('const a = "GateTest vs ESLint";', cmp), 0, 'a page title naming both tools is the page identity');
  assert.equal(q('const a = "SonarQube documents its pricing on its site";', cmp), 0, 'a neutral competitor mention stays quiet');
  assert.equal(q('const a = <span className="x">&#10007;</span>;', cmp), 1, 'red cross glyph');
  assert.equal(q('const a = <span className="text-danger/70">y</span>;', cmp), 0, 'className is not copy; the glyph is the banned part');
  assert.equal(q('const a = "modules beyond linting";', cmp), 1, 'beyond');
  for (const w of ['the clause DORA explicitly calls out', 'IM8 explicitly forbids it', 'the most often cited failure', 'which the PDPC commonly cites', 'what assessors look for', 'the auditors ask for', 'not just reports', 'further modules', 'Most teams use it', 'the highest-signal modules', 'tuned for UK compliance', 'applies to all four', 'each applies to all JS/TS projects']) {
    assert.equal(q(`const a = "${w}";`, cmp), 1, w);
  }
  assert.equal(q('const a = "relevant to UK GDPR; not a compliance assessment";', cmp), 0);
  for (const w of ['GateTest for UK GDPR compliance', 'tuned for your compliance regime', 'the evidence auditors collect', 'what auditors expect', 'the evidence change-management audits ask for', 'the control NZISM requires', 'what DORA calls out', 'CNIL-defensible controls', 'the lowest bar for security', 'what Article 25 is about', 'a tsconfig regression is a gate failure on the PR', 'tsconfig strict:false blocks the gate']) {
    assert.equal(q(`const a = "${w}";`, cmp), 1, w);
  }
  for (const w of ['HIPAA audits still require a qualified human assessor', 'a SOC 2 audit needs a qualified assessor', 'the certification requires a QSA', 'GCSB-recognised assessors run the certification', 'you still need a certified assessor', 'Essential Eight maturity levels are self-assessed', 'assessors certify the result', "the PDPC's recognised assessors"]) {
    assert.equal(q(`const a = "${w}";`, cmp), 1, w);
  }
  assert.equal(q('const a = "GateTest is not a certification or an audit";', cmp), 0, 'the neutral negation stays quiet');
  assert.equal(q('const a = "not a compliance auditor and no SOC 2 compliance scan";', cmp), 0, 'negations stay quiet');
  assert.equal(q('const a = "CodeQL requires GitHub Advanced Security";', cmp), 0, 'a vendor product requirement is not a regulation claim');
  assert.equal(q('const a = "none of the tsconfig rules block the gate";', cmp), 0);
  assert.equal(q('const a = `GateTest for ${name} compliance`;', cmp), 1, 'template-literal tail');
  assert.equal(q('const a = "Gate every push and every PR; every module that applies";', cmp), 0, 'allowlisted behaviour');
  assert.equal(q('const a = "a wider surface";', cmp), 1, 'wider');
  for (const w of ['goes further', 'the gap', 'dramatically easier', 'why developers are switching', 'the complete picture', 'just the beginning', 'ship with confidence', "CodeQL can't do this", 'no rule covers', 'any issue', 'every finding', 'anything']) {
    assert.equal(q(`const a = "${w}";`, cmp), 1, w);
  }
  // Sibling JSX text is concatenated per parent element.
  assert.equal(q('const a = <p>GateTest covers <em>everything</em> SonarQube does</p>;'), 1, 'covers <em>everything</em>');
  assert.equal(q('const a = <p>It is <b>better</b> than that</p>;', cmp), 1);
  assert.equal(q('const a = <p>It is <b>precise</b> and scoped</p>;', cmp), 0);
  assert.equal(q('const a = <p>can&rsquo;t do</p>;', cmp), 1, 'entity apostrophe');
  assert.equal(q('const a = "the competitor misses X"; // claim-ok: the rival documents this itself', cmp), 0);
});
