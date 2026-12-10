import type { LegalDoc } from "../components/legal/LegalDocument";
import { F, mailto } from "../legal/terms/terms-facts";

const NAME = F.LEGAL_ENTITY;

/**
 * Word-for-word Enterprise Master Subscription Agreement (MSA) & Order Form
 * framework published for enterprise procurement and legal counsel review.
 * Every entity, governing-law, venue and retention fact is imported from `_facts.js`.
 */
export const ENTERPRISE_MSA_DOC: LegalDoc = {
  title: "Enterprise Master Subscription Agreement (MSA) & Order Form Schedule",
  intro: `Standard commercial framework for negotiated Enterprise accounts with ${NAME}. Self-serve Plans remain governed strictly by the online [Terms of Service](/legal/terms). To request an executable Order Form, e-mail ${mailto("Enterprise MSA")}.`,
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "msa-structure",
      heading: "1. Structure, Order Forms and Precedence",
      body: [
        { p: `This Enterprise Master Subscription Agreement governs Enterprise hosted scanning, CLI and CI licensing, hosted MCP access, audit packs, and dedicated support ordered under mutually executed Order Forms referencing this agreement.` },
        { p: `**Order of precedence.** In the event of conflict, precedence runs in descending order: (a) the executed Order Form (solely for commercial scope, pricing, and term); (b) the [Data Processing Addendum](/legal/dpa) solely for personal data protection; (c) this Enterprise MSA; and (d) the [Acceptable Use Policy](/legal/acceptable-use) and [Service Level Agreement](/legal/sla). Pre-printed terms on any purchase order or vendor portal are void.` },
      ],
    },
    {
      id: "msa-licence-and-restrictions",
      heading: "2. Licence, Authorised Targets and Strict Restrictions",
      body: [
        { p: `Subject to timely payment and compliance with this agreement and the Acceptable Use Policy, ${NAME} grants the Enterprise Customer a limited, non-exclusive, non-transferable, non-sublicensable, revocable right during the Subscription Term to use the Service solely for internal software engineering, security, and compliance operations.` },
        { p: `**Authorised targets only.** Customer warrants on an ongoing basis that it owns or holds express written authorisation from the owner for every repository, live website URL, WordPress installation, or system submitted, and that scanning complies with all applicable computer-access laws (including the New Zealand Crimes Act 1961, US Computer Fraud and Abuse Act, and UK Computer Misuse Act 1990).` },
        { p: `**Anti-extraction, anti-training and anti-benchmarking.** Customer will not copy, modify, reverse-engineer, decompile, or extract scan rules, precision thresholds, prompts, or source code; use the Service, CLI, Output, Findings, or rule metadata to train, fine-tune, distill, or evaluate competing AI models or static analysers; publish comparative benchmarks without prior written consent; resell or white-label Reports as a commercial auditing service; or submit hostile or resource-exhaustion payloads.` },
      ],
    },
    {
      id: "msa-fees",
      heading: "3. Fees, Invoicing, Taxes and Non-Cancellable Term",
      body: [
        { p: `Enterprise Fees are invoiced upfront in US dollars and due within 30 days of invoice date without set-off or deduction. Except upon termination by Customer for ${NAME}'s uncured material breach or an infringement-remedy termination, all Order Forms are non-cancellable and all Fees are non-refundable.` },
        { p: `Overdue undisputed amounts accrue interest at the lesser of 1.5 percent per month or the maximum rate permitted by law, plus reasonable collection costs. Fees exclude GST, VAT, sales tax, and withholding taxes; Customer grosses up any required withholding so ${NAME} receives the full invoiced Fee.` },
      ],
    },
    {
      id: "msa-output-non-reliance",
      heading: "4. Output Non-Exclusivity, AI Review and No Third-Party Reliance",
      body: [
        { p: `Customer retains ownership of Customer Content. Hosted source-code working copies are deleted upon scan completion. Because static rules and large language models naturally produce identical or similar remediation patterns across codebases, Customer receives no exclusive rights in generic remediation patterns or similar Output generated for other customers.` },
        { p: `AI-generated reviews and fix PRs are probabilistic and never merged automatically. Customer is solely responsible for testing and clearing open-source and third-party IP compatibility before merging.` },
        { p: `**No third-party reliance.** Reports, Findings, scores, badges, SBOMs, AIBOMs, due-diligence or M&A packs, and attestations are strictly for Customer's internal evaluation. They are not security audits, penetration tests, SOC 2, ISO 27001, HIPAA, PCI-DSS, or GDPR certifications, legal opinions, or M&A warranties. No acquirer, investor, lender, insurer, auditor, regulator, or Customer client may rely on Output, and ${NAME} owes no duty of care to any third party.` },
      ],
    },
    {
      id: "msa-high-risk",
      heading: "5. High-Risk Activities Prohibition",
      body: [
        { p: `The Service, CLI, and Output are not fault-tolerant and are strictly prohibited for High-Risk Activities (nuclear, aviation, air traffic control, medical or life-support devices, autonomous vehicles, weapons, emergency services, or critical public infrastructure where failure or missed detection could cause death, injury, or severe environmental harm). ${NAME} disclaims all fitness warranties and accepts zero liability for High-Risk use.` },
      ],
    },
    {
      id: "msa-nz-b2b",
      heading: "6. Warranties and New Zealand B2B Contracting-Out (CGA s 43 & FTA s 5D)",
      body: [
        { p: `THE SERVICE, CLI, BETA FEATURES, AND ALL OUTPUT ARE PROVIDED "AS IS" AND "AS AVAILABLE" WITHOUT EXPRESS, IMPLIED, OR STATUTORY WARRANTIES. SERVICE CREDITS UNDER THE SLA ARE CUSTOMER'S SOLE AND EXCLUSIVE REMEDY FOR AVAILABILITY OR DOWNTIME.` },
        { p: `Both ${NAME} and Customer confirm in writing that both parties are in trade, the Service is supplied and acquired in trade for business purposes, and to the fullest extent permitted by law the parties contract out of the New Zealand Consumer Guarantees Act 1993 (section 43) and sections 9, 12A, 13, and 14(1) of the Fair Trading Act 1986 (section 5D), acknowledge non-reliance under the Contract and Commercial Law Act 2017, and agree that this contracting-out is fair and reasonable.` },
      ],
    },
    {
      id: "msa-liability-and-indemnity",
      heading: "7. Limitation of Liability and Scoped Enterprise IP Indemnity",
      body: [
        { p: `**Consequential damages exclusion.** Neither party (nor ${NAME}'s affiliates, licensors, or sub-processors) is liable for indirect, incidental, special, consequential, exemplary, or punitive damages, lost profits, revenue, data, source code, business interruption, security-breach or incident-response costs, ransom payments, regulatory fines, or M&A valuation losses.` },
        { p: `**General aggregate cap.** Except for excluded claims and the IP indemnity super-cap below, each party's total cumulative liability across this agreement, all Order Forms, the DPA, and the SLA will not exceed the total Fees actually paid or payable under the applicable Order Form in the ${F.LIABILITY_LOOKBACK_MONTHS} months immediately preceding the event giving rise to liability (and US$${F.LIABILITY_FREE_CAP_USD} for free trials, Beta Features, or free CLI use).` },
        { p: `**Customer indemnification.** Customer defends and indemnifies ${NAME} and its affiliates, licensors, directors, officers, employees, and contractors against third-party claims arising from Customer Content, unauthorised scanning, breach of restrictions or High-Risk prohibitions, hostile payloads, merged code or licence claims, or any third-party reliance on shared Output.` },
        { p: `**Enterprise IP indemnity (signed Enterprise MSA only, super-capped).** Solely where expressly included in a signed Enterprise Order Form, ${NAME} will defend Customer against third-party claims alleging that the proprietary hosted scan engine directly infringes a copyright or trade mark (excluding Customer Content, Output, AI fixes, CLI, Beta, open-source or third-party components, combinations, or unapproved modifications), subject to a strict super-cap stated in the Order Form (default equal to the general aggregate cap) and exclusive mitigation remedies (procure rights, modify/replace, or terminate with pro-rata refund of prepaid unused Fees).` },
      ],
    },
    {
      id: "msa-governing-law",
      heading: "8. Governing Law, NZIAC Arbitration, One-Year Limit and Formal Service",
      body: [
        { p: `Governed by the laws of ${F.GOVERNING_LAW} (excluding CISG). After 60 days of senior-executive negotiation, unresolved disputes go to binding individual arbitration administered by the New Zealand International Arbitration Centre (NZIAC), seated in ${F.ARBITRATION_SEAT}, in English. Any claim must be commenced within ${F.LIABILITY_CLAIM_LIMIT_YEARS} year after accrual or it is permanently barred (except non-payment of Fees or infringement of ${NAME}'s IP).` },
        { p: `Customer may not assign this agreement without ${NAME}'s prior written consent (and never to a direct competitor of ${NAME}). The disclaimers, liability limitations, and indemnification protections in favour of ${NAME}'s affiliates and licensors are expressly intended to confer an enforceable benefit under Subpart 1 of Part 2 of the New Zealand Contract and Commercial Law Act 2017 without imposing any contractual obligation on them. ${NAME} does not accept service of legal process or court proceedings by e-mail; formal statutory service under New Zealand law is required.` },
      ],
    },
  ],
};
