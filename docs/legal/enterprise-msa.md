# GateTest Enterprise Master Subscription Agreement (MSA) — Counsel Review Draft

> **STATUS: PREPARED FOR NEW ZEALAND COMMERCIAL LAWYER REVIEW AND SIGN-OFF.**
> Do not execute with customers until `[SUPPLIER LEGAL NAME]` is incorporated in New Zealand, all bracketed fields are completed, and licensed New Zealand counsel has approved the final wording.

---

## Parties

This **Enterprise Master Subscription Agreement** (**"Agreement"**) is entered into on `[EFFECTIVE DATE]` between:

1. **`GateTest Limited`** (pending NZ Companies Office registration — Company Number `[COMPANY NUMBER]`, NZBN `[NZBN]`), trading as **GateTest** (licensed operating company), with its registered office at `[REGISTERED OFFICE ADDRESS, NEW ZEALAND]` (**"GateTest"**, **"Supplier"**, **"we"**, **"us"**); and
2. **`[CUSTOMER LEGAL NAME]`** (Company / Registration Number `[CUSTOMER REG NO.]`), with its principal place of business at `[CUSTOMER ADDRESS]` (**"Customer"**, **"you"**).

---

## 1. Structure, Order Forms & Precedence

1.1 **Order Forms.** GateTest will provide the enterprise hosted scanning, CLI/CI licensing, MCP access, audit packs, and/or support services described in one or more mutually executed **Order Forms** referencing this Agreement (together, the **"Service"**).
1.2 **Order of Precedence.** In the event of conflict, precedence runs in this descending order: (a) the applicable executed Order Form (solely for commercial scope, pricing, and term); (b) the [Data Processing Addendum](/legal/dpa) (**"DPA"**) solely for personal data protection; (c) this Agreement; and (d) the [Acceptable Use Policy](/legal/acceptable-use) (**"AUP"**) and [Service Level Agreement](/legal/sla) (**"SLA"**). Any pre-printed terms on a Customer purchase order, vendor portal, or invoice acknowledgement are void and rejected.
1.3 **Enterprise-Only Separation.** This Agreement supersedes the online self-serve Terms of Service solely for the Order Forms executed hereunder. Unexecuted self-serve accounts remain governed by the online Terms of Service.

## 2. Licence, Authorised Targets & Strict Restrictions

2.1 **Right to Use.** Subject to timely payment of all Fees and strict compliance with this Agreement and the AUP, GateTest grants Customer a limited, non-exclusive, non-transferable, non-sublicensable, revocable right during the applicable Subscription Term to access and use the Service solely for Customer's own internal software engineering, security, and compliance operations.
2.2 **Authorised Targets Only.** Customer represents and warrants on an ongoing basis that it owns or holds express written authorisation from the owner for every repository, live website URL, WordPress installation, cloud configuration, or system submitted to the Service, and that scanning and (where enabled) writing branches/pull requests complies with all applicable computer-access laws (including the New Zealand Crimes Act 1961, US CFAA, and UK Computer Misuse Act 1990).
2.3 **Strict Restrictions (Anti-Extraction, Anti-Training, Anti-Benchmarking).** Customer will not, and will not permit any affiliate, contractor, or third party to:
  (a) copy, modify, adapt, translate, or create derivative works of the Service, CLI, packs, or documentation;
  (b) reverse-engineer, decompile, disassemble, or attempt to extract or reconstruct scan rules, precision thresholds, prompts, detection logic, weights, or source code (except to the minimum extent permitted by non-waivable law);
  (c) use the Service, CLI, Output, Findings, or rule metadata to train, fine-tune, distill, calibrate, or evaluate any competing AI model, static analyser, SAST/SCA scanner, or automated code-review product;
  (d) publish or disclose comparative accuracy, latency, or security benchmarks of GateTest without GateTest's prior written consent;
  (e) resell, white-label, time-share, or offer GateTest Reports or scans to third parties as a commercial scanning, auditing, or certification service; or
  (f) submit zip bombs, ReDoS payloads, adversarial archives, SSRF targets, or workloads designed to probe, overload, or bypass controls.
