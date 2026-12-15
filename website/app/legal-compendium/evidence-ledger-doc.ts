import type { LegalDoc } from "../components/legal/LegalDocument";
import { F } from "../legal/terms/terms-facts";

const NAME = F.LEGAL_ENTITY;

/**
 * Word-for-word transparency disclosure describing GateTest's first-party,
 * server-side, hash-chained Consent & Delivery Evidence Ledger and explicit
 * prohibition on raw keystroke logging.
 */
export const EVIDENCE_LEDGER_DOC: LegalDoc = {
  title: "Transaction Proof, Refund Verification & No-Keylogging Ledger",
  intro: `How ${NAME} verifies service delivery, evaluates refund requests fairly under our [Refund Policy](/legal/refunds), and defends payment disputes without invasive tracking or raw keystroke capture.`,
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "evidence-no-keylogging",
      heading: "1. Explicit Guarantee: Zero Keystroke Logging",
      body: [
        { p: `**${NAME} never records raw keystrokes, form input text, passwords, payment card details, or unconsented DOM session recordings.** Our privacy and evidence architecture enforces a fail-closed server-side allow-list that rejects keystroke, secret, credential, and source-code fields before any audit record can be written.` },
        { p: `Optional masked error-monitoring session replay is disabled by default and activates only after explicit, version-matched opt-in consent via the consent banner, with all text masked and all media blocked (see the [Privacy Policy](/legal/privacy) and [Cookie Policy](/legal/cookies)).` },
      ],
    },
    {
      id: "evidence-what-we-record",
      heading: "2. What Our Hash-Chained Audit Ledger Records",
      body: [
        { p: `To perform our contract with you, verify refund eligibility objectively, and defend against fraudulent payment disputes (lawful basis: performance of a contract and legitimate interest in fraud prevention under GDPR Art. 6(1)(b) and (f), and New Zealand Privacy Act 2020 Information Privacy Principle 1), ${NAME} appends tamper-evident, SHA-256 hash-chained server-side records retained for up to ${F.AUDIT_LOG_YEARS} years:` },
        { list: [
          "**Consent receipt:** timestamp, policy version and revision date, business-in-trade attestation, immediate-delivery waiver confirmation, target-authorisation confirmation, checkout session identifier, and one-way cryptographic hashes of client IP and user agent.",
          "**Authentication and target record:** verified account identifier, sign-in method, and a cryptographic hash of the repository or website target submitted.",
          "**Scan execution record:** scan identifier, tier, start and completion timestamps, module count, commit SHA, finding count, verdict, and whether any failure originated inside our systems or from external repository/site access.",
          "**Service delivery and consumption proof:** exact server-side timestamps whenever a report page is opened, a PDF/SARIF/JSON/SBOM export is downloaded, a transactional report e-mail is confirmed delivered by our mail provider (message identifier), a pull-request comment, commit status, or fix pull request is posted to your Git Host, or a hosted MCP API tool is invoked.",
        ] },
      ],
    },
    {
      id: "evidence-refund-verification",
      heading: "3. How Refund Eligibility and Disputes Are Decided",
      body: [
        { list: [
          "**Billing errors (duplicate charge, wrong amount, unauthorised charge):** always refunded via Stripe within 3 business days regardless of delivery status.",
          "**Failed or undelivered scans:** where our ledger shows zero delivery events due to a fault in our systems, we fix the fault and re-run the scan at no cost first, and refund in full if a re-run cannot be provided within a reasonable time. Where the cause was external (missing permissions or unreachable site), we provide a free re-run once cleared.",
          "**Delivered scans:** where our hash-chained ledger records completed execution and verified server-side delivery, business-in-trade purchases are final under New Zealand Consumer Guarantees Act 1993 s 43 and Fair Trading Act 1986 s 5D. Consumer claims raising non-waivable statutory rights (New Zealand CGA, Australian Consumer Law, or EU/UK withdrawal rights where no affirmative waiver was logged) are routed for human legal verification so mandatory consumer law is always honoured.",
          "**Chargeback defence:** if a card dispute is filed on a verified delivered scan, we submit our redacted, hash-chained server-side consent and delivery evidence dossier to the card issuer.",
        ] },
      ],
    },
    {
      id: "evidence-statute-watch",
      heading: "4. Multi-Jurisdiction Statutory Change Monitoring",
      body: [
        { p: `Because ${NAME} operates from ${F.GOVERNING_LAW} and serves customers globally in US dollars, we maintain an automated statutory-change monitor tracking official government legislation endpoints across New Zealand (Consumer Guarantees Act 1993, Fair Trading Act 1986, Privacy Act 2020, Contract and Commercial Law Act 2017, Crimes Act 1961), the United Kingdom (Consumer Rights Act 2015, Data Protection Act 2018), the European Union (GDPR, Consumer Rights Directive), Australia (Australian Consumer Law), and the United States (18 U.S.C. 1030) so legal updates are flagged promptly for counsel review.` },
      ],
    },
  ],
};
