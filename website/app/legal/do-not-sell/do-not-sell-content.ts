import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, mailto } from "../terms/terms-facts";

/** Data for /legal/do-not-sell. Every statement about cookies and trackers is the Cookie Policy's, from _facts.js COOKIES. */
const NON_ESSENTIAL = F.COOKIES.filter((c) => !c.essential).length;

export const DOC: LegalDoc = {
  title: "Do Not Sell or Share My Personal Information",
  intro: "GateTest does not sell personal information and does not share it for advertising. There is no switch to turn off because nothing is switched on. This page says what that means and how to make a request anyway.",
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "the-short-answer",
      heading: "The Short Answer",
      body: [
        { list: [
          "**We do not sell personal information**, and have not in the last 12 months.",
          "**We do not share personal information for cross-context behavioural advertising**, and have not in the last 12 months.",
          "**We run no advertising** and load no advertising or page-view analytics scripts on the site.",
          "**We do not buy personal information** from data brokers or build profiles of you from other sources.",
        ] },
        { p: "\"Sell\" and \"share\" are used here as the California Consumer Privacy Act defines them. The same is true under the other US state privacy laws that use those terms." },
      ],
    },
    {
      id: "what-we-do-disclose",
      heading: "What We Do Disclose, and to Whom",
      body: [
        { p: "Running the service means some personal information reaches companies that work for us: the payment processor, the server host, the e-mail sender, the AI provider when you use an AI feature, and the others on the [sub-processor list](/legal/sub-processors). Each receives only what its job needs and is bound by a contract that forbids it from using the information for its own purposes. The law calls these service providers, and a disclosure to one is not a sale or a share." },
        { p: "We also write results to your git host when you ask us to, and disclose information to authorities where the law requires it. The [Privacy Policy](/legal/privacy#sharing-and-sub-processors) lists every case." },
      ],
    },
    {
      id: "cookies-and-signals",
      heading: "Cookies and the Global Privacy Control",
      body: [
        { p: `The site sets the cookies it needs for sign-in and no advertising or cross-site tracking cookies. The ${NON_ESSENTIAL} browser-storage entries that are not strictly necessary stay in your browser or support error monitoring; none is used for advertising. The [Cookie Policy](/legal/cookies) lists every one.` },
        { p: "Some browsers send a **Global Privacy Control** signal to say you do not want your information sold or shared. We treat that signal as that request. Because we do not sell or share, it changes nothing about how the site treats you: a visitor with the signal and a visitor without it get the same site." },
      ],
    },
    {
      id: "make-a-request",
      heading: "Making a Request",
      body: [
        { p: `You can still put a request on record. E-mail ${mailto("Do not sell or share")} from the address on your account, or with enough detail for us to find your records. We confirm in writing that your information is not sold or shared, and note the request against your account so that it would bind us if our practice ever changed.` },
        { p: "An **authorised agent** may make the request for you with your signed permission. We may check with you directly that the permission is real." },
        { p: "You will not be treated differently for making a request: the price and the service stay the same." },
      ],
    },
    {
      id: "if-this-changes",
      heading: "If This Ever Changes",
      body: [
        { p: "If we ever proposed to sell or share personal information, we would change this page and the [Privacy Policy](/legal/privacy) first, tell account holders by e-mail, and provide a working opt-out before anything was sold or shared. Requests already on record would be honoured without your asking again." },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `**${F.LEGAL_ENTITY}**, ${mailto("Do not sell or share")}. Your other privacy rights are set out in the [Privacy Policy](/legal/privacy#your-rights) and the [California Notice](/legal/california-notice).` },
      ],
    },
  ],
};
