import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import packCatalog from "../../../data/pack-catalog.json";
import {
  ORG_PLANS, APPLIANCE, PACK_SUITES, MA_PACKS, PACK_SUITE_OF, priceLine, usd,
  type Sku,
} from "../../../lib/product-catalog";
import { SUPPORT_EMAIL } from "../../../lib/site-url";
import { OrgLadder, PackSuites } from "../CatalogPricing";

// Mirrors React's server-side escaping so catalog strings can be matched in markup.
const esc = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");

const ladder = renderToStaticMarkup(createElement(OrgLadder));
const suites = renderToStaticMarkup(createElement(PackSuites));

function card(html: string, attr: string, id: string): string {
  const found = (html.match(/<article\b[\s\S]*?<\/article>/g) ?? []).filter((a) =>
    a.slice(0, a.indexOf(">")).includes(`${attr}="${esc(id)}"`),
  );
  expect(found).toHaveLength(1);
  return found[0];
}

// The appliance is a <div>, not an <article>, and is the last block in the ladder.
function applianceBlock(): string {
  const start = ladder.indexOf(`data-plan="${esc(APPLIANCE.id)}"`);
  expect(start).toBeGreaterThan(-1);
  return ladder.slice(start);
}

function expectCta(html: string, sku: Sku): void {
  const contact = sku.sale === "contact";
  const subject = `GateTest ${sku.name}${contact ? "" : " waitlist"}`;
  const href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`;

  expect(html).toContain(`href="${esc(href)}"`);
  expect(html).toContain(contact ? "Talk to us" : "Join the list");
  expect(html).not.toContain(contact ? "Join the list" : "Talk to us");
  if (contact) {
    expect(html).not.toContain("data-waitlist");
  } else {
    expect(html).toContain(`data-waitlist="${esc(sku.id)}"`);
  }
}

describe("OrgLadder", () => {
  test("renders one card per org plan, in catalog order", () => {
    expect(ORG_PLANS.length).toBeGreaterThan(0);
    const rendered = [...ladder.matchAll(/<article\b[^>]*data-plan="([^"]*)"/g)].map((m) => m[1]);
    expect(rendered).toEqual(ORG_PLANS.map((p) => esc(p.id)));
  });

  test("shows each plan's name, price, committer cap and inclusions from the catalog", () => {
    for (const plan of ORG_PLANS) {
      const html = card(ladder, "data-plan", plan.id);
      expect(html).toContain(esc(plan.name));
      expect(html).toContain(esc(priceLine(plan)));
      expect(html).toContain(`up to ${plan.committerCap} active committers`);
      for (const item of plan.includes) {
        expect(html).toContain(`<li>${esc(item)}</li>`);
      }
    }
  });

  test("adds the 'Everything in' line only for plans that build on another", () => {
    for (const plan of ORG_PLANS) {
      const html = card(ladder, "data-plan", plan.id);
      if (plan.includesPlan) {
        expect(html).toContain(`<b>Everything in ${esc(plan.includesPlan)}</b>`);
      } else {
        expect(html).not.toContain("Everything in");
      }
    }
  });

  test("mentions the MSA quote on the enterprise card only", () => {
    for (const plan of ORG_PLANS) {
      const html = card(ladder, "data-plan", plan.id);
      expect(html.includes("under an MSA")).toBe(plan.id === "enterprise");
    }
  });

  test("gives every plan the CTA matching its sale mode", () => {
    for (const plan of ORG_PLANS) {
      expectCta(card(ladder, "data-plan", plan.id), plan);
    }
  });

  test("renders the appliance with its catalog price and CTA", () => {
    const html = applianceBlock();
    expect(html).toContain(esc(APPLIANCE.name));
    expect(html).toContain(esc(priceLine(APPLIANCE)));
    expectCta(html, APPLIANCE);
  });
});

describe("PackSuites", () => {
  const names = new Map(packCatalog.packs.map((p) => [p.id, p.name]));

  test("renders each suite with its name, price and CTA", () => {
    expect(PACK_SUITES.length).toBeGreaterThan(0);
    for (const suite of PACK_SUITES) {
      const html = card(suites, "data-suite", suite.id);
      expect(html).toContain(esc(suite.name));
      expect(html).toContain(esc(priceLine(suite)));
      expectCta(html, suite);
    }
  });

  test("lists exactly the packs mapped to each suite, by catalog name", () => {
    for (const suite of PACK_SUITES) {
      const html = card(suites, "data-suite", suite.id);
      const listed = [...html.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
      const expected = Object.keys(PACK_SUITE_OF)
        .filter((id) => PACK_SUITE_OF[id] === suite.suite)
        .map((id) => esc(names.get(id) ?? id));
      expect(listed).toEqual(expected);
    }
  });

  test("does not drop any mapped pack for want of a matching suite", () => {
    const offered = new Set<unknown>(PACK_SUITES.map((s) => s.suite));
    const orphans = Object.keys(PACK_SUITE_OF).filter((id) => !offered.has(PACK_SUITE_OF[id]));
    expect(orphans).toEqual([]);
  });

  test("renders each M&A pack with its price and CTA", () => {
    expect(MA_PACKS.length).toBeGreaterThan(0);
    for (const pack of MA_PACKS) {
      const html = card(suites, "data-ma", pack.id);
      expect(html).toContain(esc(pack.name));
      expect(html).toContain(esc(usd(pack.priceCents)));
      expectCta(html, pack);
    }
  });

  test("links to the pack detail page", () => {
    expect(suites).toContain('href="/packs"');
  });
});

describe("no card checkout", () => {
  test("neither surface renders a form, button or checkout link", () => {
    for (const html of [ladder, suites]) {
      expect(html).not.toMatch(/<(form|button|input)\b/);
      expect(html).not.toMatch(/href="[^"]*(checkout|stripe)[^"]*"/i);
    }
  });
});
