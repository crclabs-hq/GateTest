"use client";

/**
 * One comment and its drafted reply, as a glass plate. Nothing here posts to
 * HN: Copy puts the draft on the clipboard and the reply link opens HN's own
 * form, where the operator clicks submit.
 */

import { RelativeTime } from "../_ui/RelativeTime";
import type { Draft } from "./hn-model";

export function DraftCard({
  draft: d,
  copied,
  regenerating,
  hint,
  onHint,
  onCopy,
  onMarkReplied,
  onRegenerate,
}: {
  draft: Draft;
  copied: boolean;
  regenerating: boolean;
  hint: string;
  onHint: (value: string) => void;
  onCopy: () => void;
  onMarkReplied: () => void;
  onRegenerate: () => void;
}) {
  return (
    <article className="gt-plate hn-card">
      <header className="hn-card-h">
        <div className="hn-byline">
          <a href={d.authorProfileUrl} target="_blank" rel="noreferrer" className="hn-author">
            {d.author}
          </a>
          <span aria-hidden="true">&middot;</span>
          <RelativeTime value={d.createdAtUnix} unknown="time not recorded" />
          <span aria-hidden="true">&middot;</span>
          <a href={d.hnItemUrl} target="_blank" rel="noreferrer" className="gt-mono hn-id">
            #{d.commentId}
          </a>
        </div>
        <button type="button" onClick={onMarkReplied} className="hn-quiet" title="Hide this card — don't redraft">
          Mark replied
        </button>
      </header>

      {d.parentAuthor && d.parentText && (
        <div className="hn-parent">
          Replying to <strong>{d.parentAuthor}</strong>: {d.parentText.slice(0, 200)}
          {d.parentText.length > 200 ? "…" : ""}
        </div>
      )}

      <div className="hn-comment">{d.text}</div>

      <div className="hn-reply">
        <div className="hn-reply-h">Suggested reply</div>
        <div className="hn-reply-b">
          {d.error ? <span className="hn-failed" data-finding>Draft failed: {d.error}</span> : d.draft}
        </div>
      </div>

      <div className="hn-acts">
        <button type="button" onClick={onCopy} disabled={!d.draft} className="gt-admin-btn">
          {copied ? "Copied" : "Copy draft"}
        </button>
        <a href={d.hnReplyUrl} target="_blank" rel="noreferrer" className="gt-admin-btn gt-admin-btn-primary">
          Open HN reply form &rarr;
        </a>
      </div>

      <details className="hn-hint">
        <summary>Regenerate with hint</summary>
        <div className="hn-hint-row">
          <label htmlFor={`hn-hint-${d.commentId}`} className="gt-sr-only">
            Hint for the redraft
          </label>
          <input
            id={`hn-hint-${d.commentId}`}
            type="text"
            value={hint}
            onChange={(e) => onHint(e.target.value)}
            placeholder="e.g. shorter, more technical, less defensive"
          />
          <button type="button" onClick={onRegenerate} disabled={regenerating} className="gt-admin-btn">
            {regenerating ? "…" : "Regenerate"}
          </button>
        </div>
      </details>
    </article>
  );
}
