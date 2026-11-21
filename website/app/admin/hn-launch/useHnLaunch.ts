"use client";

/**
 * useHnLaunch: the HN-launch dashboard's state and handlers, composed from
 * four named helpers. Polls /api/admin/hn-launch/poll every 60 s while
 * auto-poll is on; a comment marked replied lives in the seen set
 * (localStorage) and never re-triggers a draft. Nothing here posts to HN.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../../lib/clipboard";
import { mergeDrafts, requestPoll, requestRegenerate } from "./hn-api";
import {
  POLL_INTERVAL_MS,
  UNREAD,
  loadSeen,
  loadStoryId,
  persistSeen,
  persistStoryId,
  type Draft,
  type PollResponse,
} from "./hn-model";

type SetError = (message: string | null) => void;
type SetDrafts = React.Dispatch<React.SetStateAction<Draft[]>>;

/** The ids already handled: loaded once on mount, persisted on every change. */
function useSeenSet() {
  const [seen, setSeen] = useState<Set<number>>(new Set());
  useEffect(() => {
    setSeen(loadSeen());
  }, []);
  const markReplied = (commentId: number) => {
    const next = new Set(seen);
    next.add(commentId);
    setSeen(next);
    persistSeen(next);
  };
  const clearSeen = () => {
    setSeen(new Set());
    persistSeen(new Set());
  };
  return { seen, markReplied, clearSeen };
}

/** One poll, the 60 s loop around it, and what the last good poll returned. */
function usePoller(storyId: string, seen: Set<number>, autoPoll: boolean, setError: SetError) {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [polling, setPolling] = useState(false);
  const [lastPolledAt, setLastPolledAt] = useState<string | null>(null);
  const [storyMeta, setStoryMeta] = useState<PollResponse["storyMeta"]>(null);
  const [stats, setStats] = useState<PollResponse["stats"] | null>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const storyRef = useRef(storyId);

  // A different thread starts unread. Declared before the loop below, so it resets first.
  useEffect(() => {
    storyRef.current = storyId;
    setDrafts(UNREAD.drafts);
    setLastPolledAt(UNREAD.lastPolledAt);
    setStoryMeta(UNREAD.storyMeta);
    setStats(UNREAD.stats);
    setError(UNREAD.error);
  }, [storyId, setError]);

  const poll = useCallback(async () => {
    if (!storyId) return;
    setPolling(true);
    setError(null);
    try {
      const out = await requestPoll(storyId, seen);
      if (storyRef.current !== storyId) return; // the story changed while this poll was in flight
      if (out.error !== undefined) {
        setError(out.error);
        return;
      }
      setStoryMeta(out.data.storyMeta);
      setStats(out.data.stats || null);
      setLastPolledAt(out.data.polledAt || new Date().toISOString());
      setDrafts((prev) => mergeDrafts(prev, out.data.drafts));
    } catch (err) {
      if (storyRef.current !== storyId) return; // an old story's failure never shows on the new story
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPolling(false);
    }
  }, [storyId, seen, setError]);

  // Auto-poll loop
  useEffect(() => {
    if (!autoPoll || !storyId) return;
    poll();
    timerRef.current = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [autoPoll, storyId, poll]);

  return { drafts, setDrafts, polling, lastPolledAt, storyMeta, stats, poll };
}

/** Copy a draft to the clipboard, or ask for a redraft with the operator's hint. */
function useDraftActions(setDrafts: SetDrafts, setError: SetError) {
  const [copyToast, setCopyToast] = useState<number | null>(null);
  const [regenInFlight, setRegenInFlight] = useState<number | null>(null);
  const [hint, setHint] = useState<Record<number, string>>({});

  const handleCopy = async (draft: Draft) => {
    const copied = await copyText(draft.draft);
    if (copied.ok) {
      setCopyToast(draft.commentId);
      setTimeout(() => setCopyToast(null), 1500);
    } else {
      setError("Clipboard write failed — long-press to copy manually");
    }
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

  return { copyToast, regenInFlight, hint, setHint, handleCopy, handleRegenerate };
}

export function useHnLaunch() {
  const [storyId, setStoryId] = useState("");
  const [autoPoll, setAutoPoll] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { seen, markReplied, clearSeen } = useSeenSet();
  const poller = usePoller(storyId, seen, autoPoll, setError);
  const actions = useDraftActions(poller.setDrafts, setError);

  useEffect(() => {
    setStoryId(loadStoryId());
  }, []);

  const visibleDrafts = useMemo(() => poller.drafts.filter((d) => !seen.has(d.commentId)), [poller.drafts, seen]);

  const handleStorySubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const raw = String(new FormData(e.currentTarget).get("storyId") || "").trim();
    persistStoryId(raw);
    setStoryId(raw);
    poller.setDrafts([]);
  };

  return {
    storyId, seen, polling: poller.polling, autoPoll, setAutoPoll, error, lastPolledAt: poller.lastPolledAt,
    storyMeta: poller.storyMeta, stats: poller.stats, copyToast: actions.copyToast,
    regenInFlight: actions.regenInFlight, hint: actions.hint, setHint: actions.setHint, visibleDrafts,
    poll: poller.poll, handleStorySubmit, handleCopy: actions.handleCopy, handleMarkReplied: markReplied,
    handleRegenerate: actions.handleRegenerate, clearSeen,
  };
}
