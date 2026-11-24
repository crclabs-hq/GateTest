/**
 * /support — the support agent as a page (Craig 2026-10-22: "a widget on
 * every page, a /support page, inside the dashboard, auto-replies to
 * inbound support@"). The conversation is the same component the widget
 * and the dashboard panel render (components/support/SupportConversation);
 * the address comes from the one definition (lib/site-url SUPPORT_EMAIL).
 * What the header says the assistant can do follows the mode the chat
 * reports (components/support/SupportScope, lib/support/client pageScope).
 * The page uses the standard shell (PageHero + Section, the v2 column) like
 * every other route; <main> is w-full because mx-auto in the layout's flex
 * column would otherwise size it fit-content, floored at its widest child's
 * min-content.
 */
import Link from "next/link";
import { SupportConversation } from "../components/support/SupportConversation";
import { SupportScope } from "../components/support/SupportScope";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { contentMetadata } from "../lib/seo/schema";

export const metadata = contentMetadata({
  title: "Support — GateTest",
  description: "Ask GateTest's AI support assistant about scans, prices and policies, or reach a person by e-mail.",
  path: "/support",
});

export default function SupportPage() {
  return (
    <main className="w-full">
      <PageHero
        eyebrow="Support"
        title="Ask a question, get an answer"
        lede={
          <>
            The assistant answers from the product&rsquo;s own facts. You can also e-mail{" "}
            <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> and a person will reply.
          </>
        }
      />
      <Section>
        <SupportScope className="mb-4 text-muted" />
        <section aria-label="Support assistant" className="card p-0 overflow-hidden">
          <SupportConversation variant="page" />
        </section>
        <p className="mt-6 text-sm text-muted">
          Policies: <Link className="underline" href="/legal/refunds">Refund &amp; Cancellation</Link> ·{" "}
          <Link className="underline" href="/legal/terms">Terms</Link> · <Link className="underline" href="/legal/privacy">Privacy</Link> ·{" "}
          <Link className="underline" href="/legal">All policies</Link>
        </p>
      </Section>
    </main>
  );
}
