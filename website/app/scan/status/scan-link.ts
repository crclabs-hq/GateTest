// What the scan-status URL names, and what the page may decide from it.
// Zero imports so tests/scan-status-link.test.js loads the exact code the page runs.

export interface ScanLinkParams { id: string; repo: string; tier: string }

export type ScanLinkDecision = "waiting" | "start" | "lookup" | "none";

// URLSearchParams has already decoded once; the second decode handles a
// double-encoded repo_url. A value that cannot be decoded is used as it is, so
// a bad percent sequence never throws inside the page's params effect.
function decodeRepoUrl(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function paramsFromSearch(search: string): ScanLinkParams {
  const sp = new URLSearchParams(search);
  return {
    id: sp.get("session_id") || sp.get("id") || "",
    repo: sp.get("repo") || decodeRepoUrl(sp.get("repo_url") || ""),
    tier: sp.get("tier") || "quick",
  };
}

// The page cannot see the query string until its first effect has run, so the
// empty initial params mean "not read yet", never "no scan". Only a link that
// has been read and names neither a repo nor an id is "none".
export function decideScanLink(params: ScanLinkParams, paramsRead: boolean): ScanLinkDecision {
  if (!paramsRead) return "waiting";
  if (params.repo) return "start";
  if (params.id) return "lookup";
  return "none";
}
