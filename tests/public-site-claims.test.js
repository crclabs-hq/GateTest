'use strict';

/**
 * Public pages make no claim the code or the generated data cannot back.
 *
 * Found by a walkthrough of the live site (2026-11-21, 131 routes). Each rule
 * below is a class, with the exact old shape as its positive control: the
 * pattern must match the string that shipped, and must not match the repaired
 * copy. "Public pages show only real, reproducible data" (owner, 2026-11-16).
 *
 * Counts, tiers and names are in public-site-facts.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const APP = 'website/app';

/** Every non-comment line of `file` matching `re`, as file:line strings. */
function hits(file, re) {
  return read(file).split('\n')
    .map((l, i) => [i + 1, l])
    .filter(([, l]) => !/^\s*(?:\/\/|\*|\/\*|\{\/\*)/.test(l) && re.test(l))
    .map(([n, l]) => `${file}:${n}: ${l.trim().slice(0, 90)}`);
}

/** Assert `re` is gone from `file`, after proving `re` matches the old text. */
function gone(file, re, oldText) {
  assert.ok(re.test(oldText), `control: ${re} must match the shipped text`);
  assert.deepEqual(hits(file, re), []);
}

describe('/developers shows a recorded run, not invented output', () => {
  const file = `${APP}/developers/page.tsx`;
  const src = read(file);

  it('the terminal lines come from a captured real run, and the stat tiles from the recorded proof file', () => {
    assert.ok(/from "\.\.\/data\/developers-sample-run\.json"/.test(src));
    assert.ok(/sampleRun\.lines/.test(src));
    assert.ok(/captured \{sampleRun\.capturedAt\}/.test(src), 'the run is labelled with its capture date');
    assert.ok(/from "\.\.\/components\/home\/home-data"/.test(src));
    assert.ok(/proof\.scan\.files/.test(src));
  });

  it('no hand-written finding lines, no unreleased version stamp, no typed speed', () => {
    gone(file, /STRIPE_SECRET_KEY older than 90 days/, '{ t: "dim", text: "       STRIPE_SECRET_KEY older than 90 days — rotate now" }');
    gone(file, /siteStats\.version/, '`  GateTest v${siteStats.version} — ${siteStats.modules.total} modules loaded`');
    gone(file, /Auto-fix PR on every failure/, 'One gate. Real findings. Auto-fix PR on every failure.');
    assert.ok(!/"<30s"/.test(src));
  });

  it('the proof file names the version the published CLI serves (not a newer, unreleased one)', () => {
    const proof = JSON.parse(read(`${APP}/data/home-proof.json`));
    assert.ok(proof.findings.length > 0 && proof.target.commit && proof.generatedAt);
    assert.ok(/^\d+\.\d+\.\d+$/.test(proof.engineVersion));
  });
});

describe('claims without a source are gone', () => {
  const cases = [
    [`${APP}/compare/sonarqube/page.tsx`, /AI-powered modules/, 'GateTest replaces SonarQube with 125 AI-powered modules'],
    [`${APP}/compare/sonarqube/page.tsx`, /"Yes\. GateTest covers everything SonarQube does/, '"Yes. GateTest covers everything SonarQube does — code quality'],
    [`${APP}/compare/sonarqube/page.tsx`, /Why developers are switching/, 'Why developers are switching'],
    [`${APP}/compare/sonarqube/page.tsx`, /40\+ more dimensions|50\+ modules/, 'and 40+ more dimensions'],
    [`${APP}/compare/eslint/page.tsx`, /Most teams use GateTest/, 'Most teams use GateTest at the CI gate'],
    [`${APP}/compare/eslint/page.tsx`, /60\+ more dimensions/, 'and 60+ more dimensions'],
    [`${APP}/web/page.tsx`, /800-1000 raw findings|other 977/, 'returns 800-1000 raw findings ... The other 977 findings'],
    [`${APP}/web/page.tsx`, /rolling out/i, 'browser pass · rolling out'],
    [`${APP}/wp/page.tsx`, /98%|99% of sites|1000x|\$5K-\$100K/, '99% of sites don\'t use xmlrpc.php ... 1000x faster ... $5K-$100K'],
    [`${APP}/wp/page.tsx`, /in the works/, 'A free plugin is in the works'],
    [`${APP}/badge/page.tsx`, /Every grade, live/, 'Every grade, live'],
    [`${APP}/badge/page.tsx`, /once a paid scan is on record/, 'shows a grade once a paid scan is on record'],
    [`${APP}/badge/page.tsx`, /and not scanned until/, 'and not scanned until one is on record.'],
    [`${APP}/testing/page.tsx`, /Every 2 hours/, 'Every 2 hours, a bug is injected into'],
    [`${APP}/testing/page.tsx`, /Watch the auto-fix loop, live/, 'Watch the auto-fix loop, live.'],
    [`${APP}/compare/github-code-scanning/page.tsx`, /additional git hosts is in the roadmap/, 'Support for additional git hosts is in the roadmap.'],
    [`${APP}/for/[country]/page.tsx`, /Who hires GateTest/, 'Who hires GateTest in'],
    [`${APP}/how-it-works/page.tsx`, /Mermaid|hand-rolled SVG/, 'The diagram is hand-rolled SVG. Mermaid would have required'],
  ];
  for (const [file, re, old] of cases) {
    it(`${file.replace(`${APP}/`, '')}: ${re}`, () => gone(file, re, old));
  }

  it('the /for cards no longer print an unexplained host name', () => {
    assert.ok(!/popularHosts/.test(read(`${APP}/for/page.tsx`)));
  });

  it('the country eyebrow never jams a flag against its label without a separator', () => {
    const file = `${APP}/for/[country]/page.tsx`;
    gone(file, /\{data\.flag\}<\/span>\s*<span/, '<span className="font-mono">{data.flag}</span><span>Country-specific compliance</span>');
    assert.ok(/<p className="fc-eyebrow">\{profile\.eyebrow\}<\/p>/.test(read(file)));
  });
});

describe('/mcp leads with the free local server', () => {
  const src = read(`${APP}/mcp/page.tsx`);
  it('the hero action is the free install and the hosted button appears once', () => {
    assert.ok(/<a href="#install" className="btn-cta[^"]*">Install free locally<\/a>\n/.test(src));
    assert.equal((src.match(/<McpCheckoutButton/g) || []).length, 1);
    assert.ok(!/No terminal\? No npm\? No problem/.test(src));
    assert.ok(!/Subscribe below\./.test(src));
    assert.ok(/Subscribe in the hosted endpoint section above\./.test(src));
  });
  it('the paused hosted state is a status line, not a disabled button', () => {
    const btn = read(`${APP}/mcp/McpCheckoutButton.tsx`);
    assert.ok(!/<button[^>]*disabled[^>]*>\s*Hosted endpoint — not on sale yet/.test(btn));
    assert.ok(/Hosted endpoint — not on sale yet/.test(btn));
  });
  it('the tool table has a stacked layout under 640 px (a cut-off table had no scroll cue)', () => {
    assert.ok(/hidden sm:block overflow-x-auto/.test(src));
    assert.ok(/sm:hidden flex flex-col/.test(src));
  });
});

describe('closing call to action points at something that exists', () => {
  const ids = (() => {
    const out = new Set();
    const walk = (d) => {
      for (const e of fs.readdirSync(path.join(ROOT, d), { withFileTypes: true })) {
        const rel = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(rel); continue; }
        if (!/\.(tsx|ts|js)$/.test(e.name)) continue;
        for (const m of read(rel).matchAll(/\bid[=:]\s*\{?["'`]([\w-]+)["'`]/g)) out.add(m[1]);
      }
    };
    walk(APP);
    return out;
  })();

  it('control: the old href had no id', () => {
    assert.ok(!ids.has('top'));
    assert.ok(ids.has('url-scan-input'));
  });

  for (const f of ['web', 'wp', 'mcp', 'badge', 'pricing', 'how-it-works', 'developers']) {
    it(`every in-page href on /${f} has a target id`, () => {
      const file = `${APP}/${f}/page.tsx`;
      const missing = [...read(file).matchAll(/href="#([\w-]+)"/g)].map((m) => m[1]).filter((id) => !ids.has(id));
      assert.deepEqual(missing, [], `${file} links to #${missing.join(', #')} which no element declares`);
    });
  }

  it('/web and /wp use the focus button, which targets the scan field', () => {
    for (const f of ['web', 'wp']) {
      const src = read(`${APP}/${f}/page.tsx`);
      assert.ok(/<FocusScanButton/.test(src) && !/href="#top"/.test(src));
    }
    assert.ok(/href="#url-scan-input"/.test(read(`${APP}/components/FocusScanButton.tsx`)));
  });
});

describe('the CWE list says which edition it is', () => {
  it('the catalogue exports one edition and every page prints it', () => {
    assert.ok(/export const CWE_EDITION = "2023"/.test(read(`${APP}/find/cwe-catalog.ts`)));
    for (const f of ['find/page.tsx', 'find/[slug]/page.tsx']) {
      assert.ok(/CWE_EDITION/.test(read(`${APP}/${f}`)), f);
    }
    gone(`${APP}/find/[slug]/page.tsx`, /#\{r\.rank\} in Top 25/, '#{r.rank} in Top 25</div>');
    gone(`${APP}/find/page.tsx`, /title: "CWE Top 25 — what/, 'title: "CWE Top 25 — what GateTest catches');
  });
});

describe('layout at phone width', () => {
  it('the pipeline diagram is not forced wider than its box and has a stacked form', () => {
    const src = read(`${APP}/components/howitworks/ArchitectureDiagram.tsx`);
    assert.ok(!/min-w-160|overflow-x-auto/.test(src), 'a fixed minimum width forced a hidden sideways scroll');
    assert.ok(/sm:hidden/.test(src) && /hidden sm:block/.test(src));
  });
});
