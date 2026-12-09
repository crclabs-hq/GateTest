/**
 * Fleet Scan — scan all repos in a GitHub org at once.
 *
 * POST /api/scan/fleet
 * Body: { org: string, tier?: string }
 *
 * Fetches all repos from the org, runs a quick scan on each,
 * returns a fleet-wide health report with grades and comparison.
 *
 * ADMIN ONLY. The GitHub request carries the operator's server token and each
 * inner scan is paid work, so an anonymous caller gets neither. A repo whose
 * scan was refused or returned no result is "not_checked": no score, no grade,
 * and it is left out of the average (the response says how many).
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { SITE_URL } from "@/app/lib/site-url";
import { isAdminRequestSameOriginAsync } from "@/app/lib/admin-auth-origin";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { getDb } from "@/app/lib/db";
import { recordRun, upsertFindings, findingKey, type FindingInput, type RunState } from "@/app/lib/control/stores/estate";
import type { Persistence } from "@/app/lib/control/stores/migrate-contract";

interface Persist { fullName: string; state: RunState; complete: boolean; durationMs: number; modulesRun: number | null; findings: FindingInput[]; totalIssues: number }

// First `path[:line]` token in a module detail line. NOT CHECKED: the inner
// report carries no check name, so the fleet fingerprint is module + path (the
// shape of src/core/baseline.js `fingerprint` with an empty check name).
const DETAIL_PATH = /([\w@.\-/]+\.[A-Za-z0-9]+)(?::(\d+))?/;

function findingsOf(fullName: string, modules: Array<{ name?: string; status: string; details?: string[] }>): FindingInput[] {
  const out: FindingInput[] = [];
  for (const m of modules) {
    if (m.status !== "failed" || !m.name) continue;
    const details = Array.isArray(m.details) && m.details.length > 0 ? m.details : [""];
    for (const d of details.slice(0, 200)) {
      const hit = typeof d === "string" ? DETAIL_PATH.exec(d) : null;
      const file = hit ? hit[1] : "";
      out.push({
        fingerprint: findingKey("gatetest", m.name, fullName, `${m.name.toLowerCase()}::${file.toLowerCase()}`),
        ruleId: m.name,
        file: file || null,
        line: hit && hit[2] ? Number(hit[2]) : null,
        severity: "error",
      });
    }
  }
  return out;
}

/** Record every repo's run and findings. Never throws; says not_checked. */
async function persistFleet(persist: Persist[]): Promise<Persistence> {
  let sql;
  try { sql = getDb(); } catch { return { state: "not_checked", reason: "database not configured" }; }
  let worst: Persistence = { state: "ok" };
  for (const p of persist) {
    const run = await recordRun(sql, {
      source: "fleet", platform: "github", repo: p.fullName, state: p.state, complete: p.complete,
      findingsTotal: p.totalIssues, modulesRun: p.modulesRun, durationMs: p.durationMs,
    });
    if (run.persistence.state !== "ok") { worst = run.persistence; continue; }
    if (p.state === "not_checked") continue;
    const up = await upsertFindings(sql, { platform: "github", repo: p.fullName, runId: run.runId, complete: p.complete, findings: p.findings });
    if (up.persistence.state !== "ok") worst = up.persistence;
  }
  return worst;
}

// Up to 20 sequential paid scans per request: an unmetered request spends real
// work, so a store failure denies (fail closed).
const _fleetLimiter = dbLimiter({ namespace: "scan-fleet", preset: "scanRun", failMode: "closed" });

// GitHub's own login rule: 1-39 chars, alphanumeric or inner hyphens.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
// 16 KiB wire cap: body only carries { org, tier }.
const MAX_BODY_BYTES = 16 * 1024;

export const maxDuration = 60;

interface RepoHealth {
  name: string;
  fullName: string;
  url: string;
  score: number | null;
  grade: string;
  issues: number;
  status: "scanned" | "partial" | "failed" | "skipped" | "not_checked";
  error?: string;
  duration: number;
}

function scoreToGrade(score: number): string {
  if (score >= 95) return "A+";
  if (score >= 90) return "A";
  if (score >= 85) return "A-";
  if (score >= 80) return "B+";
  if (score >= 75) return "B";
  if (score >= 70) return "B-";
  if (score >= 65) return "C+";
  if (score >= 60) return "C";
  if (score >= 55) return "C-";
  if (score >= 50) return "D+";
  if (score >= 40) return "D";
  if (score >= 30) return "D-";
  return "F";
}

function notCheckedReason(status: number): string {
  if (status === 402) return "payment required";
  if (status === 401 || status === 403) return "not authorised";
  if (status === 429) return "rate limited";
  return "scan failed";
}

