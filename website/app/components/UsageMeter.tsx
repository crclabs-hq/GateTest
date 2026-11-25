"use client";

import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import "./panel/panel.css";
import "./report/report.css";

/**
 * <UsageMeter> — the customer's usage report, rendered.
 *
 * Takes the GET /api/v1/usage body (also served to the signed-in dashboard
 * by /api/dashboard/usage) and shows, for the window: totals, BYOK versus
 * metered spend side by side, a per-day list, a per-surface table and the
 * most recent runs. Every number is one the ledger produced — money was
 * summed as integer micro-dollars there and converted once at the edge;
 * this component formats, it never adds.
 *
 * Empty state: an account with no events in the window reads "No usage
 * recorded yet" — never a grid of $0.00 tiles that looks like a bill.
 * Consumers must NOT render this component for a failed or unavailable
 * read; that is a "not checked" state and it is theirs to show.
 */

export interface UsageSummary {
  window: { from: string; to: string };
  events: number;
  scans: number;
  fixes: number;
  modulesRun: number;
  findingsTotal: number;
  findingsBlocking: number;
  aiCalls: number;
  tokensIn: number;
  tokensOut: number;
  tokensTotal: number;
  usdEstimated: number;
  usdGatetestPaid: number;
  usdByok: number;
  byokEvents: number;
}

export interface UsageDay {
  day: string;
  events: number;
  aiCalls: number;
  tokensIn: number;
  tokensOut: number;
  usdEstimated: number;
  findingsTotal: number;
}

export interface UsageSurface {
  events: number;
  modulesRun: number;
  findingsTotal: number;
  findingsBlocking: number;
  aiCalls: number;
  tokensIn: number;
  tokensOut: number;
  usdEstimated: number;
  usdByok: number;
  byokEvents: number;
}

export interface UsageEvent {
  id: number | null;
  occurredAt: string | null;
  surface: string;
  repo: string | null;
  suite: string | null;
  tier: string | null;
  scanId: string | null;
  modulesRun: number;
  findingsTotal: number;
  findingsBlocking: number;
  aiCalls: number;
  tokensIn: number;
  tokensOut: number;
  usdEstimated: number;
  keyOwner: "byok" | "gatetest";
  modelTier: string | null;
}

export type CeilingLevel = "ok" | "notice" | "warn" | "exceeded";

export interface UsageCeiling {
  name: string;
  limitUsd: number;
  spentUsd: number;
  pct: number;
  level: CeilingLevel;
  period?: string;
  resetsAt?: string;
}

export interface UsageReport {
  summary: UsageSummary;
  series: UsageDay[];
  bySurface: Record<string, UsageSurface>;
  recent: UsageEvent[];
  nextCursor: number | null;
  /** Cumulative limits with alert levels (50 / 80 / 100%). Absent on older payloads. */
  ceilings?: UsageCeiling[];
  /** false = the ceilings lookup could not run; shown as "not checked", never as "no ceiling". */
  ceilingsChecked?: boolean;
}

// ---------------------------------------------------------------------------
// Formatting — presentation only. USD arrives already converted from the
// ledger's integer micro-dollars; it is re-expressed as an integer here so
// the string is exact and a sub-cent estimate is not rounded to "$0.00".
// ---------------------------------------------------------------------------

export function formatUsd(usd: number | null | undefined): string {
  const n = Number(usd);
  const micros = Number.isFinite(n) && n > 0 ? Math.round(n * 1e6) : 0;
  if (micros === 0) return "$0.00";
  const dollars = Math.floor(micros / 1e6);
  const rest = micros % 1e6;
  const dollarStr = dollars.toLocaleString("en-US");
  if (rest % 10000 === 0) return `$${dollarStr}.${String(rest / 10000).padStart(2, "0")}`;
  return `$${dollarStr}.${String(Math.round(rest / 100)).padStart(4, "0")}`;
}

export function formatInt(n: number | null | undefined): string {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v).toLocaleString("en-US") : "Not read";
}

function dayOf(iso: string | null | undefined): string {
  return typeof iso === "string" && iso.length >= 10 ? iso.slice(0, 10) : "Not read";
}

function whenOf(iso: string | null | undefined): string {
  if (typeof iso !== "string") return "Not read";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso.slice(0, 16);
  return t.toISOString().slice(0, 16).replace("T", " ");
}

