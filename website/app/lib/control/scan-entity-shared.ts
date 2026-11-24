/**
 * What the scan page's browser code and its server read share (ADR-015 A23). It imports nothing,
 * so a client component may import it by value: the tab names, the id rule and the triage names
 * have one home, here, and the read model and the action import them from this file.
 */

export const SCAN_TABS = ["findings", "not-checked", "fix-prs", "raw"] as const;
export type ScanTab = (typeof SCAN_TABS)[number];

export const SCAN_TAB_LABEL: Record<ScanTab, string> = {
  findings: "Findings",
  "not-checked": "Not checked",
  "fix-prs": "Fix PRs",
  raw: "Raw",
};

export const isScanTab = (v: unknown): v is ScanTab => typeof v === "string" && (SCAN_TABS as readonly string[]).includes(v);

/** A scan id is a short token of safe characters: it is bound as a parameter, never spliced. */
const SCAN_ID = /^[A-Za-z0-9_.:-]{1,80}$/;
export const isScanId = (v: unknown): v is string => typeof v === "string" && SCAN_ID.test(v);

export const TRIAGE_ACTION = "scan.triage";
export const TRIAGE_KIND = "scan_triage";
