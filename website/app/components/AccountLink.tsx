"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { meSeen } from "./support/ownerWatch";

/**
 * The header's account control (onboarding audit 05-synthesis.md §2: "Sign in
 * (`/login`, or the avatar from `/api/auth/me`)").
 *
 * useAccount() asks /api/auth/me?optional=1 ONCE per page load — the Navbar
 * calls it once and hands the answer to both the desktop bar and the phone
 * drawer, so the header never fetches twice and never polls. Sign-in and
 * sign-out are full-page navigations, so a fresh load always asks again.
 * The answer is also reported to the support copy's cross-tab check
 * (support/ownerWatch.ts), so an expired session seen here clears an
 * account's support copy in every other open tab — no second request.
 *
 * Three answers, each rendered honestly:
 * - signed in: a monogram linking to /dashboard, named for the account;
 * - signed out: the Sign in link;
 * - cannot tell (network or server error): the Sign in link as well, since
 *   /login sends a visitor who turns out to be signed in straight on to the
 *   dashboard. It is never shown as signed in.
 * While the answer is on its way, a same-size placeholder holds the space so
 * the header does not jump; it is hidden from assistive technology.
 */

export type Account =
  | { state: "loading" }
  | { state: "signed_in"; login: string }
  | { state: "signed_out" }
  | { state: "cannot_tell" };

export function useAccount(): Account {
  const [account, setAccount] = useState<Account>({ state: "loading" });
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/me?optional=1", { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) return { state: "cannot_tell" } as const;
        const body = (await r.json().catch(() => null)) as { login?: unknown; authenticated?: unknown } | null;
        void meSeen(body);
        if (body && typeof body.login === "string" && body.login) return { state: "signed_in", login: body.login } as const;
        if (body && body.authenticated === false) return { state: "signed_out" } as const;
        return { state: "cannot_tell" } as const;
      })
      .catch(() => ({ state: "cannot_tell" }) as const)
      .then((a) => { if (!cancelled) setAccount(a); });
    return () => { cancelled = true; };
  }, []);
  return account;
}

function initial(login: string): string {
  const ch = login.trim().charAt(0);
  return ch ? ch.toUpperCase() : "?";
}

/**
 * `bar`: the desktop header (24 px minimum target). `drawer`: the phone menu
 * (44 px rows). `signInHref`/`signInLabel` come from NAV_ACTIONS.signIn.
 */
export function AccountLink({
  account,
  variant,
  signInHref,
  signInLabel,
  onNavigate,
}: {
  account: Account;
  variant: "bar" | "drawer";
  signInHref: string;
  signInLabel: string;
  onNavigate?: () => void;
}) {
  if (account.state === "loading") {
    return variant === "bar"
      ? <span className="inline-block w-8 h-8" aria-hidden="true" data-account="loading" />
      : <span className="block min-h-11" aria-hidden="true" data-account="loading" />;
  }

  if (account.state === "signed_in") {
    const name = `Signed in as ${account.login}. Open your dashboard`;
    const mark = (
      <span className="inline-flex items-center justify-center w-8 h-8 rounded-full border border-border bg-[var(--background-alt)] text-sm font-semibold text-foreground" aria-hidden="true">
        {initial(account.login)}
      </span>
    );
    return variant === "bar" ? (
      <Link href="/dashboard" className="inline-flex items-center justify-center min-h-6 min-w-6 rounded-full" aria-label={name} title={account.login} data-account="signed-in" onClick={onNavigate}>
        {mark}
      </Link>
    ) : (
      <Link href="/dashboard" className="flex items-center gap-3 min-h-11 px-3 py-3 font-medium text-foreground" aria-label={name} data-account="signed-in" onClick={onNavigate}>
        {mark}
        <span>{account.login}</span>
      </Link>
    );
  }

  const cls = variant === "bar"
    ? "text-sm text-muted hover:text-foreground transition-colors inline-flex items-center min-h-6 px-3 py-2"
    : "flex items-center min-h-11 px-3 py-3 font-medium text-foreground";
  return (
    <Link href={signInHref} className={cls} data-account={account.state === "signed_out" ? "signed-out" : "cannot-tell"} onClick={onNavigate}>
      {signInLabel}
    </Link>
  );
}
