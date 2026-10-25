/**
 * /support — the support agent as a page (Craig 2026-10-22: "a widget on
 * every page, a /support page, inside the dashboard, auto-replies to
 * inbound support@"). The conversation is the same component the widget
 * and the dashboard panel render (components/support/SupportConversation);
 * the address comes from the one definition (lib/site-url SUPPORT_EMAIL).
 */
import type { Metadata } from "next";
import { SupportConversation } from "../components/support/SupportConversation";
import { siteUrl, SUPPORT_EMAIL } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/support") },
  title: "Support — GateTest",
  description: "Ask GateTest's AI support assistant about scans, prices and policies, or reach a person by e-mail.",
};

export default function SupportPage() {
  return (
    <main className="max-w-3xl mx-auto px-4 sm:px-6 py-12 space-y-6">
      <header className="space-y-2">
        <h1 className="text-3xl font-bold">Support</h1>
        <p className="text-muted">
          Ask the AI support assistant below. It answers from GateTest&apos;s published prices, policies and product
          information, and when you are signed in, from your own account. It hands anything else, and anything
          involving money, to a person.
        </p>
        <p className="text-muted">
          You can also e-mail <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </p>
      </header>
      <section aria-label="Support assistant" className="card p-0 overflow-hidden">
        <SupportConversation variant="page" />
      </section>
      <p className="text-sm text-muted">
        Policies: <a className="underline" href="/legal/refunds">Refund &amp; Cancellation</a> ·{" "}
        <a className="underline" href="/legal/terms">Terms</a> · <a className="underline" href="/legal/privacy">Privacy</a>
      </p>
    </main>
  );
}
