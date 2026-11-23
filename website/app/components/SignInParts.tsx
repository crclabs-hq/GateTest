import type { ReactNode } from "react";
import Link from "next/link";
import { StateGlyph } from "./StateGlyph";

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

/**
 * A message on an auth page. Two kinds that must never look alike (shape and
 * weight carry it, not colour alone): an error is a blocking-square mark on a
 * heavy-bordered, left-aligned box announced at once (role="alert"); a notice
 * is a ring mark on a quiet dashed box announced politely (role="status").
 */
export function AuthMessage({ kind, children }: { kind: "error" | "notice"; children: ReactNode }) {
  const isError = kind === "error";
  return (
    <div
      role={isError ? "alert" : "status"}
      data-kind={kind}
      className={`text-left text-sm text-foreground rounded-lg px-4 py-3 mb-6 ${
        isError ? "border-2 border-foreground font-medium" : "border border-dashed border-border"
      }`}
    >
      <span className="grid gap-1">
        <StateGlyph state={isError ? "blocking" : "notChecked"} label={isError ? "Error" : "Notice"} className="font-semibold" />
        <span>{children}</span>
      </span>
    </div>
  );
}

/** What signing in asks for, and the two documents the visitor agrees to by creating an account. */
export function SignInConsent({ className = "" }: { className?: string }) {
  return (
    <p className={`text-xs text-muted ${className}`} data-testid="sign-in-consent">
      Creating an account means you accept the{" "}
      <Link href="/legal/terms" className="underline underline-offset-2 hover:text-foreground">Terms of Service</Link> and{" "}
      <Link href="/legal/privacy" className="underline underline-offset-2 hover:text-foreground">Privacy Policy</Link>.
    </p>
  );
}

/** A provider's mark, drawn as a plain path in the text colour. */
const PROVIDER_ICONS: Record<string, string> = {
  github: "M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.19 1.76 1.19 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5z",
  google: "M12 11v2.9h6.9c-.3 1.7-2.1 5-6.9 5a7.4 7.4 0 0 1 0-14.8c2.3 0 3.8 1 4.7 1.8l2.4-2.3A10.6 10.6 0 0 0 12 1.2a10.8 10.8 0 1 0 0 21.6c6.2 0 10.3-4.3 10.3-10.5 0-.7-.1-1.2-.2-1.7z",
  gluecron: "M4 18V6l8 8 8-8v12", // retired-ok: the provider id is a compatibility name, never rendered
  email: "M4 7h16v10H4zM4 8l8 6 8-6",
  gitlab: "M12 21 3 14l2.5-8 2.3 6h8.4l2.3-6L21 14z",
};

export function ProviderIcon({ id }: { id: string }) {
  const d = PROVIDER_ICONS[id === "password" ? "email" : id];
  if (!d) return null;
  const stroke = id === "gluecron" || id === "password"; // retired-ok: the provider id is a compatibility name, never rendered
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="shrink-0"
      fill={stroke ? "none" : "currentColor"} stroke={stroke ? "currentColor" : "none"} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
      <path d={d} />
    </svg>
  );
}

/** The one line saying what sign-in requests: verified against the scopes in app/api/auth/*. */
export function SignInScopeLine({ className = "" }: { className?: string }) {
  return (
    <p className={`text-xs text-muted ${className}`} data-testid="sign-in-scope">
      Signing in asks the provider for your login and e-mail address only. It requests no repository access.
    </p>
  );
}
