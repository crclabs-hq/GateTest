'use strict';
/**
 * Digest mailer — builds the weekly digest, MCP API-key and billing-portal
 * e-mails and hands them to ./mail-transport, which picks the provider
 * (Resend today; the Tallrig platform API when MAIL_PROVIDER=tallrig —
 * `vapron` is the deprecated pre-rename alias).
 *
 * Zero npm dependencies. Gracefully no-ops when no provider is configured;
 * callers treat { ok: false, error: 'mail provider not configured' } as
 * non-fatal.
 *
 * Environment variables (see mail-transport.js):
 *   MAIL_PROVIDER    — 'resend' | 'tallrig' (unset = Resend while configured)
 *   RESEND_API_KEY   — Resend key
 *   TALLRIG_API_KEY (or TALLRIG_API_TOKEN; VAPRON_* and CRONTECH_* still read) — Tallrig platform
 *   RESEND_FROM      — override the From address (default: watchdog@gatetest.io)
 */

const { deliver, mailConfigured } = require('./mail-transport');
const { price: catalogPrice } = require('./product-catalog.ts');
const { SITE_URL, SUPPORT_EMAIL } = require('./site-url');
const { completenessOf, partialPhrase } = require('./health-score');
const { gradeBandColor } = require('./scan-grade');
const { sanitizeColor } = require('../../../src/core/template-escape');
// Read from the generated stats, never typed (the MCP server is the source).
const MCP_TOOL_COUNT = require('../data/site-stats.json').mcpTools.count;

/**
 * Sending address. Moved to gatetest.io on 2026-09-11 once Craig verified the
 * domain in Resend (it sat on the legacy .ai domain from the 2026-07-30 move).
 *
 * An ESP will not send for a domain it has not verified — Resend needs the
 * SPF/DKIM records present on whichever domain this names. Flipping this to
 * gatetest.io before gatetest.io is verified in the Resend dashboard turns
 * every digest, MCP key delivery and billing e-mail into a hard failure.
 *
 * To move it: verify gatetest.io in Resend, then set RESEND_FROM. Do not
 * change this default without checking the dashboard first.
 */
const DEFAULT_FROM = 'GateTest <watchdog@gatetest.io>';

/**
 * The grade band the digest shows, through the same completeness definition,
 * colour and wording as the scan card. A digest that carries no `completeness`
 * has no coverage data, so it is `unknown` and never green (amber, "coverage
 * not recorded"); a failing D/F stays rose either way.
 *
 * @returns {{color:string, qualifier:string|null}}
 */
function digestGradeBand(grade, completeness) {
  const c = completeness && typeof completeness === 'object' && completeness.state ? completeness : completenessOf(null);
  const failing = grade === 'D' || grade === 'F';
  let qualifier = null;
  if (c.state === 'partial') qualifier = partialPhrase(grade, c.notCheckedCount);
  else if (c.state === 'unknown') qualifier = `${failing ? '' : 'Passed, '}coverage not recorded`;
  return { color: gradeBandColor(grade, c.state), qualifier };
}

// ── HTML email builder ────────────────────────────────────────────────────────

/**
 * Safe HTML escaping.
 */
function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Build a styled dark-theme HTML email for the weekly developer digest.
 *
 * @param {object} digest
 * @param {string} digest.repoLabel
 * @param {string} digest.trend        — 'improving' | 'stable' | 'declining' | 'insufficient-data'
 * @param {number} digest.netDelta
 * @param {number} digest.scansInWindow
 * @param {string} [digest.topModule]
 * @param {Array}  [digest.patterns]
 * @param {string} [digest.grade]      — A–F
 * @param {number} [digest.score]      — 0-100
 * @param {string} [digest.dashboardUrl]
 * @param {string} [digest.unsubscribeUrl]
 * @returns {string}
 */