export async function POST(req: NextRequest) {
  // The server token and the paid inner scans are the operator's: admin only.
  if (!(await isAdminRequestSameOriginAsync(req))) {
    return NextResponse.json({ error: "Admin only" }, { status: 403 });
  }
  const rl = await _fleetLimiter.guard(req);
  if (!rl.allowed) {
    return NextResponse.json(rl.body, {
      status: rl.status ?? 429,
      headers: rl.headers as Record<string, string>,
    });
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { error: read.status === 413 ? "Request body too large" : "Invalid request" },
      { status: read.status },
    );
  }
  const body = read.body as { org?: string; tier?: string };

  const org = (typeof body.org === "string" ? body.org : "").trim();
  const tier = body.tier || "quick";
  if (!org) return NextResponse.json({ error: "org required" }, { status: 400 });
  if (!GITHUB_LOGIN.test(org)) {
    return NextResponse.json({ error: "Invalid org name" }, { status: 400 });
  }

  const token = process.env.GITHUB_TOKEN || process.env.GATETEST_GITHUB_TOKEN || "";

  // Fetch org repos
  let repos: Array<{ name: string; full_name: string; html_url: string; archived: boolean; fork: boolean }>;
  try {
    const headers: Record<string, string> = {
      "User-Agent": "GateTest/Fleet",
      "Accept": "application/vnd.github.v3+json",
    };
    if (token) headers["Authorization"] = `Bearer ${token}`;

    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(org)}/repos?per_page=100&sort=updated`, { headers });
    if (!res.ok) {
      return NextResponse.json({ error: "GitHub repo list unavailable" }, { status: 502 });
    }
    const parsed = await res.json();
    if (!Array.isArray(parsed)) {
      return NextResponse.json({ error: "GitHub repo list unavailable" }, { status: 502 });
    }
    repos = parsed as typeof repos;
  } catch {
    return NextResponse.json({ error: "GitHub repo list unavailable" }, { status: 502 });
  }

  // Filter out archived and forked repos
  const activeRepos = repos.filter((r) => !r.archived && !r.fork).slice(0, 20); // Cap at 20

  const baseUrl = SITE_URL;
  // The inner scan is paid work: carry the caller's admin credential to it.
  const innerHeaders: Record<string, string> = { "Content-Type": "application/json" };
  const adminToken = req.headers.get("x-admin-token");
  const cookie = req.headers.get("cookie");
  if (adminToken) innerHeaders["x-admin-token"] = adminToken;
  if (cookie) innerHeaders["cookie"] = cookie;

  // Scan each repo (sequential to avoid overwhelming the API)
  const results: RepoHealth[] = [];
  const persist: Persist[] = [];
  for (const repo of activeRepos) {
    const start = Date.now();
    try {
      const scanRes = await fetch(`${baseUrl}/api/scan/run`, {
        method: "POST",
        headers: innerHeaders,
        body: JSON.stringify({ repoUrl: repo.html_url, tier }),
      });
      // fetch does not throw on 402/5xx: a refused scan has no result, so it
      // is not checked, never "scanned" with a default 100.
      const data = scanRes.ok ? await scanRes.json().catch(() => null) : null;
      const cutRun = data && (data.checked === "partial" || data.checked === "not_checked");
      if (!scanRes.ok || !data || (!cutRun && !Array.isArray(data.modules))) {
        results.push({
          name: repo.name,
          fullName: repo.full_name,
          url: repo.html_url,
          score: null,
          grade: "?",
          issues: 0,
          status: "not_checked",
          error: scanRes.ok ? "scan returned no result" : notCheckedReason(scanRes.status),
          duration: Date.now() - start,
        });
        persist.push({ fullName: repo.full_name, state: "not_checked", complete: false, durationMs: Date.now() - start, modulesRun: null, findings: [], totalIssues: 0 });
        continue;
      }
      const totalIssues = Number(data.totalIssues || 0);
      // GT-3.12: a scan the time budget cut short has no honest score. A grade
      // over modules that never started would rank an unchecked repo above a
      // checked one, so it is listed as partial with no score and no grade.
      if (data.checked === "partial" || data.checked === "not_checked") {
        results.push({
          name: repo.name,
          fullName: repo.full_name,
          url: repo.html_url,
          score: null,
          grade: "?",
          issues: totalIssues,
          status: "partial",
          error: typeof data.partial?.sentence === "string" ? data.partial.sentence : `scan ${data.checked}`,
          duration: Date.now() - start,
        });
        persist.push({ fullName: repo.full_name, state: "partial", complete: false, durationMs: Date.now() - start, modulesRun: null, findings: [], totalIssues });
        continue;
      }
      const modules = (data.modules as Array<{ issues: number; status: string; details?: string[] }>) || [];
      let score = 100;
      for (const m of modules) {
        if (m.status === "failed") score -= m.issues * 3;
      }
      score = Math.max(0, Math.min(100, score));

      results.push({
        name: repo.name,
        fullName: repo.full_name,
        url: repo.html_url,
        score,
        grade: scoreToGrade(score),
        issues: totalIssues,
        status: "scanned",
        duration: Date.now() - start,
      });
      persist.push({
        fullName: repo.full_name, state: "ok", complete: true, durationMs: Date.now() - start,
        modulesRun: modules.length, findings: findingsOf(repo.full_name, modules as Array<{ name?: string; status: string; details?: string[] }>), totalIssues,
      });
    } catch {
      results.push({
        name: repo.name,
        fullName: repo.full_name,
        url: repo.html_url,
        score: null,
        grade: "?",
        issues: 0,
        status: "failed",
        error: "scan failed",
        duration: Date.now() - start,
      });
      persist.push({ fullName: repo.full_name, state: "not_checked", complete: false, durationMs: Date.now() - start, modulesRun: null, findings: [], totalIssues: 0 });
    }
  }

  // Sort by score (lowest first — worst repos at top)
  results.sort((a, b) => (a.score ?? -1) - (b.score ?? -1));

  const graded = results.filter((r) => r.status === "scanned" && r.score !== null);
  const notChecked = results.length - graded.length;
  const avgScore = graded.length > 0 ? graded.reduce((s, r) => s + (r.score || 0), 0) / graded.length : null;
  const totalIssues = results.reduce((s, r) => s + r.issues, 0);

  const persistence = await persistFleet(persist);

  return NextResponse.json({
    org,
    persistence,
    reposScanned: graded.length,
    reposNotChecked: notChecked,
    totalRepos: repos.length,
    averageScore: avgScore === null ? null : Math.round(avgScore),
    averageGrade: avgScore === null ? "?" : scoreToGrade(Math.round(avgScore)),
    averageBasis: avgScore === null
      ? "not checked: no repo returned a result"
      : `average over ${graded.length} checked repo(s); ${notChecked} not checked and left out`,
    totalIssues,
    repos: results,
  });
}
