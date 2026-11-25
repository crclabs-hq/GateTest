/**
 * The six "Coming next" items. One definition, imported by the page and its
 * test. Every sentence is written from the design records named in `source`
 * (docs/plans/ADR-*.md, docs/plans/build-plan.json) and states what the
 * design WILL do, never what ships today. No dates (none are on record), no
 * prices, no vendor names. An item may be labelled "In design" or "In build";
 * nothing here may ever be labelled shipped (tests/coming-page.test.js).
 */

export type ComingTopic = "pentest" | "exploit-proof" | "detonation" | "server-shield" | "threat-intel" | "assurance-modes";

export type ComingStatus = "In design" | "In build" | "Planned, not scheduled";

export interface ComingItem {
  readonly id: string;
  readonly title: string;
  readonly status: ComingStatus;
  /** One line: the promise. */
  readonly promise: string;
  /** What it will do, paragraph by paragraph. */
  readonly will: readonly string[];
  /** What is already in place today, as a fact a visitor could check. */
  readonly groundwork: string;
  /** The record the copy was written from. */
  readonly source: string;
  /** The /api/notify topic for this item's list (must be in VALID_TOPICS in lib/notify-store.js). */
  readonly notifyTopic: ComingTopic;
  /** The image wanted for this item (listed in the PR, not yet generated). */
  readonly imageWanted: string;
}