function buildDigestEmailHtml(digest) {
  const {
    repoLabel = 'your repository',
    trend = 'stable',
    netDelta = 0,
    scansInWindow = 0,
    topModule,
    patterns = [],
    grade,
    score,
    gradeNote,
    completeness,
    dashboardUrl,
    unsubscribeUrl,
  } = digest;

  const trendColor   = trend === 'improving' ? '#22c55e' : trend === 'declining' ? '#ef4444' : '#94a3b8';
  const trendIcon    = trend === 'improving' ? '↑' : trend === 'declining' ? '↓' : '→';
  const deltaStr     = netDelta > 0 ? `+${netDelta}` : `${netDelta}`;
  const deltaColor   = netDelta <= 0 ? '#22c55e' : '#ef4444';
  const band         = grade ? digestGradeBand(grade, completeness) : { color: '#94a3b8', qualifier: null };
  const gradeColor   = grade ? band.color : '#94a3b8';

  const patternsHtml = patterns.slice(0, 3).map(p =>
    `<li style="margin:6px 0;color:#cbd5e1;">${escapeHtml(p.description || String(p))}</li>`
  ).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>GateTest Weekly Digest</title>
</head>
<body style="margin:0;padding:0;background:#09090b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#09090b;padding:40px 16px;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" role="presentation" style="max-width:600px;width:100%;">

  <!-- Wordmark -->
  <tr><td style="padding:0 0 28px;">
    <span style="font-size:22px;font-weight:800;color:#fff;letter-spacing:-0.5px;">Gate<span style="color:#2dd4bf;">Test</span></span>
    <span style="font-size:13px;color:#475569;margin-left:12px;">Weekly Developer Digest</span>
  </td></tr>

  <!-- Repo + stat cards -->
  <tr><td style="background:#18181b;border:1px solid #27272a;border-radius:16px;padding:28px;">
    <p style="margin:0 0 6px;font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.1em;font-weight:600;">Repository</p>
    <p style="margin:0 0 24px;font-size:18px;font-weight:700;color:#f1f5f9;">${escapeHtml(repoLabel)}</p>

    <table width="100%" cellpadding="0" cellspacing="0" role="presentation">
    <tr>
      <td style="width:32%;text-align:center;background:#09090b;border:1px solid #27272a;border-radius:12px;padding:18px 12px;">
        <p style="margin:0;font-size:22px;font-weight:800;color:${trendColor};">${trendIcon} ${escapeHtml(trend)}</p>
        <p style="margin:5px 0 0;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;">trend</p>
      </td>
      <td width="10">&nbsp;</td>
      <td style="width:32%;text-align:center;background:#09090b;border:1px solid #27272a;border-radius:12px;padding:18px 12px;">
        <p style="margin:0;font-size:22px;font-weight:800;color:${deltaColor};">${escapeHtml(deltaStr)}</p>
        <p style="margin:5px 0 0;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;">net issues</p>
      </td>
      <td width="10">&nbsp;</td>
      <td style="width:32%;text-align:center;background:#09090b;border:1px solid #27272a;border-radius:12px;padding:18px 12px;">
        <p style="margin:0;font-size:22px;font-weight:800;color:#f1f5f9;">${scansInWindow}</p>
        <p style="margin:5px 0 0;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;">scans</p>
      </td>
    </tr>
    </table>

    ${grade ? `
    <div style="margin-top:20px;padding:14px 18px;background:#09090b;border:1px solid ${sanitizeColor(gradeColor)}40;border-radius:12px;">
      <span style="font-size:13px;color:#64748b;">Health grade: </span>
      <span style="font-size:20px;font-weight:800;color:${sanitizeColor(gradeColor)};">${escapeHtml(grade)}</span>
      ${score != null ? `<span style="font-size:13px;color:#64748b;"> &nbsp;·&nbsp; ${score}/100</span>` : ''}
      ${band.qualifier ? `<span style="font-size:13px;font-weight:600;color:${sanitizeColor(gradeColor)};"> &nbsp;·&nbsp; ${escapeHtml(band.qualifier)}</span>` : ''}
    </div>` : (gradeNote ? `
    <div style="margin-top:20px;padding:14px 18px;border:1px solid ${sanitizeColor(gradeColor)}40;border-radius:12px;font-size:13px;color:${sanitizeColor(gradeColor)};">${escapeHtml(gradeNote)}</div>` : '')}
  </td></tr>

  <tr><td height="12"></td></tr>

  ${topModule ? `
  <tr><td style="background:#18181b;border:1px solid #27272a;border-radius:16px;padding:22px 28px;">
    <p style="margin:0 0 8px;font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.1em;font-weight:600;">Top recurring module</p>
    <p style="margin:0;font-size:14px;color:#e2e8f0;"><code style="background:#09090b;border:1px solid #27272a;padding:3px 8px;border-radius:6px;color:#2dd4bf;font-size:13px;">${escapeHtml(topModule)}</code> fires most often in this codebase.</p>
  </td></tr>
  <tr><td height="12"></td></tr>` : ''}

  ${patternsHtml ? `
  <tr><td style="background:#18181b;border:1px solid #27272a;border-radius:16px;padding:22px 28px;">
    <p style="margin:0 0 12px;font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.1em;font-weight:600;">Recurring patterns</p>
    <ul style="margin:0;padding:0 0 0 18px;color:#94a3b8;font-size:14px;line-height:1.6;">${patternsHtml}</ul>
  </td></tr>
  <tr><td height="12"></td></tr>` : ''}

  ${dashboardUrl ? `
  <tr><td style="text-align:center;padding:12px 0;">
    <a href="${escapeHtml(dashboardUrl)}"
       style="display:inline-block;padding:14px 36px;background:linear-gradient(135deg,#059669,#0891b2);color:#fff;text-decoration:none;border-radius:12px;font-size:15px;font-weight:700;letter-spacing:-.2px;">
      View full history &rarr;
    </a>
  </td></tr>
  <tr><td height="16"></td></tr>` : ''}

  <!-- Footer -->
  <tr><td style="padding:20px 0 0;border-top:1px solid #1e293b;text-align:center;">
    <p style="margin:0;font-size:12px;color:#475569;">
      GateTest &nbsp;&middot;&nbsp;
      <a href="${SITE_URL}" style="color:#475569;text-decoration:none;">gatetest.io</a>
      &nbsp;&middot;&nbsp; Weekly developer digest
    </p>
    ${unsubscribeUrl ? `<p style="margin:10px 0 0;font-size:11px;"><a href="${escapeHtml(unsubscribeUrl)}" style="color:#374151;text-decoration:underline;">Unsubscribe</a></p>` : ''}
  </td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}

