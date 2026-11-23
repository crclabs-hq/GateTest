/**
 * What a scan page may show of a stored finding line (ADR-015 A23). A scan result is untrusted
 * text that may quote the code it scanned, so a line is shown only after this has been through it.
 *
 * The decision is by the LINE'S CONTENT, never the module's name: a line that looks credential-
 * shaped (a key-like word beside an assignment, colon or quote; URL userinfo; a JWT; a PEM marker;
 * a vendor prefix; a long mixed letter-and-digit run) is replaced by its `path:line` and a fixed
 * sentence, and nothing of the quoted text survives. The check is deliberately over-eager:
 * withholding a harmless line costs a click, leaking one character is the defect. A module that
 * looks for credentials (by name) is withheld whatever its text says, as a second layer. Lines that
 * pass are still run through the shared feedback redactor, as a third layer, not the first.
 *
 * ONE definition of "a secret in free text" (Doctrine #4): the shared feedback redactor. A line the
 * redactor would CHANGE is withheld whole (`changedByRedactor`), so every rule added to it protects
 * this page too; the structural checks below only add to it, they never replace it.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const { redactFeedbackText } = require("@/app/lib/feedback-redact") as { redactFeedbackText: (raw: unknown) => string | null };
/* eslint-enable @typescript-eslint/no-require-imports */

export const LINE_MAX = 300;
export const WITHHELD = "a credential-shaped value was found here; its text is withheld";
const CREDENTIAL_MODULE = /secret|credential|token|passw|api[-_]?key|private[-_]?key|apikey|env/i;
const LOCATION = /^[^\s:]{1,120}:\d{1,7}(?::\d{1,7})?:?/;
const KEYWORD = /pass(?!ed\b|ing\b|age|through)|pwd|secret|token|key|credential|\bcred|auth|bearer|webhook|private|signature|\bdsn\b|salt/i;
const ASSIGN_OR_QUOTE = /[:=`"'“”]/;
const SHAPES: readonly RegExp[] = [
  /:\/\/[^\s@]*@/, // URL userinfo (a "/" may sit inside the password)
  /\beyJ[A-Za-z0-9_-]*\./, // JWT
  /-----(?:BEGIN|END)\b/, // PEM markers
  /\b(?:[sprx]k|pk)[_-](?:live|test)?[_-]?[A-Za-z0-9]{4,}|whsec_|\bgh[pousr]_|github_pat_|\b(?:AKIA|ASIA)[0-9A-Z]{6,}|\bxox[a-z]-|gtmcp_|\bAIza[0-9A-Za-z_-]{8,}|\bglpat-|\bnpm_[A-Za-z0-9]{8,}/,
];
const OPAQUE_RUN = /[A-Za-z0-9+/=_-]{20,}/g;

const CONTROL = /(?![\t\n\r])\p{Cc}/gu;
/** What the redactor would leave of an untouched text: it drops control characters, collapses whitespace and trims. */
const normal = (t: string): string => t.replace(CONTROL, "").replace(/\s+/g, " ").trim();

/** True when the shared redactor would change this text (anything it redacts, or cannot keep whole). */
export function changedByRedactor(text: string): boolean {
  const out = redactFeedbackText(text);
  return (out ?? "") !== normal(text);
}

export const NOT_SHOWN = "address not shown";

/** A repository or pull request address with userinfo, query and fragment removed; a text that is not an address is not shown. */
export function safeUrl(v: unknown): string {
  const raw = typeof v === "string" ? v.trim() : "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return NOT_SHOWN;
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 300);
  } catch {
    return /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(raw) && !looksCredentialShaped(raw) ? raw : NOT_SHOWN;
  }
}

export const isCredentialModule = (name: string): boolean => CREDENTIAL_MODULE.test(name);

const mixed = (s: string): boolean => /\d/.test(s) && /[A-Za-z]/.test(s);

/** Does this text look like it quotes a credential? Conservative: yes when in doubt. */
export function looksCredentialShaped(text: string): boolean {
  if (SHAPES.some((re) => re.test(text))) return true;
  if (KEYWORD.test(text) && ASSIGN_OR_QUOTE.test(text)) return true;
  return (text.match(OPAQUE_RUN) ?? []).some(mixed);
}

/** One finding line, safe to show. Never throws; a line that cannot be made safe is withheld. */
export function safeLine(module: string, line: unknown): string {
  const raw = typeof line === "string" ? line : "";
  const hit = LOCATION.exec(raw)?.[0];
  const where = hit?.replace(/:$/, "");
  const body = hit ? raw.slice(hit.length) : raw;
  if (isCredentialModule(module) || changedByRedactor(raw) || looksCredentialShaped(body) || (where !== undefined && looksCredentialShaped(where))) {
    const loc = where !== undefined && !looksCredentialShaped(where) ? redactFeedbackText(where) : null;
    return loc ? `${loc}: ${WITHHELD}` : WITHHELD;
  }
  const clean = redactFeedbackText(raw);
  return clean === null ? "" : clean.slice(0, LINE_MAX);
}

/** Free text from a result (a summary, a skip reason, a crash note): withheld whole when credential-shaped, else redacted and capped. */
export function safeText(v: unknown, max = 200): string | null {
  if (typeof v !== "string" || v === "") return null;
  if (changedByRedactor(v) || looksCredentialShaped(v)) return WITHHELD;
  const clean = redactFeedbackText(v);
  return clean === null ? null : clean.slice(0, max);
}
