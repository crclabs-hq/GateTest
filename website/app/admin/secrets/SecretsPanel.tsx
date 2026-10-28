"use client";

/**
 * /admin/secrets — the infra-secrets panel (owner directive 2026-09-30).
 *
 * Layout after Tallrig's platform-secrets page: a status header (store,
 * apply, "Apply to service"), a table grouped by tier, per-row actions, and
 * an audit drawer. Everything the panel decides lives in ./logic.js and
 * ./audit-logic.js; this file holds the state and wires the pieces together.
 *
 * Values never live in this component — only in the dialog that needs one
 * (SetSecretDialog.tsx, RevealDialog.tsx), and only for as long as that
 * dialog is open.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import {
  SecretsApiError,
  applySecrets,
  listSecrets,
  pullNow,
  verifySecret,
  type ApplyResult,
  type SecretsList,
  type SetResult,
  type DeleteResult,
} from "./api";
import {
  APPLIED_COPY,
  applyResultCopy,
  clockTime,
  groupByTier,
  livenessMark,
  namesToDrop,
  shortFingerprint,
  warningCopy,
} from "./logic";
import { messageFor } from "./errors";
import { localControlsHidden } from "./source-logic";
import { reasonLine } from "../../lib/secrets/reasons";
import { LocalOverrideDisclosure, TallrigSourceCard } from "./TallrigSourceCard";
import { useStepUp } from "./useStepUp";
import {
  Header,
  LoadErrorScreen,
  LoadingScreen,
  NoticeList,
  PendingApplyNotice,
  StatusCards,
  type Notice,
} from "./PanelHeader";
import Link from "next/link";
import { SecretsTable, secretRowId } from "./SecretsTable";
import { SetSecretDialog } from "./SetSecretDialog";
import { RevealDialog } from "./RevealDialog";
import { DeleteDialog } from "./DeleteDialog";
import { StepUpDialog } from "./StepUpDialog";
import { AuditDrawer } from "./AuditDrawer";
import { DropKeysDialog } from "./DropKeysDialog";

type DialogState =
  | { kind: "set"; mode: "set" | "replace" | "add"; name: string }
  | { kind: "reveal"; name: string }
  | { kind: "delete"; name: string }
  | { kind: "audit" }
  | null;

type LoadState =
  | { phase: "loading" }
  | { phase: "ready"; data: SecretsList }
  | { phase: "error"; status: number; code: string };

/** /admin/secrets/:id — the console id in the URL and the env name it resolves to. */
export interface SecretFocus {
  id: string;
  name: string;
}

