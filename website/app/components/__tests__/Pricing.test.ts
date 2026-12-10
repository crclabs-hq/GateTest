// Covers the exported plan data and the server-rendered markup of Pricing.
// Click-driven checkout (startCheckout / startNoSlopCheckout) is not exported and
// needs a DOM, so it is not exercised here.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { price as priceOf } from "../../lib/product-catalog.ts";
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES } from "../../lib/module-count";
import { QUICK_TIER_MODULES } from "../../lib/public-facts";
import {
  NO_SLOP_GATE_USD_PER_MONTH,
  NO_SLOP_GATE_NAME,
  NO_SLOP_GATE_CHECKS,
} from "../../lib/no-slop-gate-product";

type SalesStatus = { paused: boolean; message?: string } | null;

let salesStatus: SalesStatus = null;

// Keep a copy of the real hook so the module mock does not leak into other test files.
const realSalesModule = { ...(await import("../useSalesStatus")) };
mock.module("../useSalesStatus", () => ({
  ...realSalesModule,
  useSalesStatus: () => salesStatus,
}));

const {
  default: Pricing,
  pricingScans,
  continuousPlan,
  mcpPlan,
  noSlopGatePlan,
} = await import("../Pricing");

afterAll(() => {
  mock.module("../useSalesStatus", () => realSalesModule);
});

const allPlans = [...pricingScans, noSlopGatePlan, mcpPlan, continuousPlan];

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function render(): string {
  return renderToStaticMarkup(createElement(Pricing));
}

describe("pricing plan data", () => {
  test("lists the one-time scan tiers in display order", () => {
    expect(pricingScans.map((p) => p.tier)).toEqual(["quick", "full", "scan_fix", "nuclear"]);
    expect(pricingScans.every((p) => p.period === "per run")).toBe(true);
  });

  test("reads every scan price from the product catalog", () => {
    for (const plan of pricingScans) {
      expect(plan.price).toBe(priceOf(plan.tier as Parameters<typeof priceOf>[0]));
    }
  });

  test("strips the /mo suffix from subscription prices because the card adds the period", () => {
    expect(continuousPlan.price).toBe(priceOf("continuous").replace("/mo", ""));
    expect(mcpPlan.price).toBe(priceOf("mcp").replace("/mo", ""));
    for (const plan of [continuousPlan, mcpPlan]) {
      expect(plan.price).not.toContain("/mo");
      expect(plan.frequency).toBe("per month");
    }
  });

  test("every plan has a dollar price", () => {
    for (const plan of allPlans) {
      expect(plan.price).toMatch(/^\$\d/);
    }
  });

  test("tier ids are unique", () => {
    const tiers = allPlans.map((p) => p.tier);
    expect(new Set(tiers).size).toBe(tiers.length);
  });

  test("marks only Scan + Fix as popular", () => {
    expect(pricingScans.filter((p) => p.popular).map((p) => p.tier)).toEqual(["scan_fix"]);
  });

  test("takes module counts from the catalogue", () => {
    const [quick, full, scanFix] = pricingScans;
    expect(quick.description).toStartWith(`${QUICK_TIER_MODULES}-module`);
    expect(full.description).toContain(`${HOSTED_FULL_SCAN_MODULES} of the ${TOTAL_MODULES}`);
    const suite = `${HOSTED_FULL_SCAN_MODULES}-Module Repository Suite`;
    expect(full.features).toContain(suite);
    expect(scanFix.features).toContain(suite);
  });

  test("builds the No-Slop Gate plan from its product definition", () => {
    expect(noSlopGatePlan.tier).toBe("no-slop-gate");
    expect(noSlopGatePlan.name).toBe(NO_SLOP_GATE_NAME.replace(/^GateTest /, ""));
    expect(noSlopGatePlan.price).toBe(`$${NO_SLOP_GATE_USD_PER_MONTH}`);
    expect(noSlopGatePlan.features.slice(0, NO_SLOP_GATE_CHECKS.length)).toEqual([
      ...NO_SLOP_GATE_CHECKS,
    ]);
    expect(noSlopGatePlan.features).toHaveLength(NO_SLOP_GATE_CHECKS.length + 2);
  });
});

describe("<Pricing />", () => {
  beforeEach(() => {
    salesStatus = null;
  });

  test("renders every plan's name, price and features", () => {
    const html = render();
    for (const plan of allPlans) {
      expect(html).toContain(`>${escapeHtml(plan.name)}</h3>`);
      expect(html).toContain(`>${escapeHtml(plan.price)}</span>`);
      for (const feature of plan.features) {
        expect(html).toContain(`<span>${escapeHtml(feature)}</span>`);
      }
    }
  });

  test("shows one buy button per plan while sales status is unknown", () => {
    const html = render();
    expect(count(html, "<button")).toBe(allPlans.length);
    for (const plan of allPlans) {
      expect(html).toContain(`>${escapeHtml(plan.cta)}</button>`);
    }
    expect(html).not.toContain("Not on sale yet");
    expect(html).not.toContain('role="status"');
  });

  test("does not ask for a repository URL before a button is clicked", () => {
    const html = render();
    expect(html).not.toContain('aria-label="Repository URL"');
    expect(html).not.toContain("Continue to checkout");
  });

  test("badges the recommended scan and the MCP plan", () => {
    const html = render();
    expect(count(html, ">Recommended</span>")).toBe(1);
    expect(count(html, ">MCP Integration</span>")).toBe(1);
  });

  test("keeps buy buttons when sales are not paused", () => {
    salesStatus = { paused: false, message: "should stay hidden" };
    const html = render();
    expect(count(html, "<button")).toBe(allPlans.length);
    expect(html).not.toContain("should stay hidden");
  });

  test("replaces every buy button and shows the message when sales are paused", () => {
    salesStatus = { paused: true, message: "Sales are paused for now." };
    const html = render();
    expect(html).not.toContain("<button");
    expect(count(html, "Not on sale yet")).toBe(allPlans.length);
    expect(html).toContain('role="status"');
    expect(html).toContain("Sales are paused for now.");
  });

  test("offers Enterprise as a contact link even when sales are paused", () => {
    salesStatus = { paused: true, message: "Paused" };
    const html = render();
    expect(html).toContain('href="mailto:support@gatetest.io?subject=GateTest%20Enterprise"');
    expect(html).toContain("Talk to us");
  });
});
