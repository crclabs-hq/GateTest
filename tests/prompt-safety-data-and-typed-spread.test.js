// promptSafety — two false-positive shapes from the Gluecron scan
// (2026-10-03 triage). Real Gluecron lines are the quiet fixtures; each has a
// control that must still fire.
//
//  1. deprecated-model on DATA: a pricing-table object key
//     (src/lib/ai-cost-tracker.ts:49) and a catalogue `id:` field
//     (src/lib/advancement-scanner.ts:169). Fires only when the id is handed to
//     something: `model: "…"` to a create call or config.
//  2. no-max-tokens through `...args.request` where `request` is typed
//     `Omit<Anthropic.Messages.MessageCreateParamsNonStreaming, "model">`
//     (src/lib/ai-client.ts:629) — max_tokens is required by that type.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PromptSafetyModule = require('../src/modules/prompt-safety');

async function findings(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ps-gluecron-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    const checks = [];
    await new PromptSafetyModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed).map((c) => c.name.replace(/^prompt-safety:/, ''));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const RETIRED = 'claude-sonnet-4-20250514';

describe('promptSafety deprecated-model — an id used as data is not a call (Gluecron ai-cost-tracker.ts:49, advancement-scanner.ts:169)', () => {
  it('NEGATIVE: a pricing-table object key', async () => {
    const f = await findings({
      'src/lib/ai-cost-tracker.ts': [
        'import Anthropic from "@anthropic-ai/sdk";',
        'export const MODEL_PRICING: Record<string, ModelPrice> = {',
        '  // Sonnet 4 (May 2025) — $3 / $15 per 1M tokens.',
        `  "${RETIRED}": { inputCentsPer1k: 0.3, outputCentsPer1k: 1.5 },`,
        '  "claude-sonnet-4-5": { inputCentsPer1k: 0.3, outputCentsPer1k: 1.5 },',
        '};',
      ].join('\n'),
    });
    assert.deepStrictEqual(f.filter((n) => n.startsWith('deprecated-model')), []);
  });

  it('NEGATIVE: a catalogue `id:` field', async () => {
    const f = await findings({
      'src/lib/advancement-scanner.ts': [
        'import Anthropic from "@anthropic-ai/sdk";',
        'export const KNOWN_CLAUDE_MODELS: ClaudeModelEntry[] = [',
        `  { id: "${RETIRED}", family: "sonnet", generation: 4, capability: 80, cost: 30, label: "Claude Sonnet 4 (May 2025)" },`,
        '  { id: "claude-sonnet-4-5", family: "sonnet", generation: 4.5, capability: 86, cost: 30, label: "Claude Sonnet 4.5" },',
        '];',
      ].join('\n'),
    });
    assert.deepStrictEqual(f.filter((n) => n.startsWith('deprecated-model')), []);
  });

  it('CONTROL: messages.create({ model: <retired> }) still fires', async () => {
    const f = await findings({
      'src/lib/call.ts': [
        'import Anthropic from "@anthropic-ai/sdk";',
        'const anthropic = new Anthropic();',
        `await anthropic.messages.create({ model: "${RETIRED}", max_tokens: 100, messages });`,
      ].join('\n'),
    });
    assert.ok(f.some((n) => n.startsWith(`deprecated-model:${RETIRED}:`)), f.join(', '));
  });

  it('CONTROL: a retired id in a ternary and as a bare argument still fires', async () => {
    const f = await findings({
      'src/lib/pick.ts': [
        'import Anthropic from "@anthropic-ai/sdk";',
        `const model = fast ? "claude-haiku-3" : "${RETIRED}";`,
        `callModel("${RETIRED}", prompt);`,
      ].join('\n'),
    });
    const lines = f.filter((n) => n.startsWith(`deprecated-model:${RETIRED}:`)).map((n) => n.split(':').pop());
    assert.deepStrictEqual(lines.sort(), ['2', '3']);
  });
});

describe('promptSafety no-max-tokens — spread of a MessageCreateParams*-typed value (Gluecron ai-client.ts:629)', () => {
  const TYPED = [
    'import Anthropic from "@anthropic-ai/sdk";',
    'interface CallModelArgs {',
    '  /** The Anthropic request, minus model (resolved above). */',
    '  request: Omit<',
    '    Anthropic.Messages.MessageCreateParamsNonStreaming,',
    '    "model"',
    '  > & { model?: string };',
    '}',
  ];

  it('NEGATIVE: client.messages.create({ ...args.request, model })', async () => {
    const f = await findings({
      'src/lib/ai-client.ts': [
        ...TYPED,
        'export async function callModel(args: CallModelArgs) {',
        '  const client = getAnthropic();',
        '  let message: Anthropic.Messages.Message;',
        '  message = await client.messages.create({',
        '    ...args.request,',
        '    model,',
        '  });',
        '  return message;',
        '}',
      ].join('\n'),
    });
    assert.deepStrictEqual(f.filter((n) => n.startsWith('no-max-tokens')), []);
  });

  it('CONTROL: anthropic.messages.create({ model, messages }) still fires', async () => {
    const f = await findings({
      'src/lib/plain.ts': [
        'import Anthropic from "@anthropic-ai/sdk";',
        'const anthropic = new Anthropic();',
        'await anthropic.messages.create({ model: "claude-sonnet-5", messages });',
      ].join('\n'),
    });
    assert.ok(f.some((n) => n.startsWith('no-max-tokens:anthropic:')), f.join(', '));
  });

  it('CONTROL: a spread of an untyped value still fires', async () => {
    const f = await findings({
      'src/lib/untyped.ts': [
        'import Anthropic from "@anthropic-ai/sdk";',
        'const anthropic = new Anthropic();',
        'export async function go(opts) {',
        '  return anthropic.messages.create({ ...opts.request, model: "claude-sonnet-5" });',
        '}',
      ].join('\n'),
    });
    assert.ok(f.some((n) => n.startsWith('no-max-tokens:anthropic:')), f.join(', '));
  });

  it('CONTROL: a spread typed Partial<MessageCreateParams> (max_tokens optional) still fires', async () => {
    const f = await findings({
      'src/lib/partial.ts': [
        'import Anthropic from "@anthropic-ai/sdk";',
        'const anthropic = new Anthropic();',
        'export async function go(args: { request: Partial<Anthropic.Messages.MessageCreateParams> }) {',
        '  return anthropic.messages.create({ ...args.request, model: "claude-sonnet-5" });',
        '}',
      ].join('\n'),
    });
    assert.ok(f.some((n) => n.startsWith('no-max-tokens:anthropic:')), f.join(', '));
  });
});
