/**
 * The CRITICAL alert for a step-up lockout (reveal-guard.js), delivered over
 * GateTest's own mail path (lib/mail-transport.js, the one the digest mailer
 * uses): to the admin allowlist's addresses, else the support mailbox.
 *
 * Three states, never a silent one: the caller gets { delivered } and writes
 * it to the audit trail, so "the alarm rang" and "the alarm could not ring
 * (mail not configured)" are both on record. The message carries the actor and
 * a count only, never a credential.
 */

import { deliver, mailConfigured } from "../mail-transport.js";
import { getAdminAllowlist } from "../admin-allowlist";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SUPPORT_EMAIL } = require("../site-url") as { SUPPORT_EMAIL: string };

export type AlertResult = { delivered: boolean; reason?: string };

export async function sendSecurityAlert(text: string): Promise<AlertResult> {
  if (!mailConfigured()) return { delivered: false, reason: "mail_not_configured" };
  const to = getAdminAllowlist().emails;
  const recipients = to.length > 0 ? to : [SUPPORT_EMAIL];
  try {
    const r = await deliver({ to: recipients, subject: "[CRITICAL] GateTest secrets panel: step-up lockout", text });
    return r.ok ? { delivered: true } : { delivered: false, reason: r.error || "send_failed" };
  } catch {
    return { delivered: false, reason: "send_failed" };
  }
}
