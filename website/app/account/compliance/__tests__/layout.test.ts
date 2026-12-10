import { describe, expect, test } from "bun:test";
import AccountComplianceLayout, { metadata } from "../layout";
import { siteUrl } from "../../../lib/site-url";

describe("account compliance layout metadata", () => {
  test("sets the page title", () => {
    expect(metadata.title).toBe("EU readiness scorecards — GateTest");
  });

  test("describes both EU regimes and the article linkage", () => {
    expect(metadata.description).toContain("EU Cyber Resilience Act");
    expect(metadata.description).toContain("EU AI Act");
    expect(metadata.description).toContain("article");
  });

  test("keeps the account page out of search indexes", () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });

  test("builds the canonical URL for /account/compliance with siteUrl", () => {
    const canonical = metadata.alternates?.canonical;

    expect(canonical).toEqual(siteUrl("/account/compliance"));
    expect(String(canonical).endsWith("/account/compliance")).toBe(true);
  });
});

describe("AccountComplianceLayout", () => {
  test("returns a string child unchanged", () => {
    expect(AccountComplianceLayout({ children: "scorecard" })).toBe("scorecard");
  });

  test("returns the same children reference without wrapping it", () => {
    const children = ["cra", "ai-act"];

    expect(AccountComplianceLayout({ children })).toBe(children);
  });

  test("passes empty children through", () => {
    expect(AccountComplianceLayout({ children: null })).toBeNull();
  });
});
