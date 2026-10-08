/**
 * The pieces /login and /login/password/register share, so the two pages say
 * the same thing (docs/onboarding-audit/05-synthesis.md §3 "Sign in").
 *
 * - SignInSentence: the one sentence about accounts. Signing in IS how an
 *   account starts, and a scan the visitor pressed "Save this scan" on comes
 *   with them. There is no second sentence about sign-up versus sign-in.
 * - UnavailableRow: a sign-in way that exists but cannot be used here, shown
 *   with its reason. It is plain text in a list item: not a link, not a
 *   button, not focusable, so a keyboard or screen-reader user never lands on
 *   a control that does nothing.
 */

export function SignInSentence({
  scanId,
  className = "",
  as: Tag = "p",
}: {
  scanId: string | null;
  className?: string;
  /** "span" where the sentence sits inside another paragraph. */
  as?: "p" | "span";
}) {
  return (
    <Tag className={`text-sm text-muted ${className}`} data-testid="sign-in-sentence">
      Signing in creates your account.
      {scanId && (
        <>
          {" "}Scan <code className="font-mono text-foreground">{scanId}</code> comes with you.
        </>
      )}
    </Tag>
  );
}

/** The "unavailable" mark: a ring with a slash, drawn in the text colour. Always beside its word. */
function UnavailableMark() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true" className="shrink-0">
      <circle cx="8" cy="8" r="6" />
      <path d="M3.8 12.2l8.4-8.4" />
    </svg>
  );
}

export function UnavailableRow({ label, reason }: { label: string; reason: string }) {
  return (
    <li className="rounded-xl border border-dashed border-border px-4 py-3 text-left" data-state="unavailable">
      <span className="flex items-center gap-2 text-sm text-foreground">
        <UnavailableMark />
        {label}: not available
      </span>
      <span className="block text-xs text-muted mt-1">{reason}</span>
    </li>
  );
}
