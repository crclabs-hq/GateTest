import Link from "next/link";
import { tierPrice } from "@/app/lib/format-price";
import { PaidOnly } from "@/app/components/ScanCta";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { ListVisual } from "../components/marketing/visuals";
import siteStats from "../data/site-stats.json";
import { PLATFORM_NAME, PLATFORM_HOST, PLATFORM_SITE_URL } from "../lib/platform-config";
import { siteUrl } from "@/app/lib/site-url";

// gatetest.io/stack — "One team, three products" page.

export const metadata = {
  alternates: { canonical: siteUrl("/stack") },
  title: `One team, three products — GateTest · Merjax · ${PLATFORM_NAME}`,
  description:
    `GateTest audits your code and your site. Merjax hosts your git. ${PLATFORM_NAME} tells you when something breaks. All built by the same team. Use whichever solves your problem.`,
};

export default function StackPage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "How the stack fits" }]}
      hero={{
        scene: "platform",
        title: `GateTest gates it. Merjax hosts it. ${PLATFORM_NAME} runs it.`,
        lede: "Three independent products from one team. Each solves a different piece of running real software without losing sleep, and each works on its own.",
        audience: "teams who want the gate, the git host or the platform, and do not want to adopt all three to get one.",
        secondary: { label: "Visit Merjax", href: "https://merjax.com" },
        visual: (
          <ListVisual
            title="Three products, three jobs"
            rows={STEPS.map((x, n) => ({ label: `0${n + 1}`, note: `${x.name}. ${x.does}` }))}
            caption="Each product is complete without the other two."
          />
        ),
      }}
      proof={{
        figures: [
          { value: siteStats.modules.total, label: "modules in the GateTest gate" },
          { value: "3", label: "independent products, each usable alone" },
          { value: "3", label: "answers on every GateTest report: passed, found, not checked" },
        ],
      }}
      faq={[
        { q: "Do I need all three products?", a: "No. Use GateTest without ever signing up for Merjax, and the platform without ever touching GateTest. The choice stays yours." },
        { q: "Is there one login across them?", a: `Not yet. There is no single login or shared console across GateTest, Merjax and ${PLATFORM_NAME}. Each keeps its own sign-in, dashboard and bill today.` },
        { q: "Does GateTest scan Merjax repositories?", a: "Yes. A push to a Merjax repository lands on the same queue GateTest scans from for GitHub, so the same checks run on the diff wherever the code lives." },
      ]}
      closing={{ title: "Start with the gate.", body: "Run the free scan on a public repository. No signup, and no other product required.", secondary: { label: "Visit Merjax", href: "https://merjax.com" } }}
    >
      <Block title="Use whichever solves your problem" lede="Every product below is complete without the other two.">
        <div className="mk-grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))" }}>
          {PRODUCTS.map((p) => (
            <div key={p.name} className="mk-glass mk-card">
              <span className="mk-mono">{p.badge}</span>
              <h3>{p.heading}</h3>
              <p style={{ color: "var(--ink)", marginBottom: 10 }}>{p.tagline}</p>
              <p>{p.body}</p>
              {p.paidLine && <PaidOnly><p style={{ marginTop: 12 }}>{p.paidLine}</p></PaidOnly>}
              {p.notes.map((note) => <p key={note} style={{ marginTop: 12 }}>{note}</p>)}
              <p style={{ marginTop: 16 }}>
                {p.external ? (
                  <a href={p.href} target="_blank" rel="noopener noreferrer" style={{ color: "var(--sky)" }}>{p.cta}</a>
                ) : (
                  <Link href={p.href} style={{ color: "var(--sky)" }}>{p.cta}</Link>
                )}
              </p>
            </div>
          ))}
        </div>
      </Block>

      <Block title="Why three products instead of one big one">
        <div className="mk-prose">
          <p>We could have built one mega-product. We didn&apos;t, because no real customer wants a mega-product. They want <b>the tool that solves the problem they have right now</b>, and they want to be able to drop it for a different tool tomorrow without unsubscribing from anything.</p>
          <p>So we built three small products that share a philosophy but not a billing surface. Use GateTest without ever signing up for Merjax. Use {PLATFORM_NAME} without ever touching GateTest. Or use all three.</p>
          <p>The shared philosophy: <b>pay-per-use where it works, no subscription pressure, and explicit about what each tool does and does not do.</b></p>
        </div>
      </Block>

      <Block title="Better together (optional)">
        <div className="mk-glass mk-feat" data-cols="3">
          <div>
            <h3>Add GateTest to Merjax</h3>
            <p>A push to a Merjax repo lands on the same Signal Bus queue GateTest already scans from for GitHub: the same checks on the diff, wherever the code lives.</p>
          </div>
          <div>
            <h3>Add GateTest to {PLATFORM_NAME}</h3>
            <p>GateTest checks the change before it is pushed; {PLATFORM_NAME}&apos;s gate checks the release before it goes live. A bad change is stopped at the first door, with the same verdict you would have seen at the second.</p>
          </div>
          <div>
            <h3>All three</h3>
            <p>Two independent gates, one on the diff and one on the deploy, from one team, in front of a git host built for the same agents writing the code.</p>
          </div>
        </div>
        <p className="mk-src">Not built yet: there is no single login or shared console across GateTest, Merjax and {PLATFORM_NAME}. Each keeps its own sign-in, its own dashboard and its own bill today.</p>
      </Block>
    </MarketingPage>
  );
}

