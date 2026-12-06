import type { ReactNode } from "react";
import Link from "next/link";
import { FREE_SCAN_HREF, FREE_SCAN_LABEL, PaidOnly } from "@/app/components/ScanCta";
import { BuyLink } from "@/app/components/BuyLink";
import { TIERS } from "@/app/lib/checkout-tiers";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { CORPUS_SIZE } from "../home/home-data";
import { MarketingPage, Block, type Qa } from "./MarketingPage";

/**
 * The one template for /compare/<tool>. Fairness rules, enforced by the
 * shape of the data:
 *  - every statement about the OTHER tool carries `src`, a vendor
 *    documentation URL that was read for it. A statement with no readable
 *    source is not on the page.
 *  - GateTest-side statements are facts about this repository's engine and
 *    site; they carry no competitor negative.
 *  - the page says where the other tool leads and when to use both.
 *  - on-sale state: the pricing block lists GateTest's own tiers, from the
 *    tier table behind PaidOnly. A competitor's price is never stated here.
 */
const OUR_TIERS = ["quick", "full", "scan_fix", "nuclear", "continuous"] as const;
export interface Source { label: string; url: string }
interface Lead { text: string; src: Source }
interface Row { topic: string; them: string; themSrc?: Source; us: ReactNode }

export interface CompareData {
  slug: string;
  name: string;
  /** What the tool is, in the vendor's own terms. */
  what: string;
  whatSrc: Source;
  /** Where the other tool is the better choice. */
  leads: Lead[];
  rows: Row[];
  /** When to run both. */
  both: string;
  faq: Qa[];
}

function SrcLink({ s }: { s: Source }) {
  return <a href={s.url} target="_blank" rel="noopener noreferrer">{s.label}</a>;
}

const GATETEST_POINTS = [
  { title: `${TOTAL_MODULES} checks in one gate`, body: "Security, supply chain, accessibility, performance, infrastructure and AI-written-code checks run in one scan and land in one report." },
  { title: "Three answers, never a silent pass", body: "Every module reports passed, found or not checked. A check that could not run says so, with the reason." },
  { title: "Measured on code we did not write", body: `Rule precision is published against ${CORPUS_SIZE} third-party repositories, bad numbers included, at /precision.` },
  { title: "Free to try, runs where you run CI", body: "Scan a public repository with no signup, or run the CLI in your own terminal or CI. SARIF output feeds other tools." },
];

export function ComparePage({ data, children }: { data: CompareData; children?: ReactNode }) {
  const { name } = data;
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "Compare", path: "/compare" }, { name: `vs ${name}` }]}
      hero={{
        scene: "product",
        badge: "Comparison",
        title: `GateTest and ${name}: where each one fits.`,
        lede: `${name} is ${data.what} GateTest is one gate of ${TOTAL_MODULES} checks that reports what passed, what was found and what could not be checked.`,
        audience: `teams deciding whether to add GateTest next to ${name}, or in its place.`,
        primary: { label: FREE_SCAN_LABEL, href: FREE_SCAN_HREF },
        secondary: { label: `See all ${TOTAL_MODULES} modules`, href: "/modules" },
        buy: { tier: "full", label: "Buy a Full Scan" },
        visual: (
          <figure className="mk-visual" style={{ margin: 0 }}>
            <div className="mk-glass mk-feat" data-cols="2">
              <div>
                <h3>{name}</h3>
                <p>{name} is {data.what}</p>
                <p className="mk-src">Source: <SrcLink s={data.whatSrc} /></p>
              </div>
              <div>
                <h3>GateTest</h3>
                <p>One gate of {TOTAL_MODULES} checks. Reports passed, found and not checked, and opens a fix pull request on the fix tiers.</p>
                <p className="mk-src">Source: <Link href="/modules">the module catalogue</Link></p>
              </div>
            </div>
            <figcaption className="mk-cap">Statements about {name} link to its own documentation.</figcaption>
          </figure>
        ),
      }}
      proof={false}
      features={{ title: "What GateTest brings", items: GATETEST_POINTS, cols: 2 }}
      faq={data.faq}
      closing={{ title: "Try it on a repository you know.", body: `Run the free scan, then compare the report with what ${name} says about the same code.` }}
    >
      {data.leads.length > 0 && (
      <Block title={`Where ${name} leads`} lede="Said first, because it is true.">
        <div className="mk-glass mk-feat" data-cols={data.leads.length === 3 ? "3" : "2"}>
          {data.leads.map((l) => (
            <div key={l.text}>
              <p>{l.text}</p>
              <p className="mk-src">Source: <SrcLink s={l.src} /></p>
            </div>
          ))}
        </div>
      </Block>
      )}

      <Block title="Side by side" lede="Only rows we can source on the other side. No ticks and crosses.">
        <div className="mk-glass mk-tbl-wrap" role="region" tabIndex={0} aria-label={`GateTest and ${name} side by side`}>
          <table className="mk-tbl">
            <thead><tr><th scope="col">Topic</th><th scope="col">{name}</th><th scope="col">GateTest</th></tr></thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.topic}>
                  <th scope="row" style={{ fontWeight: 500 }}>{r.topic}</th>
                  <td>{r.them}{r.themSrc && <> <span className="mk-src"><SrcLink s={r.themSrc} /></span></>}</td>
                  <td>{r.us}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Block>

      <Block title={`Using both`}>
        <p className="mk-prose">{data.both}</p>
      </Block>

      <PaidOnly>
        <Block title="What GateTest costs" lede="Per scan, not per seat. One-time scans are charged once at checkout and never auto-renew. Continuous is a monthly plan for every repository in your organisation.">
          <ul className="mk-glass mk-feat" data-cols="3" aria-label="GateTest plans">
            {OUR_TIERS.map((key) => (
              <li key={key} style={{ listStyle: "none" }}>
                <h3>{TIERS[key].name}</h3>
                <p><BuyLink tier={key} label={`Buy ${TIERS[key].name}`} className="mk-more" /></p>
              </li>
            ))}
          </ul>
        </Block>
      </PaidOnly>

      {children && <div className="mk-in" style={{ marginTop: 40 }}>{children}</div>}
    </MarketingPage>
  );
}
