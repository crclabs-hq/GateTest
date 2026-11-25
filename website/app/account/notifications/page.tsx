"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { customerApiError } from "@/app/lib/api-error";
import { StateGlyph } from "@/app/components/StateGlyph";
import { PanelHead, PanelMessage, PanelShell, SkeletonRows, StateCard } from "@/app/components/panel/PanelParts";

interface CustomerInfo {
  login: string;
  email: string;
}

/**
 * Notification settings — currently one preference: "Email me release
 * notes" (customers.release_emails_opt_in, default off — opt-IN).
 *
 * Also handles the one-click unsubscribe link every release e-mail carries
 * (?token=...): that flow needs no sign-in, since the token itself proves
 * which address to update (see release-notifier.js verifyUnsubscribeToken).
 */
export default function NotificationSettings() {
  // The unsubscribe token is read from window.location on the client, the way
  // /playground reads its query string: useSearchParams() would force a Suspense
  // boundary and failed the static prerender of this page in CI.
  const [unsubscribeToken, setUnsubscribeToken] = useState<string | null>(null);
  useEffect(() => {
    setUnsubscribeToken(new URLSearchParams(window.location.search).get("token"));
  }, []);

  const [customer, setCustomer] = useState<CustomerInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [optIn, setOptIn] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // "loaded": the stored preference was read. A failed read is its own state:
  // an unchecked box there would read as "opted out" when nothing was read.
  const [prefState, setPrefState] = useState<"loading" | "loaded" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);

  // Unsubscribe-link flow — independent of sign-in state.
  const [unsubState, setUnsubState] = useState<"idle" | "working" | "done" | "error">("idle");
  const [unsubError, setUnsubError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10_000);
    fetch("/api/auth/me", { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.login) setCustomer(d);
        setLoading(false);
      })
      .catch(() => setLoading(false))
      .finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); ctl.abort(); };
  }, []);

  useEffect(() => {
    if (!customer || unsubscribeToken) return;
    fetch("/api/account/notifications")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((d) => {
        if (d && typeof d.releaseEmailsOptIn === "boolean") {
          setOptIn(d.releaseEmailsOptIn);
          setPrefState("loaded");
        } else setPrefState("failed");
      })
      .catch(() => setPrefState("failed"));
  }, [customer, unsubscribeToken, attempt]);

  async function confirmUnsubscribe() {
    if (!unsubscribeToken) return;
    setUnsubState("working");
    setUnsubError(null);
    try {
      const res = await fetch("/api/account/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: unsubscribeToken }),
      });
      const json = await res.json().catch(() => null); // error-ok — a non-JSON body just falls through to the generic error message below
      if (res.ok && json?.ok) {
        setUnsubState("done");
        setOptIn(false);
      } else {
        setUnsubState("error");
        setUnsubError(customerApiError(json, "Could not process this unsubscribe link."));
      }
    } catch {
      setUnsubState("error");
      setUnsubError("Could not reach GateTest. Try again shortly.");
    }
  }

  async function toggle(next: boolean) {
    setOptIn(next);
    setSaving(true);
    setMessage(null);
    setSaved(false);
    try {
      const res = await fetch("/api/account/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ optIn: next }),
      });
      if (!res.ok) {
        setOptIn(!next);
        setMessage("Could not save — try again.");
      } else {
        setSaved(true);
      }
    } catch {
      setOptIn(!next);
      setMessage("Could not reach GateTest. Try again shortly.");
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <PanelShell width="form">
        <SkeletonRows rows={1} label="Checking your sign-in" />
      </PanelShell>
    );
  }

  // Unsubscribe-link landing — shown whether or not the visitor is signed in.
  if (unsubscribeToken) {
    return (
      <PanelShell width="center">
        <StateCard
          kind={unsubState === "error" ? "error" : "empty"}
          as="h1"
          centered
          markWord={unsubState === "done" ? "Done" : unsubState === "error" ? "Not done" : "Release notes"}
          title={unsubState === "done" ? "You are unsubscribed" : "Unsubscribe from release notes"}
          actions={
            unsubState === "done" ? undefined : (
              <button
                type="button"
                onClick={confirmUnsubscribe}
                disabled={unsubState === "working"}
                className="btn-primary rp-btn"
              >
                {unsubState === "working" ? "Working…" : "Confirm unsubscribe"}
              </button>
            )
          }
        >
          {unsubState === "done" ? (
            <p>You will not receive any more release-notes e-mails.</p>
          ) : (
            <p>Stop receiving GateTest release-notes e-mails at the address this link was sent to.</p>
          )}
          {unsubState === "error" && <p>{unsubError}</p>}
        </StateCard>
      </PanelShell>
    );
  }

  if (!customer) {
    return (
      <PanelShell width="center">
        <StateCard
          kind="signedOut"
          as="h1"
          centered
          title="Sign in to GateTest"
          actions={<Link href="/login?next=%2Faccount%2Fnotifications" className="btn-primary rp-btn">Sign in</Link>}
        >
          <p>Sign in to manage your notification settings.</p>
        </StateCard>
      </PanelShell>
    );
  }

  return (
    <PanelShell width="form">
      <PanelHead title="Notification settings" size="md" sub={customer.email} />
      <div className="glass-card rp-card cp-form">
        <label className="cp-switch">
          <input
            type="checkbox"
            id="release-emails-opt-in"
            aria-label="Email me release notes"
            checked={optIn}
            disabled={saving || prefState !== "loaded"}
            onChange={(e) => toggle(e.target.checked)}
          />
          <span>
            <b>Email me release notes</b>
            <small>
              A short e-mail when a new GateTest CLI version ships — what changed and how to update. Off by default.
            </small>
          </span>
        </label>

        <div className="mt-4 space-y-2">
          {prefState === "loading" && <p role="status" className="cp-msg"><span className="rp-ring" aria-hidden="true" /><span>Loading your setting&hellip;</span></p>}
          {prefState === "failed" && (
            <p role="alert" className="cp-msg">
              <span className="rp-ring" aria-hidden="true" />
              <span>
                Not read: your current setting could not be loaded, so it is not shown.{" "}
                <button type="button" className="cp-link" onClick={() => { setPrefState("loading"); setAttempt((n) => n + 1); }}>Try again</button>
              </span>
            </p>
          )}
          {message && <PanelMessage tone="found" role="alert">{message}</PanelMessage>}
          {saved && !message && <p role="status" className="cp-msg"><StateGlyph state="pass" label="Saved" /></p>}
        </div>
      </div>

      <p className="cp-foot">
        Release notes is the only e-mail preference GateTest stores for your account.
        Subscriptions and card details are managed on{" "}
        <Link href="/billing">Subscription and billing</Link>;{" "}
        <Link href="/account">back to account settings</Link>.
      </p>
    </PanelShell>
  );
}
