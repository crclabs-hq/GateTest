'use strict';
/**
 * The No-Slop Gate key e-mail. Same transport as every other GateTest mail
 * (mail-transport.js `deliver`); the template lives here so digest-mailer.js
 * does not grow. The price in the text is the constant, never a typed number.
 */

const { deliver, mailConfigured } = require('./mail-transport');
const { escapeHtml } = require('./digest-mailer');
const { SITE_URL } = require('./site-url');
const {
  NO_SLOP_GATE_NAME,
  NO_SLOP_GATE_USD_PER_MONTH,
  NO_SLOP_GATE_CHECKS,
} = require('./no-slop-gate-product');

// Mail clients ignore CSS custom properties, so the palette is inlined: one object, the
// same values digest-mailer.js uses. (Allowlisted in tests/no-hardcoded-color-literals.test.js.)
const C = {
  bg: '#09090b',
  card: '#18181b',
  line: '#27272a',
  line2: '#3f3f46',
  text: '#f4f4f5',
  muted: '#a1a1aa',
  dim: '#71717a',
  accent: '#22c55e',
  code: '#e4e4e7',
};

const CI_LINE = 'gatetest --suite no-slop --diff';

function usageLines() {
  return [
    ['CLI', `GATETEST_API_KEY=<your key> npx -p @gatetest/cli ${CI_LINE}`],
    ['GitHub Action', 'Add GATETEST_API_KEY as a repository secret and pass it to the GateTest step as an environment variable.'],
    ['MCP server', 'Set GATETEST_API_KEY in the environment of the GateTest MCP server entry.'],
  ];
}

function buildNoSlopKeyEmail({ apiKey, owner }) {
  const price = `$${NO_SLOP_GATE_USD_PER_MONTH}/mo per org`;
  const subject = `Your ${NO_SLOP_GATE_NAME} key`;
  const rows = usageLines().map(([label, line]) => `
      <p style="color:${C.muted};font-size:13px;margin:0 0 4px;font-weight:600;">${escapeHtml(label)}</p>
      <div style="background:${C.bg};border:1px solid ${C.line2};border-radius:8px;padding:12px;margin-bottom:14px;">
        <code style="color:${C.code};font-size:12px;font-family:'SF Mono',Consolas,monospace;white-space:pre-wrap;">${escapeHtml(line)}</code>
      </div>`).join('');
  const checks = NO_SLOP_GATE_CHECKS.map((c) => `<li>${escapeHtml(c)}</li>`).join('');
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:${C.bg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:${C.bg};padding:40px 16px;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
  <tr><td style="padding-bottom:24px;"><span style="color:${C.accent};font-size:20px;font-weight:700;">GateTest</span></td></tr>
  <tr><td style="background:${C.card};border:1px solid ${C.line};border-radius:12px;padding:32px;">
    <h1 style="color:${C.text};font-size:22px;font-weight:700;margin:0 0 8px;">${escapeHtml(NO_SLOP_GATE_NAME)}</h1>
    <p style="color:${C.muted};font-size:14px;margin:0 0 20px;">
      Your key covers every repository under <strong>${escapeHtml(owner || 'your org')}</strong> (${escapeHtml(price)}).
      It switches on the No-Slop module wherever GateTest runs with this key:
    </p>
    <ul style="color:${C.muted};font-size:13px;margin:0 0 24px;padding-left:20px;">${checks}</ul>
    <div style="background:${C.bg};border:1px solid ${C.line2};border-radius:8px;padding:16px;margin-bottom:24px;">
      <p style="color:${C.dim};font-size:11px;text-transform:uppercase;letter-spacing:0.05em;margin:0 0 8px;">Your API key</p>
      <code style="color:${C.accent};font-size:13px;font-family:'SF Mono',Consolas,monospace;word-break:break-all;">${escapeHtml(apiKey)}</code>
    </div>${rows}
    <p style="color:${C.muted};font-size:13px;margin:0 0 16px;">The pre-merge gate in CI is one line: <code>${escapeHtml(CI_LINE)}</code></p>
    <p style="color:${C.dim};font-size:12px;margin:0;">
      This is the only time the key is shown in full; we store only a hash of it. Keep it secret.
      If it is lost, write to <a href="mailto:support@gatetest.io" style="color:${C.accent};">support@gatetest.io</a>.
      Manage or cancel the subscription at <a href="${SITE_URL}/billing" style="color:${C.accent};">${escapeHtml(SITE_URL)}/billing</a>.
    </p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  const text = [
    NO_SLOP_GATE_NAME,
    '',
    `Your key covers every repository under ${owner || 'your org'} (${price}).`,
    '',
    `Key: ${apiKey}`,
    '',
    'It switches on the No-Slop module wherever GateTest runs with this key:',
    ...NO_SLOP_GATE_CHECKS.map((c) => `- ${c}`),
    '',
    ...usageLines().flatMap(([label, line]) => [`${label}:`, `  ${line}`, '']),
    `The pre-merge gate in CI is one line: ${CI_LINE}`,
    '',
    'This is the only time the key is shown in full; we store only a hash of it.',
    `Manage or cancel: ${SITE_URL}/billing. Lost key: support@gatetest.io`,
  ].join('\n');
  return { subject, html, text };
}

/**
 * @param {{ to: string, apiKey: string, owner?: string }} opts
 * @param {{ deliverFn?: Function, configured?: () => boolean }} [deps] test seams
 * @returns {Promise<{ ok: boolean, id?: string, error?: string }>}
 */
async function sendNoSlopKeyEmail(opts, deps = {}) {
  const send = deps.deliverFn || deliver;
  const configured = deps.configured || mailConfigured;
  if (!configured()) return { ok: false, error: 'mail provider not configured' };
  const { to, apiKey, owner } = opts || {};
  if (!to) return { ok: false, error: 'to is required' };
  if (!apiKey) return { ok: false, error: 'apiKey is required' };
  const { subject, html, text } = buildNoSlopKeyEmail({ apiKey, owner });
  return send({ to, subject, html, text });
}

module.exports = { sendNoSlopKeyEmail, buildNoSlopKeyEmail, CI_LINE };
