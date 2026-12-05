'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { FAAS_PREDICATE_TYPE, auditServerless, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/serverless-faas-auditor');

const CLI = path.resolve(__dirname, '../bin/gatetest-faas-audit.js');
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const writeFile = (root, rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); return p; };
const withTempDir = (fn) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-faas-audit-')); try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); } };

const VULN_SLS = [
  'service: billing-api', 'provider:', '  name: aws', '  runtime: nodejs16.x', '  environment:', '    STRIPE_API_KEY: "super-secret-sls-991"',
  '  iam:', '    role:', '      statements:', '        - Effect: Allow', '          Action: "*"', '          Resource: "*"',
  'functions:', '  adminWrite:', '    handler: src/admin.handler', '    events:', '      - httpApi:', '          path: /admin/users', '          method: POST',
].join('\n');

const VULN_SAM = [
  'AWSTemplateFormatVersion: "2010-09-09"', 'Transform: AWS::Serverless-2016-10-31', 'Resources:', '  OrdersFn:',
  '    Type: AWS::Serverless::Function', '    Properties:', '      Runtime: python3.8', '      Environment:', '        Variables:',
  '          DATABASE_URL: "postgres://admin:top-secret-db-882@db.internal:5432/app"', '      Policies:', '        - Statement:',
  '            - Effect: Allow', '              Action: "s3:GetObject"', '              Resource: "*"',
  '      FunctionUrlConfig:', '        AuthType: NONE', '        Cors:', '          AllowOrigins:', '            - "*"',
].join('\n');

const VULN_WRANGLER = 'name = "edge-worker"\ncompatibility_date = "2026-01-01"\n[vars]\nAUTH_TOKEN = "wrangler-secret-773"\n';
const VULN_VERCEL = JSON.stringify({ env: { CLIENT_SECRET: 'vercel-secret-664' }, headers: [{ source: '/api/(.*)', headers: [{ key: 'Access-Control-Allow-Origin', value: '*' }, { key: 'Access-Control-Allow-Credentials', value: 'true' }] }] }, null, 2);

const SAFE_SLS = [
  'service: billing-api', 'provider:', '  name: aws', '  runtime: nodejs22.x', '  environment:', '    API_KEY: ${ssm:/prod/billing/api-key}',
  '    DATABASE_URL: ${env:DATABASE_URL}', '  iam:', '    role:', '      statements:', '        - Effect: Allow',
  '          Action:', '            - dynamodb:GetItem', '          Resource: arn:aws:dynamodb:us-east-1:123456789012:table/orders',
  'functions:', '  adminWrite:', '    handler: src/admin.handler', '    url:', '      authorizer: aws_iam', '    events:',
  '      - httpApi:', '          path: /admin/users', '          method: POST', '          authorizer: jwtAuth',
  '      - httpApi:', '          path: /health', '          method: GET',
].join('\n');

const SAFE_SAM = [
  'AWSTemplateFormatVersion: "2010-09-09"', 'Transform: AWS::Serverless-2016-10-31', 'Resources:', '  OrdersFn:',
  '    Type: AWS::Serverless::Function', '    Properties:', '      Runtime: python3.12', '      Environment:', '        Variables:',
  '          API_KEY: "{{resolve:secretsmanager:prod/orders}}"', '          DATABASE_URL: !Ref DbUrlParam', '      Policies:', '        - Statement:',
  '            - Effect: Allow', '              Action: "s3:GetObject"', '              Resource: "arn:aws:s3:::orders-bucket/*"',
  '      FunctionUrlConfig:', '        AuthType: AWS_IAM',
].join('\n');

const SAFE_WRANGLER = 'name = "edge-worker"\ncompatibility_date = "2026-01-01"\n[vars]\nLOG_LEVEL = "info"\nAPI_KEY = "${env:CF_API_KEY}"\n';
const SAFE_VERCEL = JSON.stringify({ env: { API_KEY: '@prod-api-key', PUBLIC_REGION: 'us-east-1' }, headers: [{ source: '/api/(.*)', headers: [{ key: 'Access-Control-Allow-Origin', value: 'https://app.example.com' }, { key: 'Access-Control-Allow-Credentials', value: 'true' }] }] }, null, 2);

