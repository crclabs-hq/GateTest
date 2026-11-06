"use client";

/**
 * /admin/devices — mint a pairing code and list or revoke the paired phones.
 * The code is shown once, here, and expires in ten minutes. The device list
 * carries names and dates only: no token, hash or key ever reaches the page.
 */

import { useState } from "react";
import { Panel, RelativeTime, useAdminFetch } from "../_ui";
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
  const [note, setNote] = useState("");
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
    setNote("");
    try {
      const res = await fetchStep(`/api/admin/ops-devices?id=${encodeURIComponent(id)}`, { method: "DELETE", credentials: "same-origin" });
      setNote(res.ok ? "Revoked. That phone's token stops working now." : `Could not revoke (HTTP ${res.status}).`);
    } catch {
      setNote("Could not reach the server.");
    }
    view.retry?.();
  }

  return (
    <div>
      {dialog}
      <h1>Ops app</h1>
      <p>
        Pair the GateTest Ops iPhone app. A code is single use and lasts ten minutes. Enter it in the app; the app then
        holds a revocable token and a key that never leaves the phone.
      </p>
      <p>
        <button type="button" className="gt-admin-btn" onClick={mint} disabled={busy}>
          {busy ? "Minting…" : "New pairing code"}
        </button>
      </p>
      {minted && "code" in minted && (
        <p role="status">
          Code <strong style={{ fontFamily: "var(--gt-admin-mono, monospace)", letterSpacing: "0.15em" }}>{minted.code}</strong>{" "}
          — expires <RelativeTime value={minted.expiresAt} />. Shown once; mint another if you lose it.
        </p>
      )}
      {minted && "error" in minted && <p role="alert">{minted.error}</p>}
      {note && <p role="status">{note}</p>}
      <Panel
        title="Paired phones"
        view={view}
        what="the paired devices"
        isEmpty={(d) => d.devices.length === 0}
        emptyFill="Mint a code and enter it in the app to pair a phone."
      >
        {(data) => (
          <table>
            <thead>
              <tr>
                <th scope="col">Phone</th>
                <th scope="col">Paired</th>
                <th scope="col">Last seen</th>
                <th scope="col">Push</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.devices.map((d) => (
                <tr key={d.id}>
                  <td>{d.name}</td>
                  <td><RelativeTime value={d.createdAt} /></td>
                  <td>{d.lastSeenAt ? <RelativeTime value={d.lastSeenAt} /> : "never"}</td>
                  <td>{d.pushRegistered ? "registered" : "not registered"}</td>
                  <td>{d.revokedAt ? "revoked" : "active"}</td>
                  <td>
                    {!d.revokedAt && (
                      <button type="button" className="gt-admin-btn" onClick={() => revoke(d.id)} aria-label={`Revoke ${d.name}`}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