const SURFACE_LABEL: Record<string, string> = {
  web: "Website scan",
  "hosted-fix": "Hosted fix",
  push: "Push scan (GitHub App / Merjax)",
  api: "REST API",
  mcp: "MCP",
  cli: "CLI",
  vscode: "Editor",
  action: "GitHub Action",
};

function surfaceLabel(name: string): string {
  return SURFACE_LABEL[name] || name;
}

// BYOK and metered are the two states of "who paid for the model call".
// Semantic, not accent: a label, not a brand highlight.
const KEY_LABEL: Record<UsageEvent["keyOwner"], string> = { byok: "BYOK", gatetest: "Metered" };

function KeyPill({ owner }: { owner: UsageEvent["keyOwner"] }) {
  return <span className="cp-pill">{KEY_LABEL[owner] || KEY_LABEL.gatetest}</span>;
}

function Tile({ value, label, sub }: { value: string; label: string; sub?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
      {sub && <dd className="note">{sub}</dd>}
    </div>
  );
}

// Ceilings — the level is a semantic state, so it is a label AND a colour
// (never colour alone). Thresholds live in usage-ledger.js (ceilingLevel);
// this only presents the level the ledger computed.
const CEILING_LABEL: Record<string, string> = {
  "continuous-ai-allowance": "Continuous AI allowance (monthly)",
};

const CEILING_STYLE: Record<CeilingLevel, { glyph: GlyphState; word: string }> = {
  ok: { glyph: "pass", word: "OK" },
  notice: { glyph: "low", word: "Over half used" },
  warn: { glyph: "medium", word: "Over 80% used" },
  exceeded: { glyph: "blocking", word: "Limit reached" },
};

function CeilingBar({ c }: { c: UsageCeiling }) {
  const st = CEILING_STYLE[c.level] || CEILING_STYLE.ok;
  const pct = Number.isFinite(Number(c.pct)) ? Number(c.pct) : 0;
  const fill = Math.min(100, Math.max(0, pct));
  const label = CEILING_LABEL[c.name] || c.name;
  const resets = typeof c.resetsAt === "string" ? dayOf(c.resetsAt) : null;
  return (
    <div className="cp-ceiling" data-ceiling-level={c.level}>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <span className="text-sm font-semibold">{label}</span>
        <StateGlyph state={st.glyph} label={st.word} />
      </div>
      <div
        className="cp-meter"
        data-level={c.level}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(fill)}
        aria-valuetext={`${pct}% used — ${st.word}`}
      >
        <i style={{ width: `${fill}%` }} />
      </div>
      <p className="mt-3 text-xs text-muted tabular-nums">
        {formatUsd(c.spentUsd)} of {formatUsd(c.limitUsd)} used · {pct}%
        {resets ? ` · resets ${resets} (UTC)` : ""}
      </p>
      {c.level === "exceeded" && (
        <p className="mt-1 text-xs text-foreground">
          AI reviews are paused until the allowance resets. Deterministic scans continue as normal.
        </p>
      )}
      {c.level === "warn" && (
        <p className="mt-1 text-xs text-foreground">
          Past 80%. At 100% AI reviews pause; deterministic scans keep running.
        </p>
      )}
    </div>
  );
}

function Ceilings({ report }: { report: UsageReport }) {
  const ceilings = Array.isArray(report.ceilings) ? report.ceilings : [];
  if (report.ceilingsChecked === false) {
    return (
      <p className="cp-msg" data-ceilings-state="not-checked">
        <span className="rp-ring" aria-hidden="true" />
        <span>Usage ceilings: not checked — the allowance lookup could not run for this account right now.</span>
      </p>
    );
  }
  if (ceilings.length === 0) return null;
  return (
    <section data-ceilings-state="checked">
      <h2 className="cp-h2">Usage ceilings</h2>
      <div className="glass-card rp-card cp-card">
        <ul className="cp-rows">
          {ceilings.map((c) => (
            <li key={c.name} className="p-5"><CeilingBar c={c} /></li>
          ))}
        </ul>
      </div>
    </section>
  );
}

const TH = "px-4 py-3 text-left text-sm font-semibold text-muted";
const TD = "px-4 py-3 text-sm";
const NUM = "text-right tabular-nums font-mono";