export default function SecretsPanel({ focus }: { focus?: SecretFocus } = {}) {
  const [load, setLoad] = useState<LoadState>({ phase: "loading" });
  const [dialog, setDialog] = useState<DialogState>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [freshUntil, setFreshUntil] = useState<string | null>(null);
  // Names an apply refused to drop (would_drop_keys), awaiting the owner's confirm.
  const [dropNames, setDropNames] = useState<string[] | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // The local vault's controls stay behind the break-glass disclosure while Tallrig is the source.
  const [showLocal, setShowLocal] = useState(false);
  const pullTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const noticeId = useRef(0);
  const stepUp = useStepUp();
  const guarded = stepUp.guarded;

  const refresh = useCallback(async () => {
    setLoad(await fetchLoadState());
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchLoadState().then((s) => {
      if (!cancelled) setLoad(s);
    });
    const t = setInterval(() => setNow(Date.now()), 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(t);
      // The ref holds the CURRENT re-read timers (replaced on each pull), so read it at cleanup time.
      pullTimers.current.forEach(clearTimeout);
    };
  }, []);

  // A linked secret: bring its row into view and give it focus once the list is in.
  const focusName = focus?.name ?? null;
  const loaded = load.phase === "ready";
  useEffect(() => {
    if (!loaded || !focusName) return;
    const row = document.getElementById(secretRowId(focusName));
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
  }, [loaded, focusName]);

  function pushNotices(list: Omit<Notice, "id">[]) {
    setNotices(list.map((n) => ({ ...n, id: ++noticeId.current })));
  }

  function onSaved(name: string, result: SetResult) {
    setDialog(null);
    const apply = applyResultCopy(result.apply);
    const out: Omit<Notice, "id">[] = [
      { tone: "ok", text: `${name} saved. Fingerprint ${shortFingerprint(result.fingerprint) || "not reported"}.` },
      { tone: apply.ok ? "ok" : "attention", text: apply.text },
    ];
    for (const w of result.warnings ?? []) {
      const text = warningCopy(w);
      if (text) out.push({ tone: "neutral", text });
    }
    pushNotices(out);
    askToDrop(result.apply);
    void refresh();
  }

  function onDeleted(name: string, result: DeleteResult) {
    setDialog(null);
    const apply = applyResultCopy(result.apply);
    pushNotices([
      { tone: "ok", text: `${name} deleted from the store.` },
      {
        tone: apply.ok ? "ok" : "attention",
        text: apply.ok ? apply.text : apply.text.replace(/^Saved to the store, but/, "Deleted, but"),
      },
    ]);
    askToDrop(result.apply);
    void refresh();
  }

  /** would_drop_keys: list the names and let the owner confirm removing them. */
  function askToDrop(apply: { applied?: boolean; reason?: string; dropped?: string[] } | undefined) {
    const names = namesToDrop(apply);
    if (names.length > 0) setDropNames(names);
  }

  async function onVerify(name: string) {
    setBusy(`verify:${name}`);
    try {
      const r = await guarded(() => verifySecret(name));
      const mark = livenessMark(r.liveness);
      pushNotices([{ tone: r.liveness === "dead" ? "attention" : "neutral", text: `${name}: ${mark.label.toLowerCase()} (checked just now).` }]);
      void refresh();
    } catch (err) {
      pushNotices([{ tone: "attention", text: `${name}: ${messageFor(err)}` }]);
    } finally {
      setBusy(null);
    }
  }

  function onApplyAnswer(r: ApplyResult) {
    const drop = namesToDrop(r);
    if (r.applied) {
      pushNotices([
        {
          tone: "ok",
          text: `Wrote ${r.count} secret${r.count === 1 ? "" : "s"} to ${r.path}. ${APPLIED_COPY}`,
        },
      ]);
    } else if (drop.length > 0) {
      setDropNames(drop);
      pushNotices([
        {
          tone: "neutral",
          text: `Not applied yet: the env file holds ${drop.length === 1 ? "a name" : `${drop.length} names`} the store no longer has. Confirm removing ${drop.length === 1 ? "it" : "them"} to apply.`,
        },
      ]);
    } else {
      pushNotices([{ tone: "attention", text: applyResultCopy({ applied: false, reason: r.reason }).text.replace(/^Saved to the store, but the/, "The") }]);
    }
    void refresh();
  }

  async function onApply() {
    setBusy("apply");
    try {
      onApplyAnswer(await guarded(() => applySecrets()));
    } catch (err) {
      pushNotices([{ tone: "attention", text: messageFor(err) }]);
    } finally {
      setBusy(null);
    }
  }

  /**
   * "Pull now" (or "Apply removals"): ask the box to pull. The 202 is a
   * request, not a result, so the status is re-read twice; only the status
   * file says whether a pull happened.
   */
  async function onPull(allowDrop: boolean) {
    setBusy("pull");
    try {
      await guarded(() => pullNow(allowDrop));
      pushNotices([
        {
          tone: "neutral",
          text: `${allowDrop ? "Removal" : "Pull"} requested. The box picks it up within a few seconds; the card above shows the outcome once it has run.`,
        },
      ]);
      pullTimers.current.forEach(clearTimeout);
      pullTimers.current = [3000, 9000].map((ms) => setTimeout(() => void refresh(), ms));
      void refresh();
    } catch (err) {
      pushNotices([{ tone: "attention", text: messageFor(err) }]);
    } finally {
      setBusy(null);
    }
  }

  const freshLabel = freshUntil && Date.parse(freshUntil) > now ? `Fresh until ${clockTime(freshUntil)}` : null;

  // ---- top-level states ---------------------------------------------------
  if (load.phase === "loading") return <LoadingScreen />;
  if (load.phase === "error") return <LoadErrorScreen status={load.status} code={load.code} onRetry={() => void refresh()} />;

  const data = load.data;
  const groups = groupByTier(data.items);
  const storeReady = data.storeReady;
  const source = data.source;
  const localOpen = !localControlsHidden(source) || showLocal;
  const storeWhy = storeReady ? undefined : reasonLine(data.storeError);

  return (
    <div className="gs-wrap">
      <Header tallrigSource={Boolean(source && source.state !== "never")}>
        <button type="button" className="gs-btn" onClick={() => setDialog({ kind: "audit" })}>
          Audit log
        </button>
        {localOpen ? (
          <>
            <button
              type="button"
              className="gs-btn"
              disabled={!storeReady}
              title={storeWhy}
              onClick={() => setDialog({ kind: "set", mode: "add", name: "" })}
            >
              Add custom secret
              {storeWhy ? <span className="gs-sr-only"> unavailable: {storeWhy}</span> : null}
            </button>
            <button
              type="button"
              className="gs-btn primary"
              disabled={!storeReady || busy === "apply"}
              title={storeWhy}
              onClick={() => void onApply()}
            >
              {busy === "apply" ? "Applying…" : "Apply to service"}
              {storeWhy ? <span className="gs-sr-only"> unavailable: {storeWhy}</span> : null}
            </button>
          </>
        ) : null}
      </Header>

      {source ? (
        <TallrigSourceCard
          source={source}
          now={now}
          pulling={busy === "pull"}
          onPull={() => void onPull(false)}
          onApplyRemovals={() => void onPull(true)}
        />
      ) : null}
      {localControlsHidden(source) ? <LocalOverrideDisclosure open={showLocal} onToggle={() => setShowLocal((v) => !v)} /> : null}

      <StatusCards data={data} now={now} freshLabel={freshLabel} />

      {localOpen && data.applyState?.applied === false && data.applyState.reason === "out_of_sync" ? (
        <PendingApplyNotice storeReady={storeReady} applying={busy === "apply"} onApply={() => void onApply()} />
      ) : null}

      <NoticeList notices={notices} />

      {focus ? <FocusNotice focus={focus} listed={data.items.some((i) => i.name === focus.name)} /> : null}

      <SecretsTable
        focusName={focus?.name ?? null}
        groups={groups}
        now={now}
        storeReady={storeReady}
        storeError={data.storeError ?? null}
        sourceState={source?.state ?? "never"}
        localOpen={localOpen}
        verifyingName={busy?.startsWith("verify:") ? busy.slice("verify:".length) : null}
        onSet={(item) => setDialog({ kind: "set", mode: item.state === "set" ? "replace" : "set", name: item.name })}
        onReveal={(name) => setDialog({ kind: "reveal", name })}
        onDelete={(name) => setDialog({ kind: "delete", name })}
        onVerify={(name) => void onVerify(name)}
      />

      {dialog?.kind === "set" ? (
        <SetSecretDialog
          mode={dialog.mode}
          initialName={dialog.name}
          guarded={guarded}
          onClose={() => setDialog(null)}
          onSaved={onSaved}
        />
      ) : null}
      {dialog?.kind === "reveal" ? (
        <RevealDialog name={dialog.name} guarded={guarded} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === "delete" ? (
        <DeleteDialog name={dialog.name} guarded={guarded} onClose={() => setDialog(null)} onDeleted={onDeleted} />
      ) : null}
      {dialog?.kind === "audit" ? <AuditDrawer onClose={() => setDialog(null)} /> : null}
      {dropNames && dropNames.length > 0 ? (
        <DropKeysDialog
          names={dropNames}
          guarded={guarded}
          onClose={() => setDropNames(null)}
          onApplied={(r) => {
            // Close, unless the retry names further keys (then it reopens with those).
            setDropNames(null);
            onApplyAnswer(r);
          }}
        />
      ) : null}
      {stepUp.open ? (
        <StepUpDialog
          onClose={() => stepUp.finish(false)}
          onSuccess={(until) => {
            setFreshUntil(until);
            setNow(Date.now());
            stepUp.finish(true);
          }}
        />
      ) : null}
    </div>
  );
}

/** Says which row the URL named — or, honestly, that the panel does not list it. */
function FocusNotice({ focus, listed }: { focus: SecretFocus; listed: boolean }) {
  return (
    <p className="gs-sub" role="status" data-secret-focus={focus.id}>
      {listed ? (
        <>
          Showing <span className="gs-fp">{focus.id}</span> — its row is marked below.{" "}
        </>
      ) : (
        <>
          No secret named <span className="gs-fp">{focus.id}</span> is declared or stored.{" "}
        </>
      )}
      <Link href="/admin/secrets" className="gs-link">
        All secrets
      </Link>
    </p>
  );
}

async function fetchLoadState(): Promise<LoadState> {
  try {
    return { phase: "ready", data: await listSecrets() };
  } catch (err) {
    if (err instanceof SecretsApiError) return { phase: "error", status: err.status, code: err.code };
    return { phase: "error", status: 0, code: "network" };
  }
}
