import type { ReactNode } from "react";
import { AuthMessage } from "./SignInParts";
import { ERROR_COPY, NOTICE_COPY } from "@/app/lib/password-auth-core";

/**
 * The frame every password sign-in page renders in — the same centred card
 * as /login (#819), with the error / notice sentence resolved from the
 * query code the route redirected with. Plain HTML forms: they post to the
 * /api/auth/password/* routes and work with JavaScript off.
 */

export const first = (v: string | string[] | undefined): string | undefined =>
  Array.isArray(v) ? v[0] : v;

export function copyFor(errorCode?: string, noticeCode?: string): { error: string | null; notice: string | null } {
  const error = errorCode ? (ERROR_COPY as Record<string, string>)[errorCode] ?? "That did not work. Try again." : null;
  const notice = noticeCode ? (NOTICE_COPY as Record<string, string>)[noticeCode] ?? null : null;
  return { error, notice };
}

export function PasswordAuthShell({
  title,
  intro,
  error,
  notice,
  children,
  footer,
}: {
  title: string;
  intro?: ReactNode;
  error?: string | null;
  notice?: string | null;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="flex-1 flex items-center justify-center bg-background px-6 py-16 sm:py-24">
      <div className="max-w-sm w-full text-center">
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-foreground mb-2">{title}</h1>
        {intro && <p className="text-muted text-sm mb-8">{intro}</p>}
        {notice && <AuthMessage kind="notice">{notice}</AuthMessage>}
        {error && <AuthMessage kind="error">{error}</AuthMessage>}
        {children}
        {footer && <div className="mt-6 text-sm text-muted space-y-2">{footer}</div>}
      </div>
    </div>
  );
}

export { Field, SubmitButton } from "./PasswordAuthClient";