2.4 **Immediate Protective Suspension.** GateTest may immediately throttle, abort, or suspend access without liability if Customer's use threatens security, stability, or third-party rights, breaches Section 2.2, 2.3, or 5, or if undisputed Fees are more than 15 days overdue after written notice.

## 3. Fees, Invoicing, Taxes & Non-Cancellable Subscriptions

3.1 **Fees & Payment.** Customer will pay all Fees stated in each Order Form in US dollars (unless otherwise specified) within **30 days** of invoice date, without set-off, deduction, or counterclaim.
3.2 **Non-Cancellable & Non-Refundable.** Except where expressly provided in Section 8.2 (termination for uncured material breach by GateTest) or Section 10.2(c) (IP infringement termination refund), all Order Forms are **non-cancellable** and all Fees paid or payable are **non-refundable**.
3.3 **Late Payment.** Overdue undisputed amounts accrue interest at the lesser of **1.5% per month** (compounded monthly) or the maximum rate permitted by law, plus reasonable collection costs and legal fees.
3.4 **Taxes.** Fees exclude GST, VAT, sales, use, and withholding taxes. Customer is responsible for all such taxes (other than GateTest's net income tax). If withholding tax is required by law, Customer will gross up the payment so GateTest receives the full invoiced Fee net of withholding.
3.5 **Renewal Uplift.** Unless either party gives written notice of non-renewal at least **60 days** before the end of the then-current Subscription Term, the Order Form renews for successive 12-month periods at GateTest's then-current list price or a `[7% / CPI + 5%]` uplift, whichever is agreed in the Order Form.

## 4. Customer Content, Output, Non-Exclusivity & No Third-Party Reliance

4.1 **Customer Content.** Customer retains all right, title, and interest in Customer Content. Customer grants GateTest a limited licence to fetch, process, transmit to approved Sub-processors, and generate Output solely to deliver, secure, and support the Service. Hosted source-code working copies are deleted upon scan completion.
4.2 **Output & Non-Exclusivity.** Subject to payment of Fees, Customer may use Output for its internal business operations. Because deterministic rules and LLMs naturally produce identical or substantially similar findings and remediation patterns across codebases, nothing grants Customer exclusivity in generic remediation patterns, rule logic, templates, or similar Output generated for other customers, and Customer waives any claim based on Output similarity.
4.3 **AI Features & Human Review.** AI-generated reviews, explanations, and fix PRs are probabilistic, may be wrong or insecure, and may resemble publicly available or open-source code. GateTest never merges code automatically. Customer is solely responsible for reviewing, testing, and clearing third-party IP and open-source licence compatibility of every change before merging.
4.4 **No Guarantee of Detection.** Automated analysis does not detect every vulnerability, defect, or licence issue. A passing scan, score, badge, SBOM, AIBOM, or attestation is **not** a warranty of bug-free, secure, or compliant software.
4.5 **No Third-Party Reliance & Not a Certification.** Reports, Findings, scores, badges, SBOMs, AIBOMs, due-diligence or M&A data-room packs, and attestations are solely for Customer's internal evaluation. They are **not** a security audit, penetration test, SOC 2, ISO 27001, HIPAA, PCI-DSS, or GDPR certification, open-source legal opinion, M&A warranty, or cyber-insurability representation. **No third party** (including any acquirer, investor, lender, insurer, auditor, regulator, or Customer client) may rely on Output, and GateTest owes no duty of care to any third party. Any sharing with third parties is strictly at Customer's risk, must preserve all GateTest disclaimers, and is subject to Customer's indemnity in Section 10.1.
4.6 **Aggregated Usage Telemetry.** GateTest may collect and use aggregated, de-identified operational metrics (containing no source code, file paths, Findings, or Customer identifiers) to operate, calibrate, and improve the Service.

## 5. High-Risk Activities Prohibition

The Service, CLI, and Output are **not** fault-tolerant and are strictly prohibited for use in **High-Risk Activities** (nuclear facilities, aviation/aircraft navigation or communication, air traffic control, medical or life-support devices, autonomous vehicles, weapons systems, emergency services, or critical public infrastructure where failure, missed detection, or a faulty fix could reasonably cause death, personal injury, or severe physical or environmental harm). GateTest disclaims all express and implied warranties of fitness and assumes zero liability for High-Risk use.

## 6. Confidentiality & Data Protection

6.1 **Mutual Confidentiality.** Each party will protect the other's Confidential Information with at least reasonable care (and no less than the care it uses for its own similar information), use it solely to perform this Agreement, and restrict disclosure to personnel, affiliates, advisers, and Sub-processors bound by equivalent confidentiality obligations. Obligations survive for **3 years** after disclosure (and indefinitely for trade secrets).
6.2 **Standard Exceptions & Compelled Disclosure.** Exclusions apply for public information, prior lawful possession, independent development, and lawful third-party receipt. Compelled legal disclosures require prompt prior notice where lawful.
6.3 **Data Protection.** Where GateTest processes personal data on Customer's behalf, the [DPA](/legal/dpa) (including EU SCCs and UK Addendum where applicable) is incorporated by reference.
6.4 **Feedback.** Any product suggestions or feedback Customer provides may be used freely by GateTest on a perpetual, irrevocable, royalty-free basis without obligation.

## 7. Warranties & New Zealand B2B Statutory Contracting-Out

7.1 **Disclaimer.** EXCEPT AS EXPRESSLY SET OUT IN THIS AGREEMENT, THE SERVICE, CLI, BETA FEATURES, AND ALL OUTPUT ARE PROVIDED **"AS IS"** AND **"AS AVAILABLE"**, AND GATETEST DISCLAIMS ALL EXPRESS, IMPLIED, AND STATUTORY WARRANTIES, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, NON-INFRINGEMENT, ACCURACY, AND UNINTERRUPTED OR ERROR-FREE OPERATION. SERVICE CREDITS UNDER THE SLA ARE CUSTOMER'S SOLE AND EXCLUSIVE REMEDY FOR AVAILABILITY OR DOWNTIME ISSUES.
7.2 **New Zealand Business Contracting-Out (CGA s 43 & FTA s 5D).** Both parties confirm and agree in writing that:
  (a) both GateTest and Customer are **in trade**, and the Service is supplied and acquired **in trade** for the purposes of a business;
  (b) to the fullest extent permitted by law, the parties contract out of the **Consumer Guarantees Act 1993** (under section 43) and **sections 9, 12A, 13, and 14(1) of the Fair Trading Act 1986** (under section 5D);
  (c) for the purposes of the **Contract and Commercial Law Act 2017 (New Zealand)** and otherwise, Customer has not relied on any representation or statement not expressly set out in this Agreement or an Order Form; and
  (d) it is **fair and reasonable** for both parties to be bound by this contracting-out given the commercial nature of the transaction, the negotiated Fees, the automated nature of static/AI analysis, Customer's independent technical review capacity, and both parties' opportunity to take independent legal advice.

## 8. Term & Termination

8.1 **Term.** This Agreement starts on the Effective Date and continues until all Order Forms have expired or been terminated.
8.2 **Termination for Cause.** Either party may terminate an affected Order Form upon written notice if the other party commits a material breach and fails to cure it within **30 days** (or 10 days for non-payment) after written notice, or becomes insolvent, enters liquidation/receivership/voluntary administration, or ceases trading. Only upon termination by Customer for GateTest's uncured material breach will GateTest refund prepaid, unused Fees on a pro-rata basis for the remainder of the Subscription Term.
8.3 **Effect & Survival.** Upon termination, Customer's rights cease immediately, local CLI/pack use must cease, and all accrued unpaid Fees become immediately due. Sections 2.3, 3, 4.2–4.6, 5, 6, 7, 8.3, 9, 10, 11, and 12 survive termination.

## 9. Limitation of Liability

9.1 **Consequential Damages Exclusion.** TO THE FULLEST EXTENT PERMITTED BY LAW, NEITHER PARTY (NOR GATETEST'S AFFILIATES, LICENSORS, OR SUB-PROCESSORS) WILL BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES, OR FOR LOSS OF PROFITS, REVENUE, BUSINESS, GOODWILL, DATA, SOURCE CODE, ANTICIPATED SAVINGS, BUSINESS INTERRUPTION, SECURITY BREACH OR INCIDENT-RESPONSE COSTS, RANSOM PAYMENTS, REGULATORY FINES OR PENALTIES, M&A/VALUATION LOSSES, OR COST OF SUBSTITUTE SERVICES, UNDER ANY THEORY OF LIABILITY (CONTRACT, TORT INCLUDING NEGLIGENCE, BREACH OF STATUTORY DUTY, OR EQUITY), EVEN IF ADVISED OF THE POSSIBILITY.
9.2 **General Aggregate Cap (12 Months Fees).** EXCEPT FOR EXCLUDED CLAIMS (SECTION 9.4) AND THE SUPER-CAP (SECTION 9.3), EACH PARTY'S TOTAL CUMULATIVE LIABILITY ACROSS ALL CLAIMS ARISING OUT OF OR RELATED TO THIS AGREEMENT, ALL ORDER FORMS, THE DPA, AND THE SLA WILL NOT EXCEED **THE TOTAL FEES ACTUALLY PAID OR PAYABLE BY CUSTOMER TO GATETEST UNDER THE APPLICABLE ORDER FORM IN THE 12 MONTHS IMMEDIATELY PRECEDING THE EVENT GIVING RISE TO LIABILITY** (AND **US$0** FOR FREE TRIALS, BETA FEATURES, OR FREE CLI USE). MULTIPLE CLAIMS DO NOT ENLARGE OR STACK THIS CAP.
9.3 **Super-Cap for GateTest Enterprise IP Indemnity.** GATETEST'S TOTAL CUMULATIVE LIABILITY FOR ITS INTELLECTUAL-PROPERTY INDEMNIFICATION OBLIGATIONS UNDER SECTION 10.2 WILL NOT EXCEED **`[1x OR 2x — COUNSEL/DEAL CHOICE]` THE GENERAL AGGREGATE CAP IN SECTION 9.2**.
9.4 **Uncapped Obligations (Excluded Claims).** Nothing in this Agreement limits: (a) Customer's obligation to pay Fees; (b) Customer's breach of Section 2.2, 2.3, or 5; (c) Customer's indemnification obligations under Section 10.1; (d) death or personal injury caused by negligence; (e) fraud or fraudulent misrepresentation; or (f) any liability that cannot lawfully be limited.

## 10. Indemnification

10.1 **By Customer.** Customer will defend, indemnify, and hold harmless GateTest and its affiliates, licensors, directors, officers, employees, and contractors from all third-party claims, regulatory proceedings, damages, penalties, costs, and reasonable legal fees arising out of or related to: (a) Customer Content; (b) Customer's breach of Section 2.2 (unauthorised scanning), Section 2.3 (restrictions), Section 5 (High-Risk Activities), or the AUP; (c) hostile/resource-exhaustion payloads; (d) Customer's use of Output, merging any fix, or open-source/IP claims in merged code; or (e) any claim by a third party (acquirer, investor, insurer, auditor, regulator, or Customer client) relying on Output shared by Customer.
10.2 **By GateTest (Enterprise IP Indemnity — Strictly Scoped & Super-Capped).** Subject to the super-cap in Section 9.3, GateTest will defend Customer against a third-party claim alleging that the proprietary GateTest hosted scan engine, as provided by GateTest and used strictly in accordance with this Agreement, directly infringes a third party's copyright or trade mark (or, if explicitly agreed in an Order Form, a patent issued in New Zealand, Australia, the United States, or the United Kingdom), and pay damages finally awarded by a court of competent jurisdiction or agreed in a GateTest-approved settlement.
  (a) **Strict Exclusions:** GateTest has **no** obligation for claims arising from: (i) Customer Content; (ii) any Output, AI-generated fix, or open-source dependency/rule metadata; (iii) Free, Trial, Beta, or CLI/local components; (iv) third-party services or open-source components; (v) combination with non-GateTest software/data or Customer modifications; or (vi) continued use after GateTest notifies Customer to stop.
  (b) **Exclusive Mitigation Remedies:** If a claim arises or appears likely, GateTest may at its sole option: (i) procure the right for Customer to continue using the Service; (ii) modify or replace the affected component so it is non-infringing; or (iii) terminate the affected Order Form and refund prepaid, unused Fees on a pro-rata basis.
  (c) **Sole Remedy:** This Section 10.2 states GateTest's entire liability and Customer's sole and exclusive remedy for any intellectual-property infringement claim.
10.3 **Indemnity Procedure.** Prompt written notice, sole control of defence/settlement by the indemnifying party, reasonable cooperation at indemnifying party's expense, and no settlement admitting fault or binding the indemnified party without written consent.

## 11. Governing Law, Arbitration & One-Year Claim Limit

11.1 **Governing Law.** This Agreement is governed by the laws of **New Zealand**, excluding conflict-of-laws rules and the CISG.
11.2 **Dispute Resolution & Arbitration.** After a mandatory 60-day senior-executive good-faith negotiation period, any unresolved dispute will be finally resolved by binding individual arbitration administered by the **New Zealand International Arbitration Centre (NZIAC)** under its Arbitration Rules, seated in **Auckland, New Zealand**, in English, before one arbitrator (or three if the amount in dispute exceeds US$500,000). Either party may seek urgent interim or injunctive relief in any court of competent jurisdiction to protect IP or Confidential Information.
11.3 **One-Year Limitation Period.** Any claim arising out of or relating to this Agreement must be commenced within **one (1) year** after accrual or it is permanently barred (except for non-payment of Fees or IP infringement of GateTest's Service).

## 12. General

12.1 **Assignment.** Customer may not assign this Agreement without GateTest's prior written consent (and never to a direct competitor of GateTest, including via M&A or change of control). GateTest may freely assign to an affiliate or successor in M&A/asset sale.
12.2 **Force Majeure.** Neither party is liable (other than for payment obligations) for events beyond reasonable control, including upstream cloud, git host, payment, or AI provider outages.
12.3 **Formal Legal Service Only.** Contractual notices go to the addresses in the Order Form. GateTest does **not** accept service of court proceedings or subpoenas by e-mail; formal statutory service at GateTest's registered office is required.
12.4 **Export Controls & Sanctions.** Customer warrants compliance with NZ, US, EU, and UK export-control and sanctions laws.
12.5 **Severability, Third-Party Benefit (CCLA 2017) & Entire Agreement.** Invalid provisions are read down to the minimum extent required (including under New Zealand's Fair Trading Act UCT provisions if applicable). The disclaimers, liability limitations, and indemnification protections in favour of GateTest's affiliates and licensors are expressly intended to confer an enforceable benefit on them under Subpart 1 of Part 2 of the New Zealand Contract and Commercial Law Act 2017 without imposing any contractual obligation on them. This Agreement, together with executed Order Forms and incorporated policies, is the entire agreement.

---

## Execution Block

| **For `GateTest Limited` (trading as GateTest)** | **For `[CUSTOMER LEGAL NAME]`** |
| :--- | :--- |
| Signature: ___________________________ | Signature: ___________________________ |
| Name: `[DIRECTOR NAME]` | Name: ___________________________ |
| Title: Director | Title: ___________________________ |
| Date: ___________________________ | Date: ___________________________ |

---

## Schedule 1 — Enterprise Order Form Template

- **Order Form Number:** `GT-OF-[YYYY]-[NNN]`
- **Customer Legal Name & Billing Entity:** `[CUSTOMER LEGAL NAME]`
- **Subscription Term:** `[12 / 24 / 36]` months starting `[START DATE]`
- **Auto-Renewal:** Yes (60-day prior written non-renewal notice; `[7%]` annual uplift)
- **Products & Scope:** `[e.g., Enterprise Continuous Org + Dedicated Audit Packs + Forensic Scan Credits + Private Runner / Air-Gapped CLI Licence]`
- **Authorised Organisations / Seat / Repo Limits:** `[SPECIFY]`
- **Annual Fee (USD, excl. GST/taxes):** `US$[AMOUNT]` (invoiced upfront, Net 30)
- **Enterprise IP Indemnity Super-Cap (Section 9.3):** `[1x / 2x Annual Fees]` (or `Not Included`)
- **Special Terms (if any):** `[NONE]`