// ── Plain-text fallback ───────────────────────────────────────────────────────

/**
 * Build a plain-text version of the digest email (required by email clients
 * that block HTML).
 */
function buildDigestEmailText(digest) {
  const {
    repoLabel = 'your repository',
    trend = 'stable',
    netDelta = 0,
    scansInWindow = 0,
    topModule,
    patterns = [],
    grade,
    score,
    gradeNote,
    completeness,
    dashboardUrl,
  } = digest;

  const deltaStr = netDelta > 0 ? `+${netDelta}` : `${netDelta}`;
  const lines = [
    'GateTest Weekly Developer Digest',
    '================================',
    '',
    `Repository:      ${repoLabel}`,
    `Trend:           ${trend}`,
    `Net issues:      ${deltaStr}`,
    `Scans this week: ${scansInWindow}`,
  ];

  if (grade) {
    const { qualifier } = digestGradeBand(grade, completeness);
    lines.push(`Health grade:    ${grade}${score != null ? ` (${score}/100)` : ''}${qualifier ? ` · ${qualifier}` : ''}`);
  }
  else if (gradeNote) lines.push(`Health grade:    ${gradeNote}`);

  if (topModule) {
    lines.push('', `Top recurring module: ${topModule}`);
    lines.push('This module fires most often in your codebase.');
  }

  if (patterns.length > 0) {
    lines.push('', 'Recurring patterns:');
    patterns.slice(0, 3).forEach(p => lines.push(`  · ${p.description || p}`));
  }

  if (dashboardUrl) {
    lines.push('', `View full history: ${dashboardUrl}`);
  }

  lines.push('', '---', 'GateTest · gatetest.io · Weekly developer digest');
  return lines.join('\n');
}

// ── Email delivery ────────────────────────────────────────────────────────────

/**
 * Send a weekly digest email via Resend REST API.
 *
 * @param {object}  opts
 * @param {string}  opts.to              — recipient email address
 * @param {object}  opts.digest          — digest payload
 * @param {string} [opts.dashboardUrl]   — optional deep-link override
 * @param {string} [opts.unsubscribeUrl] — optional unsubscribe link
 * @returns {Promise<{ ok: boolean, id?: string, error?: string }>}
 */
