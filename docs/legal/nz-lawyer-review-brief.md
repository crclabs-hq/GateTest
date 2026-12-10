# New Zealand Commercial Lawyer Review & Sign-Off Brief

**Client:** Two-company New Zealand ring-fenced group (incorporating shortly):
- **IP Holding Company:** `GateTest Holdings Limited` — owns all GateTest IP (scan engine, rules, packs, brand/trademarks, domains). Signs **no** customer contracts, owns **no** Stripe accounts, operates **no** customer-facing servers.
- **Operating Company (Sole Customer Contracting Entity):** `GateTest Limited` — sole party on all customer Terms, Privacy Policy, DPA, Refund Policy, Enterprise MSAs, Stripe account, target-authorisation checks, and production servers.
**Prepared:** 2026-12-08
**Purpose:** Fast, fixed-fee New Zealand commercial/SaaS counsel review of GateTest's hardened 17-policy online legal suite + Enterprise MSA + Intercompany IP Licence before enabling live Stripe sales (`GATETEST_SALES_PAUSED=0`).

---

## 1. What We Prepared (Ready for Counsel Redline)

All public legal copy lives in `website/app/legal/` and pulls every factual claim (retention windows, pricing tiers, sub-processors, cookies, liability caps, arbitration thresholds) from a single code-tested facts file (`website/app/legal/_facts.js`, verified by `tests/legal-facts.test.js`, `tests/legal-policy-set.test.js`, and `tests/sentry-privacy.test.js`).

| Deliverable | Location | Scope |
| :--- | :--- | :--- |
| **Hardened Online Terms of Service** | `website/app/legal/terms/terms-content*.ts` | Self-serve B2B & consumer terms covering all 9 paid Stripe SKUs + free CLI + local/hosted MCP + GitHub/Merjax apps |
| **Hardened Refund & Cancellation Policy** | `website/app/legal/refunds/refunds-content.ts` | NZ CGA/FTA, ACL, EU/UK 14-day digital withdrawal, re-run-first model, Stripe-compliant chargeback evidence language |
| **Data Processing Addendum (DPA)** | `website/app/legal/dpa/dpa-content*.ts` | GDPR/UK GDPR Art. 28 + SCCs + Annex II code-verified security controls + synced liability cap |
| **Acceptable Use Policy (AUP)** | `website/app/legal/acceptable-use/acceptable-use-content.ts` | Authorised-target warranty, anti-hostile payloads, High-Risk exclusion, anti-distillation/benchmarking |
| **13 Supporting Policies (15 live + 2 gated)** | `website/app/legal/*` | Privacy, Cookies, Sub-processors, SLA, Security, AI Transparency, Accessibility, DMCA, California Notice, Do-Not-Sell, Children; plus **Impressum** & **Compliance** (auto-gated at 404 until company registration facts are filled) |
| **Enterprise MSA + Order Form** | `docs/legal/enterprise-msa.md` | Separate B2B Enterprise contract isolating negotiated IP indemnity & SLA away from self-serve buyers |

---

## 2. Aggressive Defensive Walls Built In (Benchmarked vs. Anthropic, Snyk, Semgrep, GitHub, Vercel, Cloudflare, Stripe, Datadog, SonarSource)

1. **Zero Vendor IP Indemnity for Self-Serve, Free, CLI, or Beta Plans** (`terms-content-2.ts`): Eliminates the existential risk of uncapped patent/copyright defence for $19–$29 buyers. Vendor IP indemnity exists *only* in a separately executed Enterprise MSA with a strict super-cap (`docs/legal/enterprise-msa.md` §§ 9.3, 10.2).
2. **Split Aggregate Liability Cap** (`_facts.js`, `terms-content-2.ts`, `dpa-content-2.ts`):
   - **Paid Self-Serve Plans:** Strictly capped at **actual Fees paid in the prior 12 months** (removed the old US$100 minimum floor that multiplied liability 5x on $19/$29 scans).
   - **Free Scans, Free CLI, Local MCP, Beta Features:** **US$0** to the fullest extent permitted by law (US$50 fallback *only* where a jurisdiction prohibits a zero cap).
   - Single cumulative cap across Terms, DPA, and SLA (no claim stacking).
