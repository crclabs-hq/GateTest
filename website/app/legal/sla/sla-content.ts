import type { LegalDoc } from "../../components/legal/LegalDocument";
import { F, T, SUBSCRIPTIONS, HOST, SITE, mailto } from "../terms/terms-facts";
import { COMPONENT_NAMES, INCIDENT_WINDOW_DAYS } from "../../lib/public-status";

/**
 * Data for /legal/sla.
 *
 * It promises only what the service measures. There is no continuous uptime
 * figure today, so there is no uptime percentage here: the yardstick is the
 * incident record the public status page renders (app/data/incidents.json,
 * components from lib/public-status.js; startedAt / endedAt per incident,
 * `majorOutageMs` for the month total). Credit numbers come from _facts.js.
 */
const STATUS = `[${HOST}/status](${SITE}/status)`;
const COMPONENTS = (COMPONENT_NAMES as readonly string[]).join(", ");

export const DOC: LegalDoc = {
  title: "Service Level Agreement",
  intro: `What we measure about our own availability, what counts as an outage, and what a subscriber gets when there is one. It applies to the ${SUBSCRIPTIONS} subscriptions and forms part of the [Terms of Service](/legal/terms).`,
  effective: F.POLICY_SET_DATE,
  sections: [
    {
      id: "what-we-measure",
      heading: "What We Measure",
      body: [
        { p: `The public status page at ${STATUS} shows the current state of each part of the service, read from the service's own probes: ${COMPONENTS}. Each is shown as operational, degraded, down, paused, or unknown. When a probe cannot be read the page says unknown; it does not show green.` },
        { p: `The same page carries the **incident record**: one entry for each incident, with its date, the parts affected, its impact (none, minor, or major), whether it is resolved, and its start and end times. Where a time was not recorded the entry says so; we do not fill one in afterwards. The page lists the incidents of the last ${INCIDENT_WINDOW_DAYS} days and, for this month and last month, the total recorded major-outage time that credits are counted from.` },
        { p: "**We do not publish an uptime percentage, and this agreement does not promise one**, because we do not yet keep a continuous measurement that would let you check it. This agreement is built on the incident record, which you can read." },
      ],
    },
    {
      id: "our-commitment",
      heading: "Our Commitment",
      body: [
        { list: [
          "We record every incident that stops paying customers from starting or completing hosted scans, on the status page, with its impact.",
          "We do not mark a major incident as resolved without recording when it started and when it ended. Our own tests refuse a record that does.",
          "We work to restore the service as soon as we can, and say on the status page when it is restored.",
          "Where a subscription is affected by a recorded major outage, we give the service credit below.",
        ] },
      ],
    },
    {
      id: "outage",
      heading: "What Counts as an Outage",
      body: [
        { p: "A **recorded major outage** is the time between the recorded start and the recorded end of an incident with major impact on the status page: a period during which subscribers could not start hosted scans, or hosted scans could not complete, because of a fault in systems we run. An incident that is still open counts up to the present. Each month is counted on its own, in UTC: an incident that runs past midnight UTC on the 1st is split between the two months, so one still open at the end of a month counts to the end of that month and the rest counts in the next. Where two incidents overlap, the time they share is counted once." },
        { p: `If you were affected by an outage that the record does not show, tell us at ${mailto("Outage report")} with the time and what you saw. If our logs confirm it, we add it to the record and it counts.` },
      ],
    },
    {
      id: "service-credits",
      heading: "Service Credits",
      body: [
        { list: [
          `**How much.** For each full ${F.SLA_CREDIT_HOURS_PER_DAY} hours of recorded major outage in a calendar month (UTC), added together across that month, an affected subscription earns one day of service at no charge. The month's total is shown on the status page, so you can work the credit out yourself.`,
          `**The limit.** At most ${F.SLA_CREDIT_CAP_DAYS} days for any one calendar month.`,
          "**The form.** A credit is time added to the end of your current billing period, or an equivalent reduction of your next invoice. **A credit is never paid in cash**, is not a refund, and cannot be transferred or applied to a one-time scan.",
          `**How to ask.** E-mail ${mailto("Service credit")} within ${F.SLA_CLAIM_WINDOW_DAYS} days of the end of the month, with the e-mail address on the subscription and the incident you were affected by. We check it against the record and apply the credit to the subscription.`,
          "**Who is eligible.** A subscription that was active and paid up during the outage. A subscription that has ended cannot take a credit.",
        ] },
      ],
    },
    {
      id: "one-time-scans",
      heading: "One-Time Scans",
      body: [
        { p: `One-time purchases (${T.quick.name}, ${T.full.name}, ${T.fix.name}, ${T.forensic.name}, ${T.web.name} and ${T.wp.name}) do not earn service credits. If an outage stops a scan you paid for, the [Refund Policy](/legal/refunds#scan-did-not-complete) applies: we run it again, and refund it only if we cannot.` },
      ],
    },
    {
      id: "exclusions",
      heading: "What Does Not Count",
      body: [
        { p: "Time is not counted towards a credit where the cause was:" },
        { list: [
          "maintenance we announced on the status page beforehand;",
          "your git host, your payment provider, your network, or another service we do not run being unavailable or refusing our requests;",
          "the AI provider being unavailable or refusing a request. Deterministic scans do not depend on it, and a scan that could not use AI says which parts were not checked;",
          "access you did not give or took away: the App not installed, a permission missing, a repository or site we cannot reach;",
          "your own code, configuration, or use of the service outside the [Acceptable Use Policy](/legal/acceptable-use) or the documented limits;",
          "a suspension under the Terms of Service;",
          "beta or preview features, the free scan, and anything provided at no charge;",
          "the CLI and the local MCP server, which run on your machine, not ours;",
          "an event outside our reasonable control, as described under force majeure in the Terms of Service.",
        ] },
        { p: "A part shown as degraded, a scan that was slow, a scan queued behind others, and an incident with minor or no impact are not major outages." },
      ],
    },
    {
      id: "support",
      heading: "Support",
      body: [
        { p: `Support is by e-mail at ${mailto()}. We answer every message. We do not promise a response time, because we do not measure one.` },
      ],
    },
    {
      id: "sole-remedy",
      heading: "The Remedy for an Outage",
      body: [
        { p: "Service credits are the only remedy this agreement gives for the service being unavailable, and they are in place of any other compensation for downtime. The [Terms of Service](/legal/terms#limitation-of-liability) limit our liability in every other respect." },
        { p: "This does not reduce what the law gives you. If you are a consumer, your rights under the New Zealand Consumer Guarantees Act 1993, and under any other law that cannot be excluded, apply as well as this agreement, including the right to a refund where the law provides one. They are described in the [Refund Policy](/legal/refunds#your-legal-rights)." },
      ],
    },
    {
      id: "changes",
      heading: "Changes",
      body: [
        { p: "We may change this agreement. A change that reduces credits applies from your next renewal after we publish it, and we give subscribers at least 30 days' notice by e-mail. When we begin measuring availability continuously and can publish the figure, this page will say so." },
      ],
    },
    {
      id: "contact",
      heading: "Contact",
      body: [
        { p: `Outage reports and credit requests: **${F.LEGAL_ENTITY}**, ${mailto()}.` },
      ],
    },
  ],
};
