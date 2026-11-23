"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import Link from "next/link";
import { consumeSseStream } from "@/app/components/url-scan-flow-sse";
import { withRef } from "@/app/lib/attribution";
import { landingRef, refHeaders } from "@/app/lib/adoption-client";
import { Hero, Section } from "../components/v2";
<<<<<<< Updated upstream
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES, HOSTED_FORENSIC_SCAN_MODULES } from "@/app/lib/module-count";
=======
import { TOTAL_MODULES, FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { FREE_SCAN_MODULES, QUICK_TIER_MODULES, CLI_QUICK_SUITE_MODULES } from "@/app/lib/public-facts";
import { badgeMarkdown } from "@/app/lib/badge-embed";
import { publicModuleName } from "@/app/lib/module-label";
>>>>>>> Stashed changes
import { SAMPLE_REPORT_LINK } from "@/app/lib/sample-report";
import { distribution, SOURCE_REPO_URL } from "@/app/lib/distribution";
import { useSalesGate } from "@/app/components/useSalesStatus";
import { SalesGate } from "@/app/components/SalesGate";
import SaveScan, { SavedWithoutResult, savedShareToken } from "@/app/components/SaveScan";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { useFreeSuiteModules } from "./free-suite-context";
import { ScanProgress, type ProgressViewModel } from "./_components/ScanProgress";
import { ScanErrorPanel, type ScanErrorViewModel } from "./_components/ScanErrorPanel";
import { moduleLabel } from "@/app/lib/module-label";

// The severity map (src/core/severity-map.js): one band per finding, with its
// shape and word — the same answer the CLI's JSON and the PR comment give
// (onboarding PR 12). This page draws it; it never decides it.
type Band = "blocking" | "held" | "warning" | "info";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const severityMap = require("@/app/lib/severity-map") as {
  BAND_ORDER: readonly Band[];
  bandInfo: (band: string) => { band: Band; glyphState: GlyphState; word: string; rank: number };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_SUITE_LABEL, moduleWasChecked } = require("@/app/lib/free-suite") as {
  FREE_SUITE_LABEL: string;
  /** The one "produced a result" predicate: the card, the counts and the grade all read it. */
  moduleWasChecked: (mod: { status?: string }) => boolean;
};

// One definition of the honesty formatting shared with the two API routes
// (Doctrine #4) — the server-time headline (N3/F3) so a 0.1s engine number is
// never displayed as if it were the whole request. Issue #662 — `clientMs`
// (the browser's own stopwatch) is optional input; `combined` is only
// non-null when both a server and a browser measurement are present.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanGrade = require("@/app/lib/scan-grade") as {
  formatDurationHeadline: (
    timing: { wallMs?: number | null; fetchMs?: number | null; engineMs?: number | null; clientMs?: number | null } | null | undefined
  ) => {
    headline: string;
    headlineLabel: string;
    split: string | null;
    clientHeadline: string | null;
    combined: string | null;
  };
};

