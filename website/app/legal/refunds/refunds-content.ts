import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, T, usd, SUBSCRIPTIONS, PAY, mailto } from "../terms/terms-facts";

/**
 * Data for /legal/refunds.
 *
 * The section ids are an interface: the support assistant's fact sheet
 * (scripts/generate-support-facts.js) cites each one as `refunds.<id>`, so
 * they are kept across revisions. The effective date is the day the upfront
 * charge replaced hold-then-capture; `updated` is the 2026-11-22 revision
 * that put the consumer-law remedies first and made a re-run the first remedy
 * for a scan we failed to deliver.
 */
const CGA = "Consumer Guarantees Act 1993";

export const DOC: LegalDoc = {
  title: "Refund & Cancellation Policy",
  intro: "When we refund, when we put things right another way, and the rights the law gives you that this policy cannot take away. If you are a consumer, start with the first section: it overrides everything after it.",
  effective: "2026-05-18",
  updated: F.POLICY_SET_DATE,
  sections: [
    {
      id: "your-legal-rights",
      heading: "Your Rights Under Consumer Law Come First",
      body: [
        { p: `Nothing in this policy limits a right the law gives you that cannot be taken away by agreement. Where this policy and such a law differ, the law wins.` },
        { p: `**New Zealand.** If you buy from us as a consumer, for personal, domestic, or household use, the ${CGA} guarantees that our service will be carried out with reasonable care and skill, will be reasonably fit for any particular purpose you made known to us before you bought, and will be completed within a reasonable time. If we fail to meet a guarantee:` },
        { list: [
          "you may require us to **remedy the failure** within a reasonable time, at no cost to you. For a scan that means we run it again, or fix what went wrong and then run it again;",
          "if the failure **cannot be remedied**, if we do not remedy it within a reasonable time, or if it is **of a substantial character**, you may cancel the contract and obtain a **refund**; and",
          "you may also claim for loss that was a reasonably foreseeable result of the failure.",
        ] },
        { p: "The Fair Trading Act 1986 also applies to everything we say about the service, including on this page." },
        { p: "**Australia.** If the Australian Consumer Law applies to your purchase, our services come with guarantees that cannot be excluded under that law. For a major failure with the service you are entitled to cancel and to a refund for the unused portion, or to compensation for its reduced value, and to compensation for any other reasonably foreseeable loss or damage. If the failure does not amount to a major failure, you are entitled to have it rectified in a reasonable time and, if that is not done, to cancel and obtain a refund for the unused portion." },
        { p: "**European Union and United Kingdom.** If you buy as a consumer in the EU or the UK you have, by law, 14 days to withdraw from a contract made online. That right is lost for a one-time scan once we have fully performed it, where you asked us to start within the 14 days and acknowledged that you would lose the right; completing checkout under this policy is that request and acknowledgement, because a scan starts as soon as you pay. If you withdraw from a subscription within 14 days after asking us to start it, you pay only for the service supplied up to the time you told us. Your statutory rights where a digital service is not as described or is not supplied with reasonable care and skill are unaffected." },
        { p: `**Business customers.** If you are in trade and acquire the service for the purposes of a business, the [Terms of Service](/legal/terms#disclaimer-of-warranties) record our written agreement that both parties are in trade and contract out of the ${CGA} (section 43) and sections 9, 12A, 13, and 14(1) of the Fair Trading Act 1986 (section 5D). This policy then states your remedies in full, together with any right that still cannot be excluded.` },
        { p: `To use any right in this section, e-mail ${mailto("Consumer rights")} and tell us what went wrong. You do not need to quote the law.` },
      ],
    },
    {
      id: "payment-model",
      heading: "Payment Model — Per-Scan & Domain Audit Pack Upfront Charge",
      body: [
        { p: `One-time scans (${T.quick.name}, ${T.full.name}, ${T.fix.name}, ${T.forensic.name}, ${T.web.name} and ${T.wp.name}) and Domain Audit Packs (${T.agency_wp.name}, ${T.appsec_cloud.name}, ${T.sovereign_compliance.name} and quoted engagement packs) use an **upfront charge at checkout**:` },
        { list: [
          `**Step 1 — Charge.** The full price shown at checkout is charged to your payment method through ${PAY.name}. One-time scans and quoted engagement packs are single upfront payments that never renew; recurring organisation plans, add-ons, and monthly or annual Domain Audit Pack suites (${T.agency_wp.name}, ${T.appsec_cloud.name} and ${T.sovereign_compliance.name}) renew on their billing cycle until cancelled.`,
          "**Step 2 — Run or activate.** A scan starts at once and its report is delivered through the web page, by e-mail, as a pull-request comment, or as an API response. A Domain Audit Pack activates your account entitlement immediately so your signed pack licence is ready for download.",
          `**Step 3 — Service performed.** Once the report is delivered, or the Domain Audit Pack entitlement activates for download, the purchased service has been performed and the purchase is final in the sense set out under "Delivered Scans & Domain Audit Packs" below.`,
        ] },
        { p: `A one-time scan never renews and never becomes a subscription. Recurring organisation plans, ${SUBSCRIPTIONS}, and the Domain Audit Pack suites are covered under "Subscriptions" below.` },
      ],
    },
    {
      id: "scan-did-not-complete",
      heading: "Scan Did Not Complete — We Put It Right",
      body: [
        { p: `If a scan you paid for fails to start, crashes before a report is delivered, or produces no output — or a Domain Audit Pack entitlement fails to activate or download — because of a fault on our side, e-mail ${mailto("Scan did not complete")} within **seven (7) days** of purchase with your scan ID, order reference, or ${PAY.name} receipt. That time limit is for this policy only; it does not shorten any right in the first section.` },
        { list: [
          "**First, we run it again** (or restore your Domain Audit Pack entitlement and download access) at no cost to you, once the fault is fixed.",
          "**If we cannot run it again** within a reasonable time, we refund what you paid for that scan (and if we cannot restore a Domain Audit Pack entitlement we failed to deliver, we refund what you paid for it).",
        ] },
        { p: "Those are the remedies we offer under this policy for a scan or pack delivery that did not complete: the re-run or restored access, and the refund where we cannot deliver. Any refund the law gives you is in addition." },
        { p: "A fault on our side means, for example:" },
        { list: [
          "an error or outage in our own systems that stopped the scan;",
          "a scan that we timed out before it finished;",
          "a report that was produced but never made available to you;",
          "a Domain Audit Pack entitlement that failed to activate or download after payment cleared.",
        ] },
        { p: "**Where the cause is outside our systems.** If a scan could not run because we were not given access to the repository or site (the App was not installed or was removed, a permission was missing, the address was wrong or the site was down), or because your git host or another provider was unavailable, we will run it again once the cause is cleared, at no extra cost, if you ask within the same period. That is a re-run, not a refund, unless the law gives you one." },
        { p: "We do not offer automatic refunds. We decide these requests on the record of the scan or entitlement delivery, which we keep, and we answer every one." },
      ],
    },
    {
      id: "scan-delivered-no-refund",
      heading: "Delivered Scans & Domain Audit Packs — When a Purchase Is Final",
      body: [
        { p: `Scans and Domain Audit Packs are digital services made to order and delivered at once. **When the scan you bought has run and its report has been delivered — or your Domain Audit Pack entitlement (${T.agency_wp.name}, ${T.appsec_cloud.name} or ${T.sovereign_compliance.name}) has activated for download — the purchase is final: we do not refund it because you changed your mind or because the result was not the one you hoped for.** This does not affect a refund the law requires, or the remedy for a failure on our side described above.` },
        { p: `**What "delivered" means.** A scan is delivered when it completes and its report is made available to you in any of these ways: on ${F.siteHost()} (the scan page or your dashboard), in an e-mail carrying the report or a link to it, as a pull-request comment or commit status on your repository, or in an API response. The report, and any fix pull requests your plan includes, are the service. A Domain Audit Pack (${T.agency_wp.name}, ${T.appsec_cloud.name}, ${T.sovereign_compliance.name}, or a quoted engagement pack) is delivered immediately upon account entitlement activation and availability of the signed pack licence for download.` },
        { p: "**What delivery does not promise.** Delivery means the modules you bought ran and produced their output. It does not mean that any number of findings was produced, that every finding is correct or matters to you, that your code is free of defects, secure, or compliant, or that a proposed fix can be merged without review. A report with no findings is a delivered report. So is one whose findings you disagree with." },
        { p: "**Starting at once.** By buying a scan or Domain Audit Pack you ask us to begin immediately. Where a law gives you a period in which to change your mind, and allows that period to end when the service has been fully performed or digital delivery has begun at your request, you acknowledge that it ends when the report is delivered or the pack entitlement activates. Where a law gives you a cooling-off right that cannot end that way, you keep it." },
      ],
    },
    {
      id: "billing-errors",
      heading: "Billing Errors — Always Corrected",
      body: [
        { p: "We always correct a billing error, whether or not the scan or pack was delivered:" },
        { list: [
          "you were charged a different amount from the price shown when you bought;",
          "you were charged twice for one purchase;",
          "you were charged for something you did not authorise.",
        ] },
        { p: `E-mail ${mailto("Billing error")} with your ${PAY.name} receipt. We refund the amount charged in error within 3 business days of confirming it.` },
      ],
    },
    {
      id: "not-grounds-for-refund",
      heading: "What Is Not a Reason for a Refund",
      body: [
        { p: "Outside the rights in the first section and the failures described above, we do not refund a purchase because:" },
        { list: [
          "you changed your mind, or no longer need the scan or Domain Audit Pack, after it was delivered;",
          "you disagree with the results, or think a finding is a false positive. Tell us: a wrong finding is a defect we fix in the scanner, and we will, but it is not a refund;",
          "the scan found nothing, or found less than you expected. A clean report is a valid result;",
          "the scan passed and a defect was found in your code later. No automated tool finds everything (see the [Terms of Service](/legal/terms#no-guarantee-of-detection));",
          "you merged a proposed fix without reviewing it and it caused a problem. Reviewing and testing a fix before you merge it is your responsibility;",
          "you bought a higher plan than you needed, or bought a scan for the wrong repository or site;",
          "access to your repository or site failed, or was withdrawn, after the report was delivered;",
          "your account was suspended or closed for breaking the [Terms of Service](/legal/terms) or the [Acceptable Use Policy](/legal/acceptable-use).",
        ] },
      ],
    },
    {
      id: "continuous-cancellation",
      heading: "Subscriptions — Monthly & Annual Cancellation Terms",
      body: [
        { p: `This section covers all recurring subscriptions, billed either monthly or on annual prepay where offered at checkout: organisation plans (${T.starter.name} at ${usd(T.starter.priceInCents)} per month, ${T.growth.name} at ${usd(T.growth.priceInCents)} per month, and ${T.scale.name} at ${usd(T.scale.priceInCents)} per month), ${T.continuous.name} (${usd(T.continuous.priceInCents)} per month) and ${T.noSlop.name} (${usd(T.noSlop.priceInCents)} per month) priced per organisation (covering every repository under one git-host owner or organisation), ${T.mcp.name} (${usd(T.mcp.priceInCents)} per month), and recurring Domain Audit Pack suites (${T.agency_wp.name} at ${usd(T.agency_wp.priceInCents)} per month, ${T.appsec_cloud.name} at ${usd(T.appsec_cloud.priceInCents)} per month, and ${T.sovereign_compliance.name} at ${usd(T.sovereign_compliance.priceInCents)} per month). The exact price and monthly or annual billing cycle you pay are shown at checkout.` },
        { list: [
          `**Cancel at any time** in the [billing portal](/billing), or by e-mailing ${F.SUPPORT_EMAIL}. Cancelling is no harder than signing up.`,
          "**Cancellation takes effect at the end of the billing period** you have paid for — whether monthly or prepaid annual. The subscription does not renew.",
          "**You keep access until then**, unless the account is suspended or closed under the Terms of Service.",
          "**No refund for a part-used period.** We do not refund the unused remainder of a monthly or prepaid annual billing period you cancel part-way through, or earlier periods, except where consumer law in the first section requires it.",
          "**Outages** are dealt with by service credits under the [Service Level Agreement](/legal/sla): time added to your subscription, not cash.",
          "**Failed payments.** If a renewal payment fails we may retry it and will tell you. While it stays unpaid the subscription may be paused. We do not delete your data because a payment failed.",
          "**Your statutory rights** in the first section apply to monthly and annual subscriptions as they do to scans and packs.",
        ] },
      ],
    },
    {
      id: "free-cli-tool",
      heading: "Free CLI Tool",
      body: [
        { p: `The GateTest CLI tool is free to run locally under our proprietary license (it is not open source). No payments are involved and no refund policy applies. The CLI is provided "as is" without warranty.` },
      ],
    },
    {
      id: "chargebacks",
      heading: "Chargebacks and Misuse",
      body: [
        { p: `**Talk to us first.** If you think a charge is wrong, e-mail ${mailto("Billing")} before disputing it with your bank or card issuer. We answer every billing question, and a correction from us reaches you sooner than a dispute does.` },
        { p: "**Disputes on delivered scans and packs.** A chargeback is for a payment you did not authorise or a billing error we have refused to correct. It is not a way to obtain a refund this policy and the law do not give. If a dispute is raised on a scan or pack entitlement that was delivered, we send the bank our hash-chained server-side consent and delivery record: account authentication, checkout consent receipt, scan start and completion, pack entitlement activation, verified report views, downloads, e-mail or Git Host delivery confirmations, and our correspondence with you (never raw keystrokes or source code; see [Transaction Proof & No-Keylogging Ledger](/legal-compendium#doc-evidence-ledger))." },
        { p: "**What we may do.** Where a dispute is raised without first contacting us, or is decided in our favour, we may suspend the account while it is open, close the account, decline future purchases from the same customer or payment method, and recover the dispute fee our payment provider charges us where the law allows." },
        { p: "**Repeated claims.** We keep a record of re-run and refund requests. Where the record shows a pattern of claims made to obtain scans without paying for them, such as repeated claims that delivered reports never arrived, we may decline further purchases." },
        { p: "None of this limits your right to dispute a payment you did not authorise, or any right in the first section." },
      ],
    },
    {
      id: "how-refunds-are-processed",
      heading: "How Refunds Are Processed",
      body: [
        { p: `A refund is paid through ${PAY.name} to the payment method you used, never in another form. It usually appears on your statement within 5 to 10 business days, depending on your bank. We e-mail you when it is sent.` },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `Billing questions, re-run requests, and refund requests: ${mailto()}.` },
      ],
    },
  ],
};
