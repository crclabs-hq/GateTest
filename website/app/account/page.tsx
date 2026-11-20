import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { CUSTOMER_COOKIE_NAME, verifyCustomerSession } from "@/app/lib/customer-session";
import { PASSWORD_AUTH_ENABLED } from "@/app/lib/auth-features";
import { siteUrl } from "@/app/lib/site-url";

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
  const secret = process.env.SESSION_SECRET || "";
  const cookieStore = await cookies();
  const session = secret ? verifyCustomerSession(cookieStore.get(CUSTOMER_COOKIE_NAME)?.value, secret) : null;
  if (!session) redirect("/login?next=%2Faccount");

  const rows: Row[] = [
    { href: "/account/notifications", title: "Notification settings", body: "Choose whether GateTest e-mails you about new releases." },
    ...(PASSWORD_AUTH_ENABLED
      ? [{ href: "/account/password", title: "Change password", body: "Set a new password for e-mail sign-in." }]
      : []),
    { href: "/billing", title: "Subscription and billing", body: "Update a card or cancel. A secure link is e-mailed to the address used at checkout." },
    { href: "/dashboard/usage", title: "Usage", body: "What your account has used, by day." },
  ];

  return (
    <div className="flex-1 bg-background px-6 py-12 sm:py-16">
      <div className="max-w-4xl mx-auto">
        <div className="mb-8">
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-foreground">Account settings</h1>
          <p className="text-sm text-muted">
            Signed in as <span className="font-mono font-medium">{session.u}</span>
            {session.e ? <> · {session.e}</> : null}
          </p>
        </div>
        <ul className="grid sm:grid-cols-2 gap-4">
          {rows.map((r) => (
            <li key={r.href}>
              <Link href={r.href} className="card block h-full p-5 hover:border-accent/50 transition-colors">
                <span className="block text-sm font-semibold text-foreground">{r.title}</span>
                <span className="block text-xs text-muted mt-1">{r.body}</span>
              </Link>
            </li>
          ))}
        </ul>
        <p className="mt-8 text-sm">
          <Link href="/dashboard" className="text-muted hover:text-foreground">&larr; Back to your scans</Link>
        </p>
      </div>
    </div>
  );
}
