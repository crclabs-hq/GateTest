import type { LegalDoc } from "../../../components/legal/LegalDocument";
import * as F from "../../_facts";
import { requireCompany } from "../company";

/**
 * Data for /legal/compliance. These are statements a company makes about its
 * own conduct, so they are published only in the name of the registered
 * company (the page is gated until it is on record). The page states what is
 * true of a small software business and claims no programme, audit or
 * certificate that does not exist.
 */
const MAIL = `[${F.SUPPORT_EMAIL}](mailto:${F.SUPPORT_EMAIL})`;

export function buildDoc(record: typeof F.COMPANY): LegalDoc {
  const c = requireCompany(record);
  return {
    title: "Corporate Compliance",
    intro: `The statements ${c.registeredName} makes about how it does business: modern slavery, bribery, sanctions and export control, and how to raise a concern.`,
    effective: F.POLICY_SET_DATE,
    sections: [
      {
        id: "who-makes-these-statements",
        heading: "Who Makes These Statements",
        body: [
          { p: `**${c.registeredName}** (${c.countryOfRegistration}, registration ${c.registrationNumber}), which operates GateTest. They are made by ${c.responsiblePerson}.` },
        ],
      },
      {
        id: "modern-slavery",
        heading: "Modern Slavery and Human Trafficking",
        body: [
          { p: "We do not use forced, bonded, or child labour, and will not knowingly buy from anyone who does. GateTest is a software service: what we buy is hosting, payment processing, e-mail delivery, and AI services from the companies on the [sub-processor list](/legal/sub-processors), each of which publishes its own statement." },
          { p: "We are below the size at which the United Kingdom and Australian modern-slavery laws require an annual statement, and we publish this one voluntarily. If we learn of slavery or trafficking in our supply chain we will stop buying from that supplier and report it to the authorities." },
        ],
      },
      {
        id: "anti-bribery",
        heading: "Bribery and Corruption",
        body: [
          { p: "We do not offer, pay, ask for, or accept bribes or facilitation payments, to or from anyone, in any country, directly or through someone acting for us. We do not give or accept gifts or hospitality meant to influence a business decision. This applies to everyone who works for us or on our behalf." },
        ],
      },
      {
        id: "sanctions-and-export",
        heading: "Sanctions and Export Control",
        body: [
          { p: "We do not knowingly provide the service to a person, organisation, or country with which the sanctions laws that apply to us forbid dealing, and our payment processor screens payments. The [Terms of Service](/legal/terms#export-controls-and-sanctions) require customers to confirm they are not such a person and not to use the service in breach of export-control law." },
        ],
      },
      {
        id: "money-laundering",
        heading: "Money Laundering",
        body: [
          { p: "We take payment only by card and the other methods our payment processor offers, through that processor, which carries out its own checks. We do not accept cash or cryptocurrency, hold customer funds, or make payments to third parties on a customer's behalf." },
        ],
      },
      {
        id: "raising-a-concern",
        heading: "Raising a Concern",
        body: [
          { p: `If you believe we, or someone acting for us, have broken the law or a statement on this page, tell us at ${MAIL}. You may do so without giving your name. We will not retaliate against anyone who raises a concern in good faith, and we will not allow anyone working for us to.` },
        ],
      },
      {
        id: "contact",
        heading: "Contact",
        body: [
          { p: `**${c.registeredName}**, ${c.registeredOffice}. ${MAIL}.` },
        ],
      },
    ],
  };
}