// The avatar is derived from the product's own name, never typed from memory.
const MERJAX_NAME = "Merjax";
const avatarInitials = (name: string): string => name.slice(0, 2);

const PRODUCTS = [
  {
    name: "GateTest",
    badge: "G",
    heading: <>GateTest</>,
    tagline: "CI quality gate for AI-written code.",
    body: `Scans your repository or your live URL with the same ${siteStats.modules.total}-module engine: security, performance, accessibility, SEO, supply chain and AI safety. Fails the job only on findings outside your committed baseline.`,
    paidLine: `From ${tierPrice("quick")} per scan. Per-scan tiers need no subscription.`,
    notes: ["Runs on GitHub or any CI you already use."],
    href: "/playground",
    cta: "Scan a repo free",
    external: false,
  },
  {
    name: MERJAX_NAME,
    badge: avatarInitials(MERJAX_NAME),
    heading: <>{MERJAX_NAME} <span style={{ fontWeight: 400, fontSize: 14, color: "var(--ink-2)" }}>(formerly Gluecron)</span></>, // retired-ok: factual rename note ("formerly Gluecron")
    tagline: "Git hosting with the gate on every push.",
    body: "A git host built for agents. Its own CI gate runs on every push, with nothing external required.",
    paidLine: null,
    notes: [],
    href: "https://merjax.com",
    cta: "Visit Merjax",
    external: true,
  },
  {
    name: PLATFORM_NAME,
    badge: avatarInitials(PLATFORM_NAME),
    heading: <>{PLATFORM_NAME}</>,
    tagline: "The developer platform for the next decade.",
    body: `Deploy your services and scheduled jobs, run managed Postgres, send email, and register and serve your domains from one dashboard, on infrastructure ${PLATFORM_NAME} owns and operates. One bill, one place.`,
    paidLine: null,
    notes: [
      `Its plans and prices are set on ${PLATFORM_HOST}, not here.`,
      "A new release has to answer its health check before any traffic moves to it, and the last good release keeps serving until it does.",
    ],
    href: PLATFORM_SITE_URL,
    cta: `Visit ${PLATFORM_NAME}`,
    external: true,
  },
];

const STEPS = [
  { name: "GateTest gates it", does: `${siteStats.modules.total} modules on every push. Failing scans block the merge; paid tiers open the fix PR.` },
  { name: "Merjax hosts it", does: "A git host built for AI agents — repos, branches, PRs and webhooks the way an agent expects them." },
  { name: `${PLATFORM_NAME} runs it`, does: "Scheduled jobs and background work at the edge, with zero infrastructure to manage." },
];
