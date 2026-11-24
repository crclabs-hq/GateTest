/**
 * Which tiers actually run a module — derived, never typed.
 *
 * Tier prices come from checkout-tiers.ts (the Stripe source of truth),
 * suite membership from the engine's config via module-suites.js, and the
 * hosted-execution exclusions from legal/_facts.js (drift-tested against
 * cli-engine-runner.js). The page used to promise every module on "Full
 * ($99)"; a customer buying Full for mutation testing or the live crawler
 * would not have got it.
 */
import { TIERS } from "@/app/lib/checkout-tiers";
import { HOSTED_QUICK_TIER_MODULES } from "@/app/lib/module-count";
import { suitesForModule } from "@/app/lib/module-suites";
import { HOSTED_UNSAFE_MODULES } from "@/app/legal/_facts";
// The licensed-module facts have one home each: which modules need an entitlement
// (src/core/licensed-modules.js, via licensed-entitlement.js), which hosted tiers
// grant it (ENTITLED_TIERS) and the monthly key price (no-slop-gate-product.js).
import { LICENSED_MODULE_IDS, ENTITLED_TIERS } from "@/app/lib/licensed-entitlement";
import { NO_SLOP_GATE_NAME, NO_SLOP_GATE_USD_PER_MONTH } from "@/app/lib/no-slop-gate-product";

type Availability = {
  kind: "licensed" | "quick" | "full" | "forensic" | "action" | "live" | "none" | "unknown";
  /** Answers "which tiers include this module?" */
  tiers: string;
  /** Bold lead for the coverage bullet. */
  lead: string;
  /** How to run it from the free local CLI. */
  cli: string;
  /** schema.org Offer, or null when nothing purchasable runs it. */
  offer: { price: string; description: string } | null;
};

const usd = (t: keyof typeof TIERS) => `$${TIERS[t].priceInCents / 100}`;
const QUICK_TIER_MODULES = TIERS.quick.modules.split(",").map((s) => s.trim());

/**
 * Live-URL modules that need a real driven browser (Chromium). The
 * hosted /web and /wp scans run on a serverless request with no browser; the
 * worker tier that would run these has not shipped, so today they run only
 * where the CLI or the GitHub Action can start Chromium. Mirrors the
 * "(needs ... worker)" annotations on the `web` suite in src/core/config.js.
 */
const BROWSER_MODULES = [
  "runtimeErrors",
  "explorer",
  "visualRegression",
  "interactiveElements",
  "performanceBudget",
  "mobileRendering",
  "formTesting",
  "consoleErrors",
  "designSystemCompliance",
  "crossBrowser",
];

/**
 * Prices are a paid prompt: while sales are not open a page names no price
 * ("Full ($99), Scan + Fix ($199)" reads "Full, Scan + Fix"). One strip, so the
 * priced and unpriced wording can never drift apart.
 */
export function withoutPrices(a: Availability): Availability {
  const strip = (x: string) => x.replace(/ \(\$[\d.]+(?:\/mo per org| full report)?\)/g, "");
  return { ...a, tiers: strip(a.tiers), offer: null };
}

export function availabilityFor(name: string, pretty: string, totalModules: number, priced = true): Availability {
  const a = availabilityPriced(name, pretty, totalModules);
  return priced ? a : withoutPrices(a);
}

