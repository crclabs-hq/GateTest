import Link from "next/link";
import { PLATFORM_NAME, PLATFORM_SITE_URL } from "../lib/platform-config";
import { monogram } from "../lib/monogram";

/**
 * StackBar — cross-promotion block surfacing the three Craig-owned
 * products. Sits in the footer of every page; equal visual weight to
 * avoid looking like a promo billboard.
 *
 * Boss Rule #8 — brand copy. All taglines are pending Craig's final
 * sign-off; placeholders here are conservative drafts.
 *
 * Author: GateTest session 016MgmXrLw4Y35fnyTBLS96m, 2026-05-13.
 */

// Sibling badges use theme tokens only: the siblings are neutral, GateTest is the accent.
const NEUTRAL_BADGE = "bg-background border border-border-strong text-foreground";

const STACK_PRODUCTS = [
  {
    name: "GateTest",
    tagline: "QA + security audit for any codebase or website.",
    href: "/",
    accent: "from-teal-500/20 to-transparent",
    badge: "G",
    badgeColor: "bg-accent text-white",
    isHome: true,
  },
  {
    name: "Gluecron",
    tagline: "A git host, with its own CI gate.",
    href: "https://gluecron.com",
    external: true,
    accent: "from-accent/10 to-transparent",
    badge: monogram("Gluecron"),
    badgeColor: NEUTRAL_BADGE,
  },
  {
    name: PLATFORM_NAME,
    tagline: "Scheduled jobs with a record per run.",
    href: PLATFORM_SITE_URL,
    external: true,
    // No warm hues anywhere (owner design law): the badge is neutral.
    accent: "from-accent/10 to-transparent",
    badge: monogram(PLATFORM_NAME),
    badgeColor: NEUTRAL_BADGE,
  },
];

interface Props {
  /**
   * When set, that product gets a subtle "you're here" indicator
   * instead of being a clickable link. "GateTest", "Gluecron", or the
   * platform's name from platform-config.
   */
  currentProduct?: string;
}

export default function StackBar({ currentProduct = "GateTest" }: Props) {
  return (
    <section
      aria-label="Part of the Craig Canty product stack"
      className="border-t border-border/40 pt-10 pb-2"
    >
      <p className="text-xs uppercase tracking-widest text-muted text-center mb-6 font-semibold">
        Part of the same stack
      </p>
      <div className="grid sm:grid-cols-3 gap-4">
        {STACK_PRODUCTS.map((p) => {
          const isCurrent = p.name === currentProduct;
          const body = (
            <div
              className={`group h-full rounded-xl border ${
                isCurrent
                  ? "border-accent/40 bg-gradient-to-br " + p.accent
                  : "border-border bg-background-alt hover:border-accent/30 hover:bg-gradient-to-br hover:" + p.accent
              } p-5 transition-all`}
            >
              <div className="flex items-center gap-3 mb-2">
                <div
                  className={`w-7 h-7 rounded ${p.badgeColor} flex items-center justify-center flex-shrink-0`}
                >
                  <span className="font-bold text-2xs font-[var(--font-mono)]">
                    {p.badge}
                  </span>
                </div>
                <h3 className="font-bold text-sm">
                  {p.name}
                  {isCurrent && (
                    <span className="ml-2 text-2xs uppercase tracking-wide text-accent font-semibold">
                      you are here
                    </span>
                  )}
                </h3>
              </div>
              <p className="text-xs text-muted leading-relaxed">{p.tagline}</p>
              {!isCurrent && (
                <p className="text-2xs text-accent mt-3 font-semibold group-hover:underline">
                  {p.external ? "Visit →" : "Learn more →"}
                </p>
              )}
            </div>
          );
          if (isCurrent) {
            return (
              <div key={p.name} aria-current="true">
                {body}
              </div>
            );
          }
          if (p.external) {
            return (
              <a
                key={p.name}
                href={p.href}
                target="_blank"
                rel="noopener noreferrer"
                className="block"
              >
                {body}
              </a>
            );
          }
          return (
            <Link key={p.name} href={p.href} className="block">
              {body}
            </Link>
          );
        })}
      </div>
      <p className="text-2xs text-muted text-center mt-6">
        Built by the same team. Each product is independent — use whichever solves your problem.
      </p>
    </section>
  );
}
