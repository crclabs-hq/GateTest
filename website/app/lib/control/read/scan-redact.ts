/**
 * What a scan page may show of a stored finding line (ADR-015 A23). A scan result is untrusted
 * text that may quote the code it scanned, so a line is shown only after this has been through it.
 *
 * The decision is by the LINE'S CONTENT, never the module's name, and any one of three layers withholds a
 * line whole (its `path:line` and a fixed sentence are shown, nothing of the quoted text): this page's own
 * strict layer (coarse shapes below), the shared redactor changing the line, or a structural check. A module
 * that looks for credentials (by name) is withheld whatever its text says. Lines that pass are still run
 * through the shared redactor before they are shown.
 *
 * The page keeps its own strict layer on top of the shared redactor because it withholds whole lines on
 * suspicion and can afford false positives, while the redactor rewrites text that must stay readable and
 * cannot. The redactor remains the one definition (Doctrine #4) of what is REWRITTEN in free text; the
 * shapes here are deliberately coarse, are not copies of its rules, and only ever add withholding.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const { redactFeedbackText } = require("@/app/lib/feedback-redact") as { redactFeedbackText: (raw: unknown) => string | null };
/* eslint-enable @typescript-eslint/no-require-imports */

export const LINE_MAX = 300;
export const WITHHELD = "a credential-shaped value was found here; its text is withheld";
const CREDENTIAL_MODULE = /secret|credential|token|passw|api[-_]?key|private[-_]?key|apikey|env/i;
const LOCATION = /^[^\s:]{1,120}:\d{1,7}(?::\d{1,7})?:?/;
const WORDS = "pass(?!ed\\b|ing\\b|age|through)|pwd|secret|token|key|credential|cred|auth|bearer|webhook|private|signature|dsn|salt";
// An identifier that CONTAINS a key word (DB_PASSWORD, SessionKey, accesstoken, my_salt_value): no leading boundary, the way a name is read.
const KEY_IDENT = `[\\w-]*(?:${WORDS})[\\w-]*["'\`]?(?:\\[[^\\]]*\\])?`;
// ...then an assignment or colon (a closing quote and one bracketed index may sit between) and a value that starts like one, so `key={item.id}` is quiet.
const KEYED_VALUE = new RegExp(`${KEY_IDENT}\\s*(?:[:=]+|=>)\\s*["'\`“]?[A-Za-z0-9+/_-]{2,}`, "i");
// ...or a call with a quoted literal or a digit-bearing bare token (`API_KEY('x')`); `Object.keys(map)` has neither.
const KEYED_CALL = new RegExp(`${KEY_IDENT}\\(\\s*(?:["'\`][^"'\`]{2,}["'\`]|[^\\s)"'\`]*\\d[^\\s)]*)`, "i");
// A key word anywhere before a quoted literal of 4 or more characters (a fallback value, an array of values).
const KEY_THEN_QUOTED = new RegExp(`(?:${WORDS})[^"'\`]*["'\`][^"'\`\\s]{4,}["'\`]`, "i");
const BEARER = /\bbearer\s+(?=\S*\d)[A-Za-z0-9._~+/=-]{4,}/i;
const SINGLE_KIND_RUN = /\b(?:\d{40,}|[a-z]{40,}|[A-Z]{40,})\b/;
const SHAPES: readonly RegExp[] = [
  /:\/\/[^\s@]*@/, // URL userinfo (a "/" may sit inside the password)
  /\beyJ[A-Za-z0-9_-]*\./, // JWT
  /-----(?:BEGIN|END)\b/, // PEM markers
  /\b(?:[sprx]k|pk)[_-](?:live|test)?[_-]?[A-Za-z0-9]{4,}|whsec_|\bgh[pousr]_|github_pat_|\b(?:AKIA|ASIA)[0-9A-Z]{6,}|\bxox[a-z]-|gtmcp_|\bAIza[0-9A-Za-z_-]{8,}|\bglpat-|\bnpm_[A-Za-z0-9]{8,}/,
  BEARER, SINGLE_KIND_RUN, KEYED_VALUE, KEYED_CALL, KEY_THEN_QUOTED,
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
    const out = `${u.protocol}//${u.host}${u.pathname}`.slice(0, 300);
    // By construction: the one "@" a clean address may hold is the parsed userinfo's separator. Any
    // other "@" before the query (a password with "@" and "/", a second "@", one in the path) means
    // the split cannot be trusted, and the real host is never guessed from a malformed address.
    const cut = raw.search(/[?#]/);
    const head = cut === -1 ? raw : raw.slice(0, cut);
    const expected = u.username !== "" || u.password !== "" ? 1 : 0;
    if ((head.match(/@/g) ?? []).length !== expected || out.includes("@")) return NOT_SHOWN;
    return out;
  } catch {
    return /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}$/.test(raw) && !looksCredentialShaped(raw) ? raw : NOT_SHOWN;
  }
}

export const isCredentialModule = (name: string): boolean => CREDENTIAL_MODULE.test(name);

const mixed = (s: string): boolean => /\d/.test(s) && /[A-Za-z]/.test(s);

/** Does this text look like it quotes a credential? Conservative: yes when in doubt. */
export function looksCredentialShaped(text: string): boolean {
  if (SHAPES.some((re) => re.test(text))) return true;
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
