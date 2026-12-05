"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { StateGlyph, type GlyphState } from "./StateGlyph";

/**
 * The footer's status indicator: one read of GET /api/status/public (the
 * machine twin of /status, cached 30 s). Three honest answers, each with a
 * shape and a word: operational (passed), partial or major (a diamond or a
 * square, never green), and anything else, including a failed read, which is
 * "Status not checked" with the ring. It never says "operational" it did not read.
 */
type Read = { glyph: GlyphState; label: string };

const NOT_CHECKED: Read = { glyph: "notChecked", label: "Status not checked" };

function toRead(body: unknown): Read {
  const overall = body && typeof body === "object" ? (body as { overall?: unknown }).overall : undefined;
  if (overall === "operational") return { glyph: "pass", label: "All systems operational" };
  if (overall === "partial") return { glyph: "high", label: "Partial outage" };
  if (overall === "major") return { glyph: "blocking", label: "Major outage" };
  return NOT_CHECKED;
}

export default function FooterStatus() {
  const [read, setRead] = useState<Read | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/status/public", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((body) => { if (!cancelled) setRead(toRead(body)); })
      .catch(() => { if (!cancelled) setRead(NOT_CHECKED); });
    return () => { cancelled = true; };
  }, []);
  const shown = read ?? NOT_CHECKED;
  return (
    <Link href="/status" className="site-footer-status" data-status={read ? "read" : "loading"}>
      <StateGlyph state={shown.glyph} label={read ? shown.label : "Reading status"} />
    </Link>
  );
}
