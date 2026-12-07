import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  QuestionnaireTable,
  type SecurityQuestionnaireData,
} from "../QuestionnaireTable";

function renderTable(data: SecurityQuestionnaireData): string {
  return renderToStaticMarkup(createElement(QuestionnaireTable, { data }));
}

function extractButtons(html: string): Array<{ attrs: string; text: string }> {
  const matches = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
  return matches.map((m) => ({ attrs: m[1] ?? "", text: (m[2] ?? "").trim() }));
}

function buildSampleData(): SecurityQuestionnaireData {
  return {
    schemaVersion: 1,
    lastVerified: "2026-04-01",
    policy: "Every claim links directly to verified source files.",
    categories: [
      {
        id: "access-control",
        title: "Access Control",
        summary: "Authentication, tenant isolation, and role checks.",
      },
      {
        id: "compliance",
        title: "Compliance",
        summary: "Third-party certifications and audit readiness.",
      },
      {
        id: "empty-section",
        title: "Unused Section",
        summary: "Should not be rendered when no rows reference this category.",
      },
    ],
    rows: [
      {
        id: "AC-01",
        category: "access-control",
        question: "Is role-based access control enforced on API routes?",
        status: "available",
        answer: "Every API handler validates tenant and role permissions before execution.",
        codeEvidence: ["src/auth/rbac.ts", "src/api/middleware.ts"],
      },
      {
        id: "AC-02",
        category: "access-control",
        question: "Does the platform support SAML SSO?",
        status: "partial",
        answer: "OIDC SSO is live; SAML assertion consumer flow is behind a feature flag.",
        codeEvidence: ["src/auth/oidc.ts"],
      },
      {
        id: "CP-01",
        category: "compliance",
        question: "Do you hold an active SOC 2 Type II report?",
        status: "not_available",
        answer: "SOC 2 Type II audit has not been completed yet.",
        codeEvidence: [],
      },
    ],
  };
}

