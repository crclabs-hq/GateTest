/**
 * /testing tells the truth from the PR list it has (2026-11-22): bug PRs and no
 * fix PR at all means the automated fixer is not running, the fix rate is "not
 * measured" (never a 0% tile), and the cadence comes from observed timestamps.
 * Drives the pure website/app/testing/arena-state.ts (transpiled, as
 * tests/testing-page-proof-tone.test.js does) and reads page.tsx for the copy.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'website/app/testing/arena-state.ts');
const ts = require(path.join(ROOT, 'website/node_modules/typescript/lib/typescript.js'));
function load() {
  const { outputText } = ts.transpileModule(fs.readFileSync(SRC, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: SRC,
  });
  const mod = new Module(SRC, module);
  mod.filename = SRC;
  mod.paths = Module._nodeModulePaths(path.dirname(SRC));
  mod._compile(outputText, SRC);
  return mod.exports;
}
const A = load();

const H = 3_600_000;
const T0 = Date.parse('2026-11-20T00:00:00Z');
const pr = (n, title, hoursAfter, extra = {}) => ({
  number: n, title, state: 'open', created_at: new Date(T0 + hoursAfter * H).toISOString(),
  merged_at: null, html_url: `https://example.test/${n}`, user: null, body: null, ...extra,
});
const bugs = (count, gapH) => Array.from({ length: count }, (_, i) => pr(100 + i, `arena(bug): p${i}`, i * gapH));

describe('arena state: bug PRs and zero fix PRs', () => {
  const c = A.classifyArena(bugs(40, 8.5));
  it('is fixer-idle, with the fix rate not measured (null, never 0)', () => {
    assert.equal(c.state, 'fixer-idle');
    assert.equal(c.stats.attempted, 0);
    assert.equal(c.stats.successRate, null);
    assert.equal(c.stats.waiting, 40);
    assert.equal(c.stats.open, 0);
  });
  it('the notice is plain, names the count and the unchecked rate, no "in flight", no internal names', () => {
    const n = A.fixerIdleNotice(c.stats.total);
    assert.equal(n, 'The automated fixer is not running at the moment; these 40 seeded bugs are waiting. Not checked: fix rate.');
    assert.ok(!/in flight|ai-ci-fixer|anthropic|claude/i.test(n));
  });
  it('the stalled reason does not claim fixes are in flight', () => {
    assert.equal(A.inferStalledReason(c.stats), null);
  });
  it('the cadence is the observed median gap (8.5 h here), not a typed 2 hours', () => {
    assert.equal(c.cadenceMs, 8.5 * H);
    assert.match(A.cadenceSentence(c.cadenceMs), /about every (8|9) hr/);
    assert.ok(!/2 hours/.test(A.cadenceSentence(c.cadenceMs)));
  });
  it('one bug gives no cadence (cannot be observed) and no sentence', () => {
    const one = A.classifyArena(bugs(1, 1));
    assert.equal(one.cadenceMs, null);
    assert.equal(A.cadenceSentence(one.cadenceMs), null);
  });
});

describe('plurals', () => {
  it('one bug and many bugs read correctly', () => {
    assert.equal(A.plural(1, 'seeded bug'), '1 seeded bug');
    assert.equal(A.plural(40, 'seeded bug'), '40 seeded bugs');
    assert.match(A.fixerIdleNotice(1), /this seeded bug is waiting/);
    assert.ok(!/these 1 /.test(A.fixerIdleNotice(1)));
    assert.match(A.fixerIdleNotice(2), /these 2 seeded bugs are waiting/);
  });
});

describe('arena state: the genuine states stay designed', () => {
  it('a fix PR that merged -> fixes-attempted, rate measured, fixed counted', () => {
    const prs = [...bugs(4, 2), pr(200, 'fix(ai-ci-fixer): p0', 1, { state: 'closed', merged_at: new Date(T0 + 2 * H).toISOString() })];
    const c = A.classifyArena(prs);
    assert.equal(c.state, 'fixes-attempted');
    assert.equal(c.stats.fixed, 1);
    assert.equal(c.stats.successRate, 25);
  });
  it('an open fix PR -> pending with the open count, and "a fix PR is open" is the reason', () => {
    const c = A.classifyArena([...bugs(3, 2), pr(201, 'arena(fix): p0', 1)]);
    assert.equal(c.state, 'fixes-attempted');
    assert.equal(c.stats.open, 1);
    assert.equal(c.stats.successRate, 0, 'one attempt exists, so 0 is a measured rate');
    assert.match(A.inferStalledReason(c.stats), /fix PR is open/);
  });
  it('a closed unmerged fix PR -> fix-failed reason', () => {
    const c = A.classifyArena([...bugs(3, 2), pr(202, 'fix(ai-ci-fixer): p0', 1, { state: 'closed' })]);
    assert.equal(c.stats.failed, 1);
    assert.match(A.inferStalledReason(c.stats), /did not merge/);
  });
  it('no bug PRs -> no-cycles (the warming-up state)', () => {
    assert.equal(A.classifyArena([]).state, 'no-cycles');
  });
});

describe('the page uses the classification and carries no stale claims', () => {
  const page = fs.readFileSync(path.join(ROOT, 'website/app/testing/page.tsx'), 'utf8');
  it('renders the idle notice and "Not measured", and no typed cadence or internal name', () => {
    assert.match(page, /fixerIdleNotice\(/);
    assert.match(page, /Not measured/);
    assert.ok(!/Every 2 hours|every 2 hours|:17 past/.test(page));
    assert.ok(!/ai-ci-fixer/.test(page.replace(/\/\*[\s\S]*?\*\//g, '')), 'no internal fixer name in rendered copy');
    assert.ok(!/FIX IN FLIGHT|fix in flight/.test(page));
  });
});

describe('arena state: the pattern id keeps its capitals', () => {
  const body = (id) => `<!-- arena-cycle-marker pattern=${id} -->`;
  it('control: an all-lowercase id was always read whole', () => {
    const [cy] = A.classifyArena([pr(1, 'arena(bug): x', 0, { body: body('subtract-flip-sign') })]).cycles;
    assert.equal(cy.patternId, 'subtract-flip-sign');
  });
  it('a camelCase id is read whole, not cut at its first capital ("is")', () => {
    const [cy] = A.classifyArena([pr(2, 'arena(bug): x', 0, { body: body('isPositive-includes-zero') })]).cycles;
    assert.equal(cy.patternId, 'isPositive-includes-zero');
  });
});
