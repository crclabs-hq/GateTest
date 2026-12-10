import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, SITE } from "../terms/terms-facts";

/**
 * Data for /legal/security: the vulnerability disclosure policy. The security
 * measures themselves are described on /trust, not repeated here. Contact,
 * acknowledgement time and disclosure window come from _facts.js.
 */
const SECURITY_TXT = `${SITE}/.well-known/security.txt`;
const REPORT = `[${F.SECURITY_CONTACT}](mailto:${F.SECURITY_CONTACT}?subject=${encodeURIComponent("Security Disclosure")})`;

export const DOC: LegalDoc = {
  title: "Security & Vulnerability Disclosure",
  intro: "If you have found a security problem in GateTest, this page says how to tell us, what you may test, and the promise we make to people who report in good faith. How we secure the service is described on the [Trust & Security](/trust) page.",
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "report",
      heading: "How to Report",
      body: [
        { p: `E-mail ${REPORT} with the subject "Security Disclosure". Tell us:` },
        { list: [
          "what the problem is and what an attacker could do with it;",
          "the address, endpoint, or package version affected;",
          "the steps to reproduce it, with any proof-of-concept;",
          "how you would like to be credited, or that you would rather not be.",
        ] },
        { p: "Please do not put the details in a public issue, a pull request, or a social post before we have had the chance to fix the problem. There is no encrypted mailbox yet; if your report contains something sensitive, say so in a first message without the details and we will arrange a way to receive it." },
      ],
    },
    {
      id: "what-to-expect",
      heading: "What to Expect From Us",
      body: [
        { list: [
          `We acknowledge your report within ${F.SECURITY_ACK_BUSINESS_DAYS} business days.`,
          "We tell you whether we can reproduce it, and keep you informed while we fix it.",
          "We tell you when it is fixed.",
          "We credit you publicly if you want that.",
        ] },
        { p: `We ask for up to ${F.DISCLOSURE_WINDOW_DAYS} days from your report before you publish, and will agree an earlier or later date with you where the fix needs it.` },
        { p: "**We do not run a paid bug-bounty programme.** We do not pay for reports, and a report made conditional on payment is not treated as made in good faith." },
      ],
    },
    {
      id: "scope",
      heading: "In Scope",
      body: [
        { list: [
          `the website and API at ${F.siteHost()};`,
          "the hosted scan service and the hosted MCP endpoint;",
          "the GateTest App for git hosts and its webhooks;",
          "the published `@gatetest/cli` and `@gatetest/mcp-server` packages.",
        ] },
      ],
    },
    {
      id: "out-of-scope",
      heading: "Out of Scope",
      body: [
        { list: [
          "denial of service, load testing, and automated scanning that degrades the service for others;",
          "social engineering of our staff or customers, and physical attacks;",
          "anything that needs a customer's device or credentials to be compromised first;",
          "services we do not run: our git-host, payment, e-mail, hosting, and AI providers have their own programmes;",
          "reports from automated tools with no demonstrated impact, such as a missing header on a page with nothing to protect;",
          "another customer's repositories, sites, or data.",
        ] },
      ],
    },
    {
      id: "rules",
      heading: "Rules for Testing",
      body: [
        { list: [
          "Test only with accounts, repositories, and sites that are yours.",
          "Do the least needed to show the problem. Do not read, change, keep, or delete data that is not yours.",
          "If you come across someone else's data, stop, do not copy it, and tell us at once.",
          "Do not degrade the service or its availability.",
          "Do not publish the problem, or share it with others, before the agreed date.",
        ] },
      ],
    },
    {
      id: "safe-harbour",
      heading: "Safe Harbour",
      body: [
        { p: "If you research and report in good faith and within the rules above, we will not bring or support legal action against you for that research, and we will not report it to law enforcement. We treat such research as authorised access to our own systems under the [Terms of Service](/legal/terms) and the [Acceptable Use Policy](/legal/acceptable-use), and we waive any term of those documents that would otherwise forbid it." },
        { p: "This promise is ours to give only for our own systems. It cannot bind a third party, such as a git host or a provider, and it does not cover a breach of the law that harms someone else. If you are unsure whether something you plan is covered, ask first at the address above." },
      ],
    },
    {
      id: "security-txt",
      heading: "Machine-Readable Policy",
      body: [
        { p: `The contact for this policy is also published at [${SECURITY_TXT}](${SECURITY_TXT}) in the RFC 9116 format.` },
      ],
    },
    {
      id: "incidents",
      heading: "If We Have an Incident",
      body: [
        { p: "If a security incident affects your personal data, we tell you as the [Privacy Policy](/legal/privacy#data-breaches) and, for business customers, the [Data Processing Addendum](/legal/dpa#security-incidents) set out. Service incidents are recorded on the [status page](/status)." },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `Security reports: **${F.LEGAL_ENTITY}**, ${REPORT}. This is the same mailbox as support; there is no separate security address.` },
      ],
    },
  ],
};