function availabilityPriced(name: string, pretty: string, totalModules: number): Availability {
  const suites = suitesForModule(name);
  if (LICENSED_MODULE_IDS.includes(name)) return licensedAvailability(name, pretty);
  const repoCli = `gatetest --module ${name}`;
  const fullOffer = { price: String(TIERS.full.priceInCents / 100), description: `Full Scan — every applicable module of ${totalModules}, including ${pretty}` };

  if (suites === null) {
    return {
      kind: "unknown",
      tiers: `Full (${usd("full")}), Scan + Fix (${usd("scan_fix")}) and Forensic (${usd("nuclear")}) run every module that applies to a repository; the Quick tier (${usd("quick")}) runs ${HOSTED_QUICK_TIER_MODULES}.`,
      lead: "Runs on the repository tiers.",
      cli: repoCli,
      offer: fullOffer,
    };
  }
  if (QUICK_TIER_MODULES.includes(name)) {
    return {
      kind: "quick",
      tiers: `Every repository tier — Quick (${usd("quick")}), Full (${usd("full")}), Scan + Fix (${usd("scan_fix")}) and Forensic (${usd("nuclear")}). It is one of the ${HOSTED_QUICK_TIER_MODULES} modules the Quick tier runs.`,
      lead: "Runs on every tier, including Quick.",
      cli: repoCli,
      offer: { price: String(TIERS.quick.priceInCents / 100), description: `Quick Scan — ${HOSTED_QUICK_TIER_MODULES} modules including ${pretty}` },
    };
  }
  const inFull = suites.includes("full");
  const inNuclear = suites.includes("nuclear");
  const inWeb = suites.includes("web");
  const inWp = suites.includes("wp");
  const liveNote = inWeb || inWp
    ? ` It also runs in the live-URL scanners — the website scan (${usd("web_scan")} full report)${inWp ? ` and the WordPress health check (${usd("wp_health")})` : ""}.`
    : "";

  if (HOSTED_UNSAFE_MODULES.includes(name)) {
    return {
      kind: "action",
      tiers: `The CLI and the GitHub Action. It executes your project (tests, a linter toolchain or a headless browser), so the hosted website scan never runs it on our servers — no website tier includes it.${inNuclear && !inFull ? " On the Action it belongs to the Forensic (nuclear) suite." : ""}`,
      lead: "Runs where your CI runs.",
      cli: repoCli,
      offer: null,
    };
  }
  if (inFull) {
    return {
      kind: "full",
      tiers: `Full (${usd("full")}), Scan + Fix (${usd("scan_fix")}) and Forensic (${usd("nuclear")}) — every repository tier except Quick (${usd("quick")}), which runs only ${HOSTED_QUICK_TIER_MODULES} modules.${liveNote}`,
      lead: "Runs on every Full scan and above.",
      cli: repoCli,
      offer: fullOffer,
    };
  }
  if (inNuclear) {
    return {
      kind: "forensic",
      tiers: `Forensic (${usd("nuclear")}) only — it is part of the deeper Forensic suite. Full and Scan + Fix do not run it.${liveNote}`,
      lead: "Forensic tier only.",
      cli: repoCli,
      offer: { price: String(TIERS.nuclear.priceInCents / 100), description: `Forensic Scan — the deeper Forensic suite, including ${pretty}` },
    };
  }
  if (inWeb || inWp) {
    const tier = inWeb ? "web_scan" : "wp_health";
    if (BROWSER_MODULES.includes(name)) {
      return {
        kind: "live",
        tiers: `The CLI and the GitHub Action, against a live URL. It needs a real browser, and the hosted website scan (${usd("web_scan")} full report) does not have one yet — the hosted report marks this check as not run rather than pretending; it lights up there when the browser worker ships.`,
        lead: "Runs against a live URL where a browser is available.",
        cli: `gatetest --crawl https://your-site.example --module ${name}`,
        offer: null,
      };
    }
    return {
      kind: "live",
      tiers: `The live-URL scanners, not the repository tiers: the website scan (${usd("web_scan")} full report)${inWp ? ` and the WordPress health check (${usd("wp_health")})` : ""}. It probes a running site, so it needs a URL rather than a repo.`,
      lead: "Runs against a live URL.",
      cli: `gatetest --crawl https://your-site.example --module ${name}`,
      offer: { price: String(TIERS[tier].priceInCents / 100), description: `${TIERS[tier].name} — includes ${pretty}` },
    };
  }
  return { kind: "none", tiers: "No purchasable tier includes it yet.", lead: "Not in any tier yet.", cli: repoCli, offer: null };
}

/**
 * A licensed module (today: noSlop) runs only with its entitlement: a GateTest
 * API key, or a hosted scan whose tier grants it. Anything else reports "not
 * checked", never a pass (src/core/licensed-modules.js; ADR-011).
 */
function licensedAvailability(name: string, pretty: string): Availability {
  const granting = [...ENTITLED_TIERS]
    .map((t) => (t === "forensic" ? null : (TIERS as Record<string, { name: string }>)[t]?.name))
    .filter((n): n is string => Boolean(n));
  const tiers = granting.length > 1 ? `${granting.slice(0, -1).join(", ")} or ${granting[granting.length - 1]}` : granting.join("");
  return {
    kind: "licensed",
    tiers: `${NO_SLOP_GATE_NAME} (${pretty}) is a licensed module: it runs only with the entitlement it needs. The entitlement comes from a GateTest API key ($${NO_SLOP_GATE_USD_PER_MONTH}/mo per org) or from a hosted scan on the ${tiers} tier. Without one it reports "not checked", never a pass. Quick scans and the free public-repository PR comment never carry it.`,
    lead: "Needs the entitlement.",
    cli: `GATETEST_API_KEY=<your key> gatetest --module ${name}`,
    offer: { price: String(TIERS.full.priceInCents / 100), description: `Full Scan — includes ${pretty}` },
  };
}
