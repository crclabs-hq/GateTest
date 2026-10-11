/**
 * Copy text to the clipboard — one definition for the owner console.
 *
 * Defect this replaces (01-measure): six copy buttons, four of which called
 * `navigator.clipboard.writeText()` without awaiting it and showed "Copied"
 * either way, so a refused copy (insecure context, permission denied) read
 * as a success. This resolves to what actually happened; the caller shows
 * "Copy failed" when it says so.
 */

export type CopyOutcome = { ok: true } | { ok: false; reason: string };

export async function copyText(text: string): Promise<CopyOutcome> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      return { ok: false, reason: "this browser gives the page no clipboard access" };
    }
    await navigator.clipboard.writeText(text);
    return { ok: true };
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : "the browser refused clipboard access";
    return { ok: false, reason };
  }
}
