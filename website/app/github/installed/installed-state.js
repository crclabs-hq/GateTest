"use strict";

/**
 * What /github/installed may say, decided by the one URL value that changes
 * the truth. `setup_action` and `installation_id` are claims in an
 * unauthenticated GET, so the page never echoes the id, never lists
 * repositories for it and never says a specific installation is live.
 * `request` means an organisation owner must approve first. Every other
 * arrival gets a neutral confirmation that says what GitHub will do and where
 * results appear, not "is live".
 */

/** @param {string | null | undefined} setupAction @returns {"pending" | "updated" | "received"} */
function installedState(setupAction) {
  if (setupAction === "request") return "pending";
  if (setupAction === "update") return "updated";
  return "received";
}

const HEADLINES = {
  pending: {
    eyebrow: "Waiting for approval",
    title: "Your install request was sent.",
    lede: "Your GitHub organisation requires an owner to approve new apps. GateTest checks nothing until an owner approves it on GitHub; GitHub e-mails you when that happens.",
  },
  updated: {
    eyebrow: "Settings updated",
    title: "Your GitHub App settings changed.",
    lede: "GitHub tells GateTest which repositories are connected. The next push or pull request to a connected repository runs the free deterministic gate.",
  },
  received: {
    eyebrow: "Installation received",
    title: "GitHub told GateTest about your install.",
    lede: "The next push or pull request to a repository you connected runs the free deterministic gate. This page does not list your repositories; the dashboard shows scans as they arrive.",
  },
};

const NEXT_STEPS = [
  "Push code to any connected repo",
  "GateTest scans automatically (full deterministic engine, AI-powered modules skipped)",
  "A commit status appears on your commit (advisory mode by default; set mode: strict in .gatetest.json to block)",
  "Open a PR and a detailed scan report is posted as a comment",
];

/** @param {"pending" | "updated" | "received"} state */
function stepsFor(state) {
  return state === "pending" ? ["An owner of your organisation approves GateTest on GitHub", ...NEXT_STEPS] : NEXT_STEPS;
}

module.exports = { installedState, HEADLINES, stepsFor };
