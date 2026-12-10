import type { Metadata } from "next";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { MarketingPage, Block } from "../../components/marketing/MarketingPage";
import prices from "../../data/competitor-prices.json";
import { Calculator } from "./Calculator";

const TITLE = "Cost and noise calculator: what the tools you run cost your team";
const DESC = "Enter your team size and see the annual list price of the incumbent tool categories next to GateTest's flat organisation price, with every price sourced and dated and the noise measured on third-party code.";

export const metadata: Metadata = withDefaultOgImage({
  title: TITLE,
  description: DESC,
  alternates: { canonical: "/compare/calculator" },
  openGraph: { title: TITLE, description: DESC, url: "/compare/calculator", siteName: "GateTest", type: "website" },
});

export default function CostCalculatorPage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "Compare", path: "/compare" }, { name: "Cost calculator" }]}
      hero={{
        badge: "Calculator",
        title: "What your current tools cost per year, next to one flat price.",
        lede: `List prices as of ${prices.asOf}, each with its source. GateTest is priced per organisation, so its cost does not move with team size.`,
        audience: "engineering leads comparing the cost and noise of the scanners they already pay for.",
      }}
      proof={false}
      closing={{ title: "Check the noise on your own repository.", buy: false }}
    >
      <Block title="Your team" lede="Change the number of people who commit code. Nothing is sent anywhere; the sum runs in your browser.">
        <Calculator />
      </Block>
      <Block title="How to read this">
        <p className="mk-prose">
          Prices are public list prices, not quotes: real deals are often discounted, and a plan we could not price at your team size says so instead of guessing. GateTest prices are the approved plan and are not live yet. The noise figure comes from our nightly precision run on pinned third-party repositories, published at /precision.
        </p>
      </Block>
    </MarketingPage>
  );
}
