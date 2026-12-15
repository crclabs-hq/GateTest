import Link from "next/link";
import "./home.css";
import "./home-lower.css";
import "./home-agency.css";
import "./home-flagship.css";
import { HeroScan, HeroInstall } from "./components/HeroScan";
import { HomeHero } from "./components/home/HomeHero";
import { HeroFakeFix } from "./components/HeroFakeFix";
import { HomeHeld } from "./components/home/HomeHeld";
import { HomeMarquee } from "./components/home/HomeMarquee";
import { HomeProof } from "./components/home/HomeProof";
import { HomeRun } from "./components/home/HomeRun";
import { HomeAnswers } from "./components/home/HomeAnswers";
import { HomeNumbers } from "./components/home/HomeNumbers";
import { HomeWhere } from "./components/home/HomeWhere";
import { Runs } from "./components/v2/Runs";
import { HomeCorpus } from "./components/home/HomeCorpus";
import { HomePricing } from "./components/home/HomePricing";
import { HomeCloser } from "./components/home/HomeCloser";
import { HomeProofBar } from "./components/home/HomeProofBar";
import { HomeProducts } from "./components/home/HomeProducts";
import { HomeCatches } from "./components/home/HomeCatches";
import { HomeHow } from "./components/home/HomeHow";
import { HomeReport } from "./components/home/HomeReport";
import { HomeProductShowcase } from "./components/home/HomeProductShowcase";
import { HomeHardwareLoops } from "./components/home/HomeHardwareLoops";
import { HomeComing } from "./components/home/HomeComing";
import { HomeTeam } from "./components/home/HomeTeam";
import { HomeEnterprise } from "./components/home/HomeEnterprise";
import { HomeFollow } from "./components/home/HomeFollow";
import { AtmosphereGroup } from "./components/visual/Atmosphere";
import { SceneFigures } from "./components/visual/SceneFigures";
import { CHECKS, QUICK_CHECKS, CORPUS_SIZE, MEASURED_ON, SCAN_SECONDS, proof } from "./components/home/home-data";

/**
 * Homepage, glossy finish (DESIGN.md; the approved draft of 2026-11-16, hero
 * option E). The scan form is the page's ONE primary action and sits in the
 * hero's lower band. Every figure is imported from a generated or measured
 * source: the NodeGoat scan from data/home-proof.json
 * (scripts/generate-home-proof.js), counts from site-stats.json, the corpus
 * from precision.json, prices from lib/checkout-tiers.ts behind the sales
 * gate (PaidOnly). Nothing on the page is typed that a file can say.
 *
 * Agency build 2026-11-24 (Craig: "100K agency architectural build").
 * Sections, in order: hero + scan form + the NodeGoat result, proof bar,
 * check names, products, wherever you are (first scan, team, organisation), held at the gate (the real scan), the finding
 * explained, what it catches, how it works, the real report, three answers,
 * run it yourself, where it runs (integrations), compare, numbers plate,
 * precision and questions, the enterprise band, coming next, follow the build, pricing (sales open only), closing band.
 * The sample report image of the approved draft is not
 * here: it is a design of a page that is not built and prints figures that
 * are not measured (no mock data, Craig 2026-11-16).
 */
export const metadata = { alternates: { canonical: "/" } };

export default function Home() {
  return (
    <main className="hm">
      <HomeHero scan={<HeroScan />} install={<HeroInstall />} />
      <HeroFakeFix />
      <HomeProofBar />
      <HomeProductShowcase />
      <HomeMarquee />
      <AtmosphereGroup variant="glow">
        <HomeProducts />
        <HomeTeam />
      </AtmosphereGroup>
      <SceneFigures
        scene="platform"
        heading="One gate in front of every commit."
        label="The gate in numbers"
        figures={[
          { value: CHECKS, label: "checks in one gate" },
          { value: QUICK_CHECKS, label: "run in the quick suite" },
          { value: "3", label: "answers on every report: passed, found, not checked" },
        ]}
      />
      <AtmosphereGroup variant="grid">
        <HomeHeld />
        <HomeProof />
        <HomeCatches />
        <HomeHow />
      </AtmosphereGroup>
      <AtmosphereGroup variant="streaks">
        <HomeReport />
        <HomeAnswers />
        <HomeRun />
        <HomeWhere>
          <Runs />
        </HomeWhere>
      </AtmosphereGroup>
      <HomeHardwareLoops />
      <HomeNumbers />
      <SceneFigures
        scene="security"
        side="start"
        heading="Measured on code we did not write."
        label="Measured precision"
        figures={[
          { value: CORPUS_SIZE, label: "public codebases in the precision corpus" },
          { value: `${SCAN_SECONDS} s`, label: `to scan ${proof.scan.files} files of a real repository, median of ${proof.scan.durationRuns} runs` },
        ]}
        note={<>Measured {MEASURED_ON}. See <Link href="/precision">how we measure</Link>.</>}
      />
      <AtmosphereGroup variant="contour">
        <HomeCorpus />
        <HomeEnterprise />
      </AtmosphereGroup>
      <AtmosphereGroup variant="glow">
        <HomeComing />
        <HomeFollow />
        <HomePricing />
      </AtmosphereGroup>
      <HomeCloser />
    </main>
  );
}
