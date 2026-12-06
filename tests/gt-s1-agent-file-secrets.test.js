'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  classifyAgentCredentialFile,
  inspectAgentJsonForInlineCredentials,
  redactSecretPreview,
} = require('../src/core/agent-file-secrets');

const REPO_ROOT = path.resolve(__dirname, '..');
const fakeSecret = (prefix, fill, len = 24) => [prefix, fill.repeat(len)].join('');

describe('GT-S.1 classifyAgentCredentialFile — control pairs', () => {
  it('classifies all AI-agent settings, MCP config, and transcript paths', () => {
    const cases = [
      ['.claude/settings.json', 'agent_settings'],
      ['.claude/settings.local.json', 'agent_settings'],
      ['apps/web/.claude/settings.local.json', 'agent_settings'],
      ['.\\.claude\\settings.json', 'agent_settings'],
      ['opencode.json', 'agent_settings'],
      ['.codex/config.toml', 'agent_settings'],
      ['.mcp.json', 'mcp_config'],
      ['packages/api/.mcp.json', 'mcp_config'],
      ['.cursor/mcp.json', 'mcp_config'],
      ['.windsurf/mcp_config.json', 'mcp_config'],
      ['.claude/projects/demo/session-01.jsonl', 'agent_transcript'],
      ['.claude/projects/session.jsonl', 'agent_transcript'],
      ['logs/transcript-2026-12-01.jsonl', 'agent_transcript'],
      ['transcript.jsonl', 'agent_transcript'],
    ];
    for (const [rel, expectedKind] of cases) {
      assert.deepEqual(
        classifyAgentCredentialFile(rel),
        { isAgentFile: true, kind: expectedKind, scanAsCredentialFile: true },
        rel,
      );
    }
  });

  it('stays quiet on non-agent paths, lookalike directories, and invalid inputs', () => {
    const controls = [
      'src/index.js', 'package.json', 'settings.json', 'config.toml', 'mcp.json',
      '.claude-notes/settings.json', '.claude/projects/demo/notes.md',
      '.claude/projects/.jsonl', 'docs/transcript.json', 'logs/my-transcript.jsonl',
      '', '   ', null, undefined, 42,
    ];
    for (const rel of controls) {
      assert.deepEqual(
        classifyAgentCredentialFile(rel),
        { isAgentFile: false, kind: null, scanAsCredentialFile: false },
        String(rel),
      );
    }
  });
});

describe('GT-S.1 real-repo smoke check (.claude/settings.json)', () => {
  it('classifies this repo .claude/settings.json as agent_settings and passes cleanly', () => {
    const rel = '.claude/settings.json';
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.deepEqual(
      classifyAgentCredentialFile(rel),
      { isAgentFile: true, kind: 'agent_settings', scanAsCredentialFile: true },
    );
    const res = inspectAgentJsonForInlineCredentials(rel, raw);
    assert.deepEqual(res, { status: 'PASSED', findings: [], unparsedFiles: [] });
  });
});

