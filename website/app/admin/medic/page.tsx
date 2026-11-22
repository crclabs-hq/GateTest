/**
 * /admin/medic — the medic board, read-only.
 *
 * Server-rendered and admin-gated with the same async helper the admin layout
 * and every /api/admin/* route use (getAdminLoginFromCookiesAsync); signed
 * out, no database is touched. Each case shows its verdict, last action,
 * delivery receipt and ages. SELECT only: no repair is offered here.
 *
 * Honest states: an unreadable database is "Not checked" with the reason,
 * never an empty green board (CLAUDE.md Doctrine #1).
 */

import { cookies } from "next/headers";
import Link from "next/link";
import { getAdminLoginFromCookiesAsync } from "../../lib/admin-session";
import { getDb } from "../../lib/db";
import "../integrations/screens.css";

// The medic dashboard lib is CommonJS (node:test requires it too).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { medicBoardView, formatAge } = require("../../lib/medic/dashboard") as {
  medicBoardView: (sql: unknown) => Promise<BoardView>;
  formatAge: (ms: number | null) => string;
};

interface Row {
  caseId: string; status: string; reason: string | null; checkedAgeMs: number | null; redAgeMs: number | null;
  lastAction: { actionId: string; status: string; ageMs: number | null; receipt: string | null } | null;
}
interface BoardView { state: "ok" | "empty" | "not_checked"; reason?: string; rows: Row[]; generatedAt: string }

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Medic board · Admin",
  robots: { index: false, follow: false },
};

function openDb(): unknown {
  try {
    return process.env.DATABASE_URL ? getDb() : null;
  } catch {
    return null;
  }
}

export default async function AdminMedicPage() {
  const adminLogin = await getAdminLoginFromCookiesAsync(await cookies());
  if (!adminLogin) {
    return (
      <div>
        <h1>Medic board</h1>
        <p>
          Not signed in as admin. <Link href="/admin" className="gt-link">Sign in at /admin</Link> first.
        </p>
      </div>
    );
  }
  const view = await medicBoardView(openDb());

  return (
    <main className="gt-admin-page">
      <div className="max-w-6xl mx-auto space-y-4">
        <div className="flex items-baseline justify-between gap-4">
          <div>
            <h1 className="text-lg font-semibold text-gray-900">Medic board</h1>
            <p className="text-xs text-gray-500">Platform self-test verdicts, the last action taken for each case and its delivery receipt. Read-only.</p>
          </div>
          <Link href="/admin" className="gt-link">Back to admin</Link>
        </div>

        {view.state === "not_checked" && (
          <p role="alert" className="rounded-lg border-2 border-gray-900 bg-white px-4 py-3 text-sm font-semibold text-gray-900">
            Not checked: <span className="font-normal">{view.reason}</span>
          </p>
        )}
        {view.state === "empty" && (
          <p className="text-sm text-gray-700">The board is empty: the medic has not swept yet. That is not the same as every case passing.</p>
        )}
        {view.state === "ok" && (
          <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white" tabIndex={0} role="region" aria-label="Medic board, scrolls sideways">
            <table className="w-full text-xs" aria-label="Medic board">
              <thead>
                <tr className="text-left text-gray-500 bg-gray-50">
                  <th className="px-2 py-1 font-medium">Case</th>
                  <th className="px-2 py-1 font-medium">State</th>
                  <th className="px-2 py-1 font-medium">Checked</th>
                  <th className="px-2 py-1 font-medium">Red for</th>
                  <th className="px-2 py-1 font-medium">Last action</th>
                  <th className="px-2 py-1 font-medium">Receipt</th>
                  <th className="px-2 py-1 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody>
                {view.rows.map((r) => (
                  <tr key={r.caseId} className="border-t border-gray-100 align-top">
                    <td className="px-2 py-1 font-mono">{r.caseId}</td>
                    <td className={`px-2 py-1 font-mono ${r.status === "pass" ? "text-[var(--gt-admin-sky)]" : "font-semibold"}`}>{r.status === "not_checked" ? "not checked" : r.status}</td>
                    <td className="px-2 py-1 whitespace-nowrap">{formatAge(r.checkedAgeMs)} ago</td>
                    <td className="px-2 py-1 whitespace-nowrap">{r.redAgeMs == null ? "—" : formatAge(r.redAgeMs)}</td>
                    <td className="px-2 py-1">{r.lastAction ? `${r.lastAction.actionId} · ${r.lastAction.status} · ${formatAge(r.lastAction.ageMs)} ago` : "none recorded"}</td>
                    <td className="px-2 py-1 font-mono break-all">{r.lastAction?.receipt ?? "—"}</td>
                    <td className="px-2 py-1 max-w-md break-words">{r.reason ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-2xs text-gray-400">Generated {view.generatedAt}</p>
      </div>
    </main>
  );
}
