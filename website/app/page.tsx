import "./home.css";
import "./home-lower.css";
import { HeroScan, HeroInstall } from "./components/HeroScan";
import { HomeHero } from "./components/home/HomeHero";
import { HomeHeld } from "./components/home/HomeHeld";
import { HomeMarquee } from "./components/home/HomeMarquee";
import { HomeProof } from "./components/home/HomeProof";
import { HomeRun } from "./components/home/HomeRun";
import { HomeAnswers } from "./components/home/HomeAnswers";
import { HomeNumbers } from "./components/home/HomeNumbers";
import { HomeWho } from "./components/home/HomeWho";
import { HomeWhere } from "./components/home/HomeWhere";
import { Runs } from "./preview/_components/Runs";
import { HomeCorpus } from "./components/home/HomeCorpus";
import { HomePricing } from "./components/home/HomePricing";
import { HomeCloser } from "./components/home/HomeCloser";

/**
 * Homepage, glossy finish (DESIGN.md; the approved draft of 2026-11-16, hero
 * option E). The scan form is the page's ONE primary action and sits in the
 * hero's lower band. Every figure is imported from a generated or measured
 * source: the NodeGoat scan from data/home-proof.json
 * (scripts/generate-home-proof.js), counts from site-stats.json, the corpus
 * from precision.json, prices from lib/checkout-tiers.ts behind the sales
 * gate (PaidOnly). Nothing on the page is typed that a file can say.
 *
 * Sections, in order: hero + scan form, held at the gate (the real scan),
 * check names, the finding explained, run it yourself, three answers,
 * numbers plate, audiences, where it runs (the surfaces table, kept),
 * precision and questions, pricing (sales open only), closing band. The sample report image of the approved draft is not
 * here: it is a design of a page that is not built and prints figures that
 * are not measured (no mock data, Craig 2026-11-16).
 */
export const metadata = { alternates: { canonical: "/" } };

export default function Home() {
  return (
    <main className="hm">
      <HomeHero scan={<HeroScan />} install={<HeroInstall />} />
      <HomeHeld />
      <HomeMarquee />
      <HomeProof />
      <HomeRun />
      <HomeAnswers />
      <HomeNumbers />
      <HomeWho />
      <HomeWhere>
        <Runs />
      </HomeWhere>
      <HomeCorpus />
      <HomePricing />
      <HomeCloser />
    </main>
  );
}
