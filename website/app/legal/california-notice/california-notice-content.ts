import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, mailto } from "../terms/terms-facts";
import { CCPA_CATEGORIES } from "../privacy/privacy-content-3";

/** Data for /legal/california-notice. The category table is the Privacy Policy's own (one definition). */
export const DOC: LegalDoc = {
  title: "California Privacy Notice",
  intro: "The notice at collection for California residents under the California Consumer Privacy Act, as amended by the California Privacy Rights Act, and how to use the rights that law gives you. It adds to the [Privacy Policy](/legal/privacy); it does not replace it.",
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "categories",
      heading: "Categories of Personal Information We Collect",
      body: [
        { p: "In the last 12 months we have collected these categories, for these purposes:" },
        { table: { headers: ["Category", "Examples", "Purpose"], rows: CCPA_CATEGORIES } },
        { p: "We do not collect biometric information, precise geolocation, or the other categories the law lists and this table does not. Payment card numbers are entered on our payment processor's pages and never reach us." },
      ],
    },
    {
      id: "sources",
      heading: "Where It Comes From",
      body: [
        { p: "From you, when you sign in, buy, write to us, or run a scan; from your git host, when you sign in with it or install our App; and from your browser, when it makes requests to the site." },
      ],
    },
    {
      id: "sensitive-information",
      heading: "Sensitive Personal Information",
      body: [
        { p: "We hold account sign-in credentials: an encrypted session, and a password hash if you chose e-mail and password sign-in. We use them only to sign you in and keep the account secure. We do not use or disclose sensitive personal information for any purpose that would give you a right to limit its use." },
        { p: "Code you ask us to scan may contain personal information that someone wrote into it. We process it only to produce the scan and do not keep source code afterwards." },
      ],
    },
    {
      id: "sale-and-sharing",
      heading: "Sale, Sharing, and Disclosure",
      body: [
        { p: "**We do not sell personal information and do not share it for cross-context behavioural advertising**, and have not in the last 12 months. We have no actual knowledge of selling or sharing the personal information of anyone under 16. See [Do Not Sell or Share](/legal/do-not-sell)." },
        { p: "We disclose the categories above for business purposes to the service providers on the [sub-processor list](/legal/sub-processors), each under a contract that limits it to the job it does for us." },
      ],
    },
    {
      id: "retention",
      heading: "How Long We Keep It",
      body: [
        { p: "The [Privacy Policy](/legal/privacy#data-retention) gives the period for each kind of record. In short: scan findings are kept until you ask us to delete them, and source code is not kept after the scan." },
      ],
    },
    {
      id: "your-rights",
      heading: "Your Rights",
      body: [
        { list: [
          "**To know** what personal information we have collected about you, where it came from, why, and to whom it was disclosed, and to receive a copy.",
          "**To delete** personal information we collected from you, subject to the exceptions in the law.",
          "**To correct** personal information that is wrong.",
          "**To opt out of sale or sharing.** There is none to opt out of; you may still put the request on record.",
          "**To limit the use of sensitive personal information.** We already use it only for the purposes the law permits without that right arising.",
          "**Not to be treated differently** for using a right. The price and the service stay the same.",
        ] },
      ],
    },
    {
      id: "how-to-use-them",
      heading: "How to Use Your Rights",
      body: [
        { p: `E-mail ${mailto("California privacy request")} from the address on your account, and say which right you are using. There is no self-serve tool yet; requests are handled by e-mail.` },
        { list: [
          "**Checking it is you.** We match the request to the account by its e-mail address, and may ask for more where the request is for a copy or a deletion.",
          "**Agents.** An authorised agent may act for you with your signed permission; we may confirm it with you.",
          "**Timing.** We confirm receipt within 10 business days and answer within 45 days. Where we need longer we tell you why, and take at most 45 days more.",
          "**Appeals.** If we decline a request we say why, and you may reply to ask us to look again.",
        ] },
      ],
    },
    {
      id: "shine-the-light",
      heading: "Shine the Light",
      body: [
        { p: "California Civil Code § 1798.83 lets residents ask which personal information a business disclosed to third parties for their own direct marketing. We disclose none for that purpose." },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `**${F.LEGAL_ENTITY}**, ${mailto("California privacy request")}.` },
      ],
    },
  ],
};
