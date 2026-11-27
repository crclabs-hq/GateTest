/**
 * The vulnerability-disclosure policy: one definition, imported by /security
 * (the full page) and /trust (the short section that points at it). The
 * mailbox and the origin come from lib/site-url, never typed here.
 *
 * The legal wording of SAFE_HARBOUR needs a lawyer's review before it is
 * relied on (flagged in the pull request that added this file).
 */
import { SUPPORT_EMAIL, siteUrl } from "@/app/lib/site-url";

export const SECURITY_CONTACT: string = SUPPORT_EMAIL;
export const SECURITY_TXT_URL: string = siteUrl("/.well-known/security.txt");

/** What to put in a report, so the first reply is a fix and not a question. */
export const REPORT_CONTENTS = [
  "The affected URL, endpoint, package name or version.",
  "Steps to reproduce, or a proof of concept that stays within the limits below.",
  "The impact as you understand it: what an attacker gains, and whose data is involved.",
  "How you would like to be credited, or that you would rather not be.",
];

export const IN_SCOPE = [
  "The GateTest website and its API, on the domain this page is served from.",
  "The GateTest command line, the MCP server and the GitHub Action, as published packages and releases.",
  "How we handle a customer's repository contents, scan results, access tokens and payment sessions.",
  "A scanner rule that can be made to run code, read files outside the repository it scans, or leak a secret it finds.",
];

export const OUT_OF_SCOPE = [
  "Findings that require a compromised customer device or stolen credentials.",
  "Volumetric denial of service, rate-limit exhaustion and automated scanning that degrades the service.",
  "Reports against third-party services we do not operate: our git-host, payment, database and AI providers each run their own programmes.",
  "Social engineering of our staff or customers, and physical attacks.",
  "A scanner false positive or a missed finding with no security impact. Report those as a product issue.",
];

/** Response commitments, in business days. The first is the one /trust has always stated. */
export const RESPONSE_STEPS: Array<{ when: string; what: string }> = [
  { when: "Within 5 business days", what: "We acknowledge your report and name who is looking at it." },
  { when: "While we investigate", what: "We tell you what we confirmed, and if we cannot reproduce it, what we tried." },
  { when: "When it is fixed", what: "We tell you before we say so in public, and credit you if you want to be credited." },
];

export const SAFE_HARBOUR =
  "We will not pursue legal action against, or report to law enforcement, security research conducted in good faith that: avoids privacy violations, data destruction and any degradation of the service (including denial-of-service testing); does not access, modify or retain data belonging to other customers; stops and reports immediately on encountering such data; and gives us reasonable time to fix an issue before it is disclosed publicly. If you are unsure whether something is in scope, ask first.";
