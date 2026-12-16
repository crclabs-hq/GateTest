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

/** /account — enterprise command center, add-on storefront, and account controls (checks session cookie directly). */
export const metadata: Metadata = {
  title: "Account settings — GateTest",
  description: "Your GateTest account command center, active packs, add-ons, compliance readiness, and billing controls.",
  robots: { index: false, follow: false },
  alternates: { canonical: siteUrl("/account") },
};

export const dynamic = "force-dynamic";

interface Row { href: string; title: string; body: string }

const QUICK_LAUNCH = [
  { href: "/web", label: "Run website scan", primary: true },
  { href: "/wp", label: "Run WordPress scan", primary: false },
  { href: "/dashboard", label: "Open scan dashboard", primary: false },
  { href: "/pricing", label: "Plans & pricing", primary: false },
] as const;

const PILL_ACCENT = {
  borderColor: "color-mix(in srgb, var(--sky) 42%, transparent)",
  background: "linear-gradient(180deg, color-mix(in srgb, var(--sky) 24%, transparent), color-mix(in srgb, var(--blue) 18%, transparent))",
};

export default async function AccountIndexPage() {
  const account = await sessionAccount();
  if (account.state === "signed_out") redirect("/login?next=%2Faccount");

  const rows: Row[] = [
    { href: "/account/notifications", title: "Notification settings", body: "Choose whether GateTest e-mails you about new releases." },
    ...(PASSWORD_AUTH_ENABLED ? [{ href: "/account/password", title: "Change password", body: "Set a new password for e-mail sign-in." }] : []),
    { href: "/billing", title: "Subscription and billing", body: "Update a card or cancel. A secure link is e-mailed to the address used at checkout." },
    { href: "/dashboard/usage", title: "Usage", body: "What your account has used, by day." },
  ];

  const catalog = await loadAccountCatalog(account.login);
  let cancelStatus: { state: "ok" | "error" | "unverified"; items: AccountCancelItem[] } = { state: "unverified", items: [] };
  if (account.state === "verified") {
    try { cancelStatus = await loadAccountCancelStatus(getDb(), account.email); } catch { /* error-ok — missing/invalid DATABASE_URL falls back to error notice */ cancelStatus = { state: "error", items: [] }; }
  }

  const activePackCount = catalog.state === "ok"
    ? catalog.groups.flatMap((g: { items: { owned: boolean }[] }) => g.items).filter((i: { owned: boolean }) => i.owned).length
    : null;
  const creditCount = catalog.state === "ok"
    ? catalog.credits.reduce((sum: number, c: { count: number }) => sum + c.count, 0)
    : null;

  return (
    <PanelShell width="wide">
      <div className="space-y-10">
        <section className="glass-card rp-card cp-card p-6 sm:p-8 space-y-6" aria-label="Account command bar">
          <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-6">
            <div className="min-w-0 space-y-3">
              <h1 className="cp-title">Account command center</h1>
              <div className="flex flex-wrap items-center gap-2.5 text-sm text-foreground-secondary">
                <span className="inline-flex items-center gap-2 rounded-full border border-border-strong px-3 py-1 font-mono text-foreground break-all" style={{ background: "color-mix(in srgb, var(--ground-deep) 55%, transparent)" }}>
                  <span className="h-2 w-2 rounded-full shrink-0" style={{ background: account.state === "verified" ? "var(--blue-mark)" : "var(--ink-2)" }} aria-hidden="true" />
                  <code>{account.login ?? "your account"}</code>
                </span>
                {account.state === "verified" ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium text-foreground break-all" style={PILL_ACCENT}>Verified · {account.email}</span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-border px-3 py-1 text-xs font-medium text-foreground-secondary"><span className="rp-ring" aria-hidden="true" />E-mail not verified</span>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 lg:justify-end" aria-label="Account summary">
              {catalog.state === "ok" ? (
                <>
                  <span className="cp-pill py-1.5 px-3.5 text-xs" style={activePackCount ? PILL_ACCENT : undefined}>{activePackCount === 1 ? "1 active pack" : `${activePackCount} active packs`}</span>
                  <span className="cp-pill py-1.5 px-3.5 text-xs" style={catalog.hasSubscription ? PILL_ACCENT : undefined}>{catalog.hasSubscription ? "Active subscription" : "Pay-as-you-go"}</span>
                  <span className="cp-pill py-1.5 px-3.5 text-xs" style={creditCount ? PILL_ACCENT : undefined}>{creditCount === 1 ? "1 audit credit" : `${creditCount} audit credits`}</span>
                </>
              ) : (
                <span className="inline-flex items-center gap-2 rounded-full border border-border px-3.5 py-1.5 text-xs text-foreground-secondary"><span className="rp-ring" aria-hidden="true" />Catalog not read</span>
              )}
            </div>
          </div>
          <div className="pt-5 border-t border-border flex flex-col sm:flex-row flex-wrap gap-3" aria-label="Quick actions">
            {QUICK_LAUNCH.map((item) => (
              <Link key={item.href} href={item.href} className={`${item.primary ? "btn-primary" : "btn-secondary"} rp-btn min-h-[44px] w-full sm:w-auto px-5`}>{item.label}</Link>
            ))}
          </div>
        </section>

        <section className="space-y-5" aria-label="Add-ons, packs and upgrades">
          <PanelHead title="Add-ons, packs and upgrades" size="md" as="h2" sub="Add security packs, one-time audits, or subscriptions directly to your account. Every price is loaded live from the catalog." />
          {catalog.state === "error" ? (
            <StateCard kind="error" title="The catalog did not load">
              <p>Your active packs could not be read, so the cart is off. Reload to try again.</p>
            </StateCard>
          ) : catalog.groups.length === 0 ? (
            <StateCard kind="empty" title="No products listed yet" />
          ) : (
            <AccountCatalog groups={catalog.groups} salesPaused={catalog.salesPaused} hasSubscription={catalog.hasSubscription} supportEmail={catalog.supportEmail} credits={catalog.credits} />
          )}
        </section>

        <section className="space-y-5" aria-label="Account controls and compliance">
          <PanelHead title="Account controls" size="md" as="h2" sub="Sign-in preferences, compliance scorecards, branded client reports, data export, and subscription management." />
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            <div className="space-y-6 min-w-0">
              <div className="glass-card rp-card cp-card">
                <div className="px-6 pt-5 pb-3 border-b border-border">
                  <h3 className="text-base font-semibold text-foreground m-0">Settings and billing</h3>
                </div>
                <ul className="cp-links">
                  {rows.map((r) => (
                    <li key={r.href}><Link href={r.href}><b>{r.title}</b><span className="d">{r.body}</span><span className="go" aria-hidden="true" /></Link></li>
                  ))}
                </ul>
              </div>
              <AccountDataActions />
              <AccountCancelAction subscriptions={cancelStatus.items} statusState={cancelStatus.state} />
            </div>
            <div className="space-y-6 min-w-0">
              <Suspense fallback={<SkeletonRows rows={5} label="Loading EU readiness" />}>
                <EuReadinessPanel email={account.state === "verified" ? account.email : null} />
              </Suspense>
              <ClientsSection />
            </div>
          </div>
        </section>

        <p className="cp-foot"><Link href="/dashboard">&larr; Back to your scans</Link></p>
      </div>
    </PanelShell>
  );
}
