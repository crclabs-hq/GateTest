import type { LegalDoc, LegalSection } from "../../../components/legal/LegalDocument";
import * as F from "../../_facts";
import { requireCompany } from "../company";

/**
 * Data for /legal/impressum. Built from the registered-company record only:
 * a section whose fact is optional and absent is left out, never rendered
 * with a gap.
 */
const MAIL = `[${F.SUPPORT_EMAIL}](mailto:${F.SUPPORT_EMAIL})`;

export function buildDoc(record: typeof F.COMPANY): LegalDoc {
  const c = requireCompany(record);
  const optional: LegalSection[] = [
    ...(c.taxNumber ? [{ id: "tax", heading: "Tax Registration", body: [{ p: `GST / VAT number: ${c.taxNumber}.` }] }] : []),
    ...(c.euRepresentative ? [{ id: "eu-representative", heading: "EU Representative", body: [{ p: `Our representative in the European Union under Article 27 of the GDPR is ${c.euRepresentative}.` }] }] : []),
    ...(c.ukRepresentative ? [{ id: "uk-representative", heading: "UK Representative", body: [{ p: `Our representative in the United Kingdom under Article 27 of the UK GDPR is ${c.ukRepresentative}.` }] }] : []),
  ];
  return {
    title: "Impressum / Legal Notice",
    intro: `Who operates ${F.siteHost()} and how to reach them.`,
    effective: F.POLICY_SET_DATE,
    sections: [
      {
        id: "operator",
        heading: "Operator",
        body: [
          { p: `${F.siteHost()} and the GateTest service are operated by **${c.registeredName}**, a company registered in ${c.countryOfRegistration} under number ${c.registrationNumber}.` },
          { p: `Registered office: ${c.registeredOffice}.` },
        ],
      },
      {
        id: "represented-by",
        heading: "Represented By",
        body: [{ p: `${c.responsiblePerson}, who is also responsible for the content of this site.` }],
      },
      {
        id: "contact",
        heading: "Contact",
        body: [{ p: `E-mail: ${MAIL}. This mailbox reaches the people who run the service and is the address for legal notices, privacy requests, and complaints.` }],
      },
      ...optional,
      {
        id: "disputes",
        heading: "Consumer Disputes",
        body: [
          { p: `If you have a complaint, write to us first at ${MAIL}; the [Terms of Service](/legal/terms#dispute-resolution-and-arbitration) set out what happens if we cannot resolve it. We are not obliged to take part in dispute resolution before a consumer arbitration board and have not agreed to. Your rights under the consumer law of the country you live in are unaffected.` },
        ],
      },
      {
        id: "content-and-links",
        heading: "Content and Links",
        body: [
          { p: "We are responsible for our own content on this site. Pages we link to on other sites are the responsibility of their operators; we checked them when we linked and remove a link when we learn that what it points to is unlawful." },
        ],
      },
      {
        id: "trade-marks",
        heading: "Trade Marks",
        body: [
          { p: "GateTest and the GateTest logo are our marks. Other names on this site belong to their owners and are used to identify their products." },
        ],
      },
    ],
  };
}