3. **Full NZ Business Contracting-Out — CGA s 43 + FTA s 5D + CCLA 2017** (`terms-content-2.ts`, `refunds-content.ts`, `enterprise-msa.md`): Express written agreement that both parties are in trade, contracting out of the **Consumer Guarantees Act 1993** (s 43) AND **Fair Trading Act 1986 ss 9, 12A, 13, and 14(1)** (s 5D), plus non-reliance under the **Contract and Commercial Law Act 2017**, with explicit "fair and reasonable" factors.
4. **NZ UCT Small-Trade (< NZ$250k/yr) Survivability Savings Clause** (`terms-content-3.ts`): Consumer statutory rights are preserved up front (never bare "no refunds" or illegal exclusions), and Severability explicitly reads down any term challenged under NZ FTA Unfair Contract Terms to the minimum extent required.
5. **AAA Mass-Arbitration Bellwether & Batching Protocol + 60-Day Individualised Notice** (`terms-content-3.ts`): Protects against plaintiffs' firms filing 25+ coordinated AAA Consumer arbitrations to weaponise filing fees (10 bellwethers first, stayed demands pay zero fees, global mediation, staged batches of 25, court escape valve if administrator refuses batching, plus sanctions for frivolous/unverified demands).
6. **One-Year Contractual Statute of Limitations** (`terms-content-3.ts`, `enterprise-msa.md`): Cuts NZ's default 6-year Limitation Act window to **1 year** where lawful.
7. **No Third-Party Reliance & Non-Certification Wall** (`terms-content-2.ts`, `enterprise-msa.md`): Protects GateTest on M&A data-room packs, licence scans, SBOM/AIBOM, and compliance/CISO reports — explicitly disclaims any duty of care to acquirers, investors, insurers, auditors, or regulators, and requires Customer indemnity if Customer shares Reports externally.
8. **High-Risk / Life-Safety Exclusion** (`terms-content-2.ts`, `acceptable-use-content.ts`, `enterprise-msa.md`): Prohibits nuclear, aviation, medical/life-support, autonomous vehicles, weapons, and critical-infrastructure reliance.
9. **Similar / Non-Unique Output Carve-Out & AI IP Non-Warranty** (`terms-content.ts`, `terms-content-2.ts`): Prevents Customer A from claiming exclusive ownership over common security-fix patterns generated for Customer B, and places open-source/third-party IP clearance on Customer before merging.
10. **Anti-Distillation, Anti-Model-Training, Anti-Benchmarking & Competitor Assignment Block** (`terms-content.ts`, `terms-content-3.ts`, `acceptable-use-content.ts`).
11. **Formal Legal Process Only** (`terms-content-3.ts`): Removed the dangerous email-service waiver; requires statutory service under NZ law.
12. **Code-Truth Accuracy Synced (`2026-12-08`)**: Fixed password sign-in disclosure, opt-in masked Sentry Session Replay (`gatetest-telemetry-consent-v1`), self-hosted PostgreSQL on Vultr, and all 9 live paid SKUs.

---

## 3. Specific Questions for New Zealand Counsel to Sign Off

1. **NZ Fair Trading Act 1986 — Unfair Contract Terms (Small Trade Contracts < NZ$250,000/yr):** Confirm whether any clause in our standard-form self-serve Terms (specifically the US$0 free cap, no self-serve vendor IP indemnity, 1-year limitation period, or broad Customer indemnity for third-party reliance) poses material Commerce Commission UCT risk for NZ small-trade B2B customers, and recommend any targeted narrowing to keep it 100% enforceable.
2. **CGA s 43 & FTA s 5D Wording:** Confirm that our online clickwrap + `terms-content-2.ts` "Business customers" wording satisfies the written-agreement and "fair and reasonable" requirements of CGA s 43 and FTA s 5D for self-serve B2B checkouts.
3. **Cross-Border Arbitration (US AAA + Mass Batching vs. NZIAC + Consumer Carve-Outs):** Confirm enforceability under NZ Arbitration Act 1996 (including s 11 consumer arbitration rules — note NZ requires a separate post-dispute or prominently certified consumer arbitration agreement where a buyer is a NZ consumer!) and US Federal Arbitration Act.
4. **EU / UK / Australian Consumer Compliance:** Confirm our EU/UK 14-day digital withdrawal waiver wording (paired with the checkout clickwrap below) and ACL mandatory text in `refunds-content.ts`.
5. **Privacy Officer & International Transfers (NZ Privacy Act 2020 IPP 12 / GDPR Art. 27):** Confirm whether an EU/UK Art. 27 representative is needed at launch volume and confirm NZ Privacy Officer designation.
6. **HoldCo / OpCo Ring-Fencing & Intercompany IP Licence (`GateTest Holdings Limited` -> `GateTest Limited`):**
   - Confirm that listing **only `GateTest Limited`** on public policies/Stripe while passively shielding `GateTest Holdings Limited` as an "affiliate and licensor" under **Subpart 1 of Part 2 of the Contract and Commercial Law Act 2017** (privity benefit without contractual liability) preserves the IP ring-fence cleanly.
   - Draft a short written **Intercompany IP Licence Agreement** between `GateTest Holdings Limited` (Licensor) and `GateTest Limited` (Licensee) before first commercial sale — including sublicensing authority for customer delivery, automatic termination on insolvency/liquidation so IP stays ring-fenced, and arm's-length IRD royalty/transfer-pricing terms.

