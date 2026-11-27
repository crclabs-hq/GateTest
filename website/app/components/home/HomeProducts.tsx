import Link from "next/link";
import { CLI_QUICK_COMMAND } from "../../lib/distribution";
import { TOOL_COUNT } from "../../mcp/tools-data";
import { PaidOnly } from "../ScanCta";
import { tierPrice } from "../../lib/format-price";
import { NO_SLOP_TIER, buyPrice } from "../BuyLink";

/**
 * "One gate, six ways to use it": the products, each card ONE link to a real
 * route (the title is the link; its ::after covers the card). Counts are
 * imported (the MCP tool count from mcp/tools-data). A card that is also a
 * paid product carries its price line inside PaidOnly, from the one tier
 * definition (lib/checkout-tiers.ts) and the No-Slop Gate's own product file,
 * so the line shows only while the server switch says sales are open and a
 * closed page shows no price and no "$".
 */
export function HomeProducts() {
  const cards: { id: string; title: string; text: string; href: string; cta: string; mono?: string; price?: string }[] = [
    { id: "scans", title: "Scans", text: "Quick, Full, Scan and Fix, Forensic. Pick the depth, and start with a free scan of any public repository.", href: "/playground", cta: "Scan free", price: `Quick ${tierPrice("quick")}, Full ${tierPrice("full")}, Scan + Fix ${tierPrice("scan_fix")}, Forensic ${tierPrice("nuclear")}, per scan` },
    { id: "continuous", title: "Continuous", text: "A gate on every push and pull request, across every repository under your organisation.", href: "/github/setup", cta: "Set up the GitHub App", price: `${tierPrice("continuous").replace("/mo", "")} a month for every repository in the organisation` },
    { id: "no-slop", title: "No-Slop Gate", text: "Stops empty stubs, fake success and filler before they merge. Built for code an AI wrote.", href: "/no-slop", cta: "See the rules", price: `${buyPrice(NO_SLOP_TIER).replace("/mo", "")} a month per organisation` },
    { id: "mcp", title: "MCP server", text: `${TOOL_COUNT} tools that let your AI agent scan, explain, fix and verify its own work.`, href: "/mcp", cta: "Add it to your agent", price: `Free on your machine. Hosted, ${tierPrice("mcp").replace("/mo", "")} a month` },
    { id: "cli", title: "CLI", text: "One command on your machine or in any pipeline. Free to run yourself, and it runs offline.", href: "/developers", cta: "Read the docs", mono: CLI_QUICK_COMMAND },
    { id: "signed", title: "Signed reports", text: "Every JSON report carries its provenance and a signature, so anyone can check it was not edited.", href: "/developers", cta: "Verify a report", mono: "gatetest verify-report <file>" },
  ];
  return (
    <section id="products" className="hm-section hm-prod" aria-labelledby="hm-prod-h">
      <div className="hm-in">
        <h2 id="hm-prod-h" className="hm-h2">One gate. Six ways to use it.</h2>
        <p className="hm-lede">Run it free on your own machine, or let it gate every pull request.</p>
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
