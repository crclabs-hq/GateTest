import type { ReactNode } from "react";
import { AuthMessage } from "./SignInParts";
import { ERROR_COPY, NOTICE_COPY } from "@/app/lib/password-auth-core";
import { PanelShell } from "./panel/PanelParts";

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
    <PanelShell width="form">
      <div className="glass-card rp-card cp-form">
        <h1 className="cp-title" data-size="md">{title}</h1>
        {intro && <p className="cp-sub mb-6">{intro}</p>}
        {notice && <AuthMessage kind="notice">{notice}</AuthMessage>}
        {error && <AuthMessage kind="error">{error}</AuthMessage>}
        {children}
      </div>
      {footer && <div className="cp-foot space-y-2">{footer}</div>}
    </PanelShell>
  );
}

export { Field, SubmitButton } from "./PasswordAuthClient";
