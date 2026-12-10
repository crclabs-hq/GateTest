/**
 * End-to-end self-test — a live preflight of every subsystem.
 *
 * GET /api/admin/health — admin only (requireAdminRouteAsync).
 *
 * Per check: "ok" (it answered and works), "warn" (not configured or
 * degraded, the site still runs) or "fail" (configured but broken, or
 * required and missing). The checks, their ids and their labels are ONE
 * roster — SELF_TEST_CHECKS in app/lib/health-composite.js — which the page
 * imports too, so a row can never wait for an id the route does not answer
 * (it did: "github" vs "gluecron", docs/admin-audit/01-measure.md "Health").
 *
 * `ready` is env-catalogue.js ready(), the same definition /api/status and
 * the Overview use. It is NOT "no check failed": a rejected payments key is a
 * failing check, not a missing variable, and the page shows both facts side
 * by side instead of folding one into the other.
 *
 * Every check runs in parallel under its own ceiling (CHECK_CEILING_MS), so
 * one dead dependency cannot hold the response for the git-host client's
 * 60 s socket timeout. Real network calls: expect a few seconds.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import https from "https";
import crypto from "crypto";
import { getAdminConfig } from "@/app/lib/admin-session";
import { getDb } from "@/app/lib/db";
import { gluecronApi, pingGluecron } from "@/app/lib/gluecron-client";
import { MODULES, TIERS, runTier } from "@/app/lib/scan-modules";
import type { RepoFile } from "@/app/lib/scan-modules";

// Resolved through engine-models so GATETEST_CHEAP_MODEL reaches this
// route — it was an inline literal, invisible to the override (KI #78).
const { CHEAP_MODEL } = require("@/app/lib/engine-models") as { CHEAP_MODEL: string };
// The AI probe spends GateTest's own key, so it sits under the daily ceiling too.
const { checkServerSpend, recordServerSpend, describeNotChecked } = require("@/app/lib/server-spend-guard") as {
  checkServerSpend: (opts: { sql?: unknown; now?: Date }) => Promise<{ allowed: boolean; reason: string }>;
  recordServerSpend: (opts: { route: string; model: string; inputTokens: number; outputTokens: number }) => Promise<{ recorded: boolean; reason?: string }>;
  describeNotChecked: (check: { reason?: string }) => { code: string; message: string };
};
const { endpoint: anthropicEndpoint, apiPath: anthropicApiPath, apiVersion: anthropicVersion } = require("@/app/lib/anthropic-config") as { endpoint: () => { hostname: string; port: number }; apiPath: (r?: string) => string; apiVersion: () => string };
const catalogue = require("@/app/lib/env-catalogue") as {
  IMPORTANT: Array<{ name: string }>;
  serverAiOff: (env: Record<string, string | undefined>) => boolean;
  isSet: (name: string, env: Record<string, string | undefined>) => boolean;
  ready: (env: Record<string, string | undefined>) => { ready: boolean; total: number; missing: Array<{ name: string; why: string }> };
};
const { salesPaused } = require("@/app/lib/sales-pause") as { salesPaused: (env: Record<string, string | undefined>) => boolean };
const { SELF_TEST_CHECKS, selfTestLabel } = require("@/app/lib/health-composite") as {
  SELF_TEST_CHECKS: ReadonlyArray<{ id: string; label: string }>;
  selfTestLabel: (id: string) => string;
};

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** One check may take this long before it is reported failing — the page waits for the slowest. */
const CHECK_CEILING_MS = 12_000;
/** The tables a scan, a customer and a key need — the missing ones are named. */
const CORE_TABLES = ["api_calls", "api_keys", "customers", "scans"];

type Status = "ok" | "warn" | "fail";

interface Check {
  id: string;
  label: string;
  status: "ok" | "warn" | "fail";
  detail?: string;
  duration?: number;
}

/** Build a check from its roster id — the label always comes from the roster. */
function check(id: string, status: Status, detail: string, started?: number): Check {
  return { id, label: selfTestLabel(id), status, detail, ...(started === undefined ? {} : { duration: Date.now() - started }) };
}

const env = () => process.env as Record<string, string | undefined>;

function httpsGet(options: https.RequestOptions, timeoutMs = 10000): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error("timeout")); });
    req.end();
  });
}

function httpsPost(options: https.RequestOptions, body: string, timeoutMs = 15000): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error("timeout")); });
    req.write(body);
    req.end();
  });
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : "unknown error");

async function checkEnv(): Promise<Check> {
  const verdict = catalogue.ready(env());
  if (!verdict.ready) {
    return check("env", "fail", `Not ready — required not set: ${verdict.missing.map((m) => m.name).join(", ")}`);
  }
  const important = catalogue.IMPORTANT.filter((v) => !catalogue.isSet(v.name, env())).map((v) => v.name);
  if (important.length > 0) {
    return check("env", "warn", `Ready. ${important.length} important not set: ${important.join(", ")}`);
  }
  return check("env", "ok", `Ready — all ${verdict.total} required and ${catalogue.IMPORTANT.length} important variables set`);
}

