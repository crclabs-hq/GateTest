"use client";

import { useState } from "react";
import Link from "next/link";
import { PaidOnly } from "@/app/components/ScanCtaView";
import type { ServerSalesState } from "@/app/lib/sales-state";
import type { SuiteId } from "@/app/lib/product-catalog";

export interface CatalogPackItem {
  id: string;
  name: string;
  category: string;
  situation: string;
  description: string;
  ruleCount: number;
  inputs: string[];
  reports: string[];
  suiteKey: SuiteId | "ma";
  suiteName: string;
  priceText?: string;
}

const FILTERS: { id: "all" | SuiteId | "ma"; label: string }[] = [
  { id: "all", label: "All Audit Packs" },
  { id: "agency-wp", label: "Agency / WordPress" },
  { id: "appsec-cloud", label: "AppSec & Cloud" },
  { id: "sovereign-compliance", label: "Sovereign & Compliance" },
  { id: "ma", label: "M&A Due Diligence" },
];

/** Interactive filterable directory of every GateTest offline audit pack. */
export function ProductCatalogExplorer({ packs, salesState }: { packs: CatalogPackItem[]; salesState: ServerSalesState }) {
  const [filter, setFilter] = useState<"all" | SuiteId | "ma">("all");
  const visible = filter === "all" ? packs : packs.filter((p) => p.suiteKey === filter);

  return (
    <div>
      <div className="pt-filter-bar" role="group" aria-label="Filter audit packs by suite">
        {FILTERS.map((f) => {
          const count = f.id === "all" ? packs.length : packs.filter((p) => p.suiteKey === f.id).length;
          return (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              className="pt-filter-btn min-h-11"
              onClick={() => setFilter(f.id)}
            >
              {f.label} <span>({count})</span>
            </button>
          );
        })}
      </div>

      <ul className="pt-pack-grid">
        {visible.map((p) => (
          <li key={p.id} className="hm-plate pt-pack-card">
            <div className="pt-pack-top">
              <span className="pt-badge">{p.suiteName}</span>
              <span className="pt-badge pt-badge-subtle">Zero-egress offline</span>
            </div>
            <h3>{p.name}</h3>
            <p className="pt-pack-sit">&ldquo;{p.situation}&rdquo;</p>
            <p className="pt-pack-desc">{p.description}</p>
            <div className="pt-pack-meta">
              <div><span>Inputs</span><strong>{p.inputs.join(", ")}</strong></div>
              <div><span>Outputs</span><strong>{p.reports.join(" · ")}</strong></div>
              <div><span>Checks</span><strong>{p.ruleCount} pack rules</strong></div>
              {p.priceText && (
                <PaidOnly state={salesState}>
                  <div><span>Pricing</span><strong>{p.priceText}</strong></div>
                </PaidOnly>
              )}
            </div>
            <Link className="btn-secondary hm-btn min-h-11 pt-pack-cta" href="/packs">
              Inspect pack &amp; live runs
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
