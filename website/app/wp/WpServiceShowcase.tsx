"use client";

import { useState } from "react";
import Link from "next/link";

export interface WpServiceTab {
  id: string;
  label: string;
  badge: string;
  title: string;
  overview: string;
  command: string;
  outputs: string;
  target: string;
  highlights: string[];
  ctaLabel: string;
  ctaHref: string;
}

export function WpServiceShowcase({ services }: { services: WpServiceTab[] }) {
  const [activeId, setActiveId] = useState(services[0]?.id ?? "live-health");
  const current = services.find((s) => s.id === activeId) ?? services[0];
  if (!current) return null;

  return (
    <div className="hfl-stage">
      <div className="hfl-window">
        <div className="hfl-chrome">
          <div className="hfl-dots" aria-hidden="true">
            <i data-finding /><i /><i />
          </div>
          <div className="hfl-tabs" role="tablist" aria-label="WordPress verification services">
            {services.map((s) => (
              <button
                key={s.id}
                id={`wpf-tab-${s.id}`}
                type="button"
                role="tab"
                aria-selected={current.id === s.id}
                aria-controls={`wpf-panel-${s.id}`}
                className="hfl-tab min-h-11"
                onClick={() => setActiveId(s.id)}
              >
                {s.label}
              </button>
            ))}
          </div>
          <span className="hfl-url">{current.badge}</span>
        </div>

        <div id={`wpf-panel-${current.id}`} className="hfl-body" role="tabpanel" aria-labelledby={`wpf-tab-${current.id}`}>
          <div className="hfl-panel-top">
            <div>
              <h3>{current.title}</h3>
              <p className="hfl-mono">{current.target}</p>
            </div>
            <span className="hfl-pill hfl-pill-pass">{current.outputs}</span>
          </div>

          <div className="hfl-split">
            <div className="hfl-codebox">
              <div className="hfl-codehead">
                <span>How it runs</span>
                <span>{current.badge}</span>
              </div>
              <p className="hfl-finding-msg" style={{ marginTop: 0 }}>{current.overview}</p>
              <pre className="hfl-pre">{current.command}</pre>
            </div>
            <div className="hfl-side">
              <div className="hfl-kv">
                {current.highlights.map((item, idx) => (
                  <div key={item}>
                    <span>Capability 0{idx + 1}</span>
                    <strong>{item}</strong>
                  </div>
                ))}
              </div>
              <div className="hfl-actions">
                {current.ctaHref.startsWith("#") ? (
                  <a className="btn-primary hm-btn wpf-btn" href={current.ctaHref}>{current.ctaLabel} &rarr;</a>
                ) : (
                  <Link className="btn-primary hm-btn wpf-btn" href={current.ctaHref}>{current.ctaLabel} &rarr;</Link>
                )}
                <Link className="btn-secondary hm-btn wpf-btn" href="/packs">Browse all packs</Link>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