async function checkDatabase(): Promise<Check> {
  const started = Date.now();
  if (!catalogue.isSet("DATABASE_URL", env())) return check("db", "fail", "DATABASE_URL is not set");
  try {
    const rows = (await getDb()`
      SELECT tablename FROM pg_catalog.pg_tables
      WHERE schemaname = 'public' AND tablename = ANY(${CORE_TABLES})
    `) as Array<{ tablename: string }>;
    const found = new Set(rows.map((r) => r.tablename));
    const missing = CORE_TABLES.filter((t) => !found.has(t));
    if (missing.length > 0) {
      return check("db", "warn", `Connected; missing tables: ${missing.join(", ")}`, started);
    }
    return check("db", "ok", `Connected; all ${CORE_TABLES.length} core tables present`, started);
  } catch (err) {
    return check("db", "fail", `Connection failed: ${errorText(err)}`, started);
  }
}

async function checkGitHost(): Promise<Check> {
  const started = Date.now();
  // The base URL has a default (gluecron-client.ts); only the token is configuration.
  if (!catalogue.isSet("MERJAX_API_TOKEN", env())) {
    return check("git-host", "warn", "Not configured — MERJAX_API_TOKEN (or GLUECRON_API_TOKEN) is not set, so private Merjax repos cannot be read");
  }
  try {
    const ping = await pingGluecron();
    if (ping.status !== 200) return check("git-host", "fail", `Ping answered HTTP ${ping.status}`, started);
    const user = await gluecronApi("GET", "/api/v2/user");
    if (user.status !== 200) {
      return check("git-host", "fail", `Reachable, but the token was refused (HTTP ${user.status}) — check MERJAX_API_TOKEN and its scope`, started);
    }
    const data = user.data as { login?: string; username?: string };
    return check("git-host", "ok", `Reachable; authenticated as ${data.login || data.username || "an unnamed user"}`, started);
  } catch (err) {
    return check("git-host", "fail", `Request failed: ${errorText(err)}`, started);
  }
}

async function checkPayments(): Promise<Check> {
  const started = Date.now();
  const key = process.env.STRIPE_SECRET_KEY || "";
  // Sales are paused by design (lib/sales-pause.js): no checkout is offered, so an absent key is not a fault.
  if (salesPaused(env())) {
    return check("payments", "warn", "Paused: paid scans are not on sale (GATETEST_SALES_PAUSED), so payments are not probed and test mode or a missing key is expected");
  }
  if (!catalogue.isSet("STRIPE_SECRET_KEY", env())) return check("payments", "fail", "STRIPE_SECRET_KEY is not set");
  try {
    const res = await httpsGet({
      hostname: "api.stripe.com",
      port: 443,
      path: "/v1/balance",
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
    }, 10000);
    if (res.status !== 200) return check("payments", "fail", `The key was refused (HTTP ${res.status})`, started);
    const mode = key.startsWith("sk_live_") ? "live" : key.startsWith("sk_test_") ? "test" : "unknown";
    // Test keys in production = real customer cards silently fail (ROADMAP #3).
    if (process.env.NODE_ENV === "production" && mode === "test") {
      return check("payments", "warn", "Connected in TEST mode in production — real cards will fail", started);
    }
    return check("payments", "ok", `Connected (${mode} mode)`, started);
  } catch (err) {
    return check("payments", "fail", `Request failed: ${errorText(err)}`, started);
  }
}

async function checkAi(): Promise<Check> {
  const started = Date.now();
  const key = process.env.ANTHROPIC_API_KEY || "";
  if (catalogue.serverAiOff(env())) return check("ai", "warn", "Not checked: server AI off by design (BYOK), so no probe was sent");
  if (!catalogue.isSet("ANTHROPIC_API_KEY", env())) {
    return check("ai", "fail", "ANTHROPIC_API_KEY is not set — review and fix calls fail without it");
  }
  // At the ceiling the probe is not sent: the third state, never a green tick.
  const spendCheck = await checkServerSpend({});
  if (!spendCheck.allowed) {
    return check("ai", "warn", `${describeNotChecked(spendCheck).message} — the one-token probe was not sent`, started);
  }
  try {
    const payload = JSON.stringify({
      model: CHEAP_MODEL,
      max_tokens: 1,
      messages: [{ role: "user", content: "hi" }],
    });
    const res = await httpsPost({
      hostname: anthropicEndpoint().hostname,
      port: anthropicEndpoint().port,
      path: anthropicApiPath("/v1/messages"),
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": anthropicVersion(),
        "x-api-key": key,
        "Content-Length": Buffer.byteLength(payload),
      },
    }, payload, 15000);
    if (res.status !== 200) return check("ai", "fail", `The provider refused a one-token request (HTTP ${res.status})`, started);
    try {
      const usage = JSON.parse(res.body)?.usage;
      await recordServerSpend({ route: "admin-health-ai", model: CHEAP_MODEL, inputTokens: usage?.input_tokens, outputTokens: usage?.output_tokens });
    } catch { /* error-ok — the probe answered; an unreadable usage block only skips the ledger row */ }
    return check("ai", "ok", "Answered a one-token request — review is live", started);
  } catch (err) {
    return check("ai", "fail", `Request failed: ${errorText(err)}`, started);
  }
}

