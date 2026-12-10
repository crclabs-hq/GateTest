'use strict';
/**
 * One way out for every e-mail the site sends (digests, MCP API keys,
 * billing-portal links). Two live providers, plus a test-only one:
 *
 *   capture — MAIL_PROVIDER=capture writes each message as a JSON file into
 *             GATETEST_MAIL_CAPTURE_DIR (GT-C.28 Sandbox proof). Refused when
 *             NODE_ENV=production; dir unset reports NOT CHECKED, never ok.
 *
 *   resend  — POST https://api.resend.com/emails        (Bearer RESEND_API_KEY)
 *   tallrig — POST https://tallrig.com/api/platform/email/send
 *             (the default from platform-config.js; TALLRIG_MAIL_URL →
 *             VAPRON_MAIL_URL overrides it. Bearer TALLRIG_API_KEY, or
 *             TALLRIG_API_TOKEN — the dispatch key — as the same credential,
 *             under any of the TALLRIG_/VAPRON_/CRONTECH_ prefixes.
 *             TALLRIG_BASE_URL is the runtime-scan dispatch base and is
 *             deliberately NOT used here — it carries a path prefix.)
 *
 * `MAIL_PROVIDER=vapron` is the platform's previous name (renamed Tallrig
 * 2026-09-14) and is accepted as a deprecated alias of `tallrig`: it
 * selects the same transport, reports provider 'tallrig', and logs one
 * warning per process so the env file gets updated.
 *
 * The Tallrig platform is where gatetest.io is being consolidated
 * (CLAUDE.md → DEPLOYMENT DOCTRINE, Craig 2026-09-11). The switch is
 * deliberate, not automatic: MAIL_PROVIDER=tallrig selects it; with the
 * variable unset the live path stays Resend while it is configured, so a
 * half-finished cutover can never leave the $29/mo MCP key e-mail dark.
 * Prove a provider with `node scripts/ops/mail-test.js <to>` on the box
 * BEFORE flipping the flag.
 *
 * Secrets are read from process.env at call time and never appear in any
 * return value, error string or log line.
 */
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const { platformEnv, platformMailUrl, PLATFORM_DEFAULTS } = require('./platform-config');

const DEFAULT_FROM = 'GateTest <watchdog@gatetest.io>';
/** Today's default send endpoint; the live value comes from platformMailUrl(env)
 *  (TALLRIG_MAIL_URL → VAPRON_MAIL_URL → this). Exported for tests. */
const PLATFORM_MAIL_URL = PLATFORM_DEFAULTS.mailUrl;
const TIMEOUT_MS = 12_000;

/** The platform provider's canonical name, and the pre-rename alias still accepted. */
const PLATFORM_PROVIDER = 'tallrig';
const DEPRECATED_PROVIDER_ALIASES = Object.freeze({ vapron: PLATFORM_PROVIDER });

/** The platform key under any of its names (TALLRIG_/VAPRON_/CRONTECH_ × API_KEY/API_TOKEN). */
function platformKey(env = process.env) {
  return platformEnv('API_KEY', env) || platformEnv('API_TOKEN', env) || '';
}

/** Test-only provider: one JSON file per message in GATETEST_MAIL_CAPTURE_DIR. Never sends. */
const CAPTURE_PROVIDER = 'capture';

let warnedAlias = false;
/** Which provider a send will use: 'resend' | 'tallrig' | 'none'. */
function mailProvider(env = process.env) {
  // off-by-default: 2026-11-19 the Tallrig mail transport is flipped by Craig after scripts/ops/mail-test.js proves it on the box (class d)
  const explicit = String(env.MAIL_PROVIDER || '').trim().toLowerCase();
  if (explicit === PLATFORM_PROVIDER || explicit === 'resend' || explicit === CAPTURE_PROVIDER) return explicit;
  if (Object.prototype.hasOwnProperty.call(DEPRECATED_PROVIDER_ALIASES, explicit)) {
    if (!warnedAlias) {
      warnedAlias = true;
      console.warn(`[mail-transport] MAIL_PROVIDER=${explicit} is the platform's old name — set MAIL_PROVIDER=${PLATFORM_PROVIDER} (same transport; the alias will be removed)`);
    }
    return DEPRECATED_PROVIDER_ALIASES[explicit];
  }
  if (env.RESEND_API_KEY) return 'resend';
  if (platformKey(env)) return PLATFORM_PROVIDER;
  return 'none';
}

/** True when the selected provider has what it needs to send. */
function mailConfigured(env = process.env) {
  const p = mailProvider(env);
  if (p === 'resend') return Boolean(env.RESEND_API_KEY);
  if (p === PLATFORM_PROVIDER) return Boolean(platformKey(env));
  if (p === CAPTURE_PROVIDER) return Boolean(captureDir(env)) && env.NODE_ENV !== 'production';
  return false;
}

