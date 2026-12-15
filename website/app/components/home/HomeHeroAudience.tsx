"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";

type Audience = "eng" | "ent";

export function HomeHeroAudience({
  heading,
  checks,
  paidPlan,
  rightCol,
}: {
  heading: ReactNode;
  checks: number;
  paidPlan: ReactNode;
  rightCol: ReactNode;
}) {
  const [mode, setMode] = useState<Audience>("eng");
  const isEnt = mode === "ent";

  return (
    <>
      <div className="hfl-hero-top">
        <div className="hfl-pill-switch" role="group" aria-label="Choose your team view">
          <button type="button" className="hfl-pill-btn min-h-11" aria-pressed={!isEnt} onClick={() => setMode("eng")}>
            Engineering &amp; AI Teams
          </button>
          <button type="button" className="hfl-pill-btn min-h-11" aria-pressed={isEnt} onClick={() => setMode("ent")}>
            Enterprise, CISO &amp; M&amp;A
          </button>
        </div>
        {isEnt ? <h1 id="hm-h1">Ship verified code. Prove it to the board.</h1> : heading}
      </div>
      <div className="hm-hero-b">
        <div className="hm-hero-l hfl-hero-card">
          <p>
            {isEnt
              ? `Deploy the full ${checks}-check deterministic gate inside your own infrastructure with --offline zero-egress execution, signed compliance reports, M&A due diligence packs, and org-flat coverage.`
              : `GateTest is the deterministic quality and security gate for AI-written code. Catch skipped tests, weakened assertions, empty catches, and real attack chains across ${checks} checks — with one verdict and a plain list of anything it could not check.`}
          </p>
          <div className="hm-hero-ctas">
            <a className="btn-primary hm-btn hfl-hero-btn" href="#product-ui">Explore live product UI &rarr;</a>
            {isEnt ? (
              <Link className="btn-secondary hm-btn hfl-hero-btn" href="/product">Full Enterprise Catalog</Link>
            ) : (
              <a className="btn-secondary hm-btn hfl-hero-btn" href="#sovereign-appliance">Sovereign Appliance</a>
            )}
            {paidPlan}
          </div>
        </div>
        {rightCol}
      </div>
    </>
  );
}
