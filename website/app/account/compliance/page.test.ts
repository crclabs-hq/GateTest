import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

// Copy the real exports before mocking, so they can be put back for later test files.
const realScorecard = { ...(await import("./scorecard")) };

class RedirectSignal extends Error {
  constructor(readonly url: string) {
    super(`redirect:${url}`);
  }
}

const redirect = mock((url: string): never => {
  throw new RedirectSignal(url);
});
const sessionAccount = mock(async () => ({ state: "signed_in" }));
const loadScorecards = mock((): unknown => ({ notice: "", scorecards: {} }));

mock.module("next/navigation", () => ({ redirect }));
mock.module("@/app/lib/verified-account", () => ({ sessionAccount }));
mock.module("./scorecard", () => ({ ...realScorecard, loadScorecards }));

const { default: ComplianceReadinessPage, dynamic } = await import("./page");
const { StateGlyph } = await import("@/app/components/StateGlyph");
const { PanelHead, StateCard } = await import("@/app/components/panel/PanelParts");

afterAll(() => {
  mock.module("./scorecard", () => realScorecard);
});

// The page is an async server component: inspect the element tree it returns.
function elements(node: any): any[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !node.props) return [];
  return [node, ...elements(node.props.children)];
}

function text(node: any): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "string" || typeof node === "number") return String(node);
  return node?.props ? text(node.props.children) : "";
}

const item = (id: string, state: string, reasons: string[] = []) => ({
  id,
  cite: `Art. ${id}`,
  title: `Item ${id}`,
  state,
  reasons,
});

const report = (items: ReturnType<typeof item>[]) => ({
  notice: "Readiness signals, not legal advice.",
  scorecards: {
    cra: { name: "EU CRA", regulation: "Regulation (EU) 2024/2847", items },
  },
});

async function render() {
  return elements(await ComplianceReadinessPage());
}

beforeEach(() => {
  redirect.mockClear();
  sessionAccount.mockClear();
  loadScorecards.mockClear();
  sessionAccount.mockImplementation(async () => ({ state: "signed_in" }));
  loadScorecards.mockImplementation(() => report([]));
});

describe("ComplianceReadinessPage", () => {
  test("is rendered dynamically on every request", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  test("redirects a signed-out visitor to login without loading scorecards", async () => {
    sessionAccount.mockImplementation(async () => ({ state: "signed_out" }));

    await expect(ComplianceReadinessPage()).rejects.toThrow("redirect:/login?next=%2Faccount%2Fcompliance");
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(loadScorecards).not.toHaveBeenCalled();
  });

  test("does not redirect a signed-in visitor", async () => {
    await render();

    expect(redirect).not.toHaveBeenCalled();
    expect(loadScorecards).toHaveBeenCalledTimes(1);
  });

  test("shows the report notice and says no scan report is linked", async () => {
    const tree = await render();

    const head = tree.find((e) => e.type === PanelHead);
    expect(head.props.title).toBe("EU readiness");
    expect(head.props.sub).toBe("Readiness signals, not legal advice.");

    const card = tree.find((e) => e.type === StateCard);
    expect(card.props.kind).toBe("notChecked");
    expect(card.props.title).toBe("No scan report is linked to this page");
    expect(text(card)).toContain("gatetest eu-readiness");
  });

  test("maps each scorecard state to its glyph and word", async () => {
    loadScorecards.mockImplementation(() =>
      report([item("1", "PASSED"), item("2", "BLOCKED"), item("3", "ADVISORY"), item("4", "NOT CHECKED")]),
    );

    const glyphs = (await render()).filter((e) => e.type === StateGlyph);

    expect(glyphs.map((g) => [g.props.state, g.props.label])).toEqual([
      ["pass", "Passed"],
      ["blocking", "Blocked"],
      ["low", "Advisory"],
      ["notChecked", "Not checked"],
    ]);
  });

  test("treats an unrecognised state as not checked, never as passed", async () => {
    loadScorecards.mockImplementation(() => report([item("1", "SOMETHING ELSE")]));

    const glyph = (await render()).find((e) => e.type === StateGlyph);

    expect(glyph.props.state).toBe("notChecked");
    expect(glyph.props.label).toBe("Not checked");
  });

  test("shows each item's title and citation, and joins its reasons", async () => {
    loadScorecards.mockImplementation(() => report([item("13", "BLOCKED", ["No SBOM", "No disclosure policy"])]));

    const row = (await render()).find((e) => e.type === "li");

    expect(text(row)).toContain("Item 13");
    expect(text(row)).toContain("Art. 13");
    expect(text(row)).toContain("No SBOM; No disclosure policy");
  });

  test("omits the reasons paragraph when an item has no reasons", async () => {
    loadScorecards.mockImplementation(() => report([item("1", "PASSED")]));

    const row = (await render()).find((e) => e.type === "li");

    expect(elements(row).filter((e) => e.type === "p")).toHaveLength(1);
  });

  test("renders one labelled section per scorecard", async () => {
    loadScorecards.mockImplementation(() => ({
      notice: "Notice",
      scorecards: {
        cra: { name: "EU CRA", regulation: "CRA regulation", items: [item("1", "PASSED")] },
        ai: { name: "EU AI Act", regulation: "AI regulation", items: [item("2", "ADVISORY")] },
      },
    }));

    const sections = (await render()).filter((e) => e.type === "section");

    expect(sections.map((s) => s.props["aria-label"])).toEqual(["EU CRA", "EU AI Act"]);
    expect(text(sections[0])).toContain("CRA regulation");
    expect(text(sections[1])).toContain("AI regulation");
  });

  test("links back to account settings", async () => {
    const link = (await render()).find((e) => e.props.href === "/account");

    expect(link).toBeDefined();
    expect(text(link)).toContain("Account settings");
  });
});
