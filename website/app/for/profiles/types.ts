/**
 * The shape of one country's personalisation (one data file per country in
 * this folder). Regulation facts stay in ../countries.ts; this holds what makes
 * the page speak to that country: who builds software there, how they read a
 * date, which stacks to start with, and what a day-to-day scan looks like.
 *
 * True-only rule (Craig 2026-11-16, 2026-11-24): no customers, offices,
 * partners, prices, currencies, support hours or counts of people. Cities and
 * sectors are named only as places teams work, never as GateTest customers.
 */
export interface CountryProfile {
  slug: string;
  /** BCP 47 locale used to format the measured date for readers there. */
  dateLocale: string;
  /** The line above the headline, in the country's own spelling. */
  eyebrow: string;
  /** Headline: the product benefit, never a law. */
  headline: string;
  /** Who builds software there and what they ship, then what the gate does. */
  lede: string;
  /** Module names (camelCase, modules-data.ts) to start with, in this order. */
  stackModules: string[];
  /** Why these stacks are the suggested first scan here (a suggestion, not a statistic). */
  stackNote: string;
  /** Time-zone framing that is true of a pipeline-run scan. */
  zoneNote: string;
  /** The line that opens the team section, in local spelling. */
  teamLine: string;
  /** Enterprise band sentence, in local spelling. */
  enterpriseLine: string;
  /** /regulation/<slug> pages that exist and fit this country's rules. */
  regulationPages: { slug: string; label: string }[];
}
