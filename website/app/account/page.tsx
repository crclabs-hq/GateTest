import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { sessionAccount } from "@/app/lib/verified-account";
import { PASSWORD_AUTH_ENABLED } from "@/app/lib/auth-features";
import { siteUrl } from "@/app/lib/site-url";
import ClientsSection from "./ClientsSection";
import { PanelHead, PanelShell, SkeletonRows, StateCard } from "@/app/components/panel/PanelParts";
import EuReadinessPanel from "./EuReadinessPanel";
import { AccountCatalog } from "@/app/components/AccountCatalog";
import { loadAccountCatalog } from "@/app/lib/account-catalog-load";
import { AccountDataActions } from "./data/AccountDataActions";
import { AccountCancelAction, type AccountCancelItem } from "./data/AccountCancelAction";
import { getDb } from "@/app/lib/db";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadAccountCancelStatus } = require("@/app/lib/account-cancel-policy") as { loadAccountCancelStatus: (sql: unknown, email: string) => Promise<{ state: "ok" | "error"; items: AccountCancelItem[] }> };

/**
 * /account — the index of the signed-in customer's settings pages, so
 * /account/password and /account/notifications are reachable from the UI
 * (the dashboard sub-navigation and the header menu both land here).
 *
 * /account is not under the proxy's sign-in gate (session-gate.js lists only
 * /dashboard and the two account sub-pages), so this page checks the session
 * cookie itself, the way /account/password does, and sends an anonymous
 * visitor to /login with `next` set.
 */

export const metadata: Metadata = {
  title: "Account settings — GateTest",
  description: "Your GateTest sign-in, password and e-mail settings.",
  robots: { index: false, follow: false },
  alternates: { canonical: siteUrl("/account") },
};

export const dynamic = "force-dynamic";

interface Row { href: string; title: string; body: string }

export default async function AccountIndexPage() {
  const account = await sessionAccount();
  if (account.state === "signed_out") redirect("/login?next=%2Faccount");
  // An address the provider did not verify is not shown as this account's e-mail.

  const rows: Row[] = [
    { href: "/account/notifications", title: "Notification settings", body: "Choose whether GateTest e-mails you about new releases." },
    ...(PASSWORD_AUTH_ENABLED
      ? [{ href: "/account/password", title: "Change password", body: "Set a new password for e-mail sign-in." }]
      : []),
    { href: "/billing", title: "Subscription and billing", body: "Update a card or cancel. A secure link is e-mailed to the address used at checkout." },
    { href: "/dashboard/usage", title: "Usage", body: "What your account has used, by day." },
  ];

  const catalog = await loadAccountCatalog(account.login);
  let cancelStatus: { state: "ok" | "error" | "unverified"; items: AccountCancelItem[] } = { state: "unverified", items: [] };
  if (account.state === "verified") {
    try { cancelStatus = await loadAccountCancelStatus(getDb(), account.email); } catch { /* error-ok — missing/invalid DATABASE_URL falls back to error notice */ cancelStatus = { state: "error", items: [] }; }
  }

  return (
    <PanelShell width="narrow">
      <PanelHead
        title="Account settings"
        sub={
          <>
            Signed in as <code>{account.login ?? "your account"}</code>
            {account.state === "verified" ? <> · {account.email}</> : <> · e-mail not verified</>}
          </>
        }
      />
      <div className="glass-card rp-card cp-card">
        <ul className="cp-links">
          {rows.map((r) => (
            <li key={r.href}>
              <Link href={r.href}>
                <b>{r.title}</b>
                <span className="d">{r.body}</span>
                <span className="go" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      </div>
      <PanelHead title="Catalog" size="md" as="h2" sub="Products and packs you can add to your account. Prices come from the live catalog." />
      {catalog.state === "error" ? (
        <StateCard kind="error" title="The catalog did not load">
          <p>Your active packs could not be read, so the cart is off. Reload to try again.</p>
        </StateCard>
      ) : catalog.groups.length === 0 ? (
        <StateCard kind="empty" title="No products listed yet" />
      ) : (
        <AccountCatalog groups={catalog.groups} salesPaused={catalog.salesPaused} hasSubscription={catalog.hasSubscription} supportEmail={catalog.supportEmail} credits={catalog.credits} />
      )}
      <Suspense fallback={<SkeletonRows rows={5} label="Loading EU readiness" />}>
        <EuReadinessPanel email={account.state === "verified" ? account.email : null} />
      </Suspense>
      <AccountDataActions />
      <AccountCancelAction subscriptions={cancelStatus.items} statusState={cancelStatus.state} />
      <ClientsSection />
      <p className="cp-foot"><Link href="/dashboard">&larr; Back to your scans</Link></p>
    </PanelShell>
  );
}