// Onboarding PR 3 (docs/onboarding-audit/05-synthesis.md §3, §7): progress
// counts finished modules only, and an error is a code rendered as one
// sentence — both from one definition the stream route shares.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanProgress = require("@/app/lib/scan-progress") as {
  initialProgress: () => ProgressState;
  reduceProgress: (state: ProgressState, event: string, data: unknown) => ProgressState;
  progressView: (state: ProgressState) => ProgressViewModel;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SHARE_RETENTION } = require("@/app/lib/share-retention") as { SHARE_RETENTION: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const repoUrlLib = require("@/app/lib/repo-url") as {
  parseHostedRepoUrl: (raw: unknown) => { host: "github" | "gluecron"; owner: string; repo: string } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanError = require("@/app/lib/scan-error") as {
  scanErrorView: (code: string, opts?: { retryAt?: string }) => ScanErrorViewModel;
  scanErrorFromEvent: (data: unknown) => ScanErrorViewModel;
  scanErrorFromHttp: (status: number, opts?: { retryAfter?: string | null }) => ScanErrorViewModel;
};

/** Opaque to the page: only lib/scan-progress.js reads or writes its fields. */
type ProgressState = { readonly __brand: "ProgressState" };

/** A failed scan carries the code view it renders; its message is the code. */
class ScanFailure extends Error {
  constructor(readonly view: ScanErrorViewModel) {
    super(view.code);
  }
}

const ERROR_ID = "playground-scan-error";

// ── Types ─────────────────────────────────────────────────────────────────────

interface ModuleResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  checks: number;
  issues: number;
  duration: number;
  details?: string[];
  /** This module's findings by severity band (the engine's own count). */
  bands?: Partial<Record<Band, number>>;
  /** Pre-2026-10-15 share links: the module-level severity they carried. */
  severity?: Severity;
}

/** "error" is the gate's word for a blocking finding. "critical" is the name
 *  the API used before 2026-09-22 and still arrives on share links inside
 *  their 48h window, so it is kept as an alias rather than rendered blank. */
type Severity = "error" | "critical" | "warning" | "info";

interface LockedModule {
  name: string;
  category: string;
}

interface Finding {
  module: string;
  message: string;
  /** The severity map's band. Absent on share links minted before 2026-10-15. */
  band?: Band;
  /** The band's three-value projection; the only field on older share links. */
  severity: string;
  rule?: string;
  file?: string | null;
  line?: number | null;
}

interface ScanResult {
  status: "complete" | "failed";
  repo_url: string;
  tier: string;
  modules: ModuleResult[];
  totalModules?: number;
  /** The modules that produced a result (free-suite.js describeFreeRun / moduleWasChecked), not a list typed or cached anywhere. */
  freeModules?: number;
  /** Which scanner judged the run: "cli" is the engine; "runTier" is the fallback. */
  engine?: string | null;
  /** Why a run the engine did not judge has no grade. Null on the engine. */
  engineNote?: string | null;
  /** The time-budget cut (gate-verdict.js partialSummaryOf): null on a full run. A cut run carries no grade. */
  partial?: { status: "PARTIAL" | "NOT_CHECKED"; sentence?: string } | null;
  checked?: "full" | "partial" | "not_checked";
  totalIssues: number;
  duration: number;
  healthScore: number | null;
  grade: string;
  gradeColor: string;
  /** F1 — the grade is driven by `blockingCount`; warnings are counted, shown, never fatal. */
  blockingCount?: number;
  warningCount?: number;
  infoCount?: number;
  countLabel?: string;
  gradeSummary?: string;
  /** F2 — what was scanned, when, under which report id. */
  scanId?: string;
  scannedAt?: string;
  commitSha?: string | null;
  branch?: string | null;
  resultHeader?: string;
  /** F3 — what the free scan actually read, and how long each half took. */
  scopeLabel?: string;
  coverage?: {
    filesAnalysed?: number | null;
    filesInRepo?: number | null;
    source?: string | null;
    truncated?: boolean;
    engineMs?: number | null;
    fetchMs?: number | null;
    wallMs?: number | null;
    /** N2 — one definition of the coverage fraction (Doctrine #4). */
    scanned?: number;
    total?: number;
    partial?: boolean;
  };
  /** F4 — resolved server-side; never trusted from the client. */
  viewer?: { signedIn: boolean; canSignIn?: boolean; canFix: boolean };
  topFindings: Finding[];
  upgradeNote: string;
  error?: string;
  /** The result signed by the server that ran the scan (lib/share-token.js).
   *  The share link carries this, never the raw result. Null when the
   *  server has no signing key: no share link is offered then. */
  shareToken?: string | null;
  /** Issue #662 — browser-measured wall time, click to render, added
   *  client-side (never by the server, which cannot see TLS/proxy time
   *  before the request arrives or transfer/render time after it leaves).
   *  Absent on share links minted before this fix; the header then shows
   *  only the "server time" (`coverage.wallMs`) number. Carried through
   *  A restored share link shows the server-signed result only, so it has
   *  no browser time of its own and shows the server time. */
  clientMs?: number | null;
}

interface TerminalLine {
  id: number;
  type: "info" | "run" | "pass" | "fail" | "done" | "error";
  text: string;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const EXAMPLE_REPOS = [
  { label: "facebook/react", url: "https://github.com/facebook/react" },
  { label: "vercel/next.js", url: "https://github.com/vercel/next.js" },
  { label: "expressjs/express", url: "https://github.com/expressjs/express" },
  // Our own repository is a chip only once it is public: before that a visitor
  // would be offered a scan of a repository they cannot open.
  ...(distribution.actionPublic ? [{ label: "crclabs-hq/gatetest", url: SOURCE_REPO_URL }] : []),
];


/** Grey when there is no grade to show — never a colour that reads as a pass. */
const NO_GRADE_COLOR = "#6b7280";

function severityOf(raw: string | undefined): Severity {
  return raw === "error" || raw === "critical" || raw === "warning" || raw === "info" ? raw : "warning";
}

/**
 * A finding's band. Current results carry it from the server; a share link
 * signed before 2026-10-15 carries only `severity`, read here at face value
 * (an "error" on those links was the gate's blocking word).
 */
function bandOfFinding(f: Pick<Finding, "band" | "severity">): Band {
  if (f.band && severityMap.BAND_ORDER.includes(f.band)) return f.band;
  const sev = severityOf(f.severity);
  return sev === "error" || sev === "critical" ? "blocking" : sev;
}

/** "1 blocking · 3 warning" for one module, in the severity map's words. */
function moduleBandSummary(mod: ModuleResult): { worst: Band | null; text: string } {
  if (mod.bands) {
    const parts: string[] = [];
    let worst: Band | null = null;
    for (const band of severityMap.BAND_ORDER) {
      const n = mod.bands[band] || 0;
      if (n === 0) continue;
      worst = worst ?? band;
      parts.push(`${n} ${severityMap.bandInfo(band).word}`);
    }
    return { worst, text: parts.join(" · ") };
  }
  // Older share links: one module-level severity for every finding.
  if (mod.issues === 0) return { worst: null, text: "" };
  const band = bandOfFinding({ severity: mod.severity || "warning" });
  return { worst: band, text: `${mod.issues} ${severityMap.bandInfo(band).word}` };
}

// Share links carry the result as the server signed it (`shareToken`, from
// lib/share-token.js). Until 2026-10-04 the page base64'd its own copy of the
// result into `?s=` and rendered whatever came back, so anyone could hand a
// visitor a gatetest.io page with a made-up grade. A shared link is now only
// rendered after /api/playground/share has verified the signature and the
// 48-hour window.

/**
 * F5 — a completed free scan gets a URL. Until 2026-09-22 the result replaced
 * the hero in place at `/playground`, so back or reload threw it away and the
 * only way to keep it was to press "Share results" first. The permalink is the
 * signed share token — one mechanism, not a second store — pushed to the
 * address bar with replaceState as the result renders. Reload re-verifies
 * `?s=` with the server and the result comes back.
 *
 * Returns the URL, or null when the browser refuses the history write (the
 * encoded result is long; a refusal must not take the result down with it).
 */
function pushPermalink(result: ScanResult): string | null {
  if (!result.shareToken) return null; // no signing key on the server: no link
  try {
    const url = `${window.location.origin}/playground?s=${result.shareToken}`;
    window.history.replaceState({}, "", url);
    return url;
  } catch {
    return null; // error-ok — an unwritable history entry is not a failed scan
  }
}

// ── Sub-components ────────────────────────────────────────────────────────────

function GradeRing({ grade, score, color: gradeColor, animating }: { grade: string; score: number | null; color?: string; animating: boolean }) {
  const color = gradeColor || NO_GRADE_COLOR;
  const pct   = animating || typeof score !== "number" ? 0 : Math.max(4, score);
  const r     = 54;
  const circ  = 2 * Math.PI * r;
  const dash  = (pct / 100) * circ;

  return (
    <div className="flex flex-col items-center gap-2">
      <div className="relative w-36 h-36">
        <svg width="144" height="144" viewBox="0 0 144 144" className="rotate-[-90deg]">
          <circle cx="72" cy="72" r={r} fill="none" stroke="var(--border)" strokeWidth="12" />
          <circle
            cx="72" cy="72" r={r}
            fill="none"
            stroke={color}
            strokeWidth="12"
            strokeDasharray={`${circ}`}
            strokeDashoffset={circ - dash}
            strokeLinecap="round"
            style={{ transition: "stroke-dashoffset 1.2s cubic-bezier(0.22,1,0.36,1)" }}
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="font-display text-5xl font-semibold" style={{ color, lineHeight: 1 }}>{grade}</span>
          <span className="text-sm font-semibold text-foreground-secondary mt-1">
            {typeof score !== "number" ? "not checked" : `${score}/100`}
          </span>
        </div>
      </div>
      <p className="text-xs text-muted font-mono uppercase tracking-widest">Health Score</p>
    </div>
  );
}

// Real-time streaming means arrival order IS the real timing now — no
// artificial setTimeout stagger needed, just a fade-in on mount so each
// module still animates in as its `module:end` event lands.
function ModuleCard({ mod }: { mod: ModuleResult }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Shape and word, never hue (design law): the module's worst band, a pass
  // when it ran and found nothing, or not checked when it did not run.
  const summary = moduleBandSummary(mod);
  const skipped = !moduleWasChecked(mod);
  const glyph: GlyphState = skipped ? "notChecked" : summary.worst === null ? "pass" : severityMap.bandInfo(summary.worst).glyphState;
  const label = skipped ? "not checked" : summary.worst === null ? "passed" : summary.text;
  return (
    <div
      className="rounded-xl border border-border section-alt p-4 transition-all duration-500"
      data-module={mod.name}
      style={{
        opacity: visible ? 1 : 0,
        transform: visible ? "translateY(0)" : "translateY(10px)",
      }}
    >
      <div className="flex items-center justify-between gap-2 mb-1">
<<<<<<< Updated upstream
        <span className="text-sm font-semibold text-foreground">{moduleLabel(mod.name)}</span>
=======
        <span className="text-sm font-semibold text-foreground">{MODULE_LABELS[mod.name] || publicModuleName(mod.name)}</span>
>>>>>>> Stashed changes
        <StateGlyph state={glyph} label={label} className="text-xs" />
      </div>
      <p className="text-xs text-muted font-mono">{(mod.duration / 1000).toFixed(2)}s engine time · {mod.checks} checks</p>
    </div>
  );
}

// One chip per catalogue module the run did NOT return (free-suite.js
// describeFreeRun), shown on the result so the visitor sees what was not
// run. A returned module, even a skipped one, has its own card saying "not
// checked" and never a chip: the chip's title says it is outside the free
// suite, which is false for a module already in it. Never progress: until
// onboarding PR 3 these were counted into the bar, which read "118/122"
// before the first real module finished (lib/scan-progress.js).
function LockedModuleChip({ mod, delay }: { mod: LockedModule; delay: number }) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setVisible(true), delay);
    return () => clearTimeout(t);
  }, [delay]);
  return (
    <div
<<<<<<< Updated upstream
      title={`${moduleLabel(mod.name)}: not in the free suite`}
=======
      title={`${publicModuleName(mod.name)}: not in the free suite`}
>>>>>>> Stashed changes
      className="rounded-lg border border-border section-alt px-2.5 py-1.5 flex items-center gap-1.5 transition-all duration-300"
      style={{ opacity: visible ? 1 : 0, transform: visible ? "scale(1)" : "scale(0.9)" }}
    >
      <svg className="w-3 h-3 text-muted shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <rect x="5" y="11" width="14" height="9" rx="1.5" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </svg>
<<<<<<< Updated upstream
      <span className="text-2xs text-muted truncate">{moduleLabel(mod.name)}</span>
=======
      <span className="text-2xs text-muted font-mono truncate">{publicModuleName(mod.name)}</span>
>>>>>>> Stashed changes
    </div>
  );
}

