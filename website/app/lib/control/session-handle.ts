/**
 * The identifier a console session is shown and revoked by (ADR-015 A21). The stored session id
 * is sha256(token): not a credential, but it is the one value that names a live login, so no list
 * returns it. The handle is a one-way, domain-separated digest of it, 16 hex characters: enough to
 * pick one session out of a list, useless for finding the id or the cookie.
 */

import { sha256Hex } from "./contracts";

export const HANDLE_RE = /^[0-9a-f]{16}$/;

export function sessionHandle(id: string): string {
  return sha256Hex(`gatetest-session-handle:v1:${id}`).slice(0, 16);
}

/** The same digest computed in PostgreSQL (sha256 is built in from version 11), so a handle finds its row without the id. */
export const HANDLE_SQL = "left(encode(sha256(convert_to('gatetest-session-handle:v1:' || id, 'UTF8')), 'hex'), 16)";
