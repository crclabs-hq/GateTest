/**
 * Control search (ADR-015 section 5.5, A04): scans, customers, repos, keys and
 * secret NAMES. Each kind is its own parameterised query under a 300 ms
 * statement timeout, run in parallel; a kind that fails or times out answers
 * NOT CHECKED for itself and never blanks the others (Doctrine #1).
 *
 * What it never selects: key_hash, ciphertext, iv, tag, any secret value, any
 * token. A secret is found by its NAME only. A key is found by its whole
 * stored prefix (equality) or by name prefix. E-mail is masked in the result and
 * is matched only as a complete address (see wholeEmail); the customer's id is
 * matched exactly, a GitHub login by prefix.
 */

import { empty, notChecked, ok, type ReadResult, type Sql } from "../contracts";

export const MIN_QUERY = 2;
export const MAX_QUERY = 64;
export const PER_KIND = 8;
export const STATEMENT_TIMEOUT_MS = 300;
/** The caller-side guard: a driver that ignores the statement timeout still cannot hold the request. */
export const GUARD_MS = 2000;

export const KINDS = ["scan", "customer", "repo", "key", "secret"] as const;
export type Kind = (typeof KINDS)[number];

export interface SearchHit { kind: Kind; id: string; title: string; detail?: string; status?: string; at?: string | null }
export type SearchResult = Record<Kind, ReadResult<SearchHit[]>>;

/** Trim, drop control characters, cap the length. */
export function normalizeQuery(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_QUERY);
}

/** Escape LIKE metacharacters so `%`, `_` and `\` match literally (used with ESCAPE '\'). */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Mask an address for display: a local part of 3 characters or fewer is hidden
 * entirely (`***@domain`); a longer one keeps its first character. The domain is
 * shown BY DESIGN: it is what lets an operator tell tenants apart, and it is not
 * personal on its own. Revealing the whole address is an audited operator action.
 */
export function maskEmail(email: unknown): string {
  const s = String(email ?? "");
  const at = s.lastIndexOf("@");
  if (at < 1) return s ? "***" : "";
  return at <= 3 ? `***${s.slice(at)}` : `${s[0]}***${s.slice(at)}`;
}

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * The lower-cased term when it is a COMPLETE, well-formed address, else null.
 * E-mail is only ever matched by whole-address equality (never prefix, suffix or
 * substring), so a hit cannot confirm a partial guess: a viewer can only learn
 * what they already typed in full.
 */
export function wholeEmail(term: string): string | null {
  return EMAIL_RE.test(term) ? term.toLowerCase() : null;
}

const HEX_SHA = /^[0-9a-f]{7,40}$/i;
const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);
const s = (v: unknown): string => String(v ?? "");

interface Spec { sql: string; params: unknown[]; map: (r: Record<string, unknown>) => SearchHit }

function specs(term: string): Record<Kind, Spec> {
  const sub = `%${escapeLike(term)}%`;
  const pre = `${escapeLike(term)}%`;
  const sha = HEX_SHA.test(term) ? pre : null;
  return {
    scan: {
      sql: `SELECT id, repo, status, at FROM (
              SELECT id::text AS id, repo_url AS repo, status, created_at AS at FROM scans
               WHERE id::text = $1 OR repo_url ILIKE $2 ESCAPE '\\'
              UNION ALL
              SELECT id::text, repository, status, created_at FROM scan_queue
               WHERE repository ILIKE $2 ESCAPE '\\' OR ($3::text IS NOT NULL AND sha ILIKE $3::text ESCAPE '\\')
            ) u ORDER BY at DESC NULLS LAST LIMIT ${PER_KIND}`,
      params: [term, sub, sha],
      map: (r) => ({ kind: "scan", id: s(r.id), title: s(r.repo), status: s(r.status), at: iso(r.at) }),
    },
    customer: {
      sql: `SELECT id, email, github_login FROM customers
             WHERE lower(email) = $2::text OR github_login ILIKE $1 ESCAPE '\\' OR id::text = $3
             ORDER BY created_at DESC NULLS LAST LIMIT ${PER_KIND}`,
      params: [pre, wholeEmail(term), term],
      map: (r) => ({ kind: "customer", id: s(r.id), title: maskEmail(r.email), detail: s(r.github_login) }),
    },
    repo: {
      sql: `SELECT host, repo FROM (
              SELECT host, repository AS repo FROM scan_queue WHERE repository ILIKE $1 ESCAPE '\\'
              UNION
              SELECT 'watch', target FROM watches WHERE target ILIKE $1 ESCAPE '\\'
            ) u ORDER BY repo LIMIT ${PER_KIND}`,
      params: [sub],
      map: (r) => ({ kind: "repo", id: s(r.repo), title: s(r.repo), detail: s(r.host) }),
    },
    key: {
      sql: `SELECT id, key_prefix, name, customer_email, active, revoked_at FROM api_keys
             WHERE key_prefix = $2 OR name ILIKE $1 ESCAPE '\\'
             ORDER BY created_at DESC NULLS LAST LIMIT ${PER_KIND}`,
      params: [pre, term],
      map: (r) => ({
        kind: "key", id: s(r.id), title: s(r.key_prefix), detail: `${s(r.name)} · ${maskEmail(r.customer_email)}`,
        status: r.active && !r.revoked_at ? "active" : "revoked",
      }),
    },
    secret: {
      sql: `SELECT name, liveness, updated_at FROM platform_secrets
             WHERE name ILIKE $1 ESCAPE '\\' ORDER BY name LIMIT ${PER_KIND}`,
      params: [pre],
      map: (r) => ({ kind: "secret", id: s(r.name), title: s(r.name), status: s(r.liveness) || "stored", at: iso(r.updated_at) }),
    },
  };
}

async function guarded<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timed out")), GUARD_MS); });
  try { return await Promise.race([work, limit]); } finally { clearTimeout(timer); }
}

async function runKind(sql: Sql, spec: Spec): Promise<ReadResult<SearchHit[]>> {
  try {
    const out = await guarded(sql.transaction([
      sql.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`),
      sql.query(spec.sql, spec.params),
    ]));
    const rows = (out[1] as Record<string, unknown>[] | undefined) ?? [];
    return rows.length ? ok(rows.slice(0, PER_KIND).map(spec.map)) : empty();
  } catch (e) {
    return notChecked((e as Error).message === "timed out" ? "timed out" : "source unreadable");
  }
}

/** A term shorter than the minimum answers NOT CHECKED for every kind. */
export async function searchControl(sql: Sql, rawQuery: string): Promise<SearchResult> {
  const term = normalizeQuery(rawQuery);
  if (term.length < MIN_QUERY) {
    return Object.fromEntries(KINDS.map((k) => [k, notChecked<SearchHit[]>("query too short")])) as SearchResult;
  }
  const all = specs(term);
  const done = await Promise.all(KINDS.map((k) => runKind(sql, all[k])));
  return Object.fromEntries(KINDS.map((k, i) => [k, done[i]])) as SearchResult;
}