---

## 4. Post-Incorporation Fill-In Checklist (Before Unpausing Sales)

Once the New Zealand company is incorporated, update **`website/app/legal/_facts.js`** in one PR with:

| Field in `_facts.js` | Value to Supply | Effect |
| :--- | :--- | :--- |
| `LEGAL_ENTITY` | `'GateTest Limited'` (exact NZ Companies Office spelling once registered) | Updates all 17 legal pages automatically (and update `tests/legal-entity-unregistered.test.js` once registered) |
| `POSTAL_ADDRESS` / `COMPANY.registeredOffice` | NZ registered office street address | Appears in Terms Contact, DPA, Impressum, Compliance |
| `COMPANY.registeredName` | Exact NZ Companies Office name | Unlocks `/legal/impressum` |
| `COMPANY.registrationNumber` | NZBN and Company Number | Unlocks `/legal/impressum` |
| `COMPANY.countryOfRegistration` | `'New Zealand'` | Unlocks `/legal/impressum` |
| `COMPANY.responsiblePerson` | Director full name | Unlocks `/legal/impressum` |
| `COMPANY.taxNumber` | NZ GST number (once registered) | Optional display on Impressum & invoices |
| `COMPANY.complianceStatementApproved` | ISO approval date after counsel sign-off | Unlocks `/legal/compliance` |
| **US Copyright Office DMCA Agent** | File online at `dmca.copyright.gov` (US$6 fee) | Activates US DMCA Safe Harbor (otherwise `/legal/dmca` has no statutory protection) |
| **NZ Privacy Officer** | Named individual/role on `/legal/privacy` | Required by New Zealand Privacy Act 2020 s 201 |

---

## 5. Required Engineering Companion Before Taking Money: Clickwrap Consent Gate

Online browsewrap ("By using the Service, you agree") is weak in court and insufficient for EU/UK 14-day withdrawal waivers, NZ CGA s 43 / FTA s 5D B2B contracting-out, and US arbitration clauses. Before setting `GATETEST_SALES_PAUSED=0`, wire up (in a dedicated checkout PR):

1. **Unchecked Mandatory Clickwrap Checkbox** directly above the checkout CTA (plus Stripe Checkout `consent_collection[terms_of_service]=required`):
   > *"I agree to GateTest's Terms of Service, Privacy Policy, Acceptable Use Policy, and Refund Policy, confirm I have written authorisation to scan this target, and (for instant scans) request immediate digital delivery and acknowledge waiver of statutory cancellation rights once performance begins where permitted by law."*
2. **B2B / In-Trade Selection:** Explicit toggle/checkbox: *"I am purchasing in trade for a business (NZ CGA s 43 and FTA s 5D contracting-out applies)"* vs. *"Personal / consumer purchase."*
3. **Immutable PostgreSQL Consent Audit Log:** Persist `{ account_id, email, tier, target, terms_version, policy_set_date, b2b_in_trade, immediate_delivery_consent, ip_address, user_agent, stripe_session_id, accepted_at }` server-side before creating the Stripe Checkout session (fail-closed if consent is missing).
