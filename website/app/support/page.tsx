/**
 * /support — the support agent as a page (Craig 2026-10-22: "a widget on
 * every page, a /support page, inside the dashboard, auto-replies to
 * inbound support@"). The conversation is the same component the widget
 * and the dashboard panel render (components/support/SupportConversation);
 * the address comes from the one definition (lib/site-url SUPPORT_EMAIL).
 * What the header says the assistant can do follows the mode the chat
 * reports (components/support/SupportScope, lib/support/client pageScope).
 * <main> is w-full: mx-auto in the layout's flex column would otherwise
 * size it fit-content, floored at its widest child's min-content.
 */
import type { Metadata } from "next";
import { SupportConversation } from "../components/support/SupportConversation";
import { SupportScope } from "../components/support/SupportScope";
import { siteUrl, SUPPORT_EMAIL } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/support") },
  title: "Support — GateTest",
  description: "Ask GateTest's AI support assistant about scans, prices and policies, or reach a person by e-mail.",
};

export default function SupportPage() {
  return (
    <main className="w-full max-w-3xl mx-auto px-4 sm:px-6 py-12 space-y-6">
      <div className="space-y-2">
        <h1 className="text-3xl font-bold">Support</h1>
        <SupportScope className="text-muted" />
        <p className="text-muted">
          You can also e-mail <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </p>
      </div>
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
