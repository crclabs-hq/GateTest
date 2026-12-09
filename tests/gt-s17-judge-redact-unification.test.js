'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const canonical = require('../src/core/redact');
const { redactLine, redactBlock } = require('../scripts/lib/judge/redact');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

const ROOT = path.join(__dirname, '..');
const J = (...parts) => parts.join('');

describe('GT-S.17 Control Pair 1: firing controls — canonical provider tokens, PEM, PII, and credential shapes are redacted', () => {
  it('redacts every canonical provider token shape, PEM header/footer, URL creds, PII, and high-entropy secrets', () => {
    const synthAnthropic = J('sk', '-ant-', 'api03-', 'JudgeUnifyAntKey0123456789abcd');
    const synthOpenAi = J('sk', '-proj-', 'JudgeUnifyOpenAiKey0123456789ab');
    const synthGhp = J('ghp', '_', 'JudgeUnifyGhpToken0123456789abcdef12');
    const synthGhs = J('ghs', '_', 'JudgeUnifyGhsToken0123456789abcdef12');
    const synthGithubPat = J('github_pat', '_', 'JudgeUnifyFineGrained0123456789abc');
    const synthGitlab = J('glpat', '-', 'JudgeUnifyGitLab0123456789ab');
    const synthNpm = J('npm', '_', 'JudgeUnifyNpmToken0123456789abcd');
    const synthStripeRk = J('rk', '_live_', 'JudgeUnifyStripeKey0123456789');
    const synthGoogle = J('AIza', 'JudgeUnifyGoogleKey0123456789abcdef');
    const synthHfLetters = J('hf', '_', 'JudgeUnifyHuggingFaceLettersOnlyKey');
    const synthHfAlnum = J('hf', '_', 'JudgeUnifyHuggingFaceKey0123456789a');
    const synthSlack = J('xoxb', '-', '1234567890-JudgeUnifySlackToken');
    const synthAws = J('AK', 'IA', 'JUDGEUNIFY012345');
    const synthWebhook = J('whsec', '_', 'JudgeUnifyWebhook987654');
    const synthMcp = J('gtmcp', '_', 'JudgeUnifyMcpToken012345');
    const synthJwt = [
      J('eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'),
      J('eyJ', 'zdWIiOiJqdWRnZV90ZXN0In0'),
      'JudgeUnifyJwtSig98765',
    ].join('.');
    const synthBearer = J('Authorization: Bearer ', 'JudgeUnifyBearerToken0123456789');
    const synthBasic = J('Authorization: Basic ', 'dXNlcjpwYXNz');
    const synthPemHeader = J('-----BEGIN RSA PRIVATE', ' KEY-----');
    const synthPemFooter = J('-----END RSA PRIVATE', ' KEY-----');
    const synthRsaPssPemHeader = J('-----BEGIN RSA-PSS PRIVATE', ' KEY-----');
    const synthRsaPssPemFooter = J('-----END RSA-PSS PRIVATE', ' KEY-----');
    const synthDbPass = 'JudgePgSecretPass99';
    const synthDbUrl = J('postgres://', 'svcuser', ':', synthDbPass, '@db.internal.example:5432/app');
    const synthEmail = 'auditor.lead@corp-internal.example';
    const synthPrivateIp = '10.24.8.19';
    const synthHostPathShort = '/Users/alice/app/index.js';
    const synthHostPathLong = '/Users/alice/projects/my-app/src/index.js';
    const synthQuerySecret = 'ShortQuerySec99';

    // Base64, slash, base64url, webhook, and hex regression probes (zero regression vs merjax/main)
    const synthRawBase64Secret = J('wJalrXUtnFEMI/', 'K7MDENG/', 'bPxRfiCY987654KEY');
    const synthDiscordWebhookToken = J('AbCdEfGh_IjKlMnOp', 'QrStUvWxYz-aBcDeFgHiJkLm');
    const synthDiscordWebhookUrl = J('https://discord.com/api/webhooks/123456789012345678/', synthDiscordWebhookToken);
    const synthUnderscoreSlash = J('AbCdEfGh_IjKlMnOp', '/', 'QrStUvWx_YzAbCdEf');
    const synthWebhookHex = J('a9f4c2e8b7d1f6a3', '9c4e7b2d8f1a5c3e');
    const synthLeadingSlashB64 = J('/', 'a8F2k9P/mN3qR7v/', 'X1zC5bH/jL4wT8y/', 'K2pM6nQ=');
    const synthHyphenWebhookTok = J('ab12-cd34-ef56', '-gh78-ij90-kl12');
    const synthHookAlnum = J('k8m3p9q2r7t4v6w1', 'x5y8z2b4c9d3f7g1');
    const synthHexPair = J('a9f4c2e8b7d1f6a3', '/', '9c4e7b2d8f1a5c3e');
    const synthLeadingSlashHexPair = J('/', 'a9f4c2e8b7d1f6a3', '/', '9c4e7b2d8f1a5c3e');
    const synthMixedSlashA = J('AbCdEfGhIjKlMnOpQrStUvWxYz', '/', 'aBcDeFgHiJkLm');
    const synthMixedSlashB = J('QkRtVnWxYzAbCdEf', '/', 'GhIjKlMnOpQrStU');
    const synthDoublePadB64 = J('a8F2k9PmN3qR7v/', 'X1zC5bHjL4wT8y/', 'K2pM6nQ==');
    const synthSlackHookTok = J('a1b2c3d4e5f6', 'g7h8i9j0k1l2');
    const synthSlackHookUrl = J('https://hooks.slack.com/services/T1A2B3C4D/B5E6F7G8H/', synthSlackHookTok);
    const synthDelimitedSlash = J('Ab12_Cd34/', 'Ef56-Gh78/', 'Ij90_Kl12');
    const synthBareHex = J('9f8e7d6c5b4a3210', 'fedcba9876543210');

    const cases = [
      { label: 'anthropic key', line: `const k = "${synthAnthropic}";`, forbidden: [synthAnthropic, 'JudgeUnifyAntKey'], tag: '[REDACTED:anthropic_key]' },
      { label: 'openai key', line: `const k = "${synthOpenAi}";`, forbidden: [synthOpenAi, 'JudgeUnifyOpenAiKey'], tag: '[REDACTED:openai_key]' },
      { label: 'github ghp', line: `const t = "${synthGhp}";`, forbidden: [synthGhp, 'JudgeUnifyGhpToken'], tag: '[REDACTED:github_token]' },
      { label: 'github ghs', line: `const t = "${synthGhs}";`, forbidden: [synthGhs, 'JudgeUnifyGhsToken'], tag: '[REDACTED:github_token]' },
      { label: 'github_pat', line: `const t = "${synthGithubPat}";`, forbidden: [synthGithubPat, 'JudgeUnifyFineGrained'], tag: '[REDACTED:github_token]' },
      { label: 'gitlab pat', line: `const t = "${synthGitlab}";`, forbidden: [synthGitlab, 'JudgeUnifyGitLab'], tag: '[REDACTED:gitlab_token]' },
      { label: 'npm token', line: `//registry.npmjs.org/:_authToken=${synthNpm}`, forbidden: [synthNpm, 'JudgeUnifyNpmToken'], tag: '[REDACTED:npm_token]' },
      { label: 'stripe rk_live', line: `const s = "${synthStripeRk}";`, forbidden: [synthStripeRk, 'JudgeUnifyStripeKey'], tag: '[REDACTED:stripe_key]' },
      { label: 'google api key', line: `const g = "${synthGoogle}";`, forbidden: [synthGoogle, 'JudgeUnifyGoogleKey'], tag: '[REDACTED:google_api_key]' },
      { label: 'huggingface letters-only', line: `const h = "${synthHfLetters}";`, forbidden: [synthHfLetters, 'JudgeUnifyHuggingFaceLettersOnlyKey'], tag: '[REDACTED:huggingface_token]' },
      { label: 'huggingface alnum', line: `const h = "${synthHfAlnum}";`, forbidden: [synthHfAlnum, 'JudgeUnifyHuggingFaceKey'], tag: '[REDACTED:huggingface_token]' },
      { label: 'slack token', line: `const sl = "${synthSlack}";`, forbidden: [synthSlack, 'JudgeUnifySlackToken'], tag: '[REDACTED:slack_token]' },
      { label: 'aws access key', line: `const aws = "${synthAws}";`, forbidden: [synthAws], tag: '[REDACTED:aws_access_key]' },
      { label: 'webhook secret', line: `const w = "${synthWebhook}";`, forbidden: [synthWebhook, 'JudgeUnifyWebhook'], tag: '[REDACTED:webhook_secret]' },
      { label: 'gatetest mcp token', line: `const m = "${synthMcp}";`, forbidden: [synthMcp, 'JudgeUnifyMcpToken'], tag: '[REDACTED:gatetest_mcp_token]' },
      { label: 'standalone jwt', line: `const jwt = "${synthJwt}";`, forbidden: [synthJwt, 'JudgeUnifyJwtSig98765'], tag: '[REDACTED:jwt]' },
      { label: 'bearer header', line: synthBearer, forbidden: ['JudgeUnifyBearerToken0123456789'], tag: '[REDACTED:auth_header]' },
      { label: 'basic header', line: synthBasic, forbidden: ['dXNlcjpwYXNz'], tag: '[REDACTED:auth_header]' },
      { label: 'pem header', line: synthPemHeader, forbidden: ['BEGIN RSA PRIVATE'], tag: '[REDACTED:pem_private_key]' },
      { label: 'pem footer', line: synthPemFooter, forbidden: ['END RSA PRIVATE'], tag: '[REDACTED:pem_private_key]' },
      { label: 'rsa-pss pem header', line: synthRsaPssPemHeader, forbidden: ['BEGIN RSA-PSS PRIVATE'], tag: '[REDACTED:pem_private_key]' },
      { label: 'rsa-pss pem footer', line: synthRsaPssPemFooter, forbidden: ['END RSA-PSS PRIVATE'], tag: '[REDACTED:pem_private_key]' },
      { label: 'url credentials', line: `const db = "${synthDbUrl}";`, forbidden: [synthDbPass, `svcuser:${synthDbPass}`], tag: '[REDACTED:url_credentials]' },
      { label: 'email pii', line: `// Contact ${synthEmail} for access`, forbidden: [synthEmail], tag: '[REDACTED:EMAIL:' },
      { label: 'private ip', line: `const host = "${synthPrivateIp}";`, forbidden: [synthPrivateIp], tag: '[REDACTED:PRIVATE_IP:' },
      { label: 'short host path', line: `const file = "${synthHostPathShort}";`, forbidden: ['/Users/alice/'], tag: '<HOME>/' },
      { label: 'long host path', line: `const file = "${synthHostPathLong}";`, forbidden: ['/Users/alice/'], tag: '[REDACTED:SECRET]' },
      { label: 'query secret param', line: `const u = "https://example.org/x?token=${synthQuerySecret}";`, forbidden: [synthQuerySecret], tag: '[REDACTED:URL_CREDENTIAL:' },
      { label: 'raw high-entropy base64 secret', line: `const raw = "${synthRawBase64Secret}";`, forbidden: [synthRawBase64Secret, 'wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCY987654KEY'], tag: '[REDACTED:SECRET]' },
      { label: 'discord webhook url', line: `const hook = "${synthDiscordWebhookUrl}";`, forbidden: [synthDiscordWebhookToken, '123456789012345678'], tag: '[REDACTED:SECRET]' },
      { label: 'underscore-slash base64url secret', line: `const tok = "${synthUnderscoreSlash}";`, forbidden: [synthUnderscoreSlash, 'AbCdEfGh_IjKlMnOp', 'QrStUvWx_YzAbCdEf'], tag: '[REDACTED:SECRET]' },
      { label: 'webhook hex secret in url path', line: `const hook = "https://api.example.com/webhooks/${synthWebhookHex}";`, forbidden: [synthWebhookHex], tag: '[REDACTED:SECRET]' },
      { label: 'leading-slash base64 secret', line: `const tok = "${synthLeadingSlashB64}";`, forbidden: [synthLeadingSlashB64, 'a8F2k9P', 'K2pM6nQ='], tag: '[REDACTED:SECRET]' },
      { label: 'hyphenated webhook token in url path', line: `const hook = "https://api.example.com/webhooks/${synthHyphenWebhookTok}";`, forbidden: [synthHyphenWebhookTok, 'ab12-cd34'], tag: '[REDACTED:SECRET]' },
      { label: 'hook alnum secret in url path', line: `const hook = "https://api.example.com/hook/${synthHookAlnum}";`, forbidden: [synthHookAlnum], tag: '[REDACTED:SECRET]' },
      { label: 'slash-delimited hex pair', line: `const pair = "${synthHexPair}";`, forbidden: ['a9f4c2e8b7d1f6a3', '9c4e7b2d8f1a5c3e'], tag: '[REDACTED:SECRET]' },
      { label: 'leading-slash hex pair', line: `const pair = "${synthLeadingSlashHexPair}";`, forbidden: ['a9f4c2e8b7d1f6a3', '9c4e7b2d8f1a5c3e'], tag: '[REDACTED:SECRET]' },
      { label: 'mixed-case slash secret (letters only A)', line: `const raw = "${synthMixedSlashA}";`, forbidden: [synthMixedSlashA, 'AbCdEfGhIjKlMnOpQrStUvWxYz', 'aBcDeFgHiJkLm'], tag: '[REDACTED:SECRET]' },
      { label: 'mixed-case slash secret (letters only B)', line: `const raw = "${synthMixedSlashB}";`, forbidden: [synthMixedSlashB, 'QkRtVnWxYzAbCdEf', 'GhIjKlMnOpQrStU'], tag: '[REDACTED:SECRET]' },
      { label: 'double-padded base64 slash secret', line: `const raw = "${synthDoublePadB64}";`, forbidden: [synthDoublePadB64, 'a8F2k9PmN3qR7v', 'K2pM6nQ=='], tag: '[REDACTED:SECRET]' },
      { label: 'slack incoming webhook url', line: `const hook = "${synthSlackHookUrl}";`, forbidden: [synthSlackHookTok, 'T1A2B3C4D'], tag: '[REDACTED:SECRET]' },
      { label: 'base64url delimited slash token', line: `const tok = "${synthDelimitedSlash}";`, forbidden: [synthDelimitedSlash, 'Ab12_Cd34', 'Ij90_Kl12'], tag: '[REDACTED:SECRET]' },
      { label: 'bare 32-char hex secret', line: `const raw = "${synthBareHex}";`, forbidden: [synthBareHex], tag: '[REDACTED:SECRET]' },
    ];

    for (const c of cases) {
      const res = redactLine(c.line);
      assert.ok(res.count >= 1, `${c.label}: expected count >= 1, got ${res.count} for "${res.text}"`);
      assert.ok(res.text.includes(c.tag), `${c.label}: expected tag ${c.tag} in "${res.text}"`);
      for (const fragment of c.forbidden) {
        assert.equal(res.text.includes(fragment), false, `${c.label}: leaked "${fragment}" in "${res.text}"`);
      }
      // Redaction must be idempotent: re-redacting an already-redacted line makes 0 edits.
      const second = redactLine(res.text);
      assert.equal(second.text, res.text, `${c.label}: second pass altered output`);
      assert.equal(second.count, 0, `${c.label}: second pass reported count=${second.count}`);
    }
  });

  it('redacts multiline PEM blocks line by line without collapsing line numbers', () => {
    const pemBody = 'MIIEowIBAAKCAQEA9x8k2m4p7q1r3s5t6u7v8w9x0y1z2a3b4c5d6e7f';
    const block = [
      'const key = `',
      J('-----BEGIN RSA PRIVATE', ' KEY-----'),
      pemBody,
      J('-----END RSA PRIVATE', ' KEY-----'),
      '`;',
    ].join('\n');

    const res = redactBlock(block);
    assert.equal(res.text.split('\n').length, block.split('\n').length, 'PEM block must preserve exact line count');
    assert.ok(res.count >= 3, `expected header, body, and footer redactions; got count=${res.count}`);
    assert.equal(res.text.includes('BEGIN RSA PRIVATE'), false);
    assert.equal(res.text.includes(pemBody), false);
    assert.equal(res.text.includes('END RSA PRIVATE'), false);
    assert.equal(canonical.containsSecretShape(res.text), false);
  });

  it('redacts full hyphenated RSA-PSS PEM blocks and runs in linear time on 50KB unclosed PEM headers', async () => {
    const rsaPssBody = 'MIIEowIBAAKCAQEA9x8k2m4p7q1r3s5t6u7v8w9x0y1z2a3b4c5d6e7f';
    const fullRsaPss = [
      J('-----BEGIN RSA-PSS PRIVATE', ' KEY-----'),
      rsaPssBody,
      J('-----END RSA-PSS PRIVATE', ' KEY-----'),
    ].join('\n');
    const redactedFull = canonical.redactTextWithCount(fullRsaPss);
    assert.equal(redactedFull.count, 1);
    assert.equal(redactedFull.text, '[REDACTED:pem_private_key]');
    assert.equal(redactedFull.text.includes(rsaPssBody), false);

    // 50KB of repeated unclosed PEM headers must scale linearly with zero quadratic backtracking.
    const headerLine = `${J('-----BEGIN PRIVATE', ' KEY-----')}\n`;
    const repeatedHeader = headerLine.repeat(1800);
    assert.ok(repeatedHeader.length >= 50000, `expected >= 50KB adversarial input, got ${repeatedHeader.length}`);
    const res = canonical.redactTextWithCount(repeatedHeader);
    assert.equal(res.count, 1800);
    assert.equal(res.text.includes('BEGIN PRIVATE'), false);
    await assertGrowsLinearly(assert, 'canonical redactTextWithCount unclosed PEM headers', (n) => {
      const input = headerLine.repeat(n);
      return () => canonical.redactTextWithCount(input);
    }, { sizes: [225, 1800], maxEscalation: 1 });
  });
});

