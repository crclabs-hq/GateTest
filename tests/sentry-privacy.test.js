'use strict';
/**
 * Sentry privacy guard (KI 225, GT-F.280). Session Replay is non-essential tracking and needs
 * consent under EU/UK ePrivacy, PECR and GDPR. Until a consent gate exists, replay must be off and
 * no runtime may attach IP, cookies or user identifiers (sendDefaultPii true).
 *
 * Control pair: the fixtures prove the checker fires on a replay init and on sendDefaultPii: true,
 * and stays quiet on the current off state and on a consent-gated init.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.resolve(__dirname, '..', 'website');
const FILES = ['instrumentation-client.ts', 'sentry.server.config.ts', 'sentry.edge.config.ts', 'instrumentation.ts'];
const CONSENT_GATE = /\b(?:hasAnalyticsConsent|hasConsent|getConsent|consentGranted)\s*\(/;

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/.*$/gm, '');
}

/** Problems in one Sentry init file. Pure, so the control pair can feed it fixtures. */
function privacyProblems(text) {
  const code = stripComments(text);
  const out = [];
  if (/sendDefaultPii\s*:\s*true/.test(code)) out.push('sendDefaultPii is true');
  const replayOn = /replayIntegration\s*\(|replaysSessionSampleRate\s*:\s*0?\.\d*[1-9]|replaysOnErrorSampleRate\s*:\s*(?:1|0?\.\d*[1-9])\b/.test(code);
  if (replayOn && !CONSENT_GATE.test(code)) out.push('session replay enabled with no consent gate');
  return out;
}

test('control: replay and PII are flagged, the off state and a gated init are quiet', () => {
  assert.deepEqual(privacyProblems('Sentry.init({ sendDefaultPii: true })'), ['sendDefaultPii is true']);
  assert.deepEqual(privacyProblems('integrations: [Sentry.replayIntegration()]'), ['session replay enabled with no consent gate']);
  assert.deepEqual(privacyProblems('replaysSessionSampleRate: 0.1,'), ['session replay enabled with no consent gate']);
  assert.deepEqual(privacyProblems('Sentry.init({ sendDefaultPii: false, replaysSessionSampleRate: 0 })'), []);
  assert.deepEqual(privacyProblems('// replayIntegration() is off\nSentry.init({ sendDefaultPii: false })'), []);
  assert.deepEqual(privacyProblems('if (hasConsent("replay")) { integrations: [Sentry.replayIntegration()] }'), []);
});

for (const f of FILES) {
  test(`${f}: no PII and no ungated session replay`, () => {
    const file = path.join(WEB, f);
    assert.ok(fs.existsSync(file), `${f} is missing, so the guard checked nothing`);
    assert.deepEqual(privacyProblems(fs.readFileSync(file, 'utf8')), []);
  });
}

test('legal copy accurately states replay is off by default and strictly opt-in with masking', () => {
  const facts = require(path.join(WEB, 'app', 'legal', '_facts.js'));
  const sentry = facts.SUB_PROCESSORS.find((p) => p.name === 'Sentry');
  assert.ok(sentry, 'Sentry sub-processor row missing');
  assert.match(sentry.data, /off by default/i);
  assert.match(sentry.data, /opt in/i);
  assert.match(sentry.data, /all text masked/i);
  assert.match(sentry.data, /all media blocked/i);
  const consentSrc = fs.readFileSync(path.join(WEB, 'app', 'lib', 'telemetry-consent.ts'), 'utf8');
  const keyMatch = /TELEMETRY_CONSENT_STORAGE_KEY\s*=\s*"([^"]+)"/.exec(consentSrc);
  assert.ok(keyMatch, 'TELEMETRY_CONSENT_STORAGE_KEY missing from telemetry-consent.ts');
  assert.ok(
    facts.COOKIES.some((c) => c.name === keyMatch[1]),
    `consent storage key ${keyMatch[1]} missing from _facts.js COOKIES`,
  );
});