describe('serverless-faas-auditor: control pairs, redaction & four-state honesty', () => {
  it('detects all 4 rules across Serverless, SAM, Wrangler & Vercel and never leaks raw secrets', () => withTempDir((dir) => {
    writeFile(dir, 'serverless.yml', VULN_SLS);
    writeFile(dir, 'sam/template.yaml', VULN_SAM);
    writeFile(dir, 'edge/wrangler.toml', VULN_WRANGLER);
    writeFile(dir, 'vercel.json', VULN_VERCEL);
    const report = auditServerless(dir);
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual(report.summary, { filesAudited: 4, serverlessFiles: 1, samFiles: 1, wranglerFiles: 1, vercelFiles: 1, blocking: 9, advisory: 2 });
    const rules = new Set(report.findings.map((f) => f.rule));
    for (const id of ['security:faas-wildcard-iam-role', 'security:faas-plaintext-env-secret', 'auth-bypass:faas-unauthenticated-function-url', 'security:faas-eol-runtime']) assert.ok(rules.has(id), id);
    const serialized = `${JSON.stringify(report)}\n${formatMarkdown(report)}\n${JSON.stringify(formatSarif(report))}`;
    for (const raw of ['super-secret-sls-991', 'top-secret-db-882', 'wrangler-secret-773', 'vercel-secret-664']) assert.equal(serialized.includes(raw), false);
    assert.match(serialized, /<redacted>/);
  }));

  it('hardened control suite across all 4 platforms returns PASSED with 0 findings', () => withTempDir((dir) => {
    writeFile(dir, 'serverless.yml', SAFE_SLS);
    writeFile(dir, 'sam/template.yaml', SAFE_SAM);
    writeFile(dir, 'edge/wrangler.toml', SAFE_WRANGLER);
    writeFile(dir, 'vercel.json', SAFE_VERCEL);
    writeFile(dir, 'infra/template.yaml', 'AWSTemplateFormatVersion: "2010-09-09"\nResources:\n  Bucket:\n    Type: AWS::S3::Bucket\n');
    const report = auditServerless(dir);
    assert.equal(report.status, 'PASSED');
    assert.deepEqual(report.findings, []);
    assert.deepEqual([report.summary.filesAudited, report.summary.samFiles], [4, 1]);
  }));

  it('returns NOT CHECKED for empty dir, excluded node_modules, and symlinked manifests', () => withTempDir((dir) => {
    assert.equal(auditServerless(dir).status, 'NOT CHECKED');
    writeFile(dir, 'node_modules/pkg/serverless.yml', VULN_SLS);
    assert.equal(auditServerless(dir).status, 'NOT CHECKED');
    const outside = writeFile(dir, 'outside.yml', SAFE_SLS);
    fs.symlinkSync(outside, path.join(dir, 'serverless.yml'));
    const symReport = auditServerless(dir);
    assert.equal(symReport.status, 'NOT CHECKED');
    assert.equal(symReport.notChecked[0].code, 'SYMLINK_REJECTED');
  }));

  it('CLI emits json, md, sarif, Ed25519 DSSE envelopes (verifiable + tamper-rejecting), and strict exit codes', () => withTempDir((dir) => {
    const outDir = path.join(dir, 'out'), { publicKey, privateKey } = genKeypair();
    const keyPath = writeFile(outDir, 'ed25519.pem', privateKey), envPath = path.join(outDir, 'audit.dsse.json');
    const emptyDir = path.join(dir, 'empty'); fs.mkdirSync(emptyDir);
    assert.equal(runCli(['--target', emptyDir]).status, 0);
    assert.equal(runCli(['--help']).status, 0);

    const safeDir = path.join(dir, 'safe');
    writeFile(safeDir, 'serverless.yml', SAFE_SLS);
    assert.equal(runCli(['--target', safeDir, '--format', 'json', '--sign-key', keyPath, '--out', envPath]).status, 0);
    const envelope = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    const verified = verifyDsse(envelope, publicKey);
    assert.equal(verified.ok, true);
    assert.equal(verified.auditStatus, 'PASSED');
    assert.equal(verified.statement.predicateType, FAAS_PREDICATE_TYPE);
    assert.equal(verifyDsse({ ...envelope, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
    assert.equal(verifyDsse(signDsse(verified.report, privateKey), genKeypair().publicKey).ok, false);

    const mdRun = runCli(['--target', safeDir, '--format', 'md']);
    assert.equal(mdRun.status, 0);
    assert.match(mdRun.stdout, /Status.*`PASSED`/);

    const advDir = path.join(dir, 'adv');
    writeFile(advDir, 'serverless.yml', SAFE_SLS.replace('nodejs22.x', 'nodejs14.x'));
    assert.equal(runCli(['--target', advDir]).status, 0);
    assert.equal(runCli(['--target', advDir, '--strict']).status, 1);

    const vulnDir = path.join(dir, 'vuln');
    writeFile(vulnDir, 'serverless.yml', VULN_SLS);
    const sarifRun = runCli(['--target', vulnDir, '--format', 'sarif']);
    assert.equal(sarifRun.status, 1);
    assert.equal(JSON.parse(sarifRun.stdout).version, '2.1.0');
  }));
});
