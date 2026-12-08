/**
 * POST /api/integrations/ai-generators
 *
 * Scan endpoint for AI code generators (v0, Lovable, Bolt.new, Replit Agent,
 * Cursor, Copilot Workspace, etc.).
 *
 * Unlike /api/scan/run (which clones a full repo), this endpoint accepts raw
 * code files inline and returns findings in under 10 seconds — fast enough
 * to embed in a generation workflow before the user sees the output.
 *
 * REQUEST (application/json):
 * {
 *   "generator": "v0" | "lovable" | "bolt" | "replit" | "cursor" | "other",
 *   "files": [
 *     { "path": "app/api/route.ts", "content": "..." },
 *     ...
 *   ],
 *   "suite": "quick" | "security" | "full"   // default: quick
 *   "apiKey": "<gatetest-api-key>"            // or Authorization: Bearer <key>
 * }
 *
 * RESPONSE:
 * {
 *   "ok": true,
 *   "generator": "v0",
 *   "filesScanned": 3,
 *   "duration_ms": 1234,
 *   "findings": [
 *     {
 *       "severity": "error" | "warning" | "info",
 *       "module": "secrets",
 *       "file": "app/api/route.ts",
 *       "line": 12,
 *       "message": "Hardcoded API key detected",
 *       "suggestion": "Move to environment variable"
 *     }
 *   ],
 *   "summary": {
 *     "errors": 1,
 *     "warnings": 4,
 *     "passed": true
 *   },
 *   "badge": "https://gatetest.io/badge/pass" | "https://gatetest.io/badge/fail"
 * }
 */

import { NextRequest, NextResponse } from 'next/server';
import { badgeUrl, siteUrl } from '@/app/lib/site-url';
import { runTier } from '@/app/lib/scan-modules';
import { authenticateApiKey } from '@/app/lib/api-key';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withPaidRun } = require('@/app/lib/server-spend-guard') as {
  withPaidRun: <T>(paid: boolean, fn: () => Promise<T>) => Promise<T>;
};
import type { ModuleContext, RepoFile } from '@/app/lib/scan-modules';
import { publicError } from "@/app/lib/api-error";
import { readJsonBody } from '@/app/lib/json-body';

const ALLOWED_GENERATORS = ['v0', 'lovable', 'bolt', 'replit', 'cursor', 'copilot', 'other'];
const ALLOWED_SUITES = ['quick', 'security', 'full'];
const MAX_FILES = 50;
const MAX_FILE_BYTES = 200 * 1024; // 200 KB per file
const MAX_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MB total
// 4 MiB wire cap: accommodates MAX_TOTAL_BYTES (2 MiB raw UTF-8) plus JSON escaping & metadata.
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// badgeUrl(), not siteUrl(): these badges get embedded into generated projects
// we never see again, so they follow the badge origin's separate lifecycle.
const BADGE_BASE = badgeUrl();

interface IncomingFile {
  path: string;
  content: string;
}

interface FindingOut {
  severity: string;
  module: string;
  file: string;
  line: number | null;
  message: string;
  suggestion?: string;
}

function extractApiKey(req: NextRequest, body: Record<string, unknown>): string | null {
  const authHeader = req.headers.get('authorization');
  if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7);
  if (typeof body.apiKey === 'string' && body.apiKey.length > 0) return body.apiKey;
  return null;
}

// The key tiers, lowest to highest (the same order /api/v1/scans enforces):
// 'quick' (free), 'full' (paid), 'all' (enterprise), 'admin' (first-party).
const TIER_ORDER: Record<string, number> = { quick: 0, full: 1, all: 2, admin: 3 };
const SUITE_REQUIRES: Record<string, number> = { quick: 0, security: 0, full: 1 };

type KeyEntitlement =
  | { ok: true; tier: string }
  | { ok: false; status: number; error: string };

/**
 * Resolve what the presented key may do, against the SAME API-key store and
 * rules /api/v1/scan uses (authenticateApiKey: hash lookup, active, not
 * revoked). A key that is not in the store gets no scan at all: this used to
 * accept any `gt_` plus 32 hex characters with no lookup, so anyone could run
 * full scans on our AI key. The admin password is the one extra accepted key
 * (self-hosted / dev); it is first-party, i.e. our own spend.
 */
async function resolveKeyEntitlement(key: string): Promise<KeyEntitlement> {
  const adminPw = process.env.GATETEST_ADMIN_PASSWORD;
  if (adminPw && key === adminPw) return { ok: true, tier: 'admin' };
  try {
    // The shape authenticateApiKey reads: a bearer header (also covers the
    // body `apiKey` form this route has always accepted).
    const shim = { headers: new Headers({ authorization: `Bearer ${key}` }) } as unknown as NextRequest;
    const auth = await authenticateApiKey(shim);
    if (!auth.ok) return { ok: false, status: auth.status, error: auth.error };
    return { ok: true, tier: auth.key.tier_allowed || 'quick' };
  } catch {
    // error-ok — the store could not answer: no scan, and the answer says so.
    return { ok: false, status: 503, error: 'API key could not be verified right now' };
  }
}

function normaliseFile(f: unknown): IncomingFile | null {
  if (!f || typeof f !== 'object') return null;
  const obj = f as Record<string, unknown>;
  if (typeof obj.path !== 'string' || typeof obj.content !== 'string') return null;
  if (obj.path.length === 0 || obj.content.length === 0) return null;
  return { path: obj.path, content: obj.content };
}

