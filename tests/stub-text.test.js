'use strict';
// stubText (claude-compliance rule `stub-text`, issue #17804): unfinished-work
// wording that reaches a person or a model. Each fixture is the shape of a
// fault seen in production; each control is the idiom beside it that must stay
// quiet.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const ClaudeCompliance = require('../src/modules/claude-compliance');
const { makeTempDir } = require('./helpers/tmp-dir');

async function stubText(files) {
  const root = makeTempDir('gt-stubtext-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const checks = [];
  await new ClaudeCompliance().run({ addCheck: (n, p, d = {}) => checks.push({ name: n, passed: p, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.rule === 'stub-text');
}
const lines = (f) => f.map((c) => c.line).sort((a, b) => a - b);

describe('stubText: fires', () => {
  it('JSX text node, same line and own line', async () => {
    const f = await stubText({ 'app/page.tsx': [
      'export default function P() {',
      '  return (',
      '    <div>',
      '      <p>Coming soon</p>',
      '      <p>',
      '        Billing is not implemented yet',
      '      </p>',
      '    </div>',
      '  );',
      '}',
    ].join('\n') });
    assert.deepStrictEqual(lines(f), [4, 6]);
    assert.ok(f.every((c) => c.severity === 'warning'));
  });

  it('HTTP response body', async () => {
    const f = await stubText({ 'api/route.js': [
      'module.exports = (req, res) => {',
      '  res.status(501).json({ error: "Not implemented" });',
      '};',
      'const r2 = new Response("TODO: wire this endpoint", { status: 200 });',
    ].join('\n') });
    assert.deepStrictEqual(lines(f), [2, 4]);
  });

  it('LLM prompt string, one line and inside a template literal', async () => {
    const f = await stubText({ 'lib/ai.js': [
      'const systemPrompt = "TODO: write the real system prompt";',
      'const userPrompt = `',
      '  You are a reviewer.',
      '  Lorem ipsum dolor sit amet.',
      '`;',
    ].join('\n') });
    assert.deepStrictEqual(lines(f), [1, 4]);
  });
});

describe('stubText: fires (Tallrig shapes)', () => {
  it('component copy key, tRPC error message and a multi-line system prompt', async () => {
    const f = await stubText({
      'app/waf.tsx': 'export const rows = [\n  { label: "Coming soon", href: "/x" },\n];\n',
      'api/sms.ts': 'throw new TRPCError({\n  code: "X",\n  message:\n    "Provisioning is not implemented yet.",\n});\n',
      'api/chat.ts': 'const VAPRON_SYSTEM_PROMPT = `You are an assistant.\n- Coming soon: autoscale\nTone: concise.`;\n',
    });
    assert.deepStrictEqual(f.map((c) => `${c.file}:${c.line}`).sort(), ['api/chat.ts:2', 'api/sms.ts:4', 'app/waf.tsx:2']);
  });

  it('control: product data that merely mentions "prompts" is not a prompt window', async () => {
    const f = await stubText({ 'data/p.ts': 'export const p = {\n  name: "Prompts library",\n  prompts: 12,\n  a: 1,\n  b: 2,\n  c: 3,\n  d: 4,\n  note: "coming soon",\n};\n' });
    assert.deepStrictEqual(f, []);
  });
});

describe('stubText: control pair (quiet)', () => {
  it('comments and regex literals are not shipped text', async () => {
    const f = await stubText({ 'lib/a.js': [
      '// res.send("Coming soon")',
      '/* const systemPrompt = "TODO" */',
      'const RE = /coming soon|not implemented/i;',
    ].join('\n') });
    assert.deepStrictEqual(f, []);
  });

  it('the HTML placeholder attribute and a Todo heading are not stubs', async () => {
    const f = await stubText({ 'app/form.tsx': [
      'export const F = () => (',
      '  <form>',
      '    <h1>Todo list</h1>',
      '    <input placeholder="Email address" />',
      '  </form>',
      ');',
    ].join('\n') });
    assert.deepStrictEqual(f, []);
  });

  it('a prompt that tells the model to use a placeholder is an instruction', async () => {
    const f = await stubText({ 'lib/ai.js': 'const systemPrompt = "Replace secrets with a placeholder before quoting them.";\n' });
    assert.deepStrictEqual(f, []);
  });

  it('tests and docs paths are excluded', async () => {
    const f = await stubText({
      'tests/api.test.js': 'res.status(501).json({ error: "Not implemented" });\n',
      'docs/example.js': 'res.send("Coming soon");\n',
    });
    assert.deepStrictEqual(f, []);
  });

  it('a claude-ok marker suppresses a deliberate site', async () => {
    const f = await stubText({ 'api/r.js': '// claude-ok: the 501 body is the contract\nres.status(501).json({ error: "Not implemented" });\n' });
    assert.deepStrictEqual(f, []);
  });
});
