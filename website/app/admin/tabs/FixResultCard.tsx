"use client";

import { StatusLabel } from "../_ui";
import type { MarkKind } from "../_ui/marks";
import type { FixResult, FileProgress, FileFixStatus } from "./auto-fix-logic";
import { fixRunHeadline } from "./auto-fix-logic";
import "../overview/glass-parts.css";

// A file's state is a mark and a word: fixed is the blue circle, failed is the
// found square, timed out is the warning mark, the rest are rings.
const STATUS_MARK: Record<FileFixStatus, MarkKind> = {
  pending: "low",
  fixing: "notrun",
  done: "pass",
  not_fixed: "low",
  timeout: "medium",
  failed: "blocker",
};

const STATUS_WORD: Record<FileFixStatus, string> = {
  pending: "waiting",
  fixing: "sending",
  done: "fixed",
  not_fixed: "not fixed",
  timeout: "timed out",
  failed: "failed",
};

function FileProgressList({ fileProgress }: { fileProgress: FileProgress[] }) {
  if (fileProgress.length === 0) return null;
  return (
    <ul className="max-h-60 overflow-y-auto space-y-1 border-t border-[var(--gt-admin-line)] pt-3">
      {fileProgress.map((fp) => (
        <li key={fp.file} className="flex items-center gap-3 text-xs font-mono">
          <StatusLabel kind={STATUS_MARK[fp.status]}>{STATUS_WORD[fp.status]}</StatusLabel>
          <span className="truncate">{fp.file}</span>
          {fp.error && <span className="truncate text-[var(--gt-admin-ink-2)]">— {fp.error}</span>}
        </li>
      ))}
    </ul>
  );
}

// Live per-file progress while the batch fixer runs: pending → sending →
// fixed / not fixed / timed out / failed, per file, as each batch returns.
export function FixProgressCard({ fileProgress }: { fileProgress: FileProgress[] }) {
  const settled = fileProgress.filter((fp) => fp.status !== "pending" && fp.status !== "fixing").length;
  return (
    <section className="gt-panel" role="status" aria-label="Fix progress">
      <div className="gt-panel-h">
        <h3>Generating fixes and opening pull requests…</h3>
        <span className="gt-read-stamp">
          {settled} of {fileProgress.length} files answered
        </span>
      </div>
      <div className="gt-a-b">
        <p className="gt-a-hint mb-3">Each batch of files opens its own pull request.</p>
        <FileProgressList fileProgress={fileProgress} />
      </div>
    </section>
  );
}

const HEADLINE_BADGE: Record<FixResult["status"], { cls: string; word: string }> = {
  complete: { cls: "ok", word: "PRs opened" },
  partial: { cls: "warn", word: "Partial" },
  failed: { cls: "bad", word: "Failed" },
  no_fixes: { cls: "muted", word: "Nothing written" },
};

export function FixResultCard({
  fixResult,
  fileProgress,
  fixing,
  totalIssues,
  onRetry,
}: {
  fixResult: FixResult;
  fileProgress: FileProgress[];
  fixing: boolean;
  totalIssues: number;
  onRetry: () => void;
}) {
  const badge = HEADLINE_BADGE[fixResult.status];
  const prs = fixResult.pullRequests;
  const failed = fixResult.failedFiles;
  return (
    <section className="gt-panel" aria-label="Fix result">
      <div className="gt-panel-h">
        <h3>{fixRunHeadline(fixResult)}</h3>
        <span className="gt-read-stamp">
          <span className={`gt-admin-badge ${badge.cls}`}>{badge.word}</span>
        </span>
      </div>
      <div className="gt-a-b space-y-4">
        {prs.length > 0 && (
          <div>
            <p className="gt-a-hint mb-2">
              Fixes are on new branches — the default branch still has all {totalIssues} issues until these are merged. Re-scan after merging.
            </p>
            <ul className="space-y-2">
              {prs.map((pr) => (
                <li key={pr.url} className="flex flex-wrap items-center gap-2 text-sm">
                  <a href={pr.url} target="_blank" rel="noopener noreferrer" className="font-medium underline">
                    {pr.number ? `PR #${pr.number}` : pr.url}
                  </a>
                  <span className="gt-a-hint">
                    {pr.filesFixed} file{pr.filesFixed === 1 ? "" : "s"}{pr.branch ? ` · ${pr.branch}` : ""}
                  </span>
                  <a href={`${pr.url}/files`} target="_blank" rel="noopener noreferrer" className="text-xs underline">
                    View changes
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}

        {fixResult.unopenedBranches.length > 0 && (
          <div className="text-xs">
            <p className="font-semibold mb-1">Committed to a branch, but no pull request was opened:</p>
            <ul className="font-mono space-y-0.5">
              {fixResult.unopenedBranches.map((b) => <li key={b}>{b}</li>)}
            </ul>
          </div>
        )}

        {fixResult.messages.length > 0 && (
          <ul className="gt-a-hint space-y-1">
            {fixResult.messages.map((m, i) => <li key={i}>{m}</li>)}
          </ul>
        )}

        {failed.length > 0 && (
          <div className="pt-3 border-t border-[var(--gt-admin-line)]">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
              <p className="text-xs">
                <StatusLabel kind="blocker">
                  <strong>{failed.length}</strong> file{failed.length === 1 ? "" : "s"} not fixed because a request failed
                </StatusLabel>
              </p>
              <button type="button" onClick={onRetry} disabled={fixing} className="gt-admin-btn">
                {fixing ? "Retrying…" : "Retry failed files"}
              </button>
            </div>
            <ul className="max-h-48 overflow-y-auto space-y-1 text-xs font-mono">
              {failed.map((f, i) => (
                <li key={`${f.file}-${i}`} className="truncate">
                  <span>{f.file}</span> <span className="text-[var(--gt-admin-ink-2)]">— {f.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {fixResult.errors.length > 0 && (
          <details className="gt-a-hint">
            <summary className="cursor-pointer">{fixResult.errors.length} error message{fixResult.errors.length === 1 ? "" : "s"} from the fix service</summary>
            <ul className="mt-2 space-y-1">
              {fixResult.errors.map((e, i) => <li key={i}>&rarr; {e}</li>)}
            </ul>
          </details>
        )}

        {fileProgress.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer text-[var(--gt-admin-ink-2)]">Per-file outcome ({fileProgress.length} files)</summary>
            <div className="mt-2"><FileProgressList fileProgress={fileProgress} /></div>
          </details>
        )}
      </div>
    </section>
  );
}