/** The capture directory, or '' when unset. */
function captureDir(env = process.env) {
  // off-by-default: 2026-12-11 test-only capture provider; unset means no capture, production refuses it (class d)
  return String(env.GATETEST_MAIL_CAPTURE_DIR || '').trim();
}

/** Write one message as one JSON file (dir 0700, file 0600). Fails closed; never throws. */
function captureMessage(msg, env) {
  const provider = CAPTURE_PROVIDER;
  // off-by-default: 2026-12-11 test-only capture provider; refused when NODE_ENV=production, needs GATETEST_MAIL_CAPTURE_DIR (class d)
  if (env.NODE_ENV === 'production') return { ok: false, error: 'mail capture provider refused: NODE_ENV=production (nothing sent, nothing written)', provider };
  const dir = captureDir(env);
  if (!dir) return { ok: false, error: 'NOT CHECKED: GATETEST_MAIL_CAPTURE_DIR is not set (mail capture provider has nowhere to write)', provider };
  if (!msg || !msg.to) return { ok: false, error: 'to is required', provider };
  if (!msg.subject) return { ok: false, error: 'subject is required', provider };
  const id = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const record = {
    id,
    to: Array.isArray(msg.to) ? msg.to : [msg.to],
    from: msg.from || fromAddress(env),
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    timestamp: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
  } catch (e) {
    return { ok: false, error: `mail capture failed: could not write the capture file (${(e && e.code) || 'write error'})`, provider };
  }
  return { ok: true, id, provider };
}

/** The From header. RESEND_FROM is honoured for both providers (legacy name). */
function fromAddress(env = process.env) {
  return (env.MAIL_FROM || env.RESEND_FROM || DEFAULT_FROM).trim();
}

/** Minimal JSON POST over https. Resolves { status, body } — never rejects. */
function httpsJson(target, bearer, payload, timeoutMs = TIMEOUT_MS) {
  const body = JSON.stringify(payload);
  return new Promise((resolve) => {
    const req = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path: target.path,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', (e) => resolve({ status: 0, body: JSON.stringify({ message: e.message }) }));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve({ status: 0, body: JSON.stringify({ message: 'timeout' }) }); });
    req.write(body);
    req.end();
  });
}

/**
 * Send one message through the configured provider.
 * @param {{ to: string|string[], subject: string, html?: string, text?: string, from?: string }} msg
 * @param {{ env?: object, request?: typeof httpsJson }} [deps] — test seams
 * @returns {Promise<{ ok: boolean, id?: string, error?: string, provider: string }>}
 */
async function deliver(msg, deps = {}) {
  const env = deps.env || process.env;
  const request = deps.request || httpsJson;
  const provider = mailProvider(env);
  if (provider === CAPTURE_PROVIDER) return captureMessage(msg, env);
  if (!mailConfigured(env)) return { ok: false, error: `mail provider not configured (${provider})`, provider };
  if (!msg || !msg.to) return { ok: false, error: 'to is required', provider };
  if (!msg.subject) return { ok: false, error: 'subject is required', provider };

  const recipients = Array.isArray(msg.to) ? msg.to : [msg.to];
  const from = msg.from || fromAddress(env);
  let target; let bearer; let payload;

  if (provider === PLATFORM_PROVIDER) {
    let u;
    try { u = new URL(platformMailUrl(env)); } catch { return { ok: false, error: 'TALLRIG_MAIL_URL is not a valid URL', provider }; }
    target = { hostname: u.hostname, port: u.port || 443, path: u.pathname };
    bearer = platformKey(env);
    // The platform API documents a single-recipient string; pass an array only
    // when there genuinely is more than one.
    payload = { from, to: recipients.length === 1 ? recipients[0] : recipients, subject: msg.subject, html: msg.html, text: msg.text };
  } else {
    target = { hostname: 'api.resend.com', path: '/emails' };
    bearer = env.RESEND_API_KEY;
    payload = { from, to: recipients, subject: msg.subject, html: msg.html, text: msg.text };
  }

  const res = await request(target, bearer, payload, TIMEOUT_MS);
  let parsed = {};
  try { parsed = JSON.parse(res.body || '{}'); } catch { parsed = {}; }
  if (res.status >= 200 && res.status < 300) {
    const id = parsed.id || parsed.messageId || (parsed.data && parsed.data.id) || undefined;
    return { ok: true, id, provider };
  }
  const error = parsed.message || parsed.error || parsed.name || `HTTP ${res.status}`;
  return { ok: false, error: String(error), provider };
}

module.exports = {
  DEFAULT_FROM,
  PLATFORM_MAIL_URL,
  PLATFORM_PROVIDER,
  CAPTURE_PROVIDER,
  /** @deprecated pre-rename export name — same value as PLATFORM_MAIL_URL. */
  VAPRON_MAIL_URL: PLATFORM_MAIL_URL,
  mailProvider,
  mailConfigured,
  fromAddress,
  deliver,
};
