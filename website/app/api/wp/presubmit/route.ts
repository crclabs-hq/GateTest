import { NextRequest, NextResponse } from "next/server";
import { readBoundedFormData } from "@/app/lib/bounded-form-body";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { publicError } from "@/app/lib/api-error";
import { CACHE_CONTROL_HEADERS, MAX_MULTIPART_BYTES, MAX_UPLOAD_ZIP_BYTES, validateUploadedZipBuffer } from "@/app/lib/wp-presubmit-upload";

const _wpPresubmitLimiter = dbLimiter({ namespace: "wp-presubmit", preset: "webScan", failMode: "open" });

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const fail = (message: string, status: number) =>
  NextResponse.json({ error: message, code: "invalid_request" }, { status, headers: CACHE_CONTROL_HEADERS });

// auth-public — self-serve WordPress.org plugin pre-submit validator (stateless, rate-limited by IP, no tenant state mutated).
export async function POST(req: NextRequest) {
  const rl = await _wpPresubmitLimiter.guard(req);
  if (!rl.allowed) {
    return NextResponse.json(
      { ...(rl.body || {}), code: rl.status === 503 ? "database_unavailable" : "rate_limited" },
      { status: rl.status ?? 429, headers: { ...CACHE_CONTROL_HEADERS, ...(rl.headers as Record<string, string>) } },
    );
  }
  const ct = req.headers.get("content-type") || "";
  if (!ct.toLowerCase().includes("multipart/form-data")) return fail("Expected multipart/form-data with a .zip plugin archive in the file field.", 400);
  const formRead = await readBoundedFormData(req, { maxBytes: MAX_MULTIPART_BYTES });
  if (!formRead.ok) return fail(formRead.status === 413 ? "Uploaded ZIP exceeds the 10 MiB limit." : "Invalid multipart form body.", formRead.status);
  try {
    const entry = formRead.formData.get("file");
    if (!entry || typeof entry === "string" || typeof entry.arrayBuffer !== "function") return fail("Missing plugin .zip upload in the file field.", 400);
    if (typeof entry.name === "string" && entry.name.trim() && !/\.zip$/i.test(entry.name.trim())) return fail("Only .zip plugin archives are accepted.", 400);
    if (typeof entry.size === "number" && entry.size > MAX_UPLOAD_ZIP_BYTES) return fail("Uploaded ZIP exceeds the 10 MiB limit.", 413);
    const out = validateUploadedZipBuffer(new Uint8Array(await entry.arrayBuffer()));
    return NextResponse.json(out.payload, { status: out.httpStatus, headers: CACHE_CONTROL_HEADERS });
  } catch (err) {
    return NextResponse.json(publicError(err, "scan_failed", "wp presubmit"), { status: 500, headers: CACHE_CONTROL_HEADERS });
  }
}