describe('GT-S.17 Control Pair 2: quiet controls — normal code stays untouched and line count is strictly preserved', () => {
  it('leaves ordinary identifiers, camelCase, comments, short hashes, and non-secret lines untouched', () => {
    const quietLines = [
      'const calculateTotalOrderAmountForCustomer = (items, taxRate) => items.length * taxRate;',
      'const apiRefUrl = "https://docs.example.com/api/reference";',
      '// Compute digest and compare line 42 against expected baseline',
      'const shortCommitHash = "9de62ca88be5"; // line 128',
      'const shortPath = "src/core/redact.js";',
      'function formatResult(code, lineNumber) { return `${code}:${lineNumber}`; }',
      'const publicEndpoint = "https://example.org/health?page=2&sort=asc";',
      'const total = a + b;',
    ];

    for (const line of quietLines) {
      const res = redactLine(line);
      assert.equal(res.count, 0, `unexpected redaction on quiet line: ${line} -> ${res.text}`);
      assert.equal(res.text, line, `quiet line mutated: ${line} -> ${res.text}`);
    }

    const block = quietLines.join('\n');
    const blockRes = redactBlock(block);
    assert.equal(blockRes.count, 0);
    assert.equal(blockRes.text, block);
    assert.equal(blockRes.text.split('\n').length, quietLines.length);
  });

  it('strictly preserves line count across empty, null, undefined, and multiline inputs', () => {
    for (const input of ['', null, undefined, '\n', '\n\n\n', 'a\n\nb\n']) {
      const res = redactBlock(input);
      assert.equal(res.text.split('\n').length, String(input ?? '').split('\n').length);
      assert.equal(res.count, 0);
    }
  });

  it('preserves line count with zero false redactions on real third-party express-package.json', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'real', 'redactor', 'express-package.json'), 'utf8');
    const res = redactBlock(raw);
    const inLines = raw.split('\n');
    const outLines = res.text.split('\n');
    assert.equal(outLines.length, inLines.length, 'line count must match express-package.json');

    const changedLines = [];
    for (let i = 0; i < inLines.length; i += 1) {
      if (inLines[i] !== outLines[i]) changedLines.push({ line: i + 1, before: inLines[i], after: outLines[i] });
    }
    // Every changed line in express-package.json must be an author/contributor email address, never deps/scripts/URLs.
    assert.ok(changedLines.length > 0, 'express-package.json contains real contributor emails that must be scrubbed');
    for (const diff of changedLines) {
      assert.match(diff.before, /@/, `false redaction on non-email line ${diff.line}: ${diff.before} -> ${diff.after}`);
      assert.match(diff.after, /\[REDACTED:EMAIL:/, `expected email redaction tag on line ${diff.line}`);
    }
  });
});

