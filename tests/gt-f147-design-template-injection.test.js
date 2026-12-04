'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { analyzeDesignTemplateInjection, RULE_ID } = require('../src/core/design-template-injection');

describe('GT-F.147: design-data HTML/CSS template injection analyzer', () => {
  it('positive control 1: fires on unescaped <link href> from req.query and searchParams.get', () => {
    const src = [
      'function renderFonts(req) {',
      '  const font = req.query.font;',
      '  const link1 = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${font}">`;',
      '  const altFont = new URL(req.url).searchParams.get("font");',
      '  const link2 = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${altFont}">`;',
      '  return link1 + link2;',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src);
    assert.equal(res.status, 'found');
    assert.equal(res.checked, true);
    assert.equal(res.unparsed, false);
    assert.equal(res.findings.length, 2);
    assert.equal(res.findings[0].ruleId, RULE_ID);
    assert.equal(res.findings[0].severity, 'warning');
    assert.equal(res.findings[0].standing, 'advisory');
    assert.equal(res.findings[0].context, 'html-link-attr');
    assert.equal(res.findings[0].expression, 'font');
    assert.equal(res.findings[1].expression, 'altFont');
  });

  it('positive control 2: fires on <style> custom properties and font-family from unvalidated design/request input', () => {
    const src = [
      'function renderTheme(req, theme) {',
      '  const { font } = req.query;',
      '  return `<style>:root { --brand: ${theme.primaryColor}; font-family: ${font}; }</style>`;',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src);
    assert.equal(res.status, 'found');
    assert.equal(res.findings.length, 2);
    assert.deepEqual(res.findings.map((f) => f.expression), ['theme.primaryColor', 'font']);
    assert.ok(res.findings.every((f) => f.context === 'html-style-block'));
  });

  it('positive control 3: fires on inline style="background: url(...)" with req.body.bgUrl', () => {
    const src = [
      'function heroCard(req) {',
      '  return `<div style="background: url(${req.body.bgUrl})"></div>`;',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src);
    assert.equal(res.status, 'found');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].context, 'html-inline-style');
    assert.equal(res.findings[0].expression, 'req.body.bgUrl');
  });

  it('positive control 4: fires on <meta>, <script>, standalone CSS @import, TypeScript, and denylist-only guard', () => {
    const src = [
      'export function renderDoc(req: { query: { font: string; desc: string } }, theme: { url: string; token: string }): string {',
      '  const font = req.query.font;',
      '  if (BLOCKED_FONTS.has(font)) return "";',
      '  const meta = `<meta name="description" content="${req.query.desc}">`;',
      '  const script = `<script>window.__T = "${theme.token}";</script>`;',
      '  const css = `@import url("${theme.url}");\\nbody { font-family: ${font}; }`;',
      '  return meta + script + css;',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src, { filePath: 'src/doc.ts' });
    assert.equal(res.status, 'found');
    assert.deepEqual(
      res.findings.map((f) => f.context),
      ['html-meta-attr', 'html-script-block', 'css-import', 'css-declaration'],
    );
  });

  it('quiet control 1: stays quiet on encodeURIComponent(safeFont) inside <link href>', () => {
    const src = [
      'function renderSafeLink(req) {',
      '  const safeFont = req.query.font;',
      '  return `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${encodeURIComponent(safeFont)}">`;',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src);
    assert.equal(res.status, 'clean');
    assert.equal(res.checked, true);
    assert.equal(res.findings.length, 0);
  });

  it('quiet control 2: stays quiet after ALLOWED_FONTS.has/includes early return, fallback, or ternary guard', () => {
    const src = [
      'function renderGuarded(req) {',
      '  const font = req.query.font;',
      '  if (!ALLOWED_FONTS.has(font)) return 400;',
      '  const s1 = `<style>body { font-family: ${font}; }</style>`;',
      '  let alt = req.query.alt;',
      '  if (!ALLOWED_FONTS.includes(alt)) { alt = "Inter"; }',
      '  const s2 = `<style>h1 { font-family: ${alt}; }</style>`;',
      '  const picked = ALLOWED_FONTS.has(req.query.heading) ? req.query.heading : "Inter";',
      '  const s3 = `<style>h2 { font-family: ${picked}; }</style>`;',
      '  return s1 + s2 + s3;',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src);
    assert.equal(res.status, 'clean');
    assert.equal(res.findings.length, 0);
  });

  it('quiet control 3: stays quiet on numeric coercion, escapeHtml, escapeCss, CSS.escape, and static literals', () => {
    const src = [
      'const BRAND = "#0f172a";',
      'function renderEscaped(req, size, val) {',
      '  const px = parseInt(req.query.px, 10);',
      '  const css = `<style>:root { --brand: ${BRAND}; } body { font-size: ${Number(size)}px; line-height: ${px}px; font-family: ${CSS.escape(req.query.font)}; color: ${escapeCss(req.query.color)}; }</style>`;',
      '  const meta = `<meta name="title" content="${escapeHtml(val)}">`;',
      '  const link = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${sanitizeUrl(req.query.f)}">`;',
      '  return css + meta + link;',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src);
    assert.equal(res.status, 'clean');
    assert.equal(res.findings.length, 0);
  });

  it('quiet control 4: stays quiet on non-HTML/non-CSS template strings (logs, SQL, JSON, markdown)', () => {
    const src = [
      'function nonMarkup(req) {',
      '  const logLine = `User ${req.query.name} logged in`;',
      '  const sql = `SELECT * FROM themes WHERE font = ${req.query.font}`;',
      '  const json = `{"color": "${req.body.color}"}`;',
      '  const md = `# Welcome ${req.params.user}\\nTheme: ${req.query.theme}`;',
      '  return [logLine, sql, json, md];',
      '}',
    ].join('\n');
    const res = analyzeDesignTemplateInjection(src);
    assert.equal(res.status, 'clean');
    assert.equal(res.findings.length, 0);
  });

  it('honesty control: unparseable JS and non-string input return status not_checked and unparsed true', () => {
    const broken = analyzeDesignTemplateInjection('function broken( { const x = `<style>${font`;');
    assert.equal(broken.status, 'not_checked');
    assert.equal(broken.checked, false);
    assert.equal(broken.unparsed, true);
    assert.equal(broken.reason, 'parse_error');
    assert.deepEqual(broken.findings, []);

    const nonStr = analyzeDesignTemplateInjection(null);
    assert.equal(nonStr.status, 'not_checked');
    assert.equal(nonStr.unparsed, true);
    assert.equal(nonStr.reason, 'invalid_source');
  });
});
