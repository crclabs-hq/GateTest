import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, mailto } from "../terms/terms-facts";

/**
 * Data for /legal/dmca. It names no registered copyright agent because none
 * is on record in _facts.js; notices go to the support mailbox.
 */
export const DOC: LegalDoc = {
  title: "DMCA / Copyright Policy",
  intro: "How to tell us that something on GateTest infringes your copyright, what we do about it, and how to answer a report made about material of yours.",
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "what-we-host",
      heading: "What GateTest Holds",
      body: [
        { p: "GateTest scans code and websites; it is not a place to publish them. We do not keep your source code after a scan. What we hold, and in some cases display, is the output of a scan: findings, which can quote a line or a file path from the code scanned; reports; scores and badges; and pages for results that a customer has chosen to share." },
        { p: "Material on a git host, such as a repository, a pull request, or a comment we posted there, is held by that git host. A report about it should also go to them." },
      ],
    },
    {
      id: "report-infringement",
      heading: "Reporting Infringement",
      body: [
        { p: `If you believe material on ${F.siteHost()} infringes a copyright you own or act for, e-mail ${mailto("Copyright notice")}. So that we can act on it, and to meet the requirements of the United States Digital Millennium Copyright Act (17 U.S.C. § 512(c)(3)) where it applies, include:` },
        { list: [
          "your name, postal address, telephone number, and e-mail address;",
          "the copyrighted work you say is infringed, or a representative list if there are several;",
          "the exact address (URL) of the material on our site, or enough detail for us to find it;",
          "a statement that you believe in good faith that the use is not authorised by the copyright owner, its agent, or the law;",
          "a statement that the information in the notice is accurate and, under penalty of perjury, that you are the owner or are authorised to act for the owner;",
          "your physical or electronic signature.",
        ] },
        { p: "A notice that leaves these out may not be one we can act on. We will tell you what is missing." },
      ],
    },
    {
      id: "what-we-do",
      heading: "What We Do With a Notice",
      body: [
        { list: [
          "We read every notice and reply to it.",
          "Where a notice is complete and the material is on our systems, we remove the material or disable access to it.",
          "We tell the customer whose scan produced it, and give them a copy of the notice.",
          "We keep a record of the notice and of what we did.",
        ] },
      ],
    },
    {
      id: "counter-notice",
      heading: "Answering a Notice About Your Material",
      body: [
        { p: `If material from your scans was removed and you believe that was a mistake or a misidentification, e-mail ${mailto("Copyright counter-notice")} with:` },
        { list: [
          "your name, postal address, telephone number, and e-mail address;",
          "what was removed and where it appeared before removal;",
          "a statement, under penalty of perjury, that you believe in good faith it was removed by mistake or misidentification;",
          "a statement that you accept the jurisdiction of the courts for your address (or, if you are outside the United States, of any court in which we may be found) and will accept service from the person who sent the notice;",
          "your physical or electronic signature.",
        ] },
        { p: "We send the counter-notice to the person who made the report. Unless they tell us within 10 to 14 business days that they have gone to court, we may restore the material." },
      ],
    },
    {
      id: "repeat-infringers",
      heading: "Repeat Infringement",
      body: [
        { p: "We close the accounts of customers who are repeatedly the subject of valid notices. Using GateTest to copy or distribute other people's work is also a breach of the [Acceptable Use Policy](/legal/acceptable-use)." },
      ],
    },
    {
      id: "misuse",
      heading: "False Notices",
      body: [
        { p: "A notice or counter-notice is a legal statement. Under the DMCA, a person who knowingly misrepresents that material is infringing, or that it was removed by mistake, can be liable for the damage that causes. Please take advice if you are unsure whether a use is permitted, for example as fair use or fair dealing." },
      ],
    },
    {
      id: "scanning-without-rights",
      heading: "Code You Have No Right to Scan",
      body: [
        { p: `If someone has scanned your private code or your site without your permission, that is a breach of our [Terms of Service](/legal/terms) and [Acceptable Use Policy](/legal/acceptable-use) as well as a possible copyright matter. Tell us at ${mailto("Unauthorised scan")} and we will investigate, remove the results, and act on the account.` },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `Copyright notices and counter-notices: **${F.LEGAL_ENTITY}**, ${mailto("Copyright notice")}.` },
        ...(F.POSTAL_ADDRESS ? [{ p: `Postal address: ${F.POSTAL_ADDRESS}.` }] : []),
      ],
    },
  ],
};