// The terminal is what the CLI prints, so it stays a dark panel.
function TerminalWindow({ lines, scanning }: { lines: TerminalLine[]; scanning: boolean }) {
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [lines]);

  // Design law: a line's meaning is its glyph and words, never a hue.
  const lineColor = (type: TerminalLine["type"]) => {
    if (type === "fail" || type === "error") return "text-panel-foreground font-semibold";
    if (type === "pass" || type === "done") return "text-panel-foreground";
    return "text-panel-muted";
  };

  const linePrefix = (type: TerminalLine["type"]) => {
    if (type === "pass")  return "✓ ";
    if (type === "fail")  return "✗ ";
    if (type === "run")   return "→ ";
    if (type === "done")  return "● ";
    if (type === "error") return "! ";
    return "  ";
  };

  return (
    <div className="rounded-2xl border border-panel-border bg-panel text-panel-foreground overflow-hidden shadow-lg" data-scan-terminal="">
      {/* Terminal title bar */}
      <div className="flex items-center gap-2 px-4 py-3 border-b border-panel-border bg-panel-alt">
        <span className="w-3 h-3 rounded-full bg-panel-border" aria-hidden="true" />
        <span className="w-3 h-3 rounded-full bg-panel-border" aria-hidden="true" />
        <span className="w-3 h-3 rounded-full bg-panel-border" aria-hidden="true" />
        <span className="ml-3 text-xs text-panel-muted font-mono">gatetest — {FREE_SUITE_LABEL}</span>
        {scanning && (
          <span className="ml-auto flex items-center gap-1.5 text-xs text-panel-muted font-mono">
            <span className="w-2 h-2 rounded-full border border-current motion-safe:animate-pulse" aria-hidden="true" />
            scanning
          </span>
        )}
      </div>
      {/* Terminal output */}
      <div className="p-4 font-mono text-xs space-y-0.5 min-h-60 max-h-80 overflow-y-auto">
        {lines.map((line) => (
          <div key={line.id} className={`flex gap-1 ${lineColor(line.type)}`}>
            {/* One element: the glyph and its words are read together (design law). */}
            <span className="break-all whitespace-pre-wrap">{linePrefix(line.type)}{line.text}</span>
          </div>
        ))}
        {scanning && (
          <div className="flex gap-1 text-panel-muted">
            <span>  </span>
            <span className="inline-flex gap-0.5">
              <span className="motion-safe:animate-bounce" style={{ animationDelay: "0ms" }}>.</span>
              <span className="motion-safe:animate-bounce" style={{ animationDelay: "100ms" }}>.</span>
              <span className="motion-safe:animate-bounce" style={{ animationDelay: "200ms" }}>.</span>
            </span>
          </div>
        )}
        <div ref={endRef} />
      </div>
    </div>
  );
}

/**
 * The ONE thing the page says about the README badge (issue #651): it reads
 * account scans, so a free scan never moves it. Until onboarding PR 3 the
 * share link said this while the badge card promised a grade that refreshed
 * on every scan.
 */
