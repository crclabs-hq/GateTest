import Link from "next/link";
import { CLI_QUICK_COMMAND } from "../../lib/distribution";
import { TOOL_COUNT } from "../../mcp/tools-data";
import { PaidOnly } from "../ScanCta";
import { tierPrice } from "../../lib/format-price";
import { NO_SLOP_TIER, buyPrice } from "../BuyLink";
import { APPLIANCE, ORG_PLANS, PACK_SUITES, priceLine, sku } from "../../lib/product-catalog";
import packCatalog from "../../data/pack-catalog.json";

/**
 * Full commercial product surface on the homepage: every card links to a real
 * route and every count/price is imported from the single catalog behind PaidOnly.
 */
export function HomeProducts() {
  const ddSingle = sku("tech-dd-license");
  const ddBundle = sku("ma-bundle");
  const agencyWp = sku("agency-wp");
  const cards: { id: string; title: string; text: string; href: string; cta: string; mono?: string; price?: string }[] = [
    { id: "scans", title: "Repository & Live-Site Audits", text: "Quick, Full, Scan + Fix, Forensic, Live Web and WordPress audits. Start with a free scan of any public repository or URL.", href: "/product", cta: "Explore all products", price: `Quick ${tierPrice("quick")}, Full ${tierPrice("full")}, Scan + Fix ${tierPrice("scan_fix")}, Forensic ${tierPrice("nuclear")}, Web ${tierPrice("web_scan")}` },
    { id: "continuous", title: "Org-Wide Continuous Gate", text: "Starter, Growth, Scale and Enterprise plans governing every push and PR across every repository under your organisation.", href: "/product#org-plans", cta: "See org plans", price: `${ORG_PLANS.map((p) => `${p.name} ${priceLine(p)}`).join(" · ")}` },
    { id: "packs", title: `${packCatalog.packs.length} Offline Audit Packs`, text: `Zero-egress compliance, cloud IaC, polyglot AppSec, AI risk and WordPress suites (${PACK_SUITES.map((s) => s.name).join(", ")}).`, href: "/packs", cta: "Browse audit packs", price: PACK_SUITES.map((s) => `${s.name} ${priceLine(s)}`).join(" · ") },
    { id: "no-slop", title: "No-Slop & Fake-Fix Gate", text: "Stops skipped tests, weakened assertions, empty catches and AI filler before they merge. Deterministic diff gate.", href: "/no-slop", cta: "See the rules", price: `${buyPrice(NO_SLOP_TIER).replace("/mo", "")} a month per organisation` },
    { id: "mcp", title: "Local & Hosted MCP Server", text: `${TOOL_COUNT} deterministic tools letting AI coding agents scan, explain, fix and verify diffs before opening a PR.`, href: "/mcp", cta: "Add to your editor", price: `Free locally (--offline). Hosted, ${tierPrice("mcp")}` },
    { id: "ma", title: "M&A Technical Due Diligence", text: "Transitive copyleft license paths, CycloneDX SBOM & AIBOM, reachable CVEs, legal data room manifest and board brief.", href: "/product#org-plans", cta: "Inspect M&A packs", price: `${ddSingle.name}: ${priceLine(ddSingle)} · Bundle ${priceLine(ddBundle)}` },
    { id: "wp", title: "WordPress Health & Plugin Cert", text: "Live-URL WordPress probes, wp-config hardening, plugin CVE audits, and pre-deploy / WordPress.org release certification.", href: "/wp", cta: "Explore WordPress", price: `Live audit ${tierPrice("wp_health")} · ${agencyWp.name} Suite ${priceLine(agencyWp)}` },
    { id: "signed", title: "Signed Reports & Offline CLI", text: "Cryptographically signed JSON provenance, OWASP Top 10 & CIS v8 compliance packs, and offline verification anywhere.", href: "/product/signed-reports", cta: "See signed reports", mono: `${CLI_QUICK_COMMAND} --offline` },
    { id: "appliance", title: APPLIANCE.name, text: "Dedicated air-gapped GateTest deployment running entirely inside your own infrastructure with zero egress and signed merge attestations.", href: "/enterprise", cta: "Explore Sovereign Appliance", price: priceLine(APPLIANCE) },
  ];
  return (
    <section id="products" className="hm-section hm-prod" aria-labelledby="hm-prod-h">
      <div className="hm-in">
        <h2 id="hm-prod-h" className="hm-h2 hm-h2-wide">One engine. The entire enterprise verification platform.</h2>
        <p className="hm-lede">Every product we ship today — from free offline CLI scans to {packCatalog.packs.length} specialized audit packs, M&amp;A due diligence, and air-gapped Sovereign Appliances.</p>
        <ul className="hm-prod-grid">
          {cards.map((c) => (
            <li key={c.id} id={c.id} className="hm-plate hm-prod-card">
              <h3><Link href={c.href}>{c.title}</Link></h3>
              <p>{c.text}</p>
              {c.mono && <code>{c.mono}</code>}
              {c.price && <PaidOnly><p className="hm-prod-price">{c.price}</p></PaidOnly>}
              <span className="hm-prod-cta" aria-hidden="true">{c.cta}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
