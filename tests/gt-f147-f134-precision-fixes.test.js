'use strict';

/**
 * Control-pair regression tests for GT-F.147 (design-template-injection) and
 * GT-F.134 (slop-design-signals) precision hardening.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { analyzeDesignTemplateInjection: runTemplate, RULE_ID } = require('../src/core/design-template-injection');
const { scanZoobiconSecurityRules } = require('../src/core/zoobicon-security-wiring');
const SecurityModule = require('../src/modules/security');
const { analyzeSlopDesignSignals: runSlop } = require('../src/core/slop-design-signals');

describe('GT-F.147 precision hardening control pairs', () => {
  it('Bug A1: unwraps Babel/SWC CJS indirect escaper calls while firing on raw interpolation', () => {
    const safe = runTemplate([
      'function renderScript(nonce) {',
      '  const a = `<script nonce="${(0, _htmlescape.htmlEscapeAttributeString)(nonce)}"></script>`;',
      '  const b = `<script${nonce ? ` nonce="${(0, _htmlescape.htmlEscapeAttributeString)(nonce)}"` : ""}></script>`;',
      '  const c = `<script nonce="${htmlEscapeAttributeString(nonce)}"></script>`;',
      '  return a + b + c;',
      '}',
    ].join('\n'));
    assert.deepEqual([safe.status, safe.unparsed, safe.findings.length], ['clean', false, 0]);

    const unsafe = runTemplate('function renderScript(nonce) { return `<script nonce="${nonce}"></script>`; }');
    assert.equal(unsafe.status, 'found');
    assert.deepEqual(unsafe.findings.map((f) => [f.context, f.expression]), [['html-script-attr', 'nonce']]);
  });

  it('Bug A2: recognizes chained member escapers strictly by target context and rejects generic escape / cross-context misuse', () => {
    const safe = runTemplate([
      'function renderLinks(req, href, color) {',
      '  return `<link rel="manifest" href="${getHtmlSyntax().escapeAttribute(href)}">`',
      '    + `<meta name="d" content="${helpers.escapeHtmlAttr(req.query.d)}">`',
      '    + `<link rel="stylesheet" href="https://fonts.example/?f=${globalThis.encodeURIComponent(req.query.f)}">`',
      '    + `<style>body { color: ${cssUtil.escapeCss(color)}; }</style>`;',
      '}',
    ].join('\n'));
    assert.deepEqual([safe.status, safe.findings.length], ['clean', 0]);

    const wrongCtx = runTemplate([
      'function badContexts(req, href, color) {',
      '  return `<link rel="manifest" href="${getHtmlSyntax().escapeCss(href)}">`',
      '    + `<link rel="manifest" href="${escape(href)}">`',
      '    + `<link rel="manifest" href="${utils.escape(href)}">`',
      '    + `<style>body { color: ${(0, _htmlescape.htmlEscapeAttributeString)(color)}; }</style>`',
      '    + `<div style="background: url(${getHtmlSyntax().escapeAttribute(req.query.u)})"></div>`',
      '    + `@import url("${sanitizeHtml(req.query.u)}");`;',
      '}',
    ].join('\n'));
    assert.equal(wrongCtx.status, 'found');
    assert.equal(wrongCtx.findings.length, 6);
    assert.deepEqual(wrongCtx.findings.map((f) => f.context), [
      'html-link-attr', 'html-link-attr', 'html-link-attr',
      'html-style-block', 'html-inline-style', 'css-import',
    ]);
  });

  it('Bug B: ignores diagnostic logger/warning/Error prose sinks while still flagging real HTML/CSS sinks', () => {
    const safeDiag = runTemplate([
      'function checkHead(msg, css, url) {',
      '  warnOnce(`Do not add <script>${msg}</script> tags in next/head.`);',
      '  (0, _warn.warnOnce)(`Avoid <style>${css}</style> inside component.`);',
      '  console.warn(`Unexpected <script>${msg}</script> element`);',
      '  console.error(`Failed <style>${css}</style> parse`);',
      '  console.log(`Debug <script>${msg}</script>`);',
      '  console.info(`Info <style>${css}</style>`);',
      '  console.debug(`Trace <script>${msg}</script>`);',
      '  const e1 = new Error(`@import "${url}" is invalid`);',
      '  const e2 = new TypeError(`Invalid <script>${msg}</script>`);',
      '  const e3 = new RangeError(`Bad <style>${css}</style>`);',
      '  return [e1, e2, e3];',
      '}',
    ].join('\n'));
    assert.deepEqual([safeDiag.status, safeDiag.findings.length], ['clean', 0]);

    const realSinks = runTemplate([
      'function renderReal(res, el, msg, css) {',
      '  const assigned = `<script>${msg}</script>`;',
      '  res.send(`<script>${msg}</script>`);',
      '  el.innerHTML = `<style>${css}</style>`;',
      '  document.write(`<script>${msg}</script>`);',
      '  console.log(res.send(`<script>${msg}</script>`));',
      '  return assigned + `<script>${msg}</script>`;',
      '}',
    ].join('\n'));
    assert.equal(realSinks.status, 'found');
    assert.equal(realSinks.findings.length, 6);
    assert.deepEqual(realSinks.findings.map((f) => f.line), [2, 3, 4, 5, 6, 7]);
  });

  it('Bug C: deduplicates same-line repeated interpolations without dropping distinct lines, expressions, or contexts', () => {
    const dup = runTemplate([
      'function mailCard(gradeColor) {',
      '  return `<div style="border:1px solid ${gradeColor}40;color:${gradeColor};">ok</div>`;',
      '}',
    ].join('\n'));
    assert.equal(dup.status, 'found');
    assert.equal(dup.findings.length, 1);
    assert.deepEqual([dup.findings[0].ruleId, dup.findings[0].line, dup.findings[0].expression], [RULE_ID, 2, 'gradeColor']);

    const distinct = runTemplate([
      'function multi(c1, c2, x) {',
      '  const a = `<div style="border:1px solid ${c1};color:${c2};"></div>`;',
      '  const b = `<div style="color:${c1};"></div>`;',
      '  const c = `<style>body{color:${x};}</style><script>const v=${x};</script>`;',
      '  return a + b + c;',
      '}',
    ].join('\n'));
    assert.equal(distinct.status, 'found');
    assert.equal(distinct.findings.length, 5);
    assert.deepEqual(distinct.findings.map((f) => [f.line, f.context, f.expression]), [
      [2, 'html-inline-style', 'c1'],
      [2, 'html-inline-style', 'c2'],
      [3, 'html-inline-style', 'c1'],
      [4, 'html-style-block', 'x'],
      [4, 'html-script-block', 'x'],
    ]);
  });

  it('Bug D: parses TypeScript enums and parameter properties via transform fallback and fails closed on invalid TS', () => {
    const tsUnsafe = runTemplate([
      'enum ThemeMode { Light = "light", Dark = "dark" }',
      'export class Renderer {',
      '  constructor(public readonly mode: ThemeMode) {}',
      '  render(font: string): string { return `<style>body { font-family: ${font}; }</style>`; }',
      '}',
    ].join('\n'), { filePath: 'src/theme-renderer.ts' });
    assert.deepEqual([tsUnsafe.status, tsUnsafe.checked, tsUnsafe.unparsed], ['found', true, false]);
    assert.equal(tsUnsafe.findings.length, 1);
    assert.deepEqual([tsUnsafe.findings[0].context, tsUnsafe.findings[0].line, tsUnsafe.findings[0].column], ['html-style-block', 4, 70]);

    const tsSafe = runTemplate([
      'enum ThemeMode { Light = "light", Dark = "dark" }',
      'export class Renderer {',
      '  constructor(public readonly mode: ThemeMode) {}',
      '  render(font: string): string { return `<style>body { font-family: ${CSS.escape(font)}; }</style>`; }',
      '}',
    ].join('\n'), { filePath: 'src/theme-renderer.ts' });
    assert.deepEqual([tsSafe.status, tsSafe.checked, tsSafe.unparsed, tsSafe.findings.length], ['clean', true, false, 0]);

    const tsBroken = runTemplate('enum Broken { A = 1; function ( { <style>${x}</style>', { filePath: 'src/broken.ts' });
    assert.deepEqual([tsBroken.status, tsBroken.checked, tsBroken.unparsed, tsBroken.reason, tsBroken.findings.length], ['not_checked', false, true, 'parse_error', 0]);
  });

  it('Bug D2: preserves original TS line numbers after enum so gatetest-pattern-ok inline suppression works via security wiring', () => {
    const scanTs = (content) => {
      const root = makeTempDir('gt-f147-enum-');
      try {
        const full = path.join(root, 'src/theme.ts');
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        const checks = [];
        scanZoobiconSecurityRules(new SecurityModule(), root, { addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); } });
        return checks.filter((c) => !c.passed && c.name.startsWith('security:design-template-injection:'));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };
    const unsuppressed = scanTs([
      'enum Mode { Light = "light", Dark = "dark" }',
      'export class C { constructor(public readonly mode: Mode) {} }',
      'export function render(font: string): string {',
      '  return `<style>body { font-family: ${font}; }</style>`;',
      '}',
    ].join('\n'));
    assert.equal(unsuppressed.length, 1);
    assert.equal(unsuppressed[0].line, 4);

    const suppressed = scanTs([
      'enum Mode { Light = "light", Dark = "dark" }',
      'export class C { constructor(public readonly mode: Mode) {} }',
      'export function render(font: string): string {',
      '  // gatetest-pattern-ok',
      '  return `<style>body { font-family: ${font}; }</style>`;',
      '}',
    ].join('\n'));
    assert.equal(suppressed.length, 0);
  });
});

describe('GT-F.134 precision hardening control pairs', () => {
  it('Bug A: stays quiet when icon badge and heading share a horizontal flex row, and fires when stacked vertically', () => {
    const sideBySideMapped = [
      '<div className="grid md:grid-cols-3 gap-6">',
      '  {ITEMS.map((p) => (',
      '    <article key={p.name} className="p-8 flex flex-col">',
      '      <div className="flex items-center gap-3 mb-4">',
      '        <div className="w-10 h-10 rounded-lg bg-teal-600 flex items-center justify-center"><span>{p.badge}</span></div>',
      '        <div>',
      '          <h3 className="font-bold text-xl">{p.name}</h3>',
      '          <span className="text-xs">{p.domain}</span>',
      '        </div>',
      '      </div>',
      '    </article>',
      '  ))}',
      '</div>',
    ].join('\n');
    const sideBySideInline = [
      '<div className="grid lg:grid-cols-3 gap-6">',
      '  <div className="inline-flex items-center gap-2"><div className="w-10 h-10 rounded-lg"><svg /></div><h3>One</h3></div>',
      '  <div className="inline-flex items-center gap-2"><div className="w-10 h-10 rounded-lg"><svg /></div><h3>Two</h3></div>',
      '  <div className="inline-flex items-center gap-2"><div className="w-10 h-10 rounded-lg"><svg /></div><h3>Three</h3></div>',
      '</div>',
    ].join('\n');
    assert.equal(runSlop(sideBySideMapped).findings.filter((f) => f.rule === 'slop:icon-on-top-card-grid').length, 0);
    assert.equal(runSlop(sideBySideInline).findings.filter((f) => f.rule === 'slop:icon-on-top-card-grid').length, 0);

    const stackedFlexCol = [
      '<div className="grid md:grid-cols-3 gap-6">',
      '  {ITEMS.map((p) => (',
      '    <div key={p.name} className="flex flex-col gap-3 p-6">',
      '      <div className="w-10 h-10 rounded-lg bg-neutral-100 flex items-center justify-center"><svg /></div>',
      '      <h3 className="font-bold text-xl">{p.name}</h3>',
      '    </div>',
      '  ))}',
      '</div>',
    ].join('\n');
    const iconRowAboveHeading = [
      '<div className="grid md:grid-cols-3 gap-6">',
      '  {ITEMS.map((p) => (',
      '    <article key={p.name} className="p-6">',
      '      <div className="flex items-center gap-2"><div className="w-10 h-10 rounded-lg"><svg /></div><span>Tag</span></div>',
      '      <h3>{p.name}</h3>',
      '    </article>',
      '  ))}',
      '</div>',
    ].join('\n');
    const r1 = runSlop(stackedFlexCol).findings.filter((f) => f.rule === 'slop:icon-on-top-card-grid');
    const r2 = runSlop(iconRowAboveHeading).findings.filter((f) => f.rule === 'slop:icon-on-top-card-grid');
    assert.equal(r1.length, 1);
    assert.equal(r1[0].line, 1);
    assert.equal(r2.length, 1);
    assert.equal(r2[0].line, 1);
  });
});
