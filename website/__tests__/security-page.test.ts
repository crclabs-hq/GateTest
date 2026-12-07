import { describe, expect, test } from "bun:test";
import Link from "next/link";
import questionnaireRaw from "../app/data/security-questionnaire.json";
import { NonceScript } from "../app/lib/seo/NonceScript";
import { breadcrumbSchema, jsonLd } from "../app/lib/seo/schema";
import {
  IN_SCOPE,
  OUT_OF_SCOPE,
  REPORT_CONTENTS,
  RESPONSE_STEPS,
  SAFE_HARBOUR,
  SECURITY_CONTACT,
  SECURITY_TXT_URL,
} from "../app/security/disclosure-policy";
import {
  QuestionnaireTable,
  type SecurityQuestionnaireData,
} from "../app/security/QuestionnaireTable";
import SecurityPage, { metadata } from "../app/security/page";

type ElementNode = {
  type: unknown;
  props?: Record<string, unknown>;
};

function isElementNode(node: unknown): node is ElementNode {
  return (
    typeof node === "object" &&
    node !== null &&
    "type" in node &&
    "props" in node
  );
}

function findElements(
  node: unknown,
  predicate: (el: ElementNode, ancestors: ElementNode[]) => boolean,
  ancestors: ElementNode[] = [],
): ElementNode[] {
  if (node == null || typeof node === "boolean") {
    return [];
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => findElements(child, predicate, ancestors));
  }
  if (!isElementNode(node)) {
    return [];
  }
  const matches: ElementNode[] = predicate(node, ancestors) ? [node] : [];
  const nextAncestors = [...ancestors, node];
  if (node.props && "children" in node.props) {
    matches.push(
      ...findElements(node.props.children, predicate, nextAncestors),
    );
  }
  return matches;
}

function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") {
    return "";
  }
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(collectText).join("");
  }
  if (isElementNode(node) && node.props && "children" in node.props) {
    return collectText(node.props.children);
  }
  return "";
}

const questionnaire = questionnaireRaw as SecurityQuestionnaireData;

const expectedSummary = questionnaire.rows.reduce(
  (acc, row) => {
    acc[row.status] += 1;
    acc.total += 1;
    return acc;
  },
  { available: 0, partial: 0, not_available: 0, total: 0 },
);

const expectedMailto = `mailto:${SECURITY_CONTACT}?subject=${encodeURIComponent("Security report")}`;