describe('GT-S.17 Control Pair 3: structural anti-duplication ratchet (Doctrine 4 / ADR-030)', () => {
  it('imports canonical src/core/redact.js and defines zero duplicate provider-token, PEM, or custom path heuristics', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'judge', 'redact.js'), 'utf8');
    assert.match(
      src,
      /require\s*\(\s*['"]\.\.\/\.\.\/\.\.\/src\/core\/redact(?:\.js)?['"]\s*\)/,
      'scripts/lib/judge/redact.js must import canonical src/core/redact.js'
    );

    const forbiddenLocalPatterns = [
      /\bTOKEN_PREFIX_RE\b/,
      /\bPEM_LINE_RE\b/,
      /\bisLikelyPath\b/,
      /\bPURE_BASE64_SLASH_RE\b/,
      /\bisCleanPathSegment\b/,
      /sk-ant-/,
      /gh\[pousr\]_/,
      /github_pat_/,
      /glpat-/,
      /\bnpm_/,
      /\brk_live_/,
      /\bAIza/,
      /\bhf_/,
      /xox\[/,
      /\bAKIA/,
      /\beyJ/,
      /PRIVATE\\s\+KEY/,
    ];
    for (const re of forbiddenLocalPatterns) {
      assert.doesNotMatch(src, re, `scripts/lib/judge/redact.js must not re-declare duplicate pattern or bypass heuristic ${re}`);
    }
  });
});
