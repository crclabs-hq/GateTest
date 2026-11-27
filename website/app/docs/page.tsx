import type { Metadata } from "next";
import Link from "next/link";
import "../home.css";
import "../home-lower.css";
import "../components/hub/hub.css";
import CopyButton from "../components/CopyButton";
import DocsIndex from "../components/hub/DocsIndex";
import { Crumbs, CodeBlock } from "../components/hub/HubParts";
import { CLI_FLAGS, EVIDENCE_COMMANDS, IGNORE_FORMS, QUICK_COMMANDS } from "@/app/lib/docs-catalog";
import { ALL_TOOLS, TOOL_COUNT } from "../mcp/tools-data";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { contentMetadata } from "@/app/lib/seo/schema";

export const metadata: Metadata = contentMetadata({
  title: "Documentation: CLI, modules, MCP, API and configuration | GateTest",
  description: `Everything documented in one place: quickstart, the command line, the ${TOTAL_MODULES}-module catalogue, MCP tools, the REST API, .gatetestignore and baselines, and the evidence behind the numbers.`,
  path: "/docs",
  keywords: ["gatetest docs", "gatetest cli", ".gatetestignore", "gatetest mcp tools", "gatetest api", "quality gate documentation"],
});

const HERO_IMG = "/images/home/eng.webp";

// One name per tool: "scan_local (quick)" and "scan_local (standard/full/smart)" are one tool.
const TOOL_NAMES = Array.from(new Set(ALL_TOOLS.map((t) => t.name.split(" ")[0])));

export default function DocsHome() {
  return (
    <main className="hm hb">
      <section className="hb-hero" aria-labelledby="hb-h1">
        <div className="hb-hero-art" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="hb-hero-img" src={HERO_IMG} width={800} height={602} alt="" fetchPriority="high" decoding="async" />
          <div className="hb-hero-scrim" />
        </div>
        <div className="hm-in">
          <Crumbs current="Docs" path="/docs" />
          <h1 id="hb-h1" className="hb-h1">Docs, start to finish.</h1>
          <p className="hm-lede">
            Install it, run it, tune it and check our work. Every command here is the one the CLI prints, and every page is linked below.
          </p>
          <div className="hm-ctas">
            <Link className="btn-primary hm-btn" href="/quickstart">Start with the quickstart</Link>
            <Link className="btn-secondary hm-btn" href="/integrations">See every integration</Link>
          </div>
        </div>
      </section>

      <section className="hm-section" aria-labelledby="start-h" id="quickstart">
        <div className="hm-in">
          <h2 id="start-h" className="hm-h2">First commands.</h2>
          <p className="hm-lede">Run these from the folder you want checked. No account, no install step.</p>
          <ul className="hb-cmds hm-plate" aria-label="Quick-start commands">
            {QUICK_COMMANDS.map((c) => (
              <li key={c.label}>
                <span>{c.label}</span>
                <code>{c.command}</code>
                <CopyButton text={c.command} label={c.label} variant="label" />
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="hm-section" aria-labelledby="index-h" id="index">
        <div className="hm-in">
          <h2 id="index-h" className="hm-h2">Every page.</h2>
          <p className="hm-lede">Search by what you want to do, or browse by group.</p>
          <DocsIndex />
        </div>
      </section>

      <section className="hm-section" aria-labelledby="cli-h" id="cli">
        <div className="hm-in">
          <h2 id="cli-h" className="hm-h2">The command line.</h2>
          <p className="hm-lede">The flags a first run needs. Run <code>gatetest --help</code> for all of them.</p>
          <div className="hb-two">
            <div className="hb-panel hm-plate">
              <h3>Flags</h3>
              <ul className="hb-flags">
                {CLI_FLAGS.map((f) => (
                  <li key={f.flag}>
                    <code>{f.flag}</code>
                    <span>{f.does}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="hb-panel hm-plate" id="ignore">
              <h3>Silence a false positive</h3>
              <p>One line per rule in <code>.gatetestignore</code> at the repository root. Forms:</p>
              <ul className="hb-ignore">
                {IGNORE_FORMS.map((f) => (
                  <li key={f.command}>
                    <code>{f.command}</code>
                    <span>{f.label}</span>
                  </li>
                ))}
              </ul>
              <ul className="hb-links">
                <li><Link href="/docs/configuration">Full syntax and options</Link></li>
                <li><Link href="/noise">The published noise report</Link></li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      <section className="hm-section" aria-labelledby="mcp-h" id="mcp">
        <div className="hm-in">
          <h2 id="mcp-h" className="hm-h2">MCP tools.</h2>
          <p className="hm-lede">{TOOL_COUNT} tools for a coding agent, free on your own machine.</p>
          <div className="hb-panel hm-plate" style={{ marginTop: "clamp(32px, 4vw, 56px)" }}>
            <ul className="hb-tools" aria-label="MCP tool names">
              {TOOL_NAMES.map((n) => (
                <li key={n}><code>{n}</code></li>
              ))}
            </ul>
            <ul className="hb-links">
              <li><Link href="/mcp">What each tool does, and setup</Link></li>
              <li><Link href="/integrations#mcp">Config snippet</Link></li>
            </ul>
          </div>
        </div>
      </section>

      <section className="hm-section" aria-labelledby="evidence-h" id="evidence">
        <div className="hm-in">
          <h2 id="evidence-h" className="hm-h2">Verify what we report.</h2>
          <p className="hm-lede">
            Reports carry provenance and, when you set a signing key, a signature. These two commands have no page of their own yet; the CLI documents them.
          </p>
          <div className="hb-two">
            {EVIDENCE_COMMANDS.map((c) => (
              <CodeBlock key={c.label} label={c.label} code={c.command} />
            ))}
          </div>
          <p className="hb-cmds-note">
            A control in the compliance pack passes only when a mapped module ran and found nothing. Anything that was not checked is printed as not checked.
          </p>
        </div>
      </section>
    </main>
  );
}