async function sendDigestEmail(opts) {
  if (!mailConfigured()) return { ok: false, error: 'mail provider not configured' };

  const { to, digest, dashboardUrl, unsubscribeUrl } = opts || {};
  if (!to)     return { ok: false, error: 'to is required' };
  if (!digest) return { ok: false, error: 'digest is required' };

  const enriched = { ...digest, dashboardUrl, unsubscribeUrl };
  const deltaStr = digest.netDelta > 0 ? `+${digest.netDelta}` : `${digest.netDelta}`;
  const subject  = `GateTest weekly: ${digest.repoLabel} is ${digest.trend} (${deltaStr} issues)`;
  const html     = buildDigestEmailHtml(enriched);
  const text     = buildDigestEmailText(enriched);
  const from     = process.env.RESEND_FROM || DEFAULT_FROM;

  return deliver({ from, to, subject, html, text });
}

/**
 * Send a one-time API key delivery email to a new MCP subscriber.
 * Called from the Stripe webhook after checkout.session.completed for
 * the $29/mo MCP tier.
 *
 * @param {{ to: string, apiKey: string }} opts
 * @returns {Promise<{ ok: boolean, id?: string, error?: string }>}
 */
async function sendApiKeyEmail(opts) {
  if (!mailConfigured()) return { ok: false, error: 'mail provider not configured' };

  const { to, apiKey } = opts || {};
  if (!to)     return { ok: false, error: 'to is required' };
  if (!apiKey) return { ok: false, error: 'apiKey is required' };

  const from = process.env.RESEND_FROM || DEFAULT_FROM;
  const installCmd = `claude mcp add gatetest \\\n  -e GATETEST_API_KEY=${apiKey} \\\n  -- npx -y @gatetest/mcp-server`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Your GateTest MCP API Key</title>
</head>
<body style="margin:0;padding:0;background:#09090b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#09090b;padding:40px 16px;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
  <tr><td style="padding-bottom:24px;">
    <span style="color:#22c55e;font-size:20px;font-weight:700;letter-spacing:-0.5px;">GateTest</span>
  </td></tr>
  <tr><td style="background:#18181b;border:1px solid #27272a;border-radius:12px;padding:32px;">
    <h1 style="color:#f4f4f5;font-size:22px;font-weight:700;margin:0 0 8px;">Your MCP API Key</h1>
    <p style="color:#a1a1aa;font-size:14px;margin:0 0 24px;">
      Here&rsquo;s your GateTest MCP subscription key. Add it to Claude Code (or Cursor / Windsurf)
      to unlock all ${MCP_TOOL_COUNT} tools: full-suite repository scans, AI fixes, live-page screenshots,
      production errors, test runs, and pass/fail fix verification.
    </p>

    <div style="background:#09090b;border:1px solid #3f3f46;border-radius:8px;padding:16px;margin-bottom:24px;">
      <p style="color:#71717a;font-size:11px;text-transform:uppercase;letter-spacing:0.05em;margin:0 0 8px;">Your API Key</p>
      <code style="color:#22c55e;font-size:13px;font-family:'SF Mono',Consolas,monospace;word-break:break-all;">${escapeHtml(apiKey)}</code>
    </div>

    <p style="color:#a1a1aa;font-size:13px;margin:0 0 12px;font-weight:600;">Install in Claude Code:</p>
    <div style="background:#09090b;border:1px solid #3f3f46;border-radius:8px;padding:16px;margin-bottom:24px;">
      <code style="color:#e4e4e7;font-size:12px;font-family:'SF Mono',Consolas,monospace;white-space:pre-wrap;">${escapeHtml(installCmd)}</code>
    </div>

    <p style="color:#71717a;font-size:12px;margin:0 0 16px;">
      Keep this key secret — it grants full access to your MCP subscription.
      This key replaces any earlier key we sent for this subscription.
      If you lose it, ask <a href="mailto:${SUPPORT_EMAIL}" style="color:#22c55e;">${SUPPORT_EMAIL}</a> and we will replace it with a new one.
    </p>

    <a href="${SITE_URL}/mcp" style="display:inline-block;background:#22c55e;color:#09090b;font-weight:700;font-size:14px;text-decoration:none;padding:12px 24px;border-radius:8px;">
      View Tool Reference →
    </a>
  </td></tr>
  <tr><td style="padding-top:24px;text-align:center;">
    <p style="color:#52525b;font-size:11px;margin:0;">
      GateTest · <a href="${SITE_URL}" style="color:#52525b;">gatetest.io</a>
    </p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    'Your GateTest MCP API Key',
    '',
    `Key: ${apiKey}`,
    '',
    'Install in Claude Code:',
    installCmd,
    '',
    `This unlocks all ${MCP_TOOL_COUNT} MCP tools: full-suite repository scans, AI fixes,`,
    'live-page screenshots, production errors, test runs, and fix verification.',
    '',
    'Keep this key secret. This key replaces any earlier key we sent for this subscription.',
    `If you lose it, ask ${SUPPORT_EMAIL} and we will replace it with a new one.`,
    '',
    '-- GateTest | gatetest.io',
  ].join('\n');

  return deliver({ from, to, subject: 'Your GateTest MCP API Key', html, text });
}

