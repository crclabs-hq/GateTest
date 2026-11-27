'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const readWeb = (rel) => fs.readFileSync(path.join(WEB, ...rel.split('/')), 'utf8');

const reserved = require(path.join(WEB, 'app', 'lib', 'secrets', 'reserved.js'));

describe('Phase A1 — website security lockdown', () => {
  it('/api/scan/guidance requires authentication (admin, customer session, or active MCP bearer key) and removes auth-public bypass', () => {
    const src = readWeb('app/api/scan/guidance/route.ts');
    assert.doesNotMatch(src, /\/\/\s*auth-public/);
    assert.match(src, /isAdminRequestSameOriginAsync\(req\)/);
    assert.match(src, /accountFromToken\(/);
    assert.match(src, /csrfOk\(req\)/);
    assert.match(src, /verifyMcpFixEntitlement\(/);
    assert.match(src, /status:\s*401/);
    assert.match(src, /status:\s*402/);
    assert.match(src, /status:\s*503/);

    // mcp-remote-core forwards caller bearer key to /api/scan/guidance
    const mcpCore = readWeb('app/lib/mcp-remote-core.cjs');
    assert.match(mcpCore, /async explain_finding\(args,\s*ctx\)/);
    assert.match(mcpCore, /postJson\('\/api\/scan\/guidance'[\s\S]{0,140}authHeaders/);
  });

  it('/api/scan/nuclear removes raw outbound TCP port probing (ports 21/22/80/443/8080/3000)', () => {
    const src = readWeb('app/api/scan/nuclear/route.ts');
    assert.doesNotMatch(src, /\btcpProbe\b/);
    assert.doesNotMatch(src, /\[443,\s*80,\s*22,\s*21/);
    assert.doesNotMatch(src, /new net\.Socket\(/);
    assert.match(src, /Port scan not checked/);
  });

  it('website/proxy.ts does not let prefetch headers bypass CSP or requireSession', () => {
    const src = readWeb('proxy.ts');
    assert.doesNotMatch(src, /next-router-prefetch/);
    assert.doesNotMatch(src, /missing:\s*\[/);
    assert.match(src, /Content-Security-Policy/);
    assert.match(src, /requireSession\(/);
  });

  it('sentry.server.config.ts disables includeLocalVariables so stack-frame secrets never leave the process', () => {
    const src = readWeb('sentry.server.config.ts');
    assert.match(src, /includeLocalVariables:\s*false/);
    assert.doesNotMatch(src, /includeLocalVariables:\s*true/);
  });

  it('secrets/reserved.js blocks proxy, OpenSSL, NODE_PATH, and GIT_* injection variables while allowing ordinary keys', () => {
    for (const bad of [
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
      'NODE_PATH', 'NODE_REDIRECT_WARNINGS', 'OPENSSL_CONF', 'OPENSSL_MODULES',
      'SSL_CERT_FILE', 'SSL_CERT_DIR',
      'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'GIT_EXEC_PATH',
      'GIT_TEMPLATE_DIR', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0',
    ]) {
      assert.equal(reserved.isReserved(bad), true, `${bad} must be reserved`);
      assert.equal(reserved.checkName(bad).ok, false, `checkName(${bad}) must reject`);
    }
    // Control: normal app secret name is allowed
    assert.equal(reserved.isReserved('STRIPE_WEBHOOK_SECRET'), false);
    assert.equal(reserved.checkName('STRIPE_WEBHOOK_SECRET').ok, true);
  });

  it('/api/sbom walks both root and website package-lock.json lockfiles for transitive deps, hashes, and licenses', () => {
    const src = readWeb('app/api/sbom/route.ts');
    assert.match(src, /package-lock\.json/);
    assert.match(src, /collectLockfileDeps/);
    assert.match(src, /parseIntegrity/);
    assert.match(src, /SHA-512/);
    assert.match(src, /licenses:\s*\[\{\s*license:\s*\{\s*id:\s*dep\.license/);
  });

  it('/api/dashboard falls back to SESSION_SECRET when GitHub OAuth vars are unset', () => {
    const src = readWeb('app/api/dashboard/route.ts');
    assert.match(src, /process\.env\.SESSION_SECRET/);
  });

  it('admin-session.ts clear-cookie matches Secure flag in production', () => {
    const src = readWeb('app/lib/admin-session.ts');
    const clearFn = src.slice(src.indexOf('export function buildAdminSessionClearCookieHeader'), src.indexOf('export async function getAdminSessionLoginAsync'));
    assert.match(clearFn, /NODE_ENV === "production".*Secure/);
  });

  it('/docs/api contains no vendor key name and /trust reflects hashed MCP keys & Postgres IP/rate-limit storage', () => {
    const apiDocs = readWeb('app/docs/api/page.tsx');
    assert.doesNotMatch(apiDocs, /ANTHROPIC_API_KEY/);
    assert.doesNotMatch(apiDocs, /node-fetch/);

    const trust1 = readWeb('app/trust/trust-content.ts');
    assert.match(trust1, /SHA-256 hash/);
    assert.doesNotMatch(trust1, /not additionally hashed/);

    const trust2 = readWeb('app/trust/trust-content-2.ts');
    assert.match(trust2, /rate_limit_windows/);
    assert.doesNotMatch(trust2, /not written to a long-term store of its own/);
  });
});
