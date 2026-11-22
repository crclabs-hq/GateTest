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
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const AccessibilityModule = require('../src/modules/accessibility');
const { makeTempDir } = require('./helpers/tmp-dir');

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
    ['WordPress language_attributes()', '<html <?php language_attributes(); ?>>'],
  ]) {
    it(`NEGATIVE: ${label}`, () => assert.deepStrictEqual(fires('index.html', page(tag)), []));
  }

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

describe('a11y:html-lang — e-mail templates are out of scope in a project run', () => {
  async function run(files) {
    const root = makeTempDir('html-lang-');
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const names = [];
    const result = { addCheck(n, p) { if (!p) names.push(n); }, addError() {}, addWarning() {}, addInfo() {}, addNotChecked() {}, addSkip() {} };
    await new AccessibilityModule().run(result, { projectRoot: root });
    return names.filter((n) => n.startsWith('a11y:html-lang:'));
  }
  const doc = page('<html>');
  it('NEGATIVE: services/email/templates/default.html and templates/emails/base.html are quiet', async () => {
    assert.deepStrictEqual(await run({ 'services/email/templates/default.html': doc, 'templates/emails/base.html': doc }), []);
  });
  it('POSITIVE: the same document at public/terms.html fires', async () => {
    assert.deepStrictEqual(await run({ 'public/terms.html': doc }), ['a11y:html-lang:public/terms.html']);
  });
  it('POSITIVE: a directory that merely contains "email" in a longer name is not an e-mail dir', async () => {
    assert.deepStrictEqual(await run({ 'emailing-docs/page.html': doc }), ['a11y:html-lang:emailing-docs/page.html']);
  });
});
