import Link from "next/link";
import { HardwareLoop } from "../visual/HardwareLoop";
import { CHECKS } from "./home-data";

const HARDWARE_PILLARS = [
  {
    src: "/hero/microvm-chamber-loop.mp4",
    poster: "/hero/microvm-chamber-poster.jpg",
    caption: "Isolated fix & regression verification",
    badge: "Scan + Fix",
    title: "Fixes verified before review",
    body: "Generate scoped remediation pull requests with regression tests across all applicable modules instead of reviewing unverified patches.",
    href: "/product/scan-and-fix",
    cta: "Explore Scan + Fix",
  },
  {
    src: "/hero/ed25519-seal-loop.mp4",
    poster: "/hero/ed25519-seal-poster.jpg",
    caption: "Signed report & compliance evidence",
    badge: "verify-report",
    title: "Cryptographic merge receipts",
    body: "Sign every JSON report with a key you control, file findings under OWASP Top 10 and CIS Controls v8, and verify tampering offline.",
    href: "/product/signed-reports",
    cta: "See Signed Reports",
  },
  {
    src: "/hero/sovereign-appliance-loop.mp4",
    poster: "/hero/sovereign-appliance-poster.jpg",
    caption: "Zero-egress offline & org-scale gate",
    badge: "--offline",
    title: "Org-scale & offline ready",
    body: `Run all ${CHECKS} checks with --offline so nothing leaves your network, with org-flat licensing across every repository under your owner.`,
    href: "/enterprise",
    cta: "Explore Enterprise",
  },
] as const;

export function HomeHardwareLoops() {
  return (
    <section id="architecture" className="hm-section hfl-hw" aria-labelledby="hfl-hw-h">
      <div className="hm-in">
        <div className="hfl-head">
          <div>
            <span className="hfl-eyebrow">Enterprise Verification Architecture</span>
            <h2 id="hfl-hw-h" className="hm-h2 hm-h2-wide">
              Built for production proof, signed evidence, and locked-down networks.
            </h2>
          </div>
          <p className="hm-lede">
            Every pillar below links directly to its full specification, real command examples, and verifiable outputs.
          </p>
        </div>

        <div className="hfl-hw-grid">
          {HARDWARE_PILLARS.map((item) => (
            <article key={item.href} className="hm-plate hfl-hw-card">
              <HardwareLoop
                src={item.src}
                poster={item.poster}
                caption={item.caption}
                badge={item.badge}
              />
              <div className="hfl-hw-copy">
                <h3>{item.title}</h3>
                <p>{item.body}</p>
                <Link className="btn-secondary hm-btn min-h-11 hfl-hw-link" href={item.href}>
                  {item.cta}
                </Link>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
