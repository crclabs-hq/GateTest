"use client";

/**
 * /admin/devices — mint a pairing code and list or revoke the paired phones.
 * The code is shown once, here, and expires in ten minutes. The device list
 * carries names and dates only: no token, hash or key ever reaches the page.
 */

import { useState } from "react";
import { Mark, Panel, RelativeTime, useAdminFetch } from "../_ui";
import "../integrations/screens.css";
import { useAdminStepUp } from "../useAdminStepUp";

interface Device {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  expiresAt: string;
  pushRegistered: boolean;
}

type Minted = { code: string; expiresAt: string } | { error: string };

export default function DevicesPanel() {
  const view = useAdminFetch<{ devices: Device[] }>("/api/admin/ops-devices");
  const [minted, setMinted] = useState<Minted | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const { fetchStep, dialog } = useAdminStepUp("pair or revoke a phone");

  async function mint() {
    setBusy(true);
    setMinted(null);
    try {
      const res = await fetchStep("/api/admin/ops-devices/pairing-code", { method: "POST", credentials: "same-origin" });
      const data = await res.json();
      setMinted(res.ok ? { code: data.code, expiresAt: data.expiresAt } : { error: `Could not mint a code (HTTP ${res.status}).` });
    } catch {
      setMinted({ error: "Could not reach the server." });
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string) {
    setNote(null);
    try {
      const res = await fetchStep(`/api/admin/ops-devices?id=${encodeURIComponent(id)}`, { method: "DELETE", credentials: "same-origin" });
      setNote({ ok: res.ok, text: res.ok ? "Revoked. That phone's token stops working now." : `Could not revoke (HTTP ${res.status}).` });
    } catch {
      setNote({ ok: false, text: "Could not reach the server." });
    }
    view.retry?.();
  }

  return (
    <div className="gt-scr gt-stack">
      {dialog}
      <header className="gt-page-h">
        <div>
          <h1>Ops app</h1>
          <p>
            Pair the GateTest Ops iPhone app. A code is single use and lasts ten minutes. Enter it in the app; the app
            then holds a revocable token and a key that never leaves the phone.
          </p>
        </div>
        <button type="button" className="gt-admin-btn gt-admin-btn-primary" onClick={mint} disabled={busy}>
          {busy ? "Minting…" : "New pairing code"}
        </button>
      </header>
      {minted && "code" in minted && (
        <div className="gt-code-plate" role="status">
          <span>
            Code <strong className="gt-code">{minted.code}</strong>
          </span>
          <p>
            Expires <RelativeTime value={minted.expiresAt} />. Shown once; mint another if you lose it.
          </p>
        </div>
      )}
      {minted && "error" in minted && (
        <div className="gt-note" role="alert" data-state="failed">
          <Mark kind="failed" />
          <span><b>Failed</b>: {minted.error}</span>
        </div>
      )}
      {note && (
        <div className="gt-note" role={note.ok ? "status" : "alert"} data-state={note.ok ? undefined : "failed"}>
          <Mark kind={note.ok ? "pass" : "failed"} />
          <span>{note.text}</span>
        </div>
      )}
      <Panel
        title="Paired phones"
        view={view}
        what="the paired devices"
        isEmpty={(d) => d.devices.length === 0}
        emptyFill="Mint a code and enter it in the app to pair a phone."
      >
        {(data) => (
          <div className="gt-ruled-wrap" role="region" aria-label="Paired phones" tabIndex={0}>
            <table className="gt-ruled" data-stack>
              <thead>
                <tr>
                  <th scope="col">Phone</th>
                  <th scope="col">Paired</th>
                  <th scope="col">Last seen</th>
                  <th scope="col">Push</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="gt-sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.devices.map((d) => (
                  <tr key={d.id}>
                    <td data-label="Phone">{d.name}</td>
                    <td data-label="Paired" className="gt-dim"><RelativeTime value={d.createdAt} /></td>
                    <td data-label="Last seen" className="gt-dim">{d.lastSeenAt ? <RelativeTime value={d.lastSeenAt} /> : "never"}</td>
                    <td data-label="Push">
                      <span className="gt-sev"><Mark kind={d.pushRegistered ? "pass" : "notrun"} />{d.pushRegistered ? "registered" : "not registered"}</span>
                    </td>
                    <td data-label="Status">
                      <span className="gt-sev"><Mark kind={d.revokedAt ? "notrun" : "pass"} />{d.revokedAt ? "revoked" : "active"}</span>
                    </td>
                    <td data-label="Actions">
                      {!d.revokedAt && (
                        <button type="button" className="gt-admin-btn gt-destructive" onClick={() => revoke(d.id)} aria-label={`Revoke ${d.name}`}>
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
