'use strict';
/**
 * One AI provider (owner ruling 2026-11-22: "we do not have a second provider
 * we don't want one ... it needs to be Anthropic at all times").
 *
 * Runtime code (src, bin, lib, website/app, packages, scripts, infra) never
 * calls another model provider: no provider host, no SDK import, no key name.
 * The allow-list below (its one home) holds the scanner module that DETECTS other
 * providers' calls in customer code, the generated popular-package list, and the
 * legal pages (the sub-processor list is changed by the owner's sequencing).
 * Historical docs and dated evidence are not
 * scanned and must not be rewritten.
 *
 * Tokens, not substrings (Doctrine 5): a host is matched as dot-separated
 * labels, a key name as one identifier, an SDK as a whole module specifier.
 *
 * Control pair (Doctrine 3): the fixtures prove the scanner fires on a real
 * second-provider line and stays quiet on the same words as prose, on a
 * Claude-on-another-cloud endpoint, and on an unrelated identifier.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCANNED = /^(?:src|bin|lib|website\/app|packages|scripts|infra|\.merjax|\.gluecron)\//; // retired-ok: real path of the compat workflow dir
const EXT = /\.(?:js|cjs|mjs|ts|tsx|json|yml|yaml|sh|service|env|example)$/;

// The one allow-list. Each entry is a tracked file and the reason it may name another provider.
const ALLOWED = new Map([
  ['src/modules/prompt-safety.js', 'detects other providers\' calls in customer code (patterns, not calls)'],
  ['src/core/ast-prompt-safety.js', 'AST prompt-safety analyzer: detects other providers\' keys/calls in customer code (patterns, not calls)'],
  ['src/core/supply-chain/popular-packages.json', 'generated list of popular npm packages'],
]);
const ALLOWED_PREFIXES = [
  'website/app/legal/', // sub-processor list and legal text: the owner changes these
  'website/app/trust/',
];

const HOST_LABELS = [
  'api.openai.com', 'generativelanguage.googleapis.com', 'api.mistral.ai', 'api.cohere.ai', 'api.cohere.com',
  'api.groq.com', 'api.together.xyz', 'api.together.ai', 'openrouter.ai', 'api.x.ai', 'api.deepseek.com',
  'api.perplexity.ai', 'openai.azure.com', 'api.fireworks.ai', 'api.replicate.com',
];
const KEY_NAME = /(?<![A-Za-z0-9_])(?:NEXT_PUBLIC_)?(?:OPENAI|GEMINI|GOOGLE_AI|GOOGLE_GENERATIVE_AI|MISTRAL|COHERE|GROQ|TOGETHER|OPENROUTER|XAI|DEEPSEEK|PERPLEXITY|FIREWORKS|REPLICATE)_(?:API_)?(?:KEY|TOKEN)(?![A-Za-z0-9_])/;
const SDKS = ['openai', '@google/generative-ai', '@google/genai', '@mistralai/mistralai', 'cohere-ai', 'groq-sdk', 'together-ai', '@openrouter/ai-sdk-provider', '@ai-sdk/openai', '@ai-sdk/google', '@ai-sdk/mistral', 'replicate'];
const hostRe = new RegExp(`(?<![A-Za-z0-9.-])(?:[A-Za-z0-9-]+\\.)*(?:${HOST_LABELS.map((h) => h.replace(/\./g, '\\.')).join('|')})(?![A-Za-z0-9-])`, 'i');
const sdkRe = new RegExp(`(?:from\\s+|require\\(\\s*|import\\(\\s*|import\\s+)['"](?:${SDKS.map((s) => s.replace(/[/.]/g, '\\$&')).join('|')})(?:/[^'"]*)?['"]`);

function offences(text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (hostRe.test(line)) out.push({ line: i + 1, why: 'provider host' });
    else if (KEY_NAME.test(line)) out.push({ line: i + 1, why: 'provider key name' });
    else if (sdkRe.test(line)) out.push({ line: i + 1, why: 'provider SDK import' });
  });
  return out;
}

test('control: a real second-provider line fires, the same words as prose and a Claude endpoint stay quiet', () => {
  assert.equal(offences('const E = "https://api.openai.com/v1/chat/completions";').length, 1);
  assert.equal(offences('const k = process.env.OPENAI_API_KEY;').length, 1);
  assert.equal(offences('const k = process.env.NEXT_PUBLIC_GEMINI_API_KEY;').length, 1);
  assert.equal(offences("import OpenAI from 'openai';").length, 1);
  assert.equal(offences("const { Groq } = require('groq-sdk');").length, 1);
  assert.equal(offences('fetch("https://eu.api.mistral.ai/v1/x")').length, 1);
  assert.equal(offences('// OpenAI is a name in prose, not a call').length, 0);
  assert.equal(offences('fetch("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude/invoke")').length, 0);
  assert.equal(offences('const MY_OPENAI_API_KEYS_COUNT = 1; const x = "notopenrouter.ai.example";').length, 0);
  assert.equal(offences("import x from 'openai-compatible-name-only-in-prose';").length, 0);
});

test('runtime code calls no model provider but Anthropic', () => {
  const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
  const bad = [];
  let scanned = 0;
  for (const rel of tracked) {
    if (!SCANNED.test(rel) || !EXT.test(rel) || rel.includes('/node_modules/')) continue;
    if (ALLOWED.has(rel) || ALLOWED_PREFIXES.some((p) => rel.startsWith(p))) continue;
    let text;
    try { text = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { continue; }
    scanned += 1;
    for (const o of offences(text)) bad.push(`${rel}:${o.line} ${o.why}`);
  }
  assert.ok(scanned > 500, `the scan saw ${scanned} files: not checked, not clean`);
  assert.deepEqual(bad, [], `a second AI provider reappeared in runtime code:\n${bad.join('\n')}`);
});

test('the allow-list names only tracked files, and the removed client stays removed', () => {
  for (const rel of ALLOWED.keys()) assert.ok(fs.existsSync(path.join(ROOT, rel)), `${rel} is on the allow-list but does not exist`);
  for (const gone of ['website/app/lib/openai-client.ts', 'website/app/lib/multi-agent-consensus.ts', 'website/app/lib/consensus-gate.js']) {
    assert.equal(fs.existsSync(path.join(ROOT, gone)), false, `${gone} was retired`);
  }
});

test('a request that sets consensus is told it is not available, never a silent success', () => {
  const src = fs.readFileSync(path.join(ROOT, 'website/app/api/scan/fix/route.ts'), 'utf8');
  assert.match(src, /consensus: \{ skipped: true, reason: consensusNote \}/);
  assert.match(src, /consensus is not available/);
});
