// a11y:html-lang — every legal way to supply the document language stays quiet,
// and a real full document with no language still fires.
//
// Root cause (src/modules/accessibility.js _checkLanguageAttribute): the value
// had to start with a quote, so the unquoted `<html lang=en>` that
// https://example.com serves read as "Missing lang attribute" (the home page's
// own example). Holdout, 20 unseen repos: 100 findings, 94 of them `<Html>`
// (react-email's component, default lang="en") in e-mail templates, 2 in
// e-mail HTML (healthchecks, mealie), 1 a conditional stub beside a layout that has
// lang (umami). The true classes are kept as fire cases (hackathon-starter
// public/terms-of-use.html, a Next _document with no lang).
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const AccessibilityModule = require('../src/modules/accessibility');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

// Budgets are CPU time (process.cpuUsage), not the wall clock: on a busy shared runner a
// linear scan that is descheduled for a second reads as "slow" (CI run 2925: 1708 ms).
function cpuNow() { const u = process.cpuUsage(); return (u.user + u.system) / 1000; }

function fires(rel, content) {
  const checks = [];
  new AccessibilityModule()._checkLanguageAttribute(rel, content, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
  return checks.filter((c) => !c.p && c.n.startsWith('a11y:html-lang:'));
}
const page = (tag, head = '<head><title>t</title></head>') => `<!doctype html>\n${tag}\n${head}\n<body><main><h1>x</h1></main></body>\n</html>\n`;

describe('a11y:html-lang — legal forms stay quiet', () => {
  for (const [label, tag] of [
    ['unquoted lang=en (example.com)', '<html lang=en>'],
    ['single quotes', "<html lang='en'>"],
    ['double quotes with region', '<html lang="en-GB">'],
    ['uppercase attribute and tag', '<HTML LANG="EN">'],
    ['xml:lang', '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en">'],
    ['after other attributes', '<html class="a" data-theme="dark" lang="fr" dir="ltr">'],
    ['attribute on its own line', '<html\n  lang="en">'],
    ['spaces around the equals sign', '<html lang = "de">'],
    ['Django expression', '<html lang="{{ LANGUAGE_CODE|default:"en-us" }}">'],
    ['Handlebars / ERB / PHP expressions', '<html lang="<%= locale %>">'],
    ['Vue :lang', '<html :lang="locale">'],
    ['Vue v-bind:lang', '<html v-bind:lang="locale">'],
    ['Angular [attr.lang]', '<html [attr.lang]="locale">'],
    ['Angular [lang]', '<html [lang]="locale">'],
    ['Svelte lang={x}', '<html lang={locale}>'],
    ['WordPress language_attributes()', '<html <?php language_attributes(); ?>>'],
  ]) {
    it(`NEGATIVE: ${label}`, () => assert.deepStrictEqual(fires('index.html', page(tag)), []));
  }

  it('NEGATIVE: a ">" inside another attribute value does not end the tag early', () => {
    assert.deepStrictEqual(fires('a.html', page('<html data-x="a>b" lang="en">')), []);
  });
  it('NEGATIVE: aliased Html from next/document with lang', () => {
    const src = "import { Html as Doc, Head } from 'next/document';\nexport default function D(){ return (<Doc lang=\"en\"><Head /><body /></Doc>); }";
    assert.deepStrictEqual(fires('pages/_document.tsx', src), []);
  });
  it('NEGATIVE: JSX expression <html lang={locale}>', () => {
    const src = 'export default function L(){ return (<html lang={locale}><head /><body /></html>); }';
    assert.deepStrictEqual(fires('app/layout.tsx', src), []);
  });
  it('NEGATIVE: Next Html with lang from next/document', () => {
    const src = "import { Html, Head } from 'next/document';\nexport default function D(){ return (<Html lang=\"en\"><Head /><body /></Html>); }";
    assert.deepStrictEqual(fires('pages/_document.tsx', src), []);
  });
  it('NEGATIVE: react-email <Html> component (defaults lang="en")', () => {
    const src = "import { Html, Head, Body } from '@react-email/components';\nexport default function E(){ return (<Html><Head /><Body /></Html>); }";
    assert.deepStrictEqual(fires('emails/welcome.tsx', src), []);
  });
  it('NEGATIVE: a local <Html> wrapper component', () => {
    const src = "import { Html } from './ui';\nexport const X = () => (<Html><Head /></Html>);";
    assert.deepStrictEqual(fires('src/x.tsx', src), []);
  });
  it('NEGATIVE: a conditional stub beside the real layout that has lang (umami)', () => {
    const src = 'export default function L(){ if (off) { return (<html><body></body></html>); }\n return (<html lang="en"><head /><body /></html>); }';
    assert.deepStrictEqual(fires('app/layout.tsx', src), []);
  });
  it('NEGATIVE: a fragment with no <html> or <head>', () => {
    assert.deepStrictEqual(fires('partials/nav.html', '<nav><a href="/">Home</a></nav>'), []);
    assert.deepStrictEqual(fires('layouts/stub.html', '<html xmlns:th="x"><body>{{ x }}</body></html>'), []);
  });
  it('NEGATIVE: "<html" inside a comment or string', () => {
    const src = '// stamps data-theme on <html> in <head>\nconst a = document.querySelector("html");';
    assert.deepStrictEqual(fires('theme.ts', src), []);
  });
});

describe('a11y:html-lang — real documents without a language still fire', () => {
  for (const [label, tag] of [
    ['no attributes (hackathon-starter terms-of-use.html)', '<html>'],
    ['other attributes only', '<html class="no-js" data-lang="en">'],
    ['empty lang=""', '<html lang="">'],
    ['empty lang=\'\'', "<html lang=''>"],
    ['lang bare, no value', '<html lang>'],
  ]) {
    it(`POSITIVE: ${label}`, () => assert.strictEqual(fires('public/terms.html', page(tag)).length, 1));
  }
  for (const [label, tag] of [
    ['lang= inside class="lang=en"', '<html class="lang=en">'],
    ['lang= inside class="x lang=en"', '<html class="x lang=en">'],
    ['lang= inside a data attribute', '<html data-x="lang=en">'],
    ['whitespace-only lang', '<html lang=" ">'],
    ['lang= with no value', '<html lang=>'],
    ['a ">" in another attribute, no lang', '<html data-x="a>b">'],
  ]) {
    it(`POSITIVE: ${label}`, () => assert.strictEqual(fires('a.html', page(tag)).length, 1));
  }
  it('POSITIVE: aliased Html from next/document with no lang', () => {
    const src = "import { Html as Doc, Head } from 'next/document';\nexport default function D(){ return (<Doc><Head /><body /></Doc>); }";
    assert.strictEqual(fires('pages/_document.tsx', src).length, 1);
  });
  it('POSITIVE: default Document import beside { Html }', () => {
    const src = "import Document, { Html, Head } from 'next/document';\nexport default class D extends Document { render(){ return (<Html><Head /><body /></Html>); } }";
    assert.strictEqual(fires('pages/_document.tsx', src).length, 1);
  });
  it('POSITIVE: lang only on <body> does not count', () => {
    assert.strictEqual(fires('index.html', page('<html>').replace('<body>', '<body lang="en">')).length, 1);
  });
  it('POSITIVE: Next Html from next/document with no lang (seerr _document.tsx)', () => {
    const src = "import { Html, Head, Main } from 'next/document';\nexport default function D(){ return (<Html><Head /><body><Main /></body></Html>); }";
    assert.strictEqual(fires('src/pages/_document.tsx', src).length, 1);
  });
  it('POSITIVE: a lowercase <html> in a JSX layout without lang', () => {
    assert.strictEqual(fires('app/layout.tsx', 'export default () => (<html><head /><body /></html>);').length, 1);
  });
});

describe('a11y:html-lang — e-mail templates need the file\'s own evidence', () => {
  async function run(files) {
    const root = makeTempDir('html-lang-');
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const names = [];
    const result = { addCheck(n, p) { if (!p) names.push(n); }, addError() {}, addWarning() {}, addInfo() {}, addNotChecked() {}, addSkip() {} };
    try { await new AccessibilityModule().run(result, { projectRoot: root }); } finally { removeTempDir(root); }
    return names.filter((n) => n.startsWith('a11y:html-lang:')).sort();
  }
  const doc = page('<html>');
  const mso = page('<html>', '<head><title>t</title>\n<!--[if mso]><xml></xml><![endif]--></head>');
  const tables = page('<html>').replace('<body>', '<body><table cellpadding="0" cellspacing="0"><tr><td><table role="presentation"><tr><td>x</td></tr></table></td></tr></table>');
  const reactEmailRoot = "import { Html as Doc, Body } from '@react-email/components';\nexport default () => (<Doc><Body /></Doc>);";
  const previewPage = "import { render } from '@react-email/render';\nexport default () => (<html><head /><body /></html>);";
  const f = (name) => `a11y:html-lang:${name}`;

  it('NEGATIVE: an e-mail dir plus MSO conditionals, a table layout, or a mail library import is quiet', async () => {
    assert.deepStrictEqual(await run({
      'services/email/templates/default.html': mso,
      'templates/emails/base.html': tables,
      'mail/welcome.html': mso,
      'emails/welcome.tsx': reactEmailRoot,
    }), []);
  });
  it('POSITIVE: ordinary pages under e-mail-named directories still fire', async () => {
    assert.deepStrictEqual(await run({
      'app/(marketing)/email/page.tsx': 'export default () => (<html><head /><body /></html>);',
      'site/email/index.html': doc,
      'mailer/index.html': doc,
      'emails/welcome.html': doc,
      'mail/x.html': doc,
    }), ['app/(marketing)/email/page.tsx', 'emails/welcome.html', 'mail/x.html', 'mailer/index.html', 'site/email/index.html'].map(f).sort());
  });
  it('POSITIVE: a Next preview page in mail/ that only imports a render helper is a page', async () => {
    assert.deepStrictEqual(await run({ 'mail/preview/page.tsx': previewPage }), [f('mail/preview/page.tsx')]);
  });
  it('POSITIVE: an e-mail-looking file outside an e-mail directory fires', async () => {
    assert.deepStrictEqual(await run({ 'public/terms.html': mso }), [f('public/terms.html')]);
  });
  it('POSITIVE: a table layout WITH a script or stylesheet link is a page, not a mail', async () => {
    assert.deepStrictEqual(await run({ 'site/email/a.html': tables.replace('</body>', '<script src="a.js"></script></body>') }), [f('site/email/a.html')]);
  });
  it('POSITIVE: a directory that merely contains "email" in a longer name is not an e-mail dir', async () => {
    assert.deepStrictEqual(await run({ 'emailing-docs/page.html': mso }), [f('emailing-docs/page.html')]);
  });
});

// Not a performance bound: a hang guard, 20x the old 500 ms ceiling that flaked at 509 ms. Growth is what the ratio judges.
const HANG_GUARD_MS = 10000;

describe('a11y:html-lang — hostile input is linear and bounded', () => {
  const mod = new AccessibilityModule();
  function timed(rel, src) {
    const checks = [];
    const t = cpuNow();
    mod._checkLanguageAttribute(rel, src + '<head></head>', { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
    return { ms: cpuNow() - t, checks };
  }
  // Growth, not an absolute CPU ceiling (merge-train run 3579: 509 and 510 ms against a 500 ms bound, on a docs-only PR). Each
  // case is the same hostile unit repeated n and 8n times; 8x the input must cost less than bounded-work's 8^1.5 (about 22.6x;
  // linear is 8x, a quadratic read is 64x).
  const { assertNotSuperlinear } = require('./helpers/bounded-work');
  for (const [label, rel, unit, big] of [
    ['a 440 KB tag', 'a.html', (n) => '<html ' + 'data-a="b" '.repeat(n) + '>', 40000],
    ['30k unterminated {{ holes', 'a.html', (n) => '<html {{ '.repeat(n), 30000],
    ['30k unterminated ${ holes', 'a.html', (n) => '<html ${ '.repeat(n), 30000],
    ['30k unterminated JSX braces', 'a.tsx', (n) => '<html {'.repeat(n), 30000],
    ['30k unterminated quotes', 'a.html', (n) => "<html a='x ".repeat(n), 30000],
    ['30k <html a=b> openers', 'a.html', (n) => '<html a=b>'.repeat(n), 30000],
  ]) {
    it(`${label} grows linearly with its input`, async () => {
      const m = await assertNotSuperlinear(assert, label, (n) => { const src = unit(n); return () => timed(rel, src); }, { sizes: [big / 8, big] });
      assert.ok(m.tLarge < HANG_GUARD_MS, `${label} took ${m.tLarge.toFixed(0)} ms of CPU`);
    });
  }
  it('a tag not closed within the 4 KB cap is judged on what was read: no lang fires', () => {
    assert.strictEqual(timed('a.html', '<html ' + 'data-a="b" '.repeat(1000) + '>lang="en"').checks.filter((c) => c.n.startsWith('a11y:html-lang:')).length, 1);
  });
  it('more than 50 openers is reported not checked, never a finding or a silent pass', () => {
    const { checks } = timed('a.html', '<html a=b>'.repeat(60));
    assert.strictEqual(checks.filter((c) => c.n.startsWith('a11y:html-lang:')).length, 0);
    assert.ok(checks.some((c) => c.n === 'accessibility:not-checked' && c.notChecked === true));
  });
});

describe('a11y:html-lang — e-mail evidence reading is linear under emails/ and mail/', () => {
  // CPU time of the measuring thread, not the wall clock (merge gate, 2026-11-23: a 500 ms wall bound failed on a saturated shared
  // runner with no slow path). Each case is the same hostile unit repeated n and 8n times: 8x the input must cost less than
  // bounded-work's 8^1.5 (about 22.6x; linear is 8x, a quadratic read is 64x). The old 500 ms CPU ceiling flaked at 509 ms; only a 10 s hang guard remains.
  const { assertNotSuperlinear } = require('./helpers/long-line-linear');
  // Sizes kept small and mail/ judged on two representative bodies: the same code reads both directories, and a full n/8n run of twelve cases
  // took 16 s alone and was cancelled at the 60 s file timeout on a loaded runner.
  const N_SMALL = 6250;
  const N_BIG = 50000;
  const roots = [];
  after(() => { for (const r of roots) removeTempDir(r); });
  const hostile = {
    'import { Html  x ~1 MB': (n) => 'import { Html '.repeat(Math.ceil(n * (1 << 20) / 14 / N_BIG)),
    'import { x 100k': (n) => 'import { '.repeat(n),
    '<Html x 100k': (n) => '<Html '.repeat(n),
    '<table x 100k': (n) => '<table '.repeat(n),
    '<link x 100k': (n) => '<link '.repeat(n),
    'import {} from x 100k': (n) => "import {a} from 'x';\n".repeat(n),
  };
  for (const dir of ['emails', 'mail']) {
    for (const [label, body] of Object.entries(hostile).filter(([l]) => dir === 'emails' || /^(import \{ x 100k|<table x 100k)$/.test(l))) {
      it(`${dir}/ ${label} through a full module run is linear in CPU time`, async () => {
        const makeWork = (n) => {
          const root = makeTempDir('html-lang-perf-');
          roots.push(root);
          fs.mkdirSync(path.join(root, dir), { recursive: true });
          fs.writeFileSync(path.join(root, dir, 'a.html'), `${body(n)}\n<html><head></head>`);
          const result = { addCheck() {}, addError() {}, addWarning() {}, addInfo() {}, addNotChecked() {}, addSkip() {} };
          return async () => { await new AccessibilityModule().run(result, { projectRoot: root }); };
        };
        const m = await assertNotSuperlinear(assert, `${dir}/ ${label}`, makeWork, { sizes: [N_SMALL, N_BIG], maxEscalation: 1 });
        assert.ok(m.tLarge < HANG_GUARD_MS, `${label} took ${m.tLarge.toFixed(0)} ms of CPU`);
      });
    }
  }
  it('the MSO, table and stylesheet-link signals are bounded on their own (isEmailTemplate)', async () => {
    const { isEmailTemplate } = require('../src/core/scan-scope');
    for (const [label, unit] of Object.entries({ MSO: '<!--[if ', table: '<table ', link: '<link ' })) {
      const m = await assertNotSuperlinear(assert, `isEmailTemplate ${label}`, (n) => { const text = unit.repeat(n); return () => isEmailTemplate('emails/a.html', text); }, { sizes: [N_SMALL, N_BIG], maxEscalation: 1 });
      assert.ok(m.tLarge < HANG_GUARD_MS, `${label} took ${m.tLarge.toFixed(0)} ms of CPU`);
    }
  });
  it('import reading honours its caps and still finds the real import at the top', () => {
    const { isEmailTemplate } = require('../src/core/scan-scope');
    const top = "import { Html } from '@react-email/components';\nexport default () => (<Html />);\n";
    assert.strictEqual(isEmailTemplate('emails/a.tsx', top + 'import { '.repeat(100000)), true);
    assert.strictEqual(isEmailTemplate('emails/a.tsx', "import { render } from '@react-email/render';\n<Html />"), false);
  });
});