/**
 * Send a billing-portal link email. The link is a short-lived Stripe
 * billing-portal session URL — emailed rather than returned over HTTP so
 * only the inbox owner can reach the portal.
 *
 * @param {{ to: string, links: Array<{ url: string, source: string }> }} opts
 * @returns {Promise<{ ok: boolean, id?: string, error?: string }>}
 */
async function sendBillingPortalEmail(opts) {
  if (!mailConfigured()) return { ok: false, error: 'mail provider not configured' };

  const { to, links } = opts || {};
  if (!to) return { ok: false, error: 'to is required' };
  if (!Array.isArray(links) || links.length === 0) return { ok: false, error: 'links are required' };

  const from = process.env.RESEND_FROM || DEFAULT_FROM;
  const sourceLabel = {
    continuous: `Continuous (${catalogPrice('continuous')})`,
    mcp: `MCP (${catalogPrice('mcp')})`,
    'no-slop-gate': 'No-Slop Gate',
  };

  const linkBlocks = links.map(l => `
    <tr><td style="padding-bottom:12px;">
      <a href="${escapeHtml(l.url)}"
         style="display:block;background:#22c55e;color:#09090b;font-size:14px;font-weight:700;text-decoration:none;border-radius:8px;padding:14px 20px;text-align:center;">
        Manage ${escapeHtml(sourceLabel[l.source] || 'your')} subscription
      </a>
    </td></tr>`).join('');

  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manage your GateTest subscription</title></head>
<body style="margin:0;padding:0;background:#09090b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#09090b;padding:40px 16px;">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
  <tr><td style="padding-bottom:24px;">
    <span style="color:#22c55e;font-size:20px;font-weight:700;letter-spacing:-0.5px;">GateTest</span>
  </td></tr>
  <tr><td style="background:#18181b;border:1px solid #27272a;border-radius:12px;padding:32px;">
    <h1 style="color:#f4f4f5;font-size:22px;font-weight:700;margin:0 0 8px;">Manage your subscription</h1>
    <p style="color:#a1a1aa;font-size:14px;margin:0 0 24px;">
      Use the secure link below to update your payment method, view invoices,
      change plan, or cancel. The link expires shortly after being issued —
      request a fresh one from gatetest.io/billing any time.
    </p>
    <table width="100%" cellpadding="0" cellspacing="0">${linkBlocks}</table>
    <p style="color:#71717a;font-size:12px;margin:16px 0 0;">
      Didn&rsquo;t request this? You can safely ignore this email — the link only
      works for the subscription tied to this address. Questions:
      <a href="mailto:support@gatetest.io" style="color:#22c55e;">support@gatetest.io</a>.
    </p>
  </td></tr>
  <tr><td style="padding-top:24px;text-align:center;">
    <p style="color:#3f3f46;font-size:11px;margin:0;">GateTest &middot; gatetest.io</p>
  </td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    'Manage your GateTest subscription',
    '',
    ...links.map(l => `${sourceLabel[l.source] || 'Subscription'}: ${l.url}`),
    '',
    'The link expires shortly after being issued — request a fresh one from gatetest.io/billing any time.',
    "Didn't request this? Ignore this email.",
  ].join('\n');

  return deliver({ from, to, subject: 'Manage your GateTest subscription', html, text });
}

module.exports = {
  digestGradeBand,
  buildDigestEmailHtml,
  buildDigestEmailText,
  sendDigestEmail,
  sendApiKeyEmail,
  sendBillingPortalEmail,
  escapeHtml,
};
