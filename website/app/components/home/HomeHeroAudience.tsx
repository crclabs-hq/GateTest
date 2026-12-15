"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";

type Audience = "eng" | "ent";

export function HomeHeroAudience({ checks, paidPlan }: { checks: number; paidPlan: ReactNode }) {
  const [mode, setMode] = useState<Audience>("eng");
  const isEnt = mode === "ent";

  return (
    <div className="hm-hero-l hfl-hero-card">
      <div className="hfl-pill-switch" role="group" aria-label="Choose your team view">
        <button type="button" className="hfl-pill-btn min-h-11" aria-pressed={!isEnt} onClick={() => setMode("eng")}>
          Engineering &amp; AI Teams
        </button>
        <button type="button" className="hfl-pill-btn min-h-11" aria-pressed={isEnt} onClick={() => setMode("ent")}>
          Enterprise, CISO &amp; M&amp;A
        </button>
      </div>
      <p>
        {isEnt
          ? `Deploy the full ${checks}-check deterministic gate inside your own infrastructure with --offline zero-egress execution, signed compliance reports, M&A due diligence packs, and org-flat coverage.`
          : `The fake-fix detector reads the diff and flags a skipped test, a weakened assertion or an empty catch standing in for a fix. It is one of ${checks} checks in the quality and security gate for teams shipping AI-written code, with one verdict and a plain list of anything it could not check.`}
      </p>
      <div className="hm-hero-ctas">
        <a className="btn-primary hm-btn" href="#product-ui">Explore live product UI &rarr;</a>
        {isEnt ? (
          <Link className="btn-secondary hm-btn" href="/product">Full Enterprise Catalog</Link>
        ) : (
          <a className="btn-secondary hm-btn" href="#held">See the NodeGoat scan</a>
        )}
        {paidPlan}
      </div>
    </div>
  );
}
