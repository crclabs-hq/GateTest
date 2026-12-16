/** The one glass plate recipe (DESIGN.md section 4) as utilities, for report surfaces that own no stylesheet. */
export const PLATE = "relative overflow-hidden rounded-[28px] border border-white/20 bg-[image:var(--g-fill)] shadow-[var(--g-shadow)] backdrop-blur-[26px]";

/** One figure in the header's ruled row. A found figure (errors, warnings above zero) is amber. */
export function ReportFigure({ label, value, found }: { label: string; value: number | string; found?: boolean }) {
  return (
    <div className="py-5 sm:px-6 sm:first:pl-0 sm:border-l sm:first:border-l-0 border-white/15">
      <dt className="font-mono text-[11px] uppercase tracking-[0.14em] text-[var(--ink-2)]">{label}</dt>
      <dd className={`mt-2 font-mono text-3xl sm:text-4xl tabular-nums ${found ? "text-[var(--found-hot)]" : "text-foreground"}`}>{value}</dd>
    </div>
  );
}

/**
 * The top of a finished URL report: what was scanned, the two actions, and one ruled figure row
 * (DESIGN.md "Figures": one plate holding one row, never a grid of tiles).
 */
export function ScanReportHeader({ kind, targetUrl, seconds, brandLabel, children, linkCopied, onCopy, onReset }: {
  kind: string; targetUrl: string; seconds: string; brandLabel?: string | null; children: React.ReactNode;
  linkCopied: boolean; onCopy: () => void; onReset: () => void;
}) {
  let host = targetUrl;
  try { host = new URL(targetUrl).host; } catch { /* error-ok: a shared result may carry a bare host; show it as given */ }
  return (
    <header className={`${PLATE} p-6 sm:p-9`}>
      <div className="flex flex-wrap items-start justify-between gap-5">
        <div className="min-w-0">
          <p className="font-mono text-xs uppercase tracking-[0.16em] text-[var(--sky)]">{kind} report</p>
          <h2 className="mt-3 text-3xl sm:text-5xl font-semibold tracking-tight text-foreground break-words">{host}</h2>
          <p className="mt-3 text-sm text-[var(--ink-2)]">
            Scanned in <span className="font-mono tabular-nums text-foreground">{seconds}s</span>
            {brandLabel && <span className="ml-2">• {brandLabel}</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <button type="button" onClick={onCopy} className="v2-btn min-h-[46px] px-5 text-sm">{linkCopied ? "Link copied" : "Copy link to this report"}</button>
          <button type="button" onClick={onReset} className="v2-btn min-h-[46px] px-5 text-sm">Scan another site</button>
        </div>
      </div>
      <dl className="mt-7 grid grid-cols-2 sm:grid-cols-5 border-t border-white/15">
        {children}
      </dl>
    </header>
  );
}
