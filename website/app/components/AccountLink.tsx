"use client";

import { useEffect, useRef, useState } from "react";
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
 * - signed in: a monogram that opens the account menu (dashboard, usage,
 *   account settings), named for the account; on the phone drawer, the
 *   dashboard row plus an account-settings row;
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

/** The signed-in account's pages, one list for the bar menu and the drawer. */
export const ACCOUNT_MENU: ReadonlyArray<{ href: string; label: string }> = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/dashboard/usage", label: "Usage" },
  { href: "/account", label: "Account settings" },
];

/**
 * The desktop monogram as a disclosure menu: a button (never a dead click)
 * that lists ACCOUNT_MENU. Escape and a click outside close it.
 */
function AccountMenu({ login, name, mark }: { login: string; name: string; mark: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("mousedown", onDown); };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        className="inline-flex items-center justify-center min-h-6 min-w-6 rounded-full"
        aria-label={name}
        aria-haspopup="menu"
        aria-expanded={open}
        title={login}
        data-account="signed-in"
        onClick={() => setOpen((o) => !o)}
      >
        {mark}
      </button>
      {open && (
        <div role="menu" aria-label="Account" className="site-sheet absolute right-0 top-full mt-2 w-56 p-2 z-50">
          <p className="px-3 py-2 text-xs text-muted truncate">Signed in as {login}</p>
          {ACCOUNT_MENU.map((i) => (
            <Link key={i.href} href={i.href} role="menuitem" onClick={() => setOpen(false)} className="flex items-center min-h-6 px-3 py-2 rounded-lg text-sm text-foreground hover:bg-[var(--surface)]">
              {i.label}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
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
    const name = `Signed in as ${account.login}. Open the account menu`;
    const mark = (
      <span className="inline-flex items-center justify-center w-8 h-8 rounded-full border border-border bg-[var(--background-alt)] text-sm font-semibold text-foreground" aria-hidden="true">
        {initial(account.login)}
      </span>
    );
    return variant === "bar" ? (
      <AccountMenu login={account.login} name={name} mark={mark} />
    ) : (
      <>
        <Link href="/dashboard" className="flex items-center gap-3 min-h-11 px-3 py-3 font-medium text-foreground" aria-label={`Signed in as ${account.login}. Open your dashboard`} data-account="signed-in" onClick={onNavigate}>
          {mark}
          <span>{account.login}</span>
        </Link>
        <Link href="/account" className="flex items-center min-h-11 px-3 py-3 font-medium text-foreground" onClick={onNavigate}>
          Account settings
        </Link>
      </>
    );
  }

  const cls = variant === "bar"
    ? "text-xs 2xl:text-sm text-muted hover:text-foreground transition-colors inline-flex items-center min-h-6 px-2.5 2xl:px-3 py-2 whitespace-nowrap shrink-0"
    : "flex items-center min-h-11 px-3 py-3 font-medium text-foreground";
  return (
    <Link href={signInHref} className={cls} data-account={account.state === "signed_out" ? "signed-out" : "cannot-tell"} onClick={onNavigate}>
      {signInLabel}
    </Link>
  );
}
