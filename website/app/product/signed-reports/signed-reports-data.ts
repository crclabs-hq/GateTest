/**
 * Data for /product/signed-reports. Every line below was produced by a real
 * run on 2026-11-23 of a local build of GateTest 1.64.0 (not on npm; `npx @gatetest/cli`
 * installs 1.63.0 as of 2026-11-24) (`--suite quick --compliance`) over a
 * small fixture (an Express route with a hard-coded password, a string
 * concatenated into SQL and an eval of a query parameter), then checked with
 * `gatetest verify-report`. Reproduce it with the commands on the page. Local
 * paths are removed; nothing else is edited. (Doctrine 7 and DESIGN.md: real
 * data only.) The statements about what is and is not mapped come from
 * src/core/compliance-evidence.js and bin/gatetest.js --help.
 */

export type Status = "pass" | "fail" | "warn";

export const CAPTION =
  "Produced on 2026-11-23 by GateTest 1.64.0, quick suite, over a small fixture project that we wrote, with a hard-coded password, SQL built by string concatenation and an eval of a query parameter planted in one file. Nothing here is a customer's code. Paths are left out; every value is as the tool printed it. The run used a local build of 1.64.0, which is not published yet: npx @gatetest/cli currently installs 1.63.0, so the engine line and digest you see will differ from this sample.";

export const VERIFY_STEPS: Array<{ why: string; cmd: string; verdict: string; detail: string; found: boolean }> = [
  {
    why: "The file as the scan wrote it",
    cmd: "gatetest verify-report gatetest-compliance-latest.json",
    verdict: "VERIFIED: signature and findings digest verified",
    detail: "engine gatetest v1.64.0 · gate BLOCKED · 6 findings · digest fb065f4a2c31…",
    found: false,
  },
  {
    why: "The same file after one blocking finding is marked as passed",
    cmd: "gatetest verify-report edited.json",
    verdict: "NOT VERIFIED: findings digest does not match the results",
    detail: "the findings were edited",
    found: true,
  },
  {
    why: "The original file, checked with another key",
    cmd: "gatetest verify-report gatetest-compliance-latest.json --key <other key>",
    verdict: "NOT VERIFIED: signed with a different key",
    detail: "keyId 107f38300528",
    found: true,
  },
];

export const PROVENANCE_ROWS: Array<{ k: string; v: string }> = [
  { k: "engine", v: "The GateTest version, and the build commit when the build stamped one." },
  { k: "runtime", v: "The Node version and the platform the scan ran on." },
  { k: "gateStatus", v: "The gate's verdict. The status shown at the top of the report must match it, or verification fails." },
  { k: "scope", v: "Whether only changed files were scanned, how many, which baseline, and whether the run was offline." },
  { k: "modules", v: "Every module that ran, every one skipped, and every one deferred with the reason and where it does run." },
  { k: "notChecked", v: "Files that were not read because they were over the size limit, with their sizes." },
  { k: "policy", v: "A SHA-256 of the .gatetest.json and .gatetestignore the run was judged under, so two reports that disagree can be told apart by policy." },
  { k: "suppression", v: "What the ignore rules suppressed, so a quiet report cannot hide how it got quiet." },
  { k: "findings", v: "The number of findings and one SHA-256 over all of them, in an order that does not depend on timing." },
];

export const SIGNATURE_BLOCK = `"signature": {
  "algorithm": "HMAC-SHA256",
  "keyId": "107f38300528",
  "signature": "fbf9bcb8b99e5c6e3d2e93fc01036a7b…"
}
"findings": {
  "count": 6,
  "sha256": "fb065f4a2c312e219eb286c2d4d382a4…"
}
"modules": { "ran": 39, "skipped": 0, "deferred": 4 }`;

export const OWASP_SAMPLE: Array<{ id: string; title: string; status: Status; ran: number; notRun: string }> = [
  { id: "A01:2021", title: "Broken Access Control", status: "pass", ran: 1, notRun: "None" },
  { id: "A02:2021", title: "Cryptographic Failures", status: "fail", ran: 4, notRun: "security (deferred)" },
  { id: "A03:2021", title: "Injection", status: "pass", ran: 3, notRun: "security (deferred)" },
  { id: "A04:2021", title: "Insecure Design", status: "fail", ran: 15, notRun: "8 modules, deferred or not in this suite" },
  { id: "A05:2021", title: "Security Misconfiguration", status: "pass", ran: 12, notRun: "security (deferred), dockerfile, ciSecurity" },
  { id: "A06:2021", title: "Vulnerable and Outdated Components", status: "warn", ran: 1, notRun: "dockerfile" },
  { id: "A07:2021", title: "Identification and Authentication Failures", status: "fail", ran: 3, notRun: "None" },
  { id: "A08:2021", title: "Software and Data Integrity Failures", status: "pass", ran: 2, notRun: "dataIntegrity, ciSecurity" },
  { id: "A09:2021", title: "Security Logging and Monitoring Failures", status: "pass", ran: 2, notRun: "None" },
  { id: "A10:2021", title: "Server-Side Request Forgery (SSRF)", status: "pass", ran: 1, notRun: "None" },
];

export const CIS_SAMPLE_TOTALS =
  "The same run filed CIS Controls v8 as 6 pass, 3 fail, 2 warn and 7 with no module. Seven of the eighteen controls, such as Incident Response Management, have nothing in the engine mapped to them, and the pack says so instead of leaving them out.";

/**
 * What is not covered. Craig 2026-10-01: no SOC 2 mapping and no penetration
 * testing in any tier; both are separate future products. tests/
 * signed-reports-security-pages.test.js pins that no sentence on these pages
 * claims either.
 */
export const NOT_COVERED =
  "There is no SOC 2 mapping and no penetration testing in this pack or in any plan. Each is a separate future product, and GateTest does not certify a regulation: the pack is evidence for the people who do.";

export const PACKS: Array<{ flag: string; what: string }> = [
  { flag: "--compliance", what: "Findings filed under OWASP Top 10 2021 and CIS Controls v8, with the raw results and the signed provenance." },
  { flag: "--cra", what: "A CycloneDX 1.5 software bill of materials from package-lock.json, signed. Other lockfiles are listed as not checked, and conformity is not certified." },
  { flag: "--eaa", what: "Accessibility findings mapped to WCAG 2.1 AA, a draft statement, and what manual and assistive-technology testing still has to cover." },
  { flag: "--pci <url>", what: "An inventory of every script on one payment page, with hashes, integrity and content-policy coverage. Not an assessment or a certification." },
];
