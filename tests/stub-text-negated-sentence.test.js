'use strict';
// stub-text: a sentence that states the rule AGAINST the phrase is not stub
// text (Nyilo 2026-11-23: three hits, each "no placeholder images…", "a build
// that … a placeholder fails", and a rule id shown in <code>). The negator
// must be the sentence's own and tied to the phrase; the matched words never
// count. Controls beside each: the same phrase as real stub text still fires.
// (claude-compliance owns the finding; src/core/stub-text.js is the one
// definition. no-slop's marker judge reads added diff lines by a different
// grammar and is deliberately not shared.)
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { findStubText } = require('../src/core/stub-text');
const { stripStringsAndComments } = require('../src/core/source-strip');

function sites(src, ext = '.tsx') {
  const lines = src.split('\n');
  const masked = stripStringsAndComments(src, ext).split('\n');
  return findStubText(lines, masked, ext).map((s) => `${s.line}:${s.phrase}`);
}

describe('stub-text: the sentence negates the phrase', () => {
  it('quiet: "…a placeholder fails instead of shipping." in a copy string', () => {
    assert.deepStrictEqual(sites('export const R = {\n  description: "A build that makes up a review, a rating or a placeholder fails instead of shipping.",\n};'), []);
  });
  it('quiet: a prompt line opened by "No" governs its whole list', () => {
    assert.deepStrictEqual(sites('export const SYSTEM_PROMPT = `\n- No placeholder images, lorem ipsum, "coming soon", TODO or "your business name".\n`;', '.ts'), []);
  });
  it('quiet: "never written as a placeholder" and "Never lorem ipsum"', () => {
    assert.deepStrictEqual(sites('export const SYSTEM_PROMPT = `\n- A fact is left out, never made up, never written as a placeholder.\nNever lorem ipsum, "Feature One", or bracketed placeholders.\n`;', '.ts'), []);
  });
  it('quiet: text directly inside <code> is a token shown, not copy', () => {
    assert.deepStrictEqual(sites('export const H = () => (\n  <li>A stand-in picture<code>placeholder-image</code></li>\n);'), []);
  });

  it('control: bare stub copy still fires', () => {
    assert.deepStrictEqual(sites('export const P = () => <p>Placeholder text</p>;'), ['1:Placeholder']);
    assert.deepStrictEqual(sites('export const P = () => <p>Coming soon</p>;'), ['1:Coming soon']);
  });
  it('control: "not implemented" is itself the stub, its "not" is no negator', () => {
    assert.deepStrictEqual(sites('export const P = () => <p>Billing is not implemented yet</p>;'), ['1:not implemented']);
  });
  it('control: a real stub in a response body fires', () => {
    assert.deepStrictEqual(sites('export function GET() {\n  return Response.json({ error: "TODO placeholder" });\n}', '.ts'), ['2:TODO']);
  });
  it('control: "fails" after a dash is not the phrase\'s own predicate', () => {
    assert.deepStrictEqual(sites('export const P = () => <p>Placeholder — fails to load</p>;'), ['1:Placeholder']);
  });
  it('control: a negator in ANOTHER sentence does not carry over', () => {
    assert.deepStrictEqual(sites('export const P = () => <p>We never lie. Coming soon</p>;'), ['1:Coming soon']);
  });
  it('control: a negator more than 40 characters away does not reach the phrase', () => {
    assert.deepStrictEqual(sites('export const P = () => <p>Never mind the details of the long winding road home, placeholder</p>;'), ['1:placeholder']);
  });
  it('control: other copy inside <code> siblings still fires outside the tag', () => {
    assert.deepStrictEqual(sites('export const H = () => (\n  <li>Coming soon<code>x</code></li>\n);'), ['2:Coming soon']);
  });
  // Review of #10154: a negator or "fails" must be tied to the phrase.
  it('control: "No pricing yet, coming soon" — the No governs its own item, "coming soon" is copy', () => {
    assert.deepStrictEqual(sites('export const P = () => <p>No pricing yet, coming soon</p>;'), ['1:coming soon']);
  });
  it('control: "This placeholder fails gracefully" and "Lorem ipsum fails to load" are stubs, not rules', () => {
    assert.deepStrictEqual(sites('export const P = () => <p>This placeholder fails gracefully</p>;'), ['1:placeholder']);
    assert.deepStrictEqual(sites('export const P = () => <p>Lorem ipsum fails to load</p>;'), ['1:Lorem ipsum']);
  });
  it('quiet: "A build that has a placeholder fails." names the phrase as the thing the rule rejects', () => {
    assert.deepStrictEqual(sites('export const D = { description: "A build that has a placeholder fails." };'), []);
  });
  it('control: <code> holding UI copy still fires; only a code token is skipped', () => {
    assert.deepStrictEqual(sites('export const H = () => (\n  <p>Status <code>Coming soon</code></p>\n);'), ['2:Coming soon']);
    assert.deepStrictEqual(sites('export const H = () => (\n  <p><code>Lorem ipsum</code></p>\n);'), ['2:Lorem ipsum']);
  });
});
