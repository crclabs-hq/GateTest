import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { sessionAccount } from "@/app/lib/verified-account";
import { getDb } from "@/app/lib/db";
import { getRepoHistory } from "@/app/lib/scan-history-store.js";
import { computeBurndown } from "../../../../src/core/presale-audit";
import { siteUrl } from "@/app/lib/site-url";
import { FigurePlate, PanelHead, PanelShell, StateCard, type Figure } from "@/app/components/panel/PanelParts";

/**
 * /account/presale — the clean-before-you-sell burn-down (GT-C.24).
 *
 * A founder reruns an M&A pack on their own repository; this panel shows the critical and high counts per rescan
 * from the account's stored scan history, oldest first. The maths is src/core/presale-audit.js (computeBurndown),
 * the one definition. A rescan whose stored row has no severity counts reads "Not checked", never zero. The data-room
 * export (signed bundle of report, SBOM and this history) is buildPresaleExport in the same module.
 */

export const metadata: Metadata = {
  title: "Pre-sale self-audit — GateTest",
  description: "Your remediation burn-down across rescans before a sale or due-diligence review.",
  robots: { index: false, follow: false },
  alternates: { canonical: siteUrl("/account/presale") },
};

export const dynamic = "force-dynamic";

interface Rescan { rescan: number; scannedAt: string; critical: number | null; high: number | null; delta: number | null; status: string }
interface Burndown { status: string; rescans: Rescan[]; checkedCount: number; trend: string; cleared: boolean; reason?: string }
type HistoryRow = { scanned_at?: unknown; critical?: unknown; high?: unknown };

async function loadBurndown(login: string, repo: string): Promise<Burndown | { error: string }> {
  try {
    const rows = (await getRepoHistory(getDb(), repo, 100, { tenantId: login })) as HistoryRow[];
    return computeBurndown(rows.map((r) => ({ scannedAt: r.scanned_at as string | Date, critical: r.critical as number | undefined, high: r.high as number | undefined }))) as Burndown;
  } catch (err) {
    return { error: err instanceof Error ? err.message : "unknown" };
  }
}

export default async function PresalePage({ searchParams }: { searchParams: Promise<{ repo?: string }> }) {
  const account = await sessionAccount();
  if (account.state === "signed_out") redirect("/login?next=%2Faccount%2Fpresale");
  const head = <PanelHead title="Pre-sale self-audit" sub="Critical and high findings per rescan, oldest first." />;
  if (account.state === "unverified" || !account.login) {
    return (<PanelShell width="narrow">{head}<StateCard kind="unverified" title="Verify your account first">
      <p>The burn-down reads your account&apos;s own scan history, so it needs a verified sign-in.</p></StateCard></PanelShell>);
  }
  const { repo } = await searchParams;
  if (!repo) {
    return (<PanelShell width="narrow">{head}<StateCard kind="empty" title="Name the repository">
      <p>Open this page with <code>?repo=</code> and the repository URL you rescan before the sale.</p></StateCard></PanelShell>);
  }
  const result = await loadBurndown(account.login, repo);
  if ("error" in result) {
    return (<PanelShell width="narrow">{head}<StateCard kind="error" title="Scan history did not load">
      <p>The history could not be read, so nothing is shown rather than a guess.</p></StateCard></PanelShell>);
  }
  if (result.status !== "CHECKED") {
    return (<PanelShell width="narrow">{head}<StateCard kind="notChecked" title="No burn-down yet">
      <p>{result.reason ?? "Not enough stored rescans."} Rescan with the pack to start the trend.</p></StateCard></PanelShell>);
  }
  const last = [...result.rescans].reverse().find((r) => r.status === "CHECKED");
  const figures: Figure[] = [
    { label: "Critical now", value: last?.critical ?? null, found: (last?.critical ?? 0) > 0 },
    { label: "High now", value: last?.high ?? null, found: (last?.high ?? 0) > 0 },
    { label: "Rescans checked", value: result.checkedCount, note: `trend: ${result.trend}` },
  ];
  return (
    <PanelShell width="wide">
      {head}
      <FigurePlate figures={figures} label="Current counts" />
      <section className="glass-card rp-card">
        <table>
          <caption>Remediation burn-down for {repo}</caption>
          <thead><tr><th scope="col">Rescan</th><th scope="col">Scanned</th><th scope="col">Critical</th><th scope="col">High</th><th scope="col">Change</th></tr></thead>
          <tbody>
            {result.rescans.map((r) => (
              <tr key={r.rescan}>
                <th scope="row">{r.rescan}</th>
                <td>{r.scannedAt.slice(0, 10)}</td>
                <td>{r.critical ?? "Not checked"}</td>
                <td>{r.high ?? "Not checked"}</td>
                <td>{r.delta === null ? "—" : r.delta > 0 ? `+${r.delta}` : r.delta}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <p className="cp-foot"><Link href="/account">&larr; Account settings</Link></p>
    </PanelShell>
  );
}