describe('GT-S.1 inspectAgentJsonForInlineCredentials — control pairs', () => {
  it('blocks inline credentials in agent settings and MCP configs with redacted previews', () => {
    const antKey = fakeSecret('sk-ant-api03-', 'a', 26);
    const ghTok = fakeSecret('ghp_', 'b', 28);
    const bearerTok = fakeSecret('tok_live_', 'c', 22);
    const dbPass = ['s3cr3t', 'ProdPass', '99!'].join('');
    const customKey = fakeSecret('npm_', 'd', 24);
    const raw = JSON.stringify({
      env: { ANTHROPIC_API_KEY: antKey, NODE_ENV: 'production' },
      headers: { Authorization: `Bearer ${bearerTok}`, 'Content-Type': 'application/json' },
      mcpServers: {
        github: { env: { GITHUB_TOKEN: ghTok } },
        db: { env: { DATABASE_URL: `postgres://app:${dbPass}@db.prod.internal:5432/app` } },
        custom: { env: { CUSTOM_FEED: customKey } },
      },
      apiKey: fakeSecret('key_', 'e', 20),
      password: ['hunter', 'Prod', '42!'].join(''),
    });

    const res = inspectAgentJsonForInlineCredentials('.mcp.json', raw);
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual(res.unparsedFiles, []);
    assert.equal(res.findings.length, 7);
    assert.ok(res.findings.some((f) => f.keyPath === 'mcpServers.github.env.GITHUB_TOKEN' && f.context === 'mcp_env'));
    assert.ok(res.findings.some((f) => f.keyPath === 'headers.Authorization' && f.context === 'headers'));
    assert.ok(res.findings.some((f) => f.keyPath === 'mcpServers.db.env.DATABASE_URL' && f.context === 'url_credential'));
    const serialized = JSON.stringify(res);
    for (const secret of [antKey, ghTok, bearerTok, dbPass, customKey]) {
      assert.ok(!serialized.includes(secret), `raw secret leaked in output: ${secret.slice(0, 6)}`);
    }
  });

  it('stays quiet on env references, templates, filler values, and non-credential metadata', () => {
    const raw = JSON.stringify({
      env: {
        ANTHROPIC_API_KEY: '${ANTHROPIC_API_KEY}',
        OPENAI_API_KEY: '$OPENAI_API_KEY',
        FALLBACK_EMPTY: '${MY_TOKEN:-}',
        FALLBACK_FILLER: '${MY_TOKEN:-changeme}',
        EMPTY_KEY: '',
        EXAMPLE_KEY: 'your-api-key-here',
        ELIDED_KEY: 'sk-ant-api03-...',
        OP_REF: 'op://engineering/prod/api_key',
        DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/dev',
        NODE_ENV: 'development',
      },
      headers: {
        Authorization: 'Bearer ${GITHUB_TOKEN}',
        'X-Api-Key': '$SERVICE_KEY',
        'X-Template': '{{API_KEY}}',
        'X-Slot': '<YOUR_API_KEY>',
        'Content-Type': 'application/json',
      },
      mcpServers: {
        docs: { env: { DOCS_TOKEN: '${DOCS_TOKEN}', API_KEY_HEADER: 'x-api-key', API_KEY_ENV: 'DOCS_TOKEN' } },
      },
      tokenExpiresAt: '2026-12-31T00:00:00Z',
      tokenType: 'bearer',
      secretName: 'PROD_SIGNING_SECRET',
    });

    const res = inspectAgentJsonForInlineCredentials('.claude/settings.local.json', raw);
    assert.deepEqual(res, { status: 'PASSED', findings: [], unparsedFiles: [] });
  });

  it('scans JSONL agent transcripts line-by-line (positive and quiet control)', () => {
    const cleanJsonl = [
      JSON.stringify({ type: 'usage', input_tokens: 1200, output_tokens: 340 }),
      JSON.stringify({ type: 'request', headers: { Authorization: 'Bearer ${API_TOKEN}' } }),
    ].join('\n');
    assert.deepEqual(
      inspectAgentJsonForInlineCredentials('.claude/projects/demo/session.jsonl', cleanJsonl),
      { status: 'PASSED', findings: [], unparsedFiles: [] },
    );

    const leaked = fakeSecret('gho_', 'z', 26);
    const dirtyJsonl = [
      JSON.stringify({ type: 'start', cwd: '/repo' }),
      JSON.stringify({ type: 'tool', headers: { Authorization: `Bearer ${leaked}` } }),
    ].join('\n');
    const dirtyRes = inspectAgentJsonForInlineCredentials('logs/transcript-run.jsonl', dirtyJsonl);
    assert.equal(dirtyRes.status, 'BLOCKED');
    assert.equal(dirtyRes.findings.length, 1);
    assert.equal(dirtyRes.findings[0].line, 2);
    assert.equal(dirtyRes.findings[0].kind, 'agent_transcript');
    assert.ok(!JSON.stringify(dirtyRes).includes(leaked));
  });

  it('reports honest NOT CHECKED on malformed JSON, empty JSON, broken JSONL, and non-strings', () => {
    const badJson = inspectAgentJsonForInlineCredentials('.claude/settings.json', '{ "env": {');
    assert.equal(badJson.status, 'NOT CHECKED');
    assert.equal(badJson.findings.length, 0);
    assert.equal(badJson.unparsedFiles.length, 1);
    assert.equal(badJson.unparsedFiles[0].file, '.claude/settings.json');

    const emptyJson = inspectAgentJsonForInlineCredentials('.mcp.json', '   ');
    assert.equal(emptyJson.status, 'NOT CHECKED');
    assert.equal(emptyJson.unparsedFiles.length, 1);

    const badJsonl = inspectAgentJsonForInlineCredentials(
      '.claude/projects/demo/broken.jsonl',
      `${JSON.stringify({ ok: true })}\n{broken-json`,
    );
    assert.equal(badJsonl.status, 'NOT CHECKED');
    assert.equal(badJsonl.unparsedFiles.length, 1);
    assert.equal(badJsonl.unparsedFiles[0].line, 2);

    const nonString = inspectAgentJsonForInlineCredentials('.mcp.json', null);
    assert.equal(nonString.status, 'NOT CHECKED');
    assert.equal(nonString.unparsedFiles.length, 1);
  });

  it('redacts short and long credentials without echoing full values', () => {
    const shortVal = ['ab', 'cd', 'ef'].join('');
    const longVal = fakeSecret('sk-proj-', 'q', 24);
    assert.equal(redactSecretPreview(shortVal), '[REDACTED]');
    assert.equal(redactSecretPreview(`Bearer ${shortVal}`), 'Bearer [REDACTED]');
    const longPreview = redactSecretPreview(longVal);
    assert.ok(longPreview.includes('[REDACTED') && !longPreview.includes(longVal));
  });
});
