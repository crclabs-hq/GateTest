/**
 * What a scan page may show of a stored finding line (ADR-015 A23). A scan result is untrusted
 * text that may quote the code it scanned, so a line is shown only after this has been through it.
 *
 * A module that looks for credentials (its name says secret, credential, token, password, key or
 * env) never has its text shown beyond a `path:line` location: whatever the line quoted is dropped
 * whole, so no character of a value survives whatever shape it has. Every other module's line goes
 * through the shared feedback redactor (vendor token shapes, `key = value`, e-mail, long opaque
 * runs), which is the one definition of what a secret looks like in free text (Doctrine #4).
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const { redactFeedbackText } = require("@/app/lib/feedback-redact") as { redactFeedbackText: (raw: unknown) => string | null };
/* eslint-enable @typescript-eslint/no-require-imports */

export const LINE_MAX = 300;
export const WITHHELD = "a credential-shaped value was found here; its text is withheld";
const CREDENTIAL_MODULE = /secret|credential|token|passw|api[-_]?key|private[-_]?key|apikey|env/i;
const LOCATION = /^[^\s:]{1,120}:\d{1,7}/;

export const isCredentialModule = (name: string): boolean => CREDENTIAL_MODULE.test(name);

/** One finding line, safe to show. Never throws; a line that cannot be made safe is withheld. */
export function safeLine(module: string, line: unknown): string {
  const raw = typeof line === "string" ? line : "";
  if (isCredentialModule(module)) {
    const where = LOCATION.exec(raw)?.[0];
    const loc = where ? redactFeedbackText(where) : null;
    return loc ? `${loc}: ${WITHHELD}` : WITHHELD;
  }
  const clean = redactFeedbackText(raw);
  return clean === null ? "" : clean.slice(0, LINE_MAX);
}

/** Free text from a result (a skip reason, a crash note), redacted the same way and capped. */
export function safeText(v: unknown, max = 200): string | null {
  if (typeof v !== "string" || v === "") return null;
  const clean = redactFeedbackText(v);
  return clean === null ? null : clean.slice(0, max);
}