export default function UsageMeter({ report }: { report: UsageReport }) {
  const s = report.summary;
  const windowLabel = `${dayOf(s.window?.from)} → ${dayOf(s.window?.to)} (UTC)`;
  const events = Number(s.events) || 0;

  if (events === 0) {
    return (
      <div className="space-y-8">
        <Ceilings report={report} />
        <section className="glass-card rp-card cp-state" data-state="empty">
          <p className="cp-state-top"><span>Nothing recorded</span></p>
          <h2>No usage recorded yet</h2>
          <p>
            Nothing ran under this account between {windowLabel}. Scans and fixes you run on any
            surface — website, CLI, GitHub Action, MCP, editor — appear here once they finish,
            whether they used your own model API key (BYOK) or a GateTest key.
          </p>
        </section>
      </div>
    );
  }

  const byok = Number(s.byokEvents) || 0;
  const metered = events - byok;
  const surfaces = Object.entries(report.bySurface || {}).sort((a, b) => (b[1].events || 0) - (a[1].events || 0));
  const activeDays = (report.series || []).filter((d) => (Number(d.events) || 0) > 0);
  const quietDays = (report.series || []).length - activeDays.length;
  const recent = report.recent || [];

  return (
    <div className="space-y-10">
      <p className="text-sm text-muted">
        Window <span className="font-mono text-foreground">{windowLabel}</span> · {formatInt(events)} run
        {events === 1 ? "" : "s"} recorded
      </p>

      {/* Ceilings — before the totals so a limit about to bite is the first thing read */}
      <Ceilings report={report} />

      {/* Totals: one plate, one ruled row */}
      <section className="glass-card rp-card cp-plate" aria-label="Totals for the window" style={{ ["--cp-n" as string]: 4 }}>
        <dl className="cp-figs">
          <Tile value={formatInt(s.scans)} label="Scans" sub={`${formatInt(s.modulesRun)} modules run`} />
          <Tile value={formatInt(s.fixes)} label="Fixes" sub={`${formatInt(s.aiCalls)} AI calls`} />
          <Tile value={formatInt(s.findingsTotal)} label="Findings" sub={`${formatInt(s.findingsBlocking)} blocking`} />
          <Tile
            value={formatInt(s.tokensTotal)}
            label="AI tokens"
            sub={`${formatInt(s.tokensIn)} in · ${formatInt(s.tokensOut)} out`}
          />
        </dl>
      </section>

      {/* BYOK vs metered — the split the customer asked for */}
      <section className="glass-card rp-card cp-card p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2 mb-5">
          <h2 className="cp-h2 !mb-0">Estimated cost</h2>
          <p className="text-3xl font-semibold tabular-nums">{formatUsd(s.usdEstimated)}</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-5">
          <div>
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-sm font-semibold">BYOK — your own model API key</span>
              <KeyPill owner="byok" />
            </div>
            <p className="text-2xl font-semibold tabular-nums">{formatUsd(s.usdByok)}</p>
            <p className="text-xs text-muted mt-1">
              {formatInt(byok)} run{byok === 1 ? "" : "s"} · billed by your model provider, recorded here so you can see it
            </p>
          </div>
          <div className="sm:border-l sm:pl-8 border-[var(--rp-hair)]">
            <div className="flex items-center justify-between gap-2 mb-1">
              <span className="text-sm font-semibold">Metered — GateTest key</span>
              <KeyPill owner="gatetest" />
            </div>
            <p className="text-2xl font-semibold tabular-nums">{formatUsd(s.usdGatetestPaid)}</p>
            <p className="text-xs text-muted mt-1">
              {formatInt(metered)} run{metered === 1 ? "" : "s"} · AI usage on a key GateTest provided
            </p>
          </div>
        </div>
        <p className="text-xs text-muted mt-5">
          Estimates are derived from the token counts each run recorded. This page is a meter, not an invoice.
        </p>
      </section>

      {/* Per day */}
      {activeDays.length > 0 && (
        <section>
          <h2 className="cp-h2">
            By day{" "}
            <span className="text-sm font-normal text-muted">
              · {activeDays.length} active day{activeDays.length === 1 ? "" : "s"}
              {quietDays > 0 ? `, ${quietDays} quiet` : ""}
            </span>
          </h2>
          <div className="glass-card rp-card cp-card">
            <ul className="cp-rows">
              {[...activeDays].reverse().map((d) => {
                return (
                  <li key={d.day} className="px-5 py-4">
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                      <span className="font-mono w-24">{d.day}</span>
                      <span className="text-muted">
                        {formatInt(d.events)} run{d.events === 1 ? "" : "s"}
                      </span>
                      <span className="text-muted">{formatInt(d.findingsTotal)} findings</span>
                      <span className="text-muted">{formatInt(d.tokensIn + d.tokensOut)} tokens</span>
                      <span className={`ml-auto font-semibold ${NUM}`}>{formatUsd(d.usdEstimated)}</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        </section>
      )}

      {/* Per surface */}
      {surfaces.length > 0 && (
        <section>
          <h2 className="cp-h2">By surface</h2>
          <div className="glass-card rp-card cp-card cp-tw" tabIndex={0} role="region" aria-label="Usage by surface, scrollable">
            <table className="rp-table min-w-140">
              <thead>
                <tr>
                  <th className={TH}>Surface</th>
                  <th className={`${TH} text-right`}>Runs</th>
                  <th className={`${TH} text-right`}>Findings</th>
                  <th className={`${TH} text-right`}>AI calls</th>
                  <th className={`${TH} text-right`}>Tokens</th>
                  <th className={`${TH} text-right`}>Cost</th>
                  <th className={`${TH} text-right`}>BYOK runs</th>
                </tr>
              </thead>
              <tbody>
                {surfaces.map(([name, v]) => (
                  <tr key={name}>
                    <td className={TD}>
                      <span className="font-medium">{surfaceLabel(name)}</span>
                      <span className="ml-2 font-mono text-xs text-muted">{name}</span>
                    </td>
                    <td className={`${TD} ${NUM}`}>{formatInt(v.events)}</td>
                    <td className={`${TD} ${NUM}`}>{formatInt(v.findingsTotal)}</td>
                    <td className={`${TD} ${NUM}`}>{formatInt(v.aiCalls)}</td>
                    <td className={`${TD} ${NUM}`}>{formatInt(v.tokensIn + v.tokensOut)}</td>
                    <td className={`${TD} ${NUM} font-semibold`}>{formatUsd(v.usdEstimated)}</td>
                    <td className={`${TD} ${NUM}`}>{formatInt(v.byokEvents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Recent runs */}
      {recent.length > 0 && (
        <section>
          <h2 className="cp-h2">
            Recent runs{" "}
            <span className="text-sm font-normal text-muted">
              · newest first, {recent.length} shown{report.nextCursor != null ? ", more in the window" : ""}
            </span>
          </h2>
          <div className="glass-card rp-card cp-card cp-tw" tabIndex={0} role="region" aria-label="Recent runs, scrollable">
            <table className="rp-table min-w-180">
              <thead>
                <tr>
                  <th className={TH}>When (UTC)</th>
                  <th className={TH}>Surface</th>
                  <th className={TH}>Repo</th>
                  <th className={TH}>Suite</th>
                  <th className={`${TH} text-right`}>Findings</th>
                  <th className={`${TH} text-right`}>AI calls</th>
                  <th className={`${TH} text-right`}>Tokens</th>
                  <th className={`${TH} text-right`}>Cost</th>
                  <th className={TH}>Key</th>
                </tr>
              </thead>
              <tbody>
                {recent.map((e, i) => (
                  <tr key={e.id ?? `${e.occurredAt}-${i}`}>
                    <td className={`${TD} font-mono text-xs`}>{whenOf(e.occurredAt)}</td>
                    <td className={TD}>{surfaceLabel(e.surface)}</td>
                    <td className={`${TD} font-mono text-xs`}>{e.repo || "Not recorded"}</td>
                    <td className={TD}>{e.suite || e.tier || "Not recorded"}</td>
                    <td className={`${TD} ${NUM}`}>{formatInt(e.findingsTotal)}</td>
                    <td className={`${TD} ${NUM}`}>{formatInt(e.aiCalls)}</td>
                    <td className={`${TD} ${NUM}`}>{formatInt(e.tokensIn + e.tokensOut)}</td>
                    <td className={`${TD} ${NUM} font-semibold`}>{formatUsd(e.usdEstimated)}</td>
                    <td className={TD}>
                      <KeyPill owner={e.keyOwner} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