export const COMING_ITEMS: readonly ComingItem[] = [
  {
    id: "pen-testing",
    title: "Penetration testing",
    status: "Planned, not scheduled",
    promise: "A separate product for teams that want their live site attacked, on their terms.",
    will: [
      "Penetration testing will be its own paid edition, kept apart from every scan you can buy today. It is in no current plan, and no scan you run now sends an attack.",
      "It will start from consent: a probe is sent only to a site whose owner has proved they control it and has granted that kind of probe for that scope.",
    ],
    groundwork:
      "The authorization gate is built and refuses by default: a signed per-target record, a proof of control, a kill switch checked before every request and a tamper-evident audit log.",
    source: "build plan GT-F.76 and decision D-9: no penetration testing in any current plan",
    notifyTopic: "pentest",
    imageWanted:
      "A glass-and-chrome gate with a single translucent key-shaped probe resting at its threshold, held behind a transparent shutter, on a mirror floor.",
  },
  {
    id: "exploit-proof",
    notifyTopic: "exploit-proof",
    title: "Exploit proof",
    status: "In design",
    promise: "A finding stops being a pattern in your source and becomes proven on your running site.",
    will: [
      "A static finding will become proven when a safe probe reproduces it on a site you have proved you control. Every probe exists to confirm one specific finding. It does not roam.",
      "Each result will be one of three answers: proven, not reproduced, or not checked, and a probe that was blocked will never be reported as clean. Proof records will ride inside the signed report.",
      "Probes will be non-destructive by design: no extraction, no denial of service, nothing outside the hosts, paths and classes you grant. Staging is the default, and the grant expires.",
    ],
    groundwork:
      "The probe runner, its payload floor and rate limits, and the authorization gate are built, but are not wired to any customer scan.",
    source: "ADR-022, consented exploit proof (proposed)",
    imageWanted:
      "One amber cube on the rail beneath the gate, with a thin beam of light from a lens confirming it, the blue cubes passing behind it. Same glass-and-chrome world.",
  },
  {
    id: "detonation",
    notifyTopic: "detonation",
    title: "Supply-chain detonation",
    status: "In design",
    promise: "A new dependency runs in a walled room before it ever reaches your build.",
    will: [
      "When a pull request adds or bumps an npm or PyPI dependency, GateTest will install that exact version inside a throwaway, network-walled microVM and record what it does: files touched, processes spawned, network attempts, environment reads.",
      "The behaviour will be scored against known-malicious patterns and answered as clean, malicious or not checked. Each version will be detonated once and the verdict cached for everyone.",
    ],
    groundwork:
      "Install-script, typosquat and lockfile-drift checks already read packages on disk, and the live vulnerability check flags published malicious-package advisories. Detonation adds what the code does when it runs.",
    source: "ADR-023, supply-chain detonation (proposed); build plan GT-F.163",
    imageWanted:
      "A glass cube sealed inside a thick transparent chamber on a mirror floor, faint amber light scattering inside it and no light escaping the walls.",
  },
  {
    id: "server-shield",
    notifyTopic: "server-shield",
    title: "Runtime server shield",
    status: "In design",
    promise: "The same standard for your servers: watch the kernel, prove what is wrong, block only when we are sure.",
    will: [
      "A kernel-level sensor for Linux servers will watch what runs and what it touches. It will start on our own machines and only report, with no blocking.",
      "A policy will earn enforcement one at a time, and only once its measured precision clears a published bar. A kill switch will work with no network, and the design is built so the shield cannot take production down.",
      "Continuous server checks (SSH settings, firewall exposure, privilege-escalation surface, kernel patch age) will run only on hosts you have proved you control, and will be read-only.",
    ],
    groundwork: "The design is written, and its first stage needs no new hardware. Nothing runs on a customer server today.",
    source: "ADR-024, server and runtime (proposed); build plan GT-F.164",
    imageWanted:
      "A row of rack-shaped glass slabs on a mirror floor under a thin lit sensor arch, one slab edged in amber and the rest blue.",
  },
  {
    id: "threat-intel",
    notifyTopic: "threat-intel",
    title: "Threat-intel flywheel",
    status: "In design",
    promise: "When the world learns about a new attack, GateTest learns with it, and every lesson is tested before it ships.",
    will: [
      "GateTest will watch public advisories, exploited-vulnerability lists, malicious-package records, security research and breach reports, and turn what matters into reviewable candidates: a proposed rule, a patch alert or an indicator of compromise.",
      "No candidate will ship on a model's say-so. It becomes a rule only through the gate every rule passes: a control pair, then the real-world corpus, then independent review.",
      "Two numbers will be published: the time from disclosure to a rule shipped, and the precision of the candidates.",
    ],
    groundwork:
      "Our own scans already feed per-rule counts back into precision, and the live vulnerability check already reads a public advisory feed at scan time.",
    source: "ADR-017, threat-intel flywheel (proposed)",
    imageWanted:
      "A glass funnel feeding blue cubes onto a rail, each passing through two successive gate arches before reaching the end of the rail.",
  },
  {
    id: "assurance-modes",
    notifyTopic: "assurance-modes",
    title: "Assurance modes",
    status: "In design",
    promise: "You choose how much GateTest does for you: suggest only, do the work, or run on autopilot.",
    will: [
      "Manual will analyse, explain and suggest, and write nothing. Assisted, the default, will open fix pull requests and comments for a human to merge. Autopilot will fix, re-scan and merge on its own, but only when the gate is green on the exact head, an independent review is recorded, the change is inside its budget, the audit record is written first and a one-click revert is armed.",
      "Any condition that cannot be confirmed will read not checked, and not checked will never merge. The mode will be enforced on the server, not by a setting a client can flip.",
    ],
    groundwork: "Today's behaviour is the assisted mode: GateTest opens fixes and never merges a pull request itself.",
    source: "ADR-016, assurance modes (proposed)",
    imageWanted:
      "Three glass dials of increasing size on a mirror floor, the largest fitted with a lit blue latch, all in the one navy glass-and-chrome world.",
  },
];

export interface ShippedItem {
  readonly date: string;
  readonly title: string;
  readonly note: string;
}

/**
 * Real recent capabilities with the date each entered the product, from the
 * project version record. Dated evidence: never rewritten.
 */
export const SHIPPED_RECENTLY: readonly ShippedItem[] = [
  {
    date: "2026-11-19",
    title: "Live vulnerability and malicious-package check",
    note: "Module 125, CVE Feed: pinned lockfile dependencies are checked against a public advisory feed. Offline, it says not checked, never passed.",
  },
  {
    date: "2026-11-04",
    title: "No-Slop Gate",
    note: "Module 124, No Slop: ten rules that refuse stubs and fake success. Licensed, and not checked without its key.",
  },
  {
    date: "2026-11-04",
    title: "Honesty checks across the repository",
    note: "Module 123, Forensic Stub: mock fallbacks, hollow routes, dead UI wiring and drift bypasses.",
  },
  {
    date: "2026-09-29",
    title: "Estate module",
    note: "Module 122: sibling-host discovery with a per-host outside-in verdict.",
  },
];
