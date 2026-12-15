import type { LegalSection } from "../../components/legal/LegalDocument";
import { F, T, AI, AI_SECOND, mailto } from "./terms-facts";

const NAME = F.LEGAL_ENTITY;
const PAID_CAP = `the total Fees you actually paid to ${NAME} in the ${F.LIABILITY_LOOKBACK_MONTHS} months immediately before the event giving rise to the claim`;
const FREE_CAP = `US$${F.LIABILITY_FREE_CAP_USD} (or, only where applicable law prohibits a zero cap, the lowest amount permitted by law, not exceeding US$${F.LIABILITY_STATUTORY_FALLBACK_USD})`;

export const SECTIONS_2: LegalSection[] = [
  {
    id: "ai-features",
    heading: "AI Features",
    body: [
      { p: "The deterministic scan engine uses no AI: its modules are rule-based and produce the same Findings for the same input. AI Features run only on Plans and paths that include them, or when you invoke them yourself through the CLI or MCP server." },
      { p: `**What AI Features send.** When an AI Feature runs, the complete contents of the files being reviewed or fixed, their paths, and the related Finding text are sent to ${AI.entity}, our AI provider, together with our prompts. ${AI.name} retains API inputs and outputs for a standard ${F.AI_PROVIDER_RETENTION_DAYS} days and does not use them to train its models under its commercial terms. If you opt in to a second-opinion review on a ${T.forensic.name} scan, the same material is also sent to ${AI_SECOND.entity}. Details are in the [Privacy Policy](/legal/privacy) and on the [Sub-processors](/legal/sub-processors) page.` },
      { p: "**AI output can be wrong and carries no IP warranty.** Large language models are probabilistic. AI review, explanations, and generated fixes may be inaccurate, incomplete, out of date, insecure, or unsuitable for your codebase; they may flag non-issues, miss real ones, invent references, introduce new bugs, or inadvertently resemble publicly available or third-party code. **You must review, test, and clear the intellectual-property and licence compatibility of every AI-generated change before you merge it.** We never merge changes for you, provide no third-party IP warranty or indemnity on Output, and you are solely responsible for the code you ship." },
      { p: "**Bring your own key.** Where the Service lets you supply your own AI provider API key, that key is used only for the request you attach it to and is never stored, logged, or echoed back. You are responsible for the key, for the spend it incurs, and for complying with your provider's terms. The CLI and local MCP server always use your own key and never ours. Where you choose a model, the request is billed to whichever key funded it." },
      { p: "AI Features and their Output are information, not advice. They are not a substitute for a qualified engineer, a security professional, or legal counsel, and we are not liable for actions you take or decline to take on the basis of them." },
    ],
  },
  {
    id: "no-guarantee-of-detection",
    heading: "No Guarantee of Detection",
    body: [
      { p: "**A passing scan is not a warranty.** GateTest is an automated analysis tool. A pass, a score, a badge, or an empty Findings list means the modules that ran did not report an issue; it does not mean, and we do not represent, that your code is free of defects, vulnerabilities, licence problems, accessibility failures, or any other issue, or that it complies with any law, standard, or certification." },
      { p: "No automated tool finds every issue. Coverage depends on which modules ran, what your Plan includes, what the hosted engine can safely run, the languages and frameworks in your repository, and the state of the rules and models on the day of the scan. Findings may be false positives, may be mis-classified in severity, and may not apply to your context." },
      { p: "The Service supplements, and does not replace, code review, testing, professional security assessment, penetration testing, and compliance audit. Nothing the Service produces is legal, security, engineering, financial, or other professional advice. You are responsible for verifying Findings, for deciding what to do about them, and for the security and quality of what you deploy." },
      { p: `**No Third-Party Reliance and Not a Certification.** All Reports, Findings, scores, badges, SBOMs, AIBOMs, due-diligence or compliance packs, and attestations are generated exclusively for your own internal operational evaluation. They are **not** a security audit, penetration test, SOC 2, ISO 27001, HIPAA, PCI-DSS, or GDPR certification, third-party software licence legal opinion, merger-and-acquisition warranty, or cyber-insurability representation. **No third party** — including any acquirer, investor, lender, insurer, external auditor, customer of yours, or regulator — may rely on any Output, and ${NAME} owes no duty of care to any third party. If you choose to share a Report with a third party, you do so solely at your own risk, must leave all ${NAME} disclaimers and scope statements intact, and will indemnify ${NAME} under [Indemnification](#indemnification) against any third-party reliance claim.` },
      { p: "Without limiting the rest of these Terms, we are not liable for any defect, vulnerability, breach, outage, regulatory penalty, deal loss, or other loss in code or systems that the Service scanned, whether the scan passed or failed, or for any consequence of merging or declining to merge a proposed fix." },
    ],
  },
  {
    id: "high-risk-activities",
    heading: "High-Risk Activities",
    body: [
      { p: "The Service, the CLI, and all Output are **not** fault-tolerant and are **not** designed, manufactured, verified, or intended for use in **High-Risk Activities** (including nuclear facilities, aircraft or aviation navigation or communication systems, air traffic control, medical or life-support devices, autonomous vehicles, weapons systems, emergency services, or critical public infrastructure where a defect, missed detection, or faulty fix could lead to death, personal injury, or severe physical or environmental harm)." },
      { p: `You must not use the Service or rely on any Output for High-Risk Activities. To the fullest extent permitted by law, ${NAME} expressly disclaims any express or implied warranty of fitness for High-Risk Activities and accepts no liability whatsoever arising from any such use.` },
    ],
  },
  {
    id: "beta-features",
    heading: "Beta Features",
    body: [
      { p: "We may offer Beta Features. They are provided for evaluation, may be incomplete, may change or be withdrawn at any time without notice, and may not be subject to the same support, availability, or security commitments as the rest of the Service." },
      { p: "Beta Features are provided **as is** and are excluded from any warranty, indemnity, or service commitment in these Terms to the fullest extent the law allows. Use them at your own risk, and do not rely on them for production decisions unless you have verified the Output yourself." },
    ],
  },
  {
    id: "confidentiality",
    heading: "Confidentiality",
    body: [
      { p: "**Confidential Information** is non-public information one party discloses to the other that is marked confidential or that a reasonable person would understand to be confidential. Your Customer Content, Findings, and Reports are your Confidential Information. Our non-public features, roadmap, pricing offers, and API keys are ours." },
      { p: "Each party will use the other's Confidential Information only to perform under these Terms, will protect it with at least reasonable care, and will disclose it only to employees, contractors, and providers who need it and are bound by obligations at least as protective. We disclose your Confidential Information only to the providers on our [Sub-processors](/legal/sub-processors) page, to the extent needed to provide the Service." },
      { p: "These obligations do not cover information that is or becomes public without breach, was already known to the recipient, is independently developed, or is received from a third party without restriction. A party may disclose Confidential Information where the law or a court requires, after giving the other party notice where lawful and reasonable help to contest or limit the disclosure." },
      { p: "Confidentiality obligations last for three years after they are disclosed, and for as long as the information remains a trade secret." },
    ],
  },
  {
    id: "privacy-and-data-protection",
    heading: "Privacy and Data Protection",
    body: [
      { p: "Our [Privacy Policy](/legal/privacy) explains what personal information we collect, why, how long we keep it, and the rights you have. Our [Cookie Policy](/legal/cookies) lists every cookie and browser-storage key the Service sets." },
      { p: "Where you are subject to the GDPR, the UK GDPR, or similar law and we process personal data in Customer Content on your behalf, our [Data Processing Addendum](/legal/dpa) applies and forms part of these Terms. The providers we use to process your data, and what each receives, are listed on our [Sub-processors](/legal/sub-processors) page." },
      { p: `Requests to access, correct, export, or delete your personal information or Findings are handled by e-mail to ${mailto("Privacy request")}. We will verify the request and respond within the time the applicable law allows.` },
      { p: "You are responsible for having a lawful basis to submit any personal data contained in your Customer Content, and for telling the people it concerns where the law requires it." },
    ],
  },
  {
    id: "feedback",
    heading: "Feedback",
    body: [
      { p: "If you send us ideas, suggestions, bug reports, or other feedback about the Service, you grant us a perpetual, irrevocable, worldwide, royalty-free licence to use it for any purpose without obligation to you. Feedback is not Confidential Information, and we do not claim any right in your Customer Content by receiving it." },
    ],
  },
  {
    id: "suspension-and-termination",
    heading: "Suspension and Termination",
    body: [
      { p: `**By you.** You may stop using the Service at any time. Cancel subscriptions through the [billing portal](/billing), uninstall the GitHub App or disconnect your Merjax repositories to end our access, and e-mail ${mailto("Close account")} to close your Account.` },
      { p: "**By us.** We may suspend or terminate your access to all or part of the Service, with notice where practicable, if: you materially breach these Terms or the [Acceptable Use Policy](/legal/acceptable-use); a Fee is overdue; your use creates a security, legal, or operational risk to the Service, our providers, or other customers; we are required to by law or by a Git Host or payment provider; or you dispute a charge for a delivered scan with your card issuer rather than with us." },
      { p: "Where a breach can be cured, we will normally give you notice and a reasonable period to cure before terminating. Where immediate action is needed to protect the Service or others, or where the law requires it, we may act without prior notice and will notify you afterwards." },
      { p: "We may also stop providing the Service, or any Plan, on at least 30 days' notice; see [The Service](#the-service) for what happens to prepaid Fees." },
    ],
  },
  {
    id: "effect-of-termination",
    heading: "Effect of Termination",
    body: [
      { p: "When these Terms end: your right to use the Service ends; subscriptions are cancelled and no further renewal is charged; Fees already due remain payable; and any API keys are revoked. Fees paid for scans that were delivered are not refunded, except as the [Refund Policy](/legal/refunds) or a law that cannot be excluded provides." },
      { p: `We keep your Account record and Findings after termination so that you can return and see your history, and we delete them when you ask by e-mail to ${mailto("Deletion request")}. Records we are required to keep for tax, accounting, fraud-prevention, or legal purposes, including payment records and the audit log, are kept for the period the law requires, up to ${F.AUDIT_LOG_YEARS} years, and then deleted.` },
      { p: "On termination, your right to use the Service and the CLI ends and you must stop using any local copy of the CLI." },
      { p: "The sections that by their nature should survive do so, including [Your Content and Repositories](#your-content-and-repositories) as to Findings, [Our Intellectual Property](#our-intellectual-property), [No Guarantee of Detection](#no-guarantee-of-detection), [High-Risk Activities](#high-risk-activities), [Confidentiality](#confidentiality), [Disclaimer of Warranties](#disclaimer-of-warranties), [Limitation of Liability](#limitation-of-liability), [Indemnification](#indemnification), [Governing Law and Venue](#governing-law-and-venue), [Dispute Resolution and Arbitration](#dispute-resolution-and-arbitration), and [Limitation Period for Claims](#limitation-period)." },
    ],
  },
  {
    id: "disclaimer-of-warranties",
    heading: "Disclaimer of Warranties",
    body: [
      { p: "**TO THE FULLEST EXTENT PERMITTED BY LAW, THE SERVICE AND ALL OUTPUT ARE PROVIDED \"AS IS\" AND \"AS AVAILABLE\", WITHOUT WARRANTY OF ANY KIND, EXPRESS, IMPLIED, OR STATUTORY, INCLUDING ANY WARRANTY OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, NON-INFRINGEMENT, ACCURACY, OR THAT THE SERVICE WILL BE UNINTERRUPTED, TIMELY, SECURE, OR ERROR-FREE.** We do not warrant that the Service will detect any particular issue, that Findings or AI Output are correct, or that any defect will be fixed." },
      { p: "We work to keep the Service available but do not guarantee that it will be. The only commitment we make about availability, and the only remedy for an outage, is the service credit set out in the [Service Level Agreement](/legal/sla), subject to your rights as a consumer below. We may take the Service down for maintenance, and will announce planned maintenance in advance where practicable." },
      { p: "**Consumer rights come first.** If you buy the Service as a consumer, for personal, domestic, or household use, the New Zealand Consumer Guarantees Act 1993 gives you guarantees that these Terms do not and cannot take away: among them, that the Service will be carried out with reasonable care and skill, will be reasonably fit for any particular purpose you made known to us, and will be completed within a reasonable time. Where we fail to meet a guarantee, you may require us to remedy the failure within a reasonable time, which for a scan means running it again or fixing what went wrong; and where the failure cannot be remedied, or is of a substantial character, you may cancel the contract and obtain a refund, and may claim for reasonably foreseeable loss that results. Nothing in these Terms, the [Refund Policy](/legal/refunds), or the [Service Level Agreement](/legal/sla) excludes, restricts, or modifies those rights, your rights under the Fair Trading Act 1986, or any right under another law that cannot be excluded by agreement, and every disclaimer, exclusion, and limit in these Terms is to be read subject to them." },
      { p: `**Business customers (New Zealand CGA s 43 and FTA s 5D contracting-out).** This paragraph applies only if you are in trade and acquire the Service in trade, that is, for the purposes of a business. In that case, you and ${NAME} confirm that **both parties are in trade**, that the Service is supplied and acquired **in trade**, and you and ${NAME} **agree in writing by these Terms to contract out of the Consumer Guarantees Act 1993 (under section 43 of that Act) and sections 9, 12A, 13, and 14(1) of the Fair Trading Act 1986 (under section 5D of that Act)** to the fullest extent permitted by law. You further acknowledge, for the purposes of the Contract and Commercial Law Act 2017 (New Zealand) and otherwise to the fullest extent permitted by law, that you have not relied on any representation or statement not expressly set out in these Terms. Both parties confirm that it is **fair and reasonable** to be bound by this contracting-out given the automated nature of the Service, the price of the Plans, your ability to independently inspect and test your own code and all Output, the availability of alternative tools and professional advisers, and your opportunity to take independent legal advice. If you are not in trade, or do not acquire the Service in trade, this paragraph does not apply to you.` },
      { p: "The CLI is proprietary software and is provided \"as is\" without warranty, on the same terms as the rest of the Service." },
    ],
  },
  {
    id: "limitation-of-liability",
    heading: "Limitation of Liability",
    body: [
      { p: `**Exclusions.** TO THE FULLEST EXTENT PERMITTED BY LAW, ${NAME.toUpperCase()} AND ITS AFFILIATES, OWNERS, DIRECTORS, OFFICERS, EMPLOYEES, CONTRACTORS, LICENSORS, AND PROVIDERS WILL NOT BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES, OR FOR ANY LOSS OF PROFITS, REVENUE, BUSINESS, GOODWILL, DATA, SOURCE CODE, OR ANTICIPATED SAVINGS, BUSINESS INTERRUPTION, SECURITY BREACH OR INCIDENT-RESPONSE COSTS, RANSOM OR EXTORTION PAYMENTS, REGULATORY FINES OR PENALTIES, MERGER, ACQUISITION, OR VALUATION LOSSES, OR COST OF SUBSTITUTE SERVICES, ARISING OUT OF OR RELATED TO THESE TERMS OR THE SERVICE, UNDER ANY THEORY OF LIABILITY (CONTRACT, TORT INCLUDING NEGLIGENCE, BREACH OF STATUTORY DUTY, MISREPRESENTATION, OR EQUITY), EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.` },
      { p: `**The aggregate cap.** TO THE FULLEST EXTENT PERMITTED BY LAW, OUR TOTAL CUMULATIVE LIABILITY FOR ALL CLAIMS ARISING OUT OF OR RELATED TO THESE TERMS, THE DPA, THE SLA, OR THE SERVICE, IN AGGREGATE ACROSS ALL CLAIMS AND CAUSES OF ACTION, WILL NOT EXCEED: (A) FOR PAID SELF-SERVE PLANS, ${PAID_CAP.toUpperCase()}; AND (B) FOR FREE SCANS, THE FREE CLI, THE LOCAL MCP SERVER, AND BETA FEATURES, ${FREE_CAP.toUpperCase()}. Multiple claims, scans, or theories of liability do not enlarge or stack this single aggregate cap.` },
      { p: "Without limiting the above, we are not liable for: defects, vulnerabilities, breaches, outages, or losses in code or systems the Service scanned, whether the scan passed or failed; the consequences of merging or not merging a proposed fix; actions or business decisions taken on the basis of Findings, Reports, attestations, or AI Output; any third-party reliance on Output; High-Risk Activities; the acts or omissions of Git Hosts, payment providers, AI providers, or other third parties; or any loss arising from your use of the CLI, which is provided free and without warranty." },
      { p: "**What is not limited.** Nothing in these Terms excludes or limits liability for death or personal injury caused by negligence, for fraud or fraudulent misrepresentation, for your obligation to pay Fees, for your indemnification obligations, for your breach of [Our Intellectual Property](#our-intellectual-property) or [Acceptable Use](#acceptable-use), or for any liability that applicable law does not allow to be excluded or limited. In particular, if you are a consumer, the exclusions and caps in this section do not apply to your non-waivable rights and remedies under the Consumer Guarantees Act 1993, the Fair Trading Act 1986, or mandatory consumer law in your jurisdiction. Where liability under such a law can be limited, it is limited to the greatest extent the law permits, including, at our option, resupplying the Service or paying the cost of resupply." },
      { p: "These limitations are an essential part of the bargain between you and us and reflect the Service's price. They apply even if a remedy fails of its essential purpose." },
    ],
  },
  {
    id: "indemnification",
    heading: "Indemnification",
    body: [
      { p: `**By you.** To the fullest extent permitted by law, you will defend, indemnify, and hold harmless ${NAME} and its affiliates, owners, directors, officers, employees, contractors, and licensors from and against any third-party claim, demand, regulatory investigation, or proceeding, and all resulting losses, damages, liabilities, penalties, costs, and reasonable legal fees, arising out of or related to: (a) your Customer Content (including any intellectual-property, privacy, or trade-secret claim); (b) your breach of these Terms or the [Acceptable Use Policy](/legal/acceptable-use); (c) your scanning of, accessing, or writing to any repository, live website URL, WordPress site, or system you were not authorised in writing to scan or modify; (d) submitting hostile, malicious, or resource-exhaustion payloads; (e) your use of Output, including merging any proposed fix or any third-party software licence or IP claim arising from code you merge; (f) any claim by a third party (including an acquirer, investor, lender, insurer, auditor, regulator, or your client) who received or relied on a Report, score, badge, SBOM, or attestation you shared; (g) any use in violation of [High-Risk Activities](#high-risk-activities); or (h) your violation of any applicable law or third-party right.` },
      { p: `**No vendor indemnification on self-serve, free, CLI, or beta Plans.** For all self-serve Plans, free scans, the CLI, the local MCP server, and Beta Features, ${NAME} provides **no indemnification** of any kind. Intellectual-property indemnification by ${NAME} is offered solely under a separately executed Enterprise Agreement signed by both parties, subject to the exclusions, procedures, and super-cap specified in that agreement.` },
      { p: `**Conditions.** We will notify you promptly of any claim subject to your indemnification obligation, allow you to control the defence and settlement (provided your counsel is reasonably acceptable to us), and give reasonable cooperation at your expense. You may not settle any claim in a way that admits fault or liability by ${NAME}, imposes any obligation or restriction on ${NAME}, or fails to include an unconditional release of ${NAME}, without our prior written consent. We may participate in the defence with counsel of our own choosing at our expense.` },
    ],
  },
];