const BADGE_STATEMENT = "The badge shows your latest account scan. This free scan does not update it.";

/** Line glyphs for the three intro cards (emoji until onboarding PR 3). */
function CardGlyph({ name }: { name: "modules" | "target" | "clock" }) {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" className="text-foreground">
      {name === "modules" && <><rect x="3.5" y="3.5" width="7" height="7" rx="1" /><rect x="13.5" y="3.5" width="7" height="7" rx="1" /><rect x="3.5" y="13.5" width="7" height="7" rx="1" /><rect x="13.5" y="13.5" width="7" height="7" rx="1" /></>}
      {name === "target" && <><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r="1" fill="currentColor" /></>}
      {name === "clock" && <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>}
    </svg>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────

export default function PlaygroundPage() {
  // Sales paused (lib/sales-pause.js): no paid prompt unless sales are KNOWN
  // to be open — loading or an unreadable switch is "cannot tell", never open
  // (onboarding PR 3). The per-finding fix prompts read `salesOpen`; the
  // upgrade card's prices sit inside <SalesGate>, the one gate.
  const salesGate = useSalesGate();
  const salesMessage = salesGate.state === "paused" ? salesGate.message : undefined;
  const salesOpen = salesGate.state === "open";
  // The free suite as the engine lists it (layout.tsx), or null when the
  // engine was not readable — then the copy names no count.
  const freeSuiteModules = useFreeSuiteModules();
  const [url, setUrl]             = useState("");
  const [scanning, setScanning]   = useState(false);
  const [result, setResult]       = useState<ScanResult | null>(null);
  const [error, setError]         = useState<ScanErrorViewModel | null>(null);
  const [lines, setLines]         = useState<TerminalLine[]>([]);
  const [gradeAnimating, setGradeAnimating] = useState(true);
  const [progress, setProgress]   = useState<ProgressState>(() => scanProgress.initialProgress());
  const [lockedModules, setLockedModules] = useState<LockedModule[]>([]);
  const [isSharedView, setIsSharedView] = useState(false);
  // A shared or saved link is being fetched: the page says so instead of showing an empty form.
  const [loadingShared, setLoadingShared] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [permalink, setPermalink] = useState<string | null>(null);
  const lineId = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  // The URL the last scan ran on, for the error panel's "Try again".
  const [lastScanUrl, setLastScanUrl] = useState<string | null>(null);
  // Issue #662 — set the instant a real scan starts (right after the click
  // validates, before any network work), read back when the "complete"
  // event arrives to produce clientMs: the browser's own stopwatch, click to
  // report. Stays null for a restored share link, where no scan runs.
  const clientScanStartRef = useRef<number | null>(null);

  const addLine = useCallback((type: TerminalLine["type"], text: string) => {
    setLines((prev) => [...prev, { id: lineId.current++, type, text }]);
  }, []);

  // Load a shared result from the `?s=` query param, if present. Client-
  // side only (window.location, not useSearchParams) so this page doesn't
  // need a Suspense boundary just for this one optional feature.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    // `?saved=<scanId>` is the landing after "Save this scan" + sign-in: the
    // same signed result, kept by this tab (components/SaveScan.tsx).
    const shared = params.get("s") ?? savedShareToken(params);
    if (!shared) return;
    let cancelled = false;
    setLoadingShared(true);
    fetch("/api/playground/share", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ t: shared }),
    })
      .then(async (r) => {
        const body = (await r.json().catch(() => ({}))) as { result?: ScanResult; error?: string };
        if (cancelled) return;
        if (r.ok && body.result) {
          setResult({ ...body.result, shareToken: shared });
          setIsSharedView(true);
          // A `?saved=` landing shares the signed `?s=` link, never its own URL.
          setPermalink(params.get("s") ? window.location.href : `${window.location.origin}/playground?s=${shared}`);
          setGradeAnimating(false);
        } else {
          setError(scanError.scanErrorView("share-invalid"));
        }
      })
      .catch(() => { if (!cancelled) setError(scanError.scanErrorView("share-unverified")); })
      .finally(() => { if (!cancelled) setLoadingShared(false); });
    return () => { cancelled = true; };
  }, []);

  const runScan = useCallback(async (repoUrl: string) => {
    if (scanning) return;
    const cleanUrl = repoUrl.trim().replace(/\.git$/, "");
    // The one repository-URL parser (lib/repo-url.js): over-long input, spaces,
    // userinfo and a non-GitHub host are all "not a repository URL" here, before any network work.
    const parsed = repoUrlLib.parseHostedRepoUrl(cleanUrl);
    if (!cleanUrl || !parsed || parsed.host !== "github") {
      setError(scanError.scanErrorView("bad-url"));
      return;
    }
    setLastScanUrl(cleanUrl);

    // Issue #662 — the browser's own stopwatch starts here: right after the
    // click validates and before any network work, so clientMs measures the
    // same span an independent stopwatch held on this scan would.
    clientScanStartRef.current = performance.now();

    setScanning(true);
    setResult(null);
    setError(null);
    setLines([]);
    setProgress(scanProgress.initialProgress());
    setLockedModules([]);
    setIsSharedView(false);
    setShareCopied(false);
    setPermalink(null);
    setGradeAnimating(true);
    lineId.current = 0;

    abortRef.current = new AbortController();

    const repoLabel = cleanUrl.replace("https://github.com/", "");
    addLine("info", `GATETEST — ${FREE_SUITE_LABEL}`);
    addLine("info", `Target: ${repoLabel}`);
    addLine("info", "─────────────────────────────────");

    try {
      const res = await fetch("/api/playground/scan/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...refHeaders() },
        body: JSON.stringify({ repo_url: cleanUrl }),
        signal: abortRef.current.signal,
      });
      // The answer's own text is never shown: its status picks the code.
      if (!res.ok) throw new ScanFailure(scanError.scanErrorFromHttp(res.status, { retryAfter: res.headers.get("retry-after") }));

      let completed: ScanResult | null = null;
      await consumeSseStream(res, (event, data) => {
        setProgress((p) => scanProgress.reduceProgress(p, event, data));
        if (event === "start") {
          // `freeModules` here is what the engine is EXPECTED to run, or null
          // when it cannot say; the count the result keeps is the run's own.
          // Progress (the bar and its rows) is `scanProgress`, reduced above.
          const d = data as { totalModules: number; freeModules: number | null; suite?: string };
          addLine("info", d.freeModules
            ? `Suite: ${d.suite || FREE_SUITE_LABEL} (${d.freeModules} of ${d.totalModules} modules)`
            : `Suite: ${d.suite || FREE_SUITE_LABEL}`);
          addLine("info", "─────────────────────────────────");
        } else if (event === "module:end") {
          const d = data as ModuleResult;
          const summary = moduleBandSummary(d);
<<<<<<< Updated upstream
          const name = moduleLabel(d.name);
=======
          const name = MODULE_LABELS[d.name] || publicModuleName(d.name);
>>>>>>> Stashed changes
          if (!moduleWasChecked(d)) addLine("info", `${name} — not checked`);
          else if (summary.worst === null) addLine("pass", `${name} — ${d.checks} checks passed`);
          else addLine(summary.worst === "blocking" ? "fail" : "info", `${name} — ${summary.text}`);
        } else if (event === "module:locked") {
          const d = data as LockedModule;
          setLockedModules((prev) => [...prev, d]);
        } else if (event === "complete") {
          completed = data as ScanResult;
          // Issue #662 — clientMs is the browser's own stopwatch: click to
          // report, measured here (not by the server, which cannot see
          // TLS/proxy time before the request arrives or transfer/render
          // time after it leaves). Stamped onto the payload before it ever
          // reaches setResult/pushPermalink so the address bar and the
          // share link both carry the same number the visitor experienced.
          if (clientScanStartRef.current != null) {
            const clientMs = Math.round(performance.now() - clientScanStartRef.current);
            completed = { ...completed, clientMs };
          }
          addLine("info", "─────────────────────────────────");
          addLine("done", `Scan complete — ${completed.countLabel ?? `${completed.totalIssues} findings`} · ${(completed.duration / 1000).toFixed(1)}s engine time · Grade ${completed.grade}`);
          if (completed.partial?.sentence) addLine("info", completed.partial.sentence);
          if (completed.upgradeNote) addLine("info", completed.upgradeNote);
          if (completed.engine && completed.engine !== "cli") addLine("info", `Not the engine — ${completed.engineNote ?? "a fallback scanner ran this scan; no grade is given."}`);
          if (completed.scopeLabel) addLine("info", completed.scopeLabel);
          if (completed.resultHeader) addLine("info", completed.resultHeader);
        } else if (event === "error") {
          throw new ScanFailure(scanError.scanErrorFromEvent(data));
        }
      }, abortRef.current.signal);

      if (!completed) throw new ScanFailure(scanError.scanErrorView("stream-ended"));
      setResult(completed);
      setPermalink(pushPermalink(completed));
      setTimeout(() => setGradeAnimating(false), 200);
    } catch (err: unknown) {
      if (err instanceof Error && err.name === "AbortError") return;
      // fetch and the stream reader reject with a TypeError when the
      // connection drops; anything else unexpected is a failed scan. Neither
      // shows its own message: the visitor reads the code's sentence.
      const view = err instanceof ScanFailure
        ? err.view
        : scanError.scanErrorView(err instanceof TypeError ? "network" : "scan-failed");
      addLine("error", view.sentence);
      setError(view);
    } finally {
      setScanning(false);
    }
  }, [scanning, addLine]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runScan(url);
  };

  // The home hero's "Repository" tab hands off here: /playground?repo=<url>
  // prefills the input and starts the free scan, so the visitor's first click
  // on the site is already a running scan (2026-09-10).
  useEffect(() => {
    // Remember the ?ref= this page was opened with before the permalink
    // rewrites the address bar (kept in memory only; see adoption-client.ts).
    landingRef();
    const repo = new URLSearchParams(window.location.search).get("repo");
    if (!repo) return;
    setUrl(repo);
    runScan(repo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The share link IS the address bar — the permalink pushed when the result
  // rendered. Copying something different from what the visitor can see was
  // the second half of the "reload loses it" complaint.
  const handleShare = useCallback(() => {
    if (!result) return;
    const shareUrl = permalink || (result.shareToken ? `${window.location.origin}/playground?s=${result.shareToken}` : null);
    if (!shareUrl) return;
    // The link in the address bar stays clean; the copy carries its channel (?ref=share).
    navigator.clipboard?.writeText(withRef(shareUrl, "share")).then(() => {
      setShareCopied(true);
      setTimeout(() => setShareCopied(false), 2000);
    }).catch(() => {}); // error-ok: best-effort UI nicety; feature may be unavailable in this browser
  }, [result, permalink]);

  // N3/F3 — server time (`wallMs`) is the headline duration; falls back to
  // the shared definition's honest "engine time only" label when no wallMs
  // was recorded (e.g. a pre-2026-09-22 permalink restored within its 48h
  // window). Issue #662 — clientMs (browser stopwatch, click to render) rides
  // alongside on the same ScanResult, so a restored share link that predates
  // #662 shows only the server number, never a recomputed browser one.
  // Doctrine #6 — a result the engine did not judge (`engine` present and
  // not "cli") renders as cannot-tell. A share link from before the field
  // existed carries no `engine` and renders as it always did.
  const resultNotEngine = Boolean(result && result.engine && result.engine !== "cli");
  // A run the time budget cut short is never a pass and has no grade (GT-3.12).
  // A result with no `partial` (a share link signed before this) is not claimed cut.
  const resultCut = result && result.partial && (result.partial.status === "PARTIAL" || result.partial.status === "NOT_CHECKED") ? result.partial : null;

  const progressNow = scanProgress.progressView(progress);

  const resultTiming = scanGrade.formatDurationHeadline(
    result ? { ...(result.coverage ?? { engineMs: result.duration }), clientMs: result.clientMs ?? null } : null
  );

  return (
    <main>
      <Section wrap={false}>
        <div className="v2-wrap">
        <Hero
          align="center"
          kicker="Free · No account needed"
          title={<>Scan any <span className="text-[var(--v2-accent)]">GitHub repo</span></>}
          lede={<>Paste a public repository URL. The {FREE_SUITE_LABEL}&apos;s {freeSuiteModules ? <>{freeSuiteModules.length} modules run</> : <>modules run</>} on your code, and each one is listed as it finishes.</>}
          actions={
          <div className="w-full max-w-3xl mx-auto space-y-4 text-left">
            <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-3">
              {/* The field has no visible label by design (hero search box), so the
                  accessible name comes from a real associated <label>. A placeholder
                  is not a label — it disappears on first keystroke and several
                  screen readers never announce it. */}
              <label className="sr-only" htmlFor="playground-repo-url">
                GitHub repository URL to scan
              </label>
              <input
                id="playground-repo-url"
                type="url"
                value={url}
                onChange={(e) => { setUrl(e.target.value); setError(null); }}
                aria-invalid={error?.code === "bad-url" || undefined}
                aria-describedby={error ? ERROR_ID : undefined}
                placeholder="https://github.com/owner/repo"
                className="flex-1 min-w-0 px-5 py-4 rounded-2xl bg-[var(--surface-solid)] border border-border text-foreground placeholder:text-muted font-mono text-sm focus:outline-none focus:border-accent/60 focus:ring-2 focus:ring-accent/20 transition-all"
                disabled={scanning}
              />
              <button
                type="submit"
                disabled={scanning || !url.trim()}
                className="btn-cta px-8 py-4 rounded-2xl font-bold text-sm disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {scanning ? (
                  <span className="flex items-center justify-center gap-2">
                    <svg className="motion-safe:animate-spin w-4 h-4" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" strokeOpacity="0.3" />
                      <path d="M12 2a10 10 0 0 1 10 10" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                    </svg>
                    Scanning…
                  </span>
                ) : "Scan Now →"}
              </button>
            </form>

            {loadingShared && (
              <p role="status" className="text-sm text-muted font-mono animate-pulse">Loading the shared result…</p>
            )}

            {error && (
              <ScanErrorPanel
                id={ERROR_ID}
                view={error}
                onRetry={lastScanUrl ? () => runScan(lastScanUrl) : undefined}
              />
            )}

            {/* Example repos */}
            <div className="flex flex-wrap justify-center gap-2">
              <span className="text-xs text-muted font-mono pt-1">Try:</span>
              {EXAMPLE_REPOS.map((repo) => (
                <button
                  key={repo.url}
                  onClick={() => { setUrl(repo.url); setError(null); }}
                  disabled={scanning}
                  className="px-3 py-1 rounded-full text-xs font-mono border border-border bg-[var(--surface-solid)] text-foreground-secondary hover:text-foreground hover:border-accent/50 transition-all disabled:opacity-40"
                >
                  {repo.label}
                </button>
              ))}
            </div>
          </div>
        }
        />
        </div>
      </Section>

      <Section>
        <div className="max-w-5xl mx-auto space-y-12">

        {/* Back from "Save this scan" + sign-in, before (or without) the result. */}
        {!result && <SavedWithoutResult />}

        {/* ── Shared-scan banner ── */}
        {isSharedView && result && (
          <div className="rounded-xl border border-accent/25 bg-accent/5 px-4 py-3 flex items-center justify-between gap-3">
            <p className="text-sm text-accent">
              Viewing a saved result for <span className="font-mono">{result.repo_url.replace("https://github.com/", "")}</span>
              {result.scannedAt && ` · scanned ${Math.max(0, Math.round((Date.now() - Date.parse(result.scannedAt)) / 3_600_000))}h ago`}
              {" · verified by GateTest"}
            </p>
            <button
              onClick={() => { setIsSharedView(false); setResult(null); setPermalink(null); window.history.replaceState({}, "", "/playground"); }}
              className="text-xs font-mono text-accent hover:underline shrink-0"
            >
              Run a new scan →
            </button>
          </div>
        )}

        {/* ── Progress — finished modules only, live during a streaming scan ── */}
        {scanning && progressNow.max > 0 && (
          <ScanProgress view={progressNow} />
        )}

        {/* ── Terminal + Results ──
            F5 — a permalink (`?s=`) restores `result` without ever running a
            scan, so `lines` stays empty. Until 2026-09-22 this block gated on
            `scanning || lines.length > 0` alone, which a restored result never
            satisfies — the grade and findings existed in state but had no
            path to the DOM; only the "Viewing a saved result" banner above
            rendered. `result` now opens the same path a completed scan uses. */}
        {(scanning || lines.length > 0 || result) && (
          <div className="space-y-6">
            {(scanning || lines.length > 0) && (
              <TerminalWindow lines={lines} scanning={scanning} />
            )}

            {/* Results panel — shown after scan completes, or restored from a permalink */}
            {result && !scanning && (
              <div className="space-y-8 animate-in fade-in duration-700">

                {/* ── Report header — the commit, the time, the report id (F2) ── */}
                <div className="rounded-xl border border-border section-alt px-4 py-3 space-y-1">
                  <p className="text-xs font-mono text-foreground-secondary break-all">
                    {result.resultHeader
                      ?? `${result.repo_url.replace("https://github.com/", "")} @ commit not resolved · scan time not recorded · report id not issued`}
                  </p>
                  {/* What the free scan actually read, so 0.1s is never mistaken
                      for a clone-and-build of the whole repository (F3). */}
                  <p className="text-xs font-mono text-muted break-all">
                    {result.scopeLabel ?? "scan scope not recorded"}
                  </p>
                  {/* True per lib/share-token.js: the signed link verifies for SHARE_RETENTION. */}
                  {result.shareToken && (
                    <p className="text-xs text-muted">This link opens the result for {SHARE_RETENTION}; we do not store it. Save it to keep it.</p>
                  )}
                </div>

                {/* Result, then save (05-synthesis.md §1): keep this scan in an account. */}
                <SaveScan scanId={result.scanId} shareToken={result.shareToken} />

                {/* Who judged this run (Doctrine #6). A run the engine did not
                    judge — the runTier fallback — is a cannot-tell state: no
                    grade, and the reason, never the engine's verdict worn by
                    another scanner. The server withholds the grade too; this
                    also covers a share link signed before it did. */}
                {resultNotEngine && (
                  <div role="status" data-engine-verdict="not-engine" className="rounded-xl border border-border section-alt px-4 py-3 space-y-1">
                    <p className="text-sm font-bold text-foreground">
                      <StateGlyph state="notChecked" label="Cannot tell — not the engine" />
                    </p>
                    <p className="text-xs text-muted">
                      {result.engineNote ?? "A fallback scanner ran this scan, not the engine, so no grade is given. Its findings are listed below; they are not the engine's verdict."}
                    </p>
                  </div>
                )}

                {/* The time budget cut this run: the engine's one sentence, no grade (GT-3.12). */}
                {resultCut && (
                  <div role="status" data-engine-verdict="cut" className="rounded-xl border border-border section-alt px-4 py-3 space-y-1">
                    <p className="text-sm font-bold text-foreground">
                      <StateGlyph state="notChecked" label={resultCut.status === "NOT_CHECKED" ? "Not checked — not a pass" : "Partial scan — not a pass"} />
                    </p>
                    {resultCut.sentence && <p className="text-xs text-muted">{resultCut.sentence}</p>}
                  </div>
                )}

                {/* Health score + module grid */}
                <div className="grid grid-cols-1 md:grid-cols-[auto_1fr] gap-8 items-start">
                  <GradeRing
                    grade={resultNotEngine ? "—" : result.grade}
                    score={resultNotEngine ? null : result.healthScore}
                    color={resultNotEngine ? NO_GRADE_COLOR : result.gradeColor}
                    animating={gradeAnimating}
                  />

                  <div className="space-y-3">
                    <div className="flex items-baseline gap-3 flex-wrap">
                      <h2 className="font-display text-xl font-bold text-foreground">
                        {result.countLabel
                          ?? (result.totalIssues === 0
                            ? "0 blocking · 0 warnings"
                            : `${result.totalIssues} finding${result.totalIssues !== 1 ? "s" : ""}`)}
                      </h2>
                      {/* N3/F3 — server time is the headline, never the engine-only
                          half of the split read as if it were the whole request
                          (a 0.9s engine time next to an 8.2s server time is a
                          40-55% understatement). The split renders beneath.
                          Issue #662 — even server time can't see TLS/proxy or
                          transfer/render time, so when a browser measurement
                          rode along on this result, show both numbers rather
                          than let the server-only one stand in for the whole
                          experience; an old share link with no clientMs still
                          shows the "server time" label alone. */}
                      <span className="text-xs font-mono text-muted">
                        {resultTiming.combined ?? `${resultTiming.headline} ${resultTiming.headlineLabel}`} · {FREE_SUITE_LABEL}
                      </span>
                    </div>
                    {resultTiming.split && (
                      <p className="text-2xs font-mono text-muted">{resultTiming.split}</p>
                    )}

                    {result.gradeSummary && (
                      <p className="text-xs text-muted">{result.gradeSummary}</p>
                    )}

                    {result.totalModules && !resultCut ? (
                      <p className="text-xs text-muted">
                        {result.freeModules ?? result.modules.length} of {result.totalModules} modules ran. The rest are not in the {FREE_SUITE_LABEL}.
                      </p>
                    ) : null}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" data-module-grid>
                      {result.modules.map((mod) => (
                        <ModuleCard key={mod.name} mod={mod} />
                      ))}
                    </div>

                    {lockedModules.length > 0 && !isSharedView && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {lockedModules.map((mod) => (
                          <LockedModuleChip key={mod.name} mod={mod} delay={0} />
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Top findings — severity by shape and word (the severity map); the fix CTA is gated on the viewer */}
                {result.topFindings.length > 0 && (
                  <div className="space-y-3" data-findings-section>
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <h3 className="text-sm font-bold text-muted uppercase tracking-widest font-mono">
                        Top Findings
                      </h3>
                      {result.shareToken && (
                      <button
                        onClick={handleShare}
                        className="min-h-6 text-xs font-mono text-muted hover:text-foreground transition-colors flex items-center gap-1.5"
                      >
                        {shareCopied ? (
                          <>✓ Link copied</>
                        ) : (
                          <>
                            <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" />
                              <path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" />
                            </svg>
                            Share results (link works for {SHARE_RETENTION})
                          </>
                        )}
                      </button>
                      )}
                    </div>
                    <div className="space-y-2" data-findings-list>
                      {result.topFindings.slice(0, 8).map((f, i) => {
                        const band = severityMap.bandInfo(bandOfFinding(f));
                        return (
                          <div
                            key={i}
                            data-finding-band={band.band}
                            className="rounded-xl border border-border section-alt px-4 py-3 flex items-start gap-3"
                          >
                            <div className="flex-1 min-w-0 space-y-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                <StateGlyph state={band.glyphState} label={band.word} className="text-xs font-mono" />
                                <span className="text-xs font-bold text-muted font-mono">{f.rule && f.rule !== f.module ? `${moduleLabel(f.module)} · ${f.rule}` : moduleLabel(f.module)}</span>
                              </div>
                              <p className="text-sm text-foreground-secondary break-all">{f.message}</p>
                              {f.file && (
                                <p className="text-xs font-mono text-muted break-all">{f.file}{f.line ? `:${f.line}` : ""}</p>
                              )}
                            </div>
                            {/* F4 — the fix CTA is only real for someone who can
                                push to this repository. Everyone else gets the
                                sign-in link, or nothing. `viewer` is resolved
                                server-side from the session cookie. */}
                            {!isSharedView && salesOpen && result.viewer?.canFix && (
                              <Link
                                href={`/checkout?tier=scan_fix&repo=${encodeURIComponent(result.repo_url)}&module=${encodeURIComponent(f.module)}`}
                                className="btn-secondary shrink-0 px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap"
                                title="Open a fix PR on this repository with the Scan + Fix tier"
                              >
                                Fix This PR →
                              </Link>
                            )}
                            {!isSharedView && salesOpen && !result.viewer?.canFix && !result.viewer?.signedIn && result.viewer?.canSignIn && (
                              // eslint-disable-next-line @next/next/no-html-link-for-pages -- an API route that redirects to GitHub: a full navigation, never a client-side page change
                              <a
                                href="/api/auth/github"
                                className="shrink-0 inline-flex min-h-6 items-center text-xs font-mono text-muted hover:text-foreground underline whitespace-nowrap"
                                title="Sign in to check whether you can open a fix PR on this repository"
                              >
                                Sign in to fix
                              </a>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Upgrade CTA */}
                <div className="card-highlight p-6 space-y-4">
                  <div className="space-y-1">
                    <p className="text-sm font-bold text-foreground">{result.upgradeNote}</p>
                    <p className="text-xs text-muted">
                      The full scan runs the {HOSTED_FULL_SCAN_MODULES}-module repository suite: N+1 queries, race conditions,
                      money float bugs, TLS bypasses, secret rotation age, PR size enforcement and more.
                    </p>
                  </div>
                  {/* Prices render only when sales are KNOWN to be open: the one
                      gate shows nothing while loading and the cannot-tell line
                      when the switch is unreadable. A paused switch with its
                      own message shows that message. */}
                  <SalesGate closed={salesMessage ? <p role="status" className="text-sm text-foreground-secondary">{salesMessage}</p> : undefined}>
                  <div className="flex flex-wrap gap-3">
                    <Link
                      href={`/checkout?tier=full&repo=${encodeURIComponent(result.repo_url)}`}
                      className="btn-cta px-5 py-2.5 rounded-xl text-sm font-bold"
                    >
                      Full Scan — $99
                    </Link>
                    <Link
                      href={`/checkout?tier=scan_fix&repo=${encodeURIComponent(result.repo_url)}`}
                      className="btn-secondary px-5 py-2.5 rounded-xl text-sm font-bold"
                    >
                      Scan + Fix — $199
                    </Link>
                    <Link
                      href={`/checkout?tier=nuclear&repo=${encodeURIComponent(result.repo_url)}`}
                      className="btn-secondary px-5 py-2.5 rounded-xl text-sm font-bold"
                    >
                      Forensic — $399
                    </Link>
                  </div>
                  <p className="text-xs text-muted">
                    One-time payment · Never auto-renews · Results in minutes
                  </p>
                  </SalesGate>
                  {SAMPLE_REPORT_LINK && (
                  <p className="text-xs text-muted">
                    Not sure what a full report looks like?{" "}
                    <a
                      href={SAMPLE_REPORT_LINK}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="underline hover:text-foreground transition-colors"
                    >
                      See our own repository&apos;s current full-scan findings
                    </a>
                    .
                  </p>
                  )}
                </div>

                {/* Badge embed section — the snippet is what the README renders, so it stays
                    a dark panel. N2 — a partial-coverage scan (file cap reached) says so in
                    the markdown's own alt text, not just in the grade line above; a badge
                    pasted into a README outlives this page and must carry the caveat itself. */}
                <div className="card p-6 space-y-3">
                  <h3 className="text-sm font-bold text-foreground">Add a badge to your README</h3>
                  <p className="text-xs text-muted">
                    {BADGE_STATEMENT}
                    {result.coverage?.partial && (
                      <> Partial coverage: scanned {result.coverage.scanned} of {result.coverage.total} files (file cap reached).</>
                    )}
                  </p>
                  <div className="rounded-xl bg-panel text-panel-foreground border border-panel-border p-3 font-mono text-xs overflow-x-auto">
                    {badgeMarkdown(
                      result.repo_url.replace("https://github.com/", ""),
                      `GateTest${result.coverage?.partial ? " (partial coverage)" : ""}`,
                    )}
                  </div>
                </div>

              </div>
            )}
          </div>
        )}

        {/* ── Initial state — feature callouts ──
            Excludes a restored permalink too (F5) — otherwise these three
            generic cards rendered underneath a real result with no scan and
            no lines recorded, since this condition previously only checked
            `scanning`/`lines`, neither of which a restored `result` sets. */}
        {!scanning && lines.length === 0 && !result && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {([
              {
                icon: "modules",
                title: freeSuiteModules ? `${freeSuiteModules.length} modules, real results` : "Real modules, real results",
                body: freeSuiteModules
<<<<<<< Updated upstream
                  ? `${freeSuiteModules.map((m) => moduleLabel(m)).join(", ")} — the checks that catch the most critical issues.`
=======
                  ? `${freeSuiteModules.map((m) => MODULE_LABELS[m] || publicModuleName(m)).join(", ")} — the checks that catch the most critical issues.`
>>>>>>> Stashed changes
                  : `The ${FREE_SUITE_LABEL}'s modules, listed by the engine itself — the checks that catch the most critical issues.`,
              },
              {
                icon: "target",
                title: "Real checks, real findings",
<<<<<<< Updated upstream
                body: `This isn't a canned demo — it runs the same checks a paid Quick Scan does against your actual code. Paid Full and Scan + Fix scans run the ${HOSTED_FULL_SCAN_MODULES}-module repository suite and Forensic runs ${HOSTED_FORENSIC_SCAN_MODULES} (of the ${TOTAL_MODULES}-module engine) on top.`,
=======
                body: `This isn't a canned demo. It runs on the same hosted engine path as a paid Quick Scan: ${FREE_SCAN_MODULES} modules here (the Quick Scan is sold as ${QUICK_TIER_MODULES}; the difference runs only in the CLI). The CLI's quick suite is ${CLI_QUICK_SUITE_MODULES} modules on your machine. Paid Full, Scan + Fix and Forensic scans run the ${FULL_SCAN_MODULES}-module repository suite (of the ${TOTAL_MODULES}-module engine).`,
>>>>>>> Stashed changes
              },
              {
                icon: "clock",
                title: `Link works for ${SHARE_RETENTION}`,
                body: `We do not store the scan on our side: a result's link carries it, signed, and stops opening after ${SHARE_RETENTION}. Save it to your dashboard to keep it.`,
              },
            ] satisfies Array<{ icon: "modules" | "target" | "clock"; title: string; body: string }>).map((card) => (
              <div key={card.title} className="card p-5 space-y-2">
                <CardGlyph name={card.icon} />
                <h3 className="text-sm font-bold text-foreground">{card.title}</h3>
                <p className="text-xs text-muted leading-relaxed">{card.body}</p>
              </div>
            ))}
          </div>
        )}

        {/* ── Related links ── */}
        {/* 24 px targets (WCAG 2.5.8); pricing only while something is on sale. */}
        <div className="flex flex-wrap justify-center gap-x-4 text-xs text-muted font-mono">
          {salesOpen && <Link href="/#pricing" className="inline-flex min-h-6 items-center hover:text-foreground transition-colors">Pricing</Link>}
          <Link href="/badge" className="inline-flex min-h-6 items-center hover:text-foreground transition-colors">README Badge</Link>
          <Link href="/docs/api" className="inline-flex min-h-6 items-center hover:text-foreground transition-colors">API Docs</Link>
        </div>
        </div>
      </Section>
    </main>
  );
}