describe("QuestionnaireTable", () => {
  it("renders filter buttons with accurate status counts and initial active state", () => {
    const html = renderTable(buildSampleData());

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Filter questionnaire by status"');

    const buttons = extractButtons(html);
    expect(buttons).toHaveLength(5);

    expect(buttons[0]?.text).toBe("All rows (3)");
    expect(buttons[0]?.attrs).toContain('type="button"');
    expect(buttons[0]?.attrs).toContain('aria-pressed="true"');
    expect(buttons[0]?.attrs).toContain('class="btn-primary pp-btn"');

    expect(buttons[1]?.text).toBe("Available (1)");
    expect(buttons[1]?.attrs).toContain('aria-pressed="false"');
    expect(buttons[1]?.attrs).toContain('class="btn-secondary pp-btn"');

    expect(buttons[2]?.text).toBe("Partial (1)");
    expect(buttons[2]?.attrs).toContain('aria-pressed="false"');
    expect(buttons[2]?.attrs).toContain('class="btn-secondary pp-btn"');

    expect(buttons[3]?.text).toBe("Not available (1)");
    expect(buttons[3]?.attrs).toContain('aria-pressed="false"');
    expect(buttons[3]?.attrs).toContain('class="btn-secondary pp-btn"');

    expect(buttons[4]?.text).toBe("Download JSON");
    expect(buttons[4]?.attrs).toContain('type="button"');
    expect(buttons[4]?.attrs).toContain('class="btn-secondary pp-btn"');
  });

  it("renders non-empty categories with anchor ids, headings, summaries, and pluralized captions", () => {
    const html = renderTable(buildSampleData());

    expect(html).toContain('id="q-access-control"');
    expect(html).toContain("<h3>Access Control</h3>");
    expect(html).toContain("Authentication, tenant isolation, and role checks.");
    expect(html).toContain("<caption>Access Control: 2 rows shown</caption>");

    expect(html).toContain('id="q-compliance"');
    expect(html).toContain("<h3>Compliance</h3>");
    expect(html).toContain("Third-party certifications and audit readiness.");
    expect(html).toContain("<caption>Compliance: 1 row shown</caption>");

    expect(html).not.toContain('id="q-empty-section"');
    expect(html).not.toContain("Unused Section");
  });

  it("renders accessible column headers, row headers, control ids, and status badges", () => {
    const html = renderTable(buildSampleData());

    expect(html).toContain('<th scope="col">Control</th>');
    expect(html).toContain('<th scope="col">Status</th>');
    expect(html).toContain('<th scope="col">Answer</th>');
    expect(html).toContain('<th scope="col">Code evidence</th>');

    expect(html).toContain('<th scope="row"');
    expect(html).toContain("Is role-based access control enforced on API routes?");
    expect(html).toContain(">AC-01</div>");
    expect(html).toContain(">AC-02</div>");
    expect(html).toContain(">CP-01</div>");

    expect(html).toContain(
      '<span class="pp-status"><span class="pp-orb" aria-hidden="true"></span>Available</span>',
    );
    expect(html).toContain(
      '<span class="pp-status"><span class="pp-dia" aria-hidden="true"></span>Partial</span>',
    );
    expect(html).toContain(
      '<span class="pp-status"><span class="pp-ring" aria-hidden="true"></span>Not available</span>',
    );
  });

  it("renders code evidence paths as code elements and falls back to Not available when empty", () => {
    const html = renderTable(buildSampleData());

    expect(html).toContain('<code class="pp-code">src/auth/rbac.ts</code>');
    expect(html).toContain('<code class="pp-code">src/api/middleware.ts</code>');
    expect(html).toContain('<code class="pp-code">src/auth/oidc.ts</code>');
    expect(html).toContain("<span>Not available</span>");

    const tbodyMatches = [...html.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)];
    expect(tbodyMatches).toHaveLength(2);
    const complianceTbody = tbodyMatches[1]?.[1] ?? "";
    expect(complianceTbody).toContain("<span>Not available</span>");
    expect(complianceTbody).not.toContain('<code class="pp-code">');
  });

  it("handles an empty rows array without rendering any category tables", () => {
    const data: SecurityQuestionnaireData = {
      schemaVersion: 1,
      lastVerified: "2026-04-01",
      policy: "Empty state check.",
      categories: [
        { id: "net", title: "Network", summary: "Network controls." },
      ],
      rows: [],
    };

    const html = renderTable(data);
    const buttons = extractButtons(html);

    expect(buttons.map((b) => b.text)).toEqual([
      "All rows (0)",
      "Available (0)",
      "Partial (0)",
      "Not available (0)",
      "Download JSON",
    ]);
    expect(html).not.toContain("<table");
    expect(html).not.toContain('id="q-net"');
  });

  it("counts rows across statuses accurately even when a row references an unknown category", () => {
    const data: SecurityQuestionnaireData = {
      schemaVersion: 1,
      lastVerified: "2026-04-01",
      policy: "Orphan category check.",
      categories: [
        { id: "crypto", title: "Encryption", summary: "Data protection." },
      ],
      rows: [
        {
          id: "CR-01",
          category: "crypto",
          question: "Is TLS enforced?",
          status: "available",
          answer: "TLS 1.3 is enforced at ingress.",
          codeEvidence: ["infra/tls.conf"],
        },
        {
          id: "ORPHAN-01",
          category: "unlisted",
          question: "Unmapped control",
          status: "available",
          answer: "Should be counted in totals but not rendered under Encryption.",
          codeEvidence: [],
        },
      ],
    };

    const html = renderTable(data);
    const buttons = extractButtons(html);

    expect(buttons[0]?.text).toBe("All rows (2)");
    expect(buttons[1]?.text).toBe("Available (2)");
    expect(buttons[2]?.text).toBe("Partial (0)");
    expect(buttons[3]?.text).toBe("Not available (0)");

    expect(html).toContain("<caption>Encryption: 1 row shown</caption>");
    expect(html).not.toContain("ORPHAN-01");
  });

  it("escapes special HTML characters in questions, answers, and code evidence", () => {
    const data: SecurityQuestionnaireData = {
      schemaVersion: 1,
      lastVerified: "2026-04-01",
      policy: "XSS escaping check.",
      categories: [
        { id: "appsec", title: "AppSec & Escaping", summary: "Handles <unsafe> input." },
      ],
      rows: [
        {
          id: "AS-01",
          category: "appsec",
          question: "Are <script> tags escaped?",
          status: "available",
          answer: 'Outputs "escaped" & safe HTML.',
          codeEvidence: ["src/render/<safe>&clean.ts"],
        },
      ],
    };

    const html = renderTable(data);

    expect(html).not.toContain("<script>");
    expect(html).toContain("AppSec &amp; Escaping");
    expect(html).toContain("Handles &lt;unsafe&gt; input.");
    expect(html).toContain("Are &lt;script&gt; tags escaped?");
    expect(html).toContain("Outputs &quot;escaped&quot; &amp; safe HTML.");
    expect(html).toContain(
      '<code class="pp-code">src/render/&lt;safe&gt;&amp;clean.ts</code>',
    );
  });
});