function extractFindings(modules: unknown[]): FindingOut[] {
  const out: FindingOut[] = [];
  for (const mod of modules) {
    if (!mod || typeof mod !== 'object') continue;
    const m = mod as Record<string, unknown>;
    const moduleName = typeof m.module === 'string' ? m.module : 'unknown';
    const checks = Array.isArray(m.checks) ? m.checks : [];
    for (const check of checks) {
      if (!check || typeof check !== 'object') continue;
      const c = check as Record<string, unknown>;
      if (c.passed) continue;
      out.push({
        severity: typeof c.severity === 'string' ? c.severity : 'warning',
        module: moduleName,
        file: typeof c.file === 'string' ? c.file : '',
        line: typeof c.line === 'number' ? c.line : null,
        message: typeof c.message === 'string' ? c.message : '',
        suggestion: typeof c.suggestion === 'string' ? c.suggestion : undefined,
      });
    }
  }
  return out;
}

export async function POST(req: NextRequest) {
  const t0 = Date.now();

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { ok: false, error: read.status === 413 ? 'Request body too large' : 'Invalid JSON body' },
      { status: read.status },
    );
  }
  const body = read.body;

  // Auth
  const apiKey = extractApiKey(req, body);
  if (!apiKey) {
    return NextResponse.json(
      { ok: false, error: 'API key required. Pass Authorization: Bearer <key> or apiKey in body.' },
      { status: 401 },
    );
  }
  const entitlement = await resolveKeyEntitlement(apiKey);
  if (!entitlement.ok) {
    return NextResponse.json({ ok: false, error: entitlement.error }, { status: entitlement.status });
  }

  // Generator name (informational only — for logging/analytics)
  const generator = ALLOWED_GENERATORS.includes(String(body.generator))
    ? String(body.generator)
    : 'other';

  // Suite
  const rawSuite = String(body.suite || 'quick');
  const suite = ALLOWED_SUITES.includes(rawSuite) ? rawSuite : 'quick';

  // Suite entitlement: the same rule as /api/v1/scans (a key below the suite's
  // tier gets 403 and no scan).
  const keyLevel = TIER_ORDER[entitlement.tier] ?? 0;
  if (keyLevel < (SUITE_REQUIRES[suite] ?? 0)) {
    return NextResponse.json(
      { ok: false, error: `This API key's tier (${entitlement.tier}) does not include the "${suite}" suite. Upgrade required.` },
      { status: 403 },
    );
  }
  // Paid means this key's own entitlement is a paid tier for the suite asked
  // for. Paid keys are admin-issued and carry no per-key AI budget on this
  // route: a paid run is simply never gated by the daily ceiling. A free key, the admin password (our own spend) and any suite below
  // 'full' are unpaid: their AI review is gated by, and booked on, the daily
  // server-key ceiling.
  const paid = suite === 'full' && (entitlement.tier === 'full' || entitlement.tier === 'all');

  // Files
  if (!Array.isArray(body.files) || body.files.length === 0) {
    return NextResponse.json({ ok: false, error: 'files[] array required' }, { status: 400 });
  }

  const rawFiles = body.files.slice(0, MAX_FILES);
  const files: IncomingFile[] = [];
  let totalBytes = 0;

  for (const f of rawFiles) {
    const norm = normaliseFile(f);
    if (!norm) continue;
    const bytes = Buffer.byteLength(norm.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) continue; // skip oversized individual files
    totalBytes += bytes;
    if (totalBytes > MAX_TOTAL_BYTES) break;
    files.push(norm);
  }

  if (files.length === 0) {
    return NextResponse.json({ ok: false, error: 'No valid files provided (check size limits)' }, { status: 400 });
  }

  // Build a synthetic ModuleContext for runTier
  const repoFiles: RepoFile[] = files.map((f) => ({ path: f.path, content: f.content }));
  const ctx: ModuleContext = {
    owner: 'ai-generator',
    repo: generator,
    files: files.map((f) => f.path),
    fileContents: repoFiles,
  };

  // Run scan
  let scanResult: unknown;
  try {
    scanResult = await withPaidRun(paid, () => runTier(suite as 'quick' | 'full', ctx));
  } catch (err) {
    return NextResponse.json({ ok: false, ...publicError(err, 'scan_failed', 'ai-generators') }, { status: 500 });
  }

  const result = scanResult as Record<string, unknown>;
  const modules = Array.isArray(result.modules) ? result.modules : [];
  const findings = extractFindings(modules);

  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const passed = errors === 0;
  const badge = `${BADGE_BASE}/badge/${passed ? 'pass' : 'fail'}`;

  return NextResponse.json({
    ok: true,
    generator,
    filesScanned: files.length,
    duration_ms: Date.now() - t0,
    findings,
    summary: { errors, warnings, passed },
    badge,
  });
}

// Lightweight GET — integration health check
export async function GET() {
  return NextResponse.json({
    ok: true,
    endpoint: 'POST /api/integrations/ai-generators',
    description: 'Scan code generated by AI tools (v0, Lovable, Bolt.new, Replit, Cursor) before delivery',
    docs: siteUrl('/docs/integrations/ai-generators'),
    maxFiles: MAX_FILES,
    maxFileSizeKb: MAX_FILE_BYTES / 1024,
    suites: ALLOWED_SUITES,
    generators: ALLOWED_GENERATORS,
  });
}
