import type { Metadata } from "next";
import Link from "next/link";
import "../home.css";
import "../home-lower.css";
import "../components/hub/hub.css";
import { Crumbs, CodeBlock, StateMark } from "../components/hub/HubParts";
import { APP_FACTS, GROUPS, INTEGRATIONS, integrationCounts, type Integration } from "@/app/lib/integrations-catalog";
import { contentMetadata } from "@/app/lib/seo/schema";

export const metadata: Metadata = contentMetadata({
  title: "Integrations: every way GateTest runs | GateTest",
  description:
    "Run GateTest as a GitHub App, in CI, from the command line, as a pre-push hook, in your editor, from a coding agent over MCP, or through the REST API. Each way, with a setup snippet and its current state.",
  path: "/integrations",
  keywords: ["gatetest integrations", "github app", "ci quality gate", "pre-push hook", "mcp server", "vs code extension"],
});

const HERO_IMG = "/images/home/merge.webp";

function Card({ item }: { item: Integration }) {
  return (
    <li className="hb-card hm-plate" data-state={item.state} id={item.id}>
      <StateMark available={item.state === "available"} word={item.stateWord} />
      <h3>{item.title}</h3>
      <p>{item.summary}</p>
      {item.snippet && <CodeBlock label={item.snippet.label} code={item.snippet.code} />}
      {item.facts && (
        <ul className="hb-facts">
          {item.facts.map((f) => (
            <li key={f}>{f}</li>
          ))}
        </ul>
      )}
      <ul className="hb-links">
        {item.links.map((l) => (
          <li key={l.href}>
            {l.external ? (
              <a href={l.href} target="_blank" rel="noopener noreferrer">{l.label}<span className="sr-only"> (opens in a new tab)</span></a>
            ) : (
              <Link href={l.href}>{l.label}</Link>
            )}
          </li>
        ))}
      </ul>
    </li>
  );
}

function Permissions() {
  return (
    <details className="hb-disc hm-plate">
      <summary>What the GitHub App asks for, and why</summary>
      <ul className="hb-rows">
        {APP_FACTS.permissions.map((p) => (
          <li key={p.key}>
            <b>{p.display}</b>
            <span>{p.label}</span>
            <span>{p.why}</span>
          </li>
        ))}
      </ul>
      <p className="hm-note">It listens for these webhook events:</p>
      <ul className="hb-events">
        {APP_FACTS.events.map((e) => (
          <li key={e}>{e}</li>
        ))}
      </ul>
    </details>
  );
}

export default function IntegrationsPage() {
  const counts = integrationCounts();
  return (
    <main className="hm hb">
      <section className="hb-hero" aria-labelledby="hb-h1">
        <div className="hb-hero-art" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="hb-hero-img" src={HERO_IMG} width={800} height={602} alt="" fetchPriority="high" decoding="async" />
          <div className="hb-hero-scrim" />
        </div>
        <div className="hm-in">
          <Crumbs current="Integrations" path="/integrations" />
          <h1 id="hb-h1" className="hb-h1">Every way GateTest runs.</h1>
          <p className="hm-lede">
            Pull requests, your terminal, your editor, your coding agent: one engine behind all of them, so the verdict is the same wherever you meet it.
          </p>
          <div className="hm-ctas">
            <Link className="btn-primary hm-btn" href="/github/setup">Install the GitHub App</Link>
            <Link className="btn-secondary hm-btn" href="/quickstart">Run it from the terminal</Link>
          </div>
          <dl className="hb-figs hm-plate" aria-label="Integration status">
            <div><dt>Ways to run</dt><dd>{counts.total}</dd></div>
            <div><dt>Available now</dt><dd>{counts.available}</dd></div>
            <div><dt>Not open yet</dt><dd>{counts.notYet}</dd></div>
          </dl>
          <ul className="hb-jump" aria-label="Jump to a group">
            {GROUPS.map((g) => (
              <li key={g.id}><a className="btn-secondary" href={`#${g.id}`}>{g.title}</a></li>
            ))}
          </ul>
        </div>
      </section>

      {GROUPS.map((g, i) => (
        <section key={g.id} id={g.id} className="hm-section hb-group" aria-labelledby={`${g.id}-h`}>
          <div className="hm-in">
            <h2 id={`${g.id}-h`} className="hm-h2">{g.title}</h2>
            <p className="hm-lede">{g.lede}</p>
            <ul className="hb-grid" style={{ listStyle: "none", padding: 0 }}>
              {INTEGRATIONS.filter((x) => x.group === g.id).map((item) => (
                <Card key={item.id} item={item} />
              ))}
            </ul>
            {i === 0 && <Permissions />}
          </div>
        </section>
      ))}

      <section className="hm-section hb-end" aria-labelledby="hb-end-h">
        <div className="hm-in">
          <h2 id="hb-end-h" className="hm-h2">Not sure where to start?</h2>
          <p className="hm-lede">Run the quick suite from your terminal. It needs no account and nothing leaves your machine with --offline.</p>
          <div className="hm-ctas">
            <Link className="btn-primary hm-btn" href="/quickstart">Open the quickstart</Link>
            <Link className="btn-secondary hm-btn" href="/docs">Read the docs</Link>
          </div>
        </div>
      </section>
    </main>
  );
}
