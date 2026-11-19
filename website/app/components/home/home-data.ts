import type { ReactNode } from "react";
import { createElement, Fragment } from "react";
import proof from "../../data/home-proof.json";
import siteStats from "../../data/site-stats.json";
import precision from "../../data/precision.json";
import { CLI_QUICK_COMMAND } from "../../lib/distribution";
import { TOTAL_MODULES } from "../../lib/module-count";
import { getModulesByCategory } from "../howitworks/module-slugs";
import { moduleLabel } from "../../lib/module-label";

/**
 * Every figure the home page shows, derived in ONE place from a generated or
 * measured source. Nothing here is a typed number: the scan is
 * data/home-proof.json (scripts/generate-home-proof.js), the counts are
 * data/site-stats.json and the engine catalogue, the corpus is
 * data/precision.json. tests/home-page-data.test.js pins that the page
 * components carry none of these values as literals.
 */
export { proof };

export const CHECKS = TOTAL_MODULES;
export const QUICK_CHECKS = siteStats.suites.quick;
export const CORPUS_SIZE = precision.repos.length;
export const TESTS_PASSING = siteStats.tests.displayPassing;

/** Where the pinned scan was measured, for the labels that say so. */
export const MEASURED_ON = proof.generatedAt.slice(0, 10);
export const SCAN_SECONDS = (proof.scan.durationMs / 1000).toFixed(1);

const REPO_NAME = proof.target.repo.split("/").pop() ?? "";
const NO_PROTOCOL = proof.target.repo.replace(/^https:\/\//, "");

/** The three commands a visitor runs to repeat the scan. The npx line is the site's one definition plus --offline. */
export const REPRODUCE_LINES: string[] = [
  `git clone ${proof.target.repo}`,
  `cd ${REPO_NAME} && git checkout ${proof.target.commit}`,
  `${CLI_QUICK_COMMAND} --offline`,
];
export const REPRODUCE_ONE_LINE = [REPRODUCE_LINES[0], ...REPRODUCE_LINES.slice(1)].join(" && ");
export const TARGET_SHORT = NO_PROTOCOL;

/** "6774041" -> "6.8 MB" (decimal megabytes, as npm reports unpacked size). */
export const PACKAGE_MB = (proof.package.unpackedBytes / 1_000_000).toFixed(1);
export const NODE_MAJOR = String(proof.package.node ?? "").replace(/\D*(\d+).*/, "$1");

/** The engine's own words, with `code` spans from the backticks it prints. */
export function ticked(text: string): ReactNode {
  return createElement(
    Fragment,
    null,
    text.split("`").map((part, i) => (i % 2 ? createElement("code", { key: i }, part) : part)),
  );
}

/** Names of every check that runs, for the marquee (the dormant live probes are not listed). */
export function checkNames(): string[] {
  return getModulesByCategory()
    .filter((c) => !c.comingSoon)
    .flatMap((c) => c.modules.map((m) => moduleLabel(m.name)));
}

/** The "Not checked" example, in the engine's words for it. */
export const NOT_CHECKED = proof.examples.notChecked;