async function checkModules(): Promise<Check> {
  const started = Date.now();
  const names = Object.keys(MODULES);
  // The expectation is derived, not typed (doctrine 7): every module a hosted
  // tier names (TIERS in lib/scan-modules/types.ts) must have a runner. This
  // used to compare against a hand-written 22 while the header said 90.
  const expected = Array.from(new Set(Object.values(TIERS).flat()));
  const missing = expected.filter((name) => !(name in MODULES));
  if (names.length === 0) return check("modules", "fail", "No hosted scan modules registered", started);
  if (missing.length > 0) {
    return check("modules", "fail", `${missing.length} of ${expected.length} tier-listed modules have no runner: ${missing.join(", ")}`, started);
  }
  const notCallable = names.filter((name) => typeof MODULES[name] !== "function");
  if (notCallable.length > 0) return check("modules", "fail", `Not callable: ${notCallable.join(", ")}`, started);
  return check("modules", "ok", `${names.length} hosted modules loaded (all ${expected.length} tier-listed present)`, started);
}

async function checkLiveScan(): Promise<Check> {
  const started = Date.now();
  // A synthetic in-memory scan: runTier() on fabricated files, so "modules
  // work" is separate from "the git host is reachable" (checkGitHost).
  const fileContents: RepoFile[] = [
    { path: "README.md", content: "# Test\nHello world.\n" },
    { path: "src/index.ts", content: "export function add(a: number, b: number): number {\n  return a + b;\n}\n" },
    { path: "package.json", content: JSON.stringify({ name: "selftest", version: "0.0.0", dependencies: {} }, null, 2) },
  ];
  try {
    const { modules, totalIssues } = await runTier("quick", {
      owner: "gatetest",
      repo: "selftest",
      files: fileContents.map((f) => f.path),
      fileContents,
    });
    if (modules.length === 0) return check("scan", "fail", "runTier returned zero modules", started);
    const crashed = modules.filter((m) => m.status === "failed" && m.checks === 0).length;
    const detail = `${modules.length} modules ran, ${totalIssues} issue(s) on the fixture${crashed > 0 ? `, ${crashed} crashed` : ""}`;
    return check("scan", crashed > 0 ? "warn" : "ok", detail, started);
  } catch (err) {
    return check("scan", "fail", `runTier threw: ${errorText(err)}`, started);
  }
}

async function checkAuthProviders(): Promise<Check> {
  const admin = getAdminConfig();
  if (!admin.ok) return check("auth", "warn", `Admin sign-in not fully configured: missing ${admin.missing.join(", ")}`);
  const github = catalogue.isSet("GITHUB_CLIENT_ID", env()) && catalogue.isSet("GITHUB_CLIENT_SECRET", env());
  if (!github) return check("auth", "warn", "Customer GitHub sign-in not configured (GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET)");
  return check("auth", "ok", "Admin and customer sign-in configured");
}

const PROBES: Record<string, () => Promise<Check>> = {
  env: checkEnv,
  db: checkDatabase,
  "git-host": checkGitHost,
  payments: checkPayments,
  ai: checkAi,
  modules: checkModules,
  scan: checkLiveScan,
  auth: checkAuthProviders,
};

/** Run one roster check under the ceiling; a throw or silence is a failing check, never a missing one. */
async function runOne(id: string): Promise<Check> {
  const started = Date.now();
  const probe = PROBES[id];
  if (!probe) return check(id, "fail", `No probe is wired for check id "${id}"`, started);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ceiling = new Promise<Check>((resolve) => {
    timer = setTimeout(() => resolve(check(id, "fail", `No answer within ${CHECK_CEILING_MS / 1000} s`, started)), CHECK_CEILING_MS);
  });
  try {
    return await Promise.race([probe().catch((err: unknown) => check(id, "fail", `Check threw: ${errorText(err)}`, started)), ceiling]);
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req);
  if (refused) return refused;

  const started = Date.now();
  const checks = await Promise.all(SELF_TEST_CHECKS.map((c) => runOne(c.id)));
  const count = (s: Status) => checks.filter((c) => c.status === s).length;
  const readiness = catalogue.ready(env());

  // A signature of the outcome, so two runs can be compared at a glance.
  const fingerprint = crypto
    .createHash("sha256")
    .update(checks.map((c) => `${c.id}:${c.status}`).join("|"))
    .digest("hex")
    .slice(0, 12);

  return NextResponse.json(
    {
      ready: readiness.ready,
      missingRequired: readiness.missing.map((m) => m.name),
      summary: { ok: count("ok"), warn: count("warn"), fail: count("fail"), total: checks.length },
      checks,
      duration: Date.now() - started,
      fingerprint,
      generated_at: new Date().toISOString(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
