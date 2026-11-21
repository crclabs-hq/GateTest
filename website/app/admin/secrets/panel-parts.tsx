"use client";

/**
 * /admin/secrets: the panel's state types, the load call and the "which row
 * did the URL name" notice, moved out of SecretsPanel.tsx unchanged so that
 * file stays readable. Presentation and structure only: fetchLoadState is the
 * same single listSecrets() call it always was.
 */

import Link from "next/link";
import { SecretsApiError, listSecrets, type SecretsList } from "./api";

export type DialogState =
  | { kind: "set"; mode: "set" | "replace" | "add"; name: string }
  | { kind: "reveal"; name: string }
  | { kind: "delete"; name: string }
  | { kind: "audit" }
  | null;

export type LoadState =
  | { phase: "loading" }
  | { phase: "ready"; data: SecretsList }
  | { phase: "error"; status: number; code: string };

/** /admin/secrets/:id — the console id in the URL and the env name it resolves to. */
export interface SecretFocus {
  id: string;
  name: string;
}

/** Says which row the URL named — or, honestly, that the panel does not list it. */
export function FocusNotice({ focus, listed }: { focus: SecretFocus; listed: boolean }) {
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

export async function fetchLoadState(): Promise<LoadState> {
  try {
    return { phase: "ready", data: await listSecrets() };
  } catch (err) {
    if (err instanceof SecretsApiError) return { phase: "error", status: err.status, code: err.code };
    return { phase: "error", status: 0, code: "network" };
  }
}