describe("SecurityPage (/security)", () => {
  test("exports page metadata with title, description, and /security path", () => {
    expect(metadata).toBeDefined();
    const titleText =
      typeof metadata.title === "string"
        ? metadata.title
        : JSON.stringify(metadata.title);
    expect(titleText).toContain(
      "Security questionnaire and vulnerability disclosure | GateTest",
    );
    expect(metadata.description).toContain(
      "Code-verified answers to the enterprise security questionnaire",
    );
    expect(metadata.description).toContain("safe harbour");
    expect(JSON.stringify(metadata)).toContain("/security");
  });

  test("renders root main landmark and exact questionnaire status counts without inflating availability", () => {
    const tree = SecurityPage();
    expect(isElementNode(tree)).toBe(true);
    expect((tree as ElementNode).type).toBe("main");
    expect((tree as ElementNode).props?.className).toBe("pp");

    expect(expectedSummary.total).toBe(
      expectedSummary.available +
        expectedSummary.partial +
        expectedSummary.not_available,
    );
    expect(expectedSummary.total).toBeGreaterThan(0);

    const fullText = collectText(tree);
    expect(fullText).toContain(
      `${expectedSummary.total} rows verified against code on ${questionnaire.lastVerified}:`,
    );
    expect(fullText).toContain(`${expectedSummary.available} available.`);
    expect(fullText).toContain(`${expectedSummary.partial} partial.`);
    expect(fullText).toContain(
      `${expectedSummary.not_available} not available.`,
    );

    const questionnaireSection = findElements(
      tree,
      (el) => el.type === "section" && el.props?.id === "questionnaire",
    )[0];
    expect(questionnaireSection).toBeDefined();

    const sectionText = collectText(questionnaireSection);
    expect(sectionText).toContain(questionnaire.policy);
    expect(sectionText).toContain(`Available (${expectedSummary.available})`);
    expect(sectionText).toContain(`Partial (${expectedSummary.partial})`);
    expect(sectionText).toContain(
      `Not available (${expectedSummary.not_available})`,
    );

    const tables = findElements(tree, (el) => el.type === QuestionnaireTable);
    expect(tables).toHaveLength(1);
    expect(tables[0]?.props?.data).toEqual(questionnaire);
  });

  test("renders BreadcrumbList JSON-LD via NonceScript with escaped HTML", () => {
    const tree = SecurityPage();
    const scripts = findElements(tree, (el) => el.type === NonceScript);
    expect(scripts).toHaveLength(1);

    const script = scripts[0];
    expect(script?.props?.type).toBe("application/ld+json");

    const innerHtml = (
      script?.props?.dangerouslySetInnerHTML as { __html?: string } | undefined
    )?.__html;
    expect(typeof innerHtml).toBe("string");
    expect(innerHtml).not.toContain("<");

    const expectedJsonLd = jsonLd(
      breadcrumbSchema([
        { name: "GateTest", path: "/" },
        { name: "Trust", path: "/trust" },
        { name: "Security" },
      ]),
    );
    expect(innerHtml).toBe(expectedJsonLd);

    const parsed = JSON.parse(innerHtml as string) as Record<string, unknown>;
    expect(parsed["@type"]).toBe("BreadcrumbList");
  });

  test("renders breadcrumb navigation and internal section/page links", () => {
    const tree = SecurityPage();

    const breadcrumbNavs = findElements(
      tree,
      (el) => el.type === "nav" && el.props?.["aria-label"] === "Breadcrumb",
    );
    expect(breadcrumbNavs).toHaveLength(1);

    const currentPageItem = findElements(
      breadcrumbNavs[0],
      (el) => el.type === "li" && el.props?.["aria-current"] === "page",
    );
    expect(currentPageItem).toHaveLength(1);
    expect(collectText(currentPageItem[0])).toBe("Security");

    const links = findElements(tree, (el) => el.type === Link);
    const linkHrefs = links.map((el) => el.props?.href);
    expect(linkHrefs).toContain("/");
    expect(linkHrefs.filter((href) => href === "/trust")).toHaveLength(3);

    const anchors = findElements(tree, (el) => el.type === "a");
    const anchorHrefs = anchors.map((el) => el.props?.href);
    expect(anchorHrefs).toContain("#questionnaire");
    expect(anchorHrefs).toContain("#disclosure");
    expect(anchorHrefs).toContain("#safe-harbour");
    expect(anchorHrefs).toContain(SECURITY_TXT_URL);
    expect(anchorHrefs.filter((href) => href === expectedMailto)).toHaveLength(
      3,
    );
  });

  test("renders disclosure policy steps, report contents, scope lists, and safe harbour", () => {
    const tree = SecurityPage();

    const disclosureSection = findElements(
      tree,
      (el) => el.type === "section" && el.props?.id === "disclosure",
    )[0];
    expect(disclosureSection).toBeDefined();
    const disclosureText = collectText(disclosureSection);
    expect(disclosureText).toContain(SECURITY_CONTACT);
    for (const step of RESPONSE_STEPS) {
      expect(disclosureText).toContain(step.when);
      expect(disclosureText).toContain(step.what);
    }

    const fullText = collectText(tree);
    for (const item of REPORT_CONTENTS) {
      expect(fullText).toContain(item);
    }
    for (const item of IN_SCOPE) {
      expect(fullText).toContain(item);
    }
    for (const item of OUT_OF_SCOPE) {
      expect(fullText).toContain(item);
    }

    const safeHarbourSection = findElements(
      tree,
      (el) => el.type === "section" && el.props?.id === "safe-harbour",
    )[0];
    expect(safeHarbourSection).toBeDefined();
    expect(collectText(safeHarbourSection)).toContain(SAFE_HARBOUR);
  });

  test("enforces heading landmarks and decorative image accessibility", () => {
    const tree = SecurityPage();

    const h1s = findElements(tree, (el) => el.type === "h1");
    expect(h1s).toHaveLength(1);
    expect(h1s[0]?.props?.id).toBe("sec-h1");
    expect(collectText(h1s[0])).toBe("Security facts backed by code");

    const headingIds = new Set(
      findElements(
        tree,
        (el) =>
          (el.type === "h1" || el.type === "h2" || el.type === "h3") &&
          typeof el.props?.id === "string",
      ).map((el) => el.props?.id as string),
    );

    const sections = findElements(tree, (el) => el.type === "section");
    expect(sections).toHaveLength(7);
    for (const section of sections) {
      const labelledBy = section.props?.["aria-labelledby"];
      expect(typeof labelledBy).toBe("string");
      expect(headingIds.has(labelledBy as string)).toBe(true);
    }

    const images = findElements(tree, (el) => el.type === "img");
    expect(images).toHaveLength(2);
    const hiddenImages = findElements(
      tree,
      (el, ancestors) =>
        el.type === "img" &&
        el.props?.alt === "" &&
        ancestors.some(
          (ancestor) =>
            ancestor.props?.["aria-hidden"] === "true" ||
            ancestor.props?.["aria-hidden"] === true,
        ),
    );
    expect(hiddenImages).toHaveLength(images.length);
  });
});
