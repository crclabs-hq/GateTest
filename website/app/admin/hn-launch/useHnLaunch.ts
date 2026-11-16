"use client";

/**
 * useHnLaunch: the HN-launch dashboard's state and handlers. Polls
 * /api/admin/hn-launch/poll every 60 s while auto-poll is on; a comment marked
 * replied lives in the seen set (localStorage) and never re-triggers a draft.
 * Nothing here posts to HN.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../../lib/clipboard";
import { mergeDrafts, requestPoll, requestRegenerate } from "./hn-api";
import {
  POLL_INTERVAL_MS,
  loadSeen,
  loadStoryId,
  persistSeen,
  persistStoryId,
  type Draft,
  type PollResponse,
} from "./hn-model";

export function useHnLaunch() {
  const [storyId, setStoryId] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [seen, setSeen] = useState<Set<number>>(new Set());
  const [polling, setPolling] = useState(false);
  const [autoPoll, setAutoPoll] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastPolledAt, setLastPolledAt] = useState<string | null>(null);
  const [storyMeta, setStoryMeta] = useState<PollResponse["storyMeta"]>(null);
  const [stats, setStats] = useState<PollResponse["stats"] | null>(null);
  const [copyToast, setCopyToast] = useState<number | null>(null);
  const [regenInFlight, setRegenInFlight] = useState<number | null>(null);
  const [hint, setHint] = useState<Record<number, string>>({});
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    setSeen(loadSeen());
    setStoryId(loadStoryId());
  }, []);

  const visibleDrafts = useMemo(() => drafts.filter((d) => !seen.has(d.commentId)), [drafts, seen]);

  const poll = useCallback(async () => {
    if (!storyId) return;
    setPolling(true);
    setError(null);
    try {
      const out = await requestPoll(storyId, seen);
      if (out.error !== undefined) {
        setError(out.error);
        return;
      }
      setStoryMeta(out.data.storyMeta);
      setStats(out.data.stats || null);
      setLastPolledAt(out.data.polledAt || new Date().toISOString());
      setDrafts((prev) => mergeDrafts(prev, out.data.drafts));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPolling(false);
    }
  }, [storyId, seen]);

  // Auto-poll loop
  useEffect(() => {
    if (!autoPoll || !storyId) return;
    poll();
    timerRef.current = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [autoPoll, storyId, poll]);

  const handleStorySubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const raw = String(new FormData(e.currentTarget).get("storyId") || "").trim();
    persistStoryId(raw);
    setStoryId(raw);
    setDrafts([]);
  };

  const handleCopy = async (draft: Draft) => {
    const copied = await copyText(draft.draft);
    if (copied.ok) {
      setCopyToast(draft.commentId);
      setTimeout(() => setCopyToast(null), 1500);
    } else {
      setError("Clipboard write failed — long-press to copy manually");
    }
  };

  const handleMarkReplied = (commentId: number) => {
    const next = new Set(seen);
    next.add(commentId);
    setSeen(next);
    persistSeen(next);
  };

  const handleRegenerate = async (draft: Draft) => {
    setRegenInFlight(draft.commentId);
    try {
      const out = await requestRegenerate(draft, hint[draft.commentId]);
      if (out.error !== undefined) {
        setError(out.error);
        return;
      }
      setDrafts((prev) => prev.map((d) => (d.commentId === draft.commentId ? { ...d, draft: out.draft, model: out.model } : d)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRegenInFlight(null);
    }
  };

  const clearSeen = () => {
    setSeen(new Set());
    persistSeen(new Set());
  };

  return {
    storyId, seen, polling, autoPoll, setAutoPoll, error, lastPolledAt, storyMeta, stats,
    copyToast, regenInFlight, hint, setHint, visibleDrafts,
    poll, handleStorySubmit, handleCopy, handleMarkReplied, handleRegenerate, clearSeen,
  };
}
