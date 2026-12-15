import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, mailto } from "../terms/terms-facts";

/**
 * Data for /legal/accessibility. The standard is a target (_facts.js
 * ACCESSIBILITY_STANDARD), not a certification: no external audit is on
 * record, and the page says so.
 */
export const DOC: LegalDoc = {
  title: "Accessibility Statement",
  intro: `We want everyone to be able to use ${F.siteHost()}, whatever device, browser, or assistive technology they use. This page says what we build towards, what we know falls short, and how to tell us about a barrier.`,
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "standard",
      heading: "The Standard We Build Towards",
      body: [
        { p: `We build the website towards the Web Content Accessibility Guidelines, **${F.ACCESSIBILITY_STANDARD}**. That is our target. It is not a claim of full conformance: the site has not been audited by an independent accessibility assessor, and we hold no certificate.` },
      ],
    },
    {
      id: "what-we-do",
      heading: "What That Means in Practice",
      body: [
        { p: "These are the things we build for. Where a page falls short of one, that is a defect we want to hear about." },
        { list: [
          "Pages use headings, landmarks, and lists so that a screen reader can move around them.",
          "Everything that can be done with a mouse can be done with a keyboard, with a visible focus indicator.",
          "Text and controls meet the contrast ratios of the standard, in the light and the dark theme.",
          "Images that carry meaning have a text alternative; decorative ones are hidden from assistive technology.",
          "Pages reflow to a 320-pixel-wide screen and respect your browser's text-size setting.",
          "Animation is reduced when your system asks for reduced motion.",
        ] },
      ],
    },
    {
      id: "how-we-check",
      heading: "How We Check",
      body: [
        { p: "We walk the pages by hand at phone and desktop widths when we change them, and our own scanner, which includes accessibility checks, runs on our own code. Automated checks find only some accessibility problems, which is why your reports matter." },
      ],
    },
    {
      id: "known-limitations",
      heading: "Known Limitations",
      body: [
        { list: [
          "**Wide tables.** Some tables, such as the sub-processor list, scroll sideways on a narrow screen.",
          "**Code and terminal samples** are shown as preformatted text, which a screen reader reads line by line.",
          "**Pages hosted by others.** Checkout and the billing portal are our payment processor's pages; sign-in with a git host uses that host's pages. Their accessibility is theirs.",
          "**Scan reports** quote your own code and file paths, which may not read well aloud.",
          "**The command-line tool** prints text to your terminal and relies on your terminal's accessibility.",
        ] },
        { p: "If you meet a barrier that is not on this list, it is one we do not know about. Please tell us." },
      ],
    },
    {
      id: "report-a-barrier",
      heading: "Reporting a Barrier",
      body: [
        { p: `E-mail ${mailto("Accessibility")} and tell us the page, what you were trying to do, and the browser and assistive technology you were using. We reply to every report, tell you what we will do about it, and, if you need information from a page you cannot use, send it to you in a form you can.` },
      ],
    },
    {
      id: "if-you-are-not-satisfied",
      heading: "If You Are Not Satisfied",
      body: [
        { p: "If our answer does not resolve the problem, reply and ask for it to be looked at again by the person responsible for the site. You also keep any right to complain to the equality or human-rights body where you live; in New Zealand that is the Human Rights Commission." },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `**${F.LEGAL_ENTITY}**, ${mailto("Accessibility")}.` },
      ],
    },
  ],
};
