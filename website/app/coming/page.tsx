import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { contentMetadata, breadcrumbSchema, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { NPM_CLI_URL } from "@/app/lib/distribution";
import NotifySignup from "../components/NotifySignup";
import { COMING_ITEMS, SHIPPED_RECENTLY } from "./coming-items";
const HERO_GATE = "/images/coming/hero-gate.jpg";
import "./coming.css";

export const metadata: Metadata = contentMetadata({
  title: "Coming next: what GateTest is building",
  description:
    "What GateTest is building next: exploit proof, supply-chain detonation, a runtime server shield, a threat-intel flywheel and assurance modes, plus a future separate pen-testing product that is in no current plan. Each item says where it really stands.",
  path: "/coming",
  keywords: ["gatetest roadmap", "gatetest coming soon", "exploit proof", "supply chain detonation"],
});

export default function ComingPage() {
  return (
    <main className="cm">
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Coming next" }])) }} /* gluecron:allow-static-scan — ld+json built from constant literals; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */
      />

      <section className="cm-hero">
        <Image src={HERO_GATE} alt="" fill priority sizes="100vw" className="cm-hero-img" />
        <div className="cm-hero-scrim" aria-hidden="true" />
        <div className="cm-wrap cm-hero-copy">
          <p className="cm-eyebrow">Coming next</p>
          <h1 className="cm-h1">Next, a scanner that proves what it finds.</h1>
          <p className="cm-lede">
            Six things we are building next, each labelled with where it really stands. Nothing on this page is for sale
            yet, and nothing here is described as working until it works.
          </p>
          <div className="cm-actions">
            <a className="btn-cta cm-btn" href="#follow">
              Follow what ships
            </a>
            <Link className="btn-secondary cm-btn" href="/changelog">
              Read the changelog
            </Link>
          </div>
        </div>
      </section>

      <nav className="cm-wrap cm-jump" aria-label="On this page">
        <ul>
          {COMING_ITEMS.map((it) => (
            <li key={it.id}>
              <a href={`#${it.id}`}>{it.title}</a>
            </li>
          ))}
        </ul>
      </nav>

      <div className="cm-wrap cm-items">
        {COMING_ITEMS.map((it) => (
          <article key={it.id} id={it.id} className="cm-item" aria-labelledby={`${it.id}-h`}>
            <div className="cm-item-meta">
              <span className="cm-status">
                <span className="cm-ring" aria-hidden="true" />
                <span className="cm-status-word">{it.status}</span>
                <span className="cm-badge">Coming</span>
              </span>
              <p className="cm-source">
                Design record: {it.source}
              </p>
            </div>
            <div className="cm-item-body">
              <h2 id={`${it.id}-h`} className="cm-h2">
                {it.title}
              </h2>
              <p className="cm-promise">{it.promise}</p>
              {it.will.map((p) => (
                <p key={p} className="cm-p">
                  {p}
                </p>
              ))}
              <p className="cm-ground">
                <strong>In place today.</strong> {it.groundwork}
              </p>
              <div className="cm-notify">
                <NotifySignup
                  topic={it.notifyTopic}
                  label={`Email me once when ${it.title.toLowerCase()} is available`}
                  note="One email, only about this item. Reply to that email to be removed."
                  recordedText="Recorded. We will email you once."
                  buttonLabel="Notify me"
                />
              </div>
            </div>
          </article>
        ))}
      </div>

      <section className="cm-wrap cm-shipped" aria-labelledby="shipped-h">
        <h2 id="shipped-h" className="cm-h2">
          Shipped recently
        </h2>
        <p className="cm-p">Real and in the product now, with the date each one landed.</p>
        <ul className="cm-shipped-list">
          {SHIPPED_RECENTLY.map((s) => (
            <li key={s.title}>
              <span className="cm-ring cm-ring-pass" aria-hidden="true" />
              <div>
                <p className="cm-shipped-title">
                  {s.title} <time dateTime={s.date}>{s.date}</time>
                </p>
                <p className="cm-shipped-note">{s.note}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section id="follow" className="cm-wrap cm-follow" aria-labelledby="follow-h">
        <h2 id="follow-h" className="cm-h2">
          Follow along
        </h2>
        <p className="cm-p">
          Each item above has its own list: one email when that item moves. Every merge to the product is also listed
          in the changelog, and releases of the command-line tool appear on npm.
        </p>
        <div className="cm-actions">
          <Link className="btn-cta cm-btn" href="/changelog">
            Open the changelog
          </Link>
          <a className="btn-secondary cm-btn" href={NPM_CLI_URL} rel="noopener noreferrer">
            Follow releases on npm
          </a>
        </div>
      </section>
    </main>
  );
}
