import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, mailto } from "../terms/terms-facts";

/** Data for /legal/children. Ages come from _facts.js (the Terms and the Privacy Policy state the same two). */
export const DOC: LegalDoc = {
  title: "Children's Privacy",
  intro: "GateTest is a tool for software developers and the organisations they work for. It is not made for children, and we do not knowingly collect personal data from them.",
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "who-the-service-is-for",
      heading: "Who the Service Is For",
      body: [
        { p: `You must be at least ${F.ACCOUNT_MINIMUM_AGE} years old, or the age of legal majority where you live if that is higher, to hold a GateTest account or buy from us. The [Terms of Service](/legal/terms#eligibility-and-accounts) say the same.` },
        { p: "Nothing on the site is directed at children: there is no content, feature, or advertising aimed at them." },
      ],
    },
    {
      id: "what-we-do-not-collect",
      heading: "What We Do Not Collect",
      body: [
        { p: `We do not knowingly collect personal data from anyone under ${F.CHILD_AGE}. That covers the age limits in the United States Children's Online Privacy Protection Act (under 13), the EU and UK data-protection laws (13 to 16, depending on the country), and California's rule on selling the information of people under 16. We do not sell anyone's information in any case.` },
        { p: "We do not ask for a date of birth, so we do not hold one. We rely on the account holder's confirmation, in accepting the Terms of Service, that they are old enough." },
      ],
    },
    {
      id: "if-a-child-has-used-the-service",
      heading: "If a Child Has Used the Service",
      body: [
        { p: `If we learn that we hold personal data from a child under ${F.CHILD_AGE}, we delete the account and the data. If you are a parent or guardian and believe your child has given us personal data, e-mail ${mailto("Child's data")}. Tell us the e-mail address or git-host login used, and we will find the account, tell you what we hold, and delete it.` },
      ],
    },
    {
      id: "code-written-by-young-developers",
      heading: "Students and Young Developers",
      body: [
        { p: "A school, a course, or an employer that holds its own account may scan code written by people younger than the limits above. The account holder is then responsible for having the right to do so, and for any consent the law requires. The free command-line tool runs on the user's own machine; the only thing it sends us is the anonymous usage signal described in the [Privacy Policy](/legal/privacy#information-we-collect), which can be turned off." },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `**${F.LEGAL_ENTITY}**, ${mailto("Child's data")}. The [Privacy Policy](/legal/privacy) describes everything else we do with personal data.` },
      ],
    },
  ],
};
