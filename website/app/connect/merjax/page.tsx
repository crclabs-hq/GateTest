import type { Metadata } from "next";
import Link from "next/link";
import NotifySignup from "@/app/components/NotifySignup";
import { StateGlyph } from "@/app/components/StateGlyph";
import { GLUECRON_DOOR } from "@/app/lib/gluecron-door";
import { siteUrl } from "@/app/lib/site-url";

/**
<<<<<<< Updated upstream
 * /connect/merjax — the Merjax door (was /connect/gluecron, which now redirects here; onboarding audit 2026-10-08,
 * docs/onboarding-audit/05-synthesis.md §1 "Install Merjax", §2, §7 PR 9).
 *
 * Until 2026-10-15 the header's "Install Merjax" sent a visitor off-site
=======
 * /connect/merjax — the Merjax door (the route was /connect/gluecron until 2026-11-22;
 * connect/gluecron/page.tsx redirects here) (onboarding audit 2026-10-08,
 * docs/onboarding-audit/05-synthesis.md §1 "Install Gluecron", §2, §7 PR 9).
 *
 * Until 2026-10-15 the header's "Install Gluecron" sent a visitor off-site
>>>>>>> Stashed changes
 * to gluecron.com, where nothing installs GateTest: a dead end that looked
 * like a working door. This page keeps the visitor here and says the truth
 * in the order §1 asks: the door is closed (the unavailable glyph and its
 * word), what it will do, what it cannot see, how to hear once it opens,
 * and the two doors that work today. There is deliberately no install
 * button (copy rule 10: a control with no backend is never a working-looking
 * button).
 *
 * The copy lives in lib/gluecron-door.ts (one definition, read by this page
 * and the browser journey). New Gluecron copy needs Gluecron's agreement
 * and Craig's approval (§5 rule 5) — the PR carries it for that sign-off.
 */

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/connect/merjax") },
  title: "GateTest on Merjax — GateTest",
  description: GLUECRON_DOOR.lede,
  // A waitlist for a door that is not open yet: reachable, not indexed.
  robots: { index: false, follow: true },
};

export default function GluecronDoorPage() {
  const d = GLUECRON_DOOR;
  return (
    <main>
      <section className="v2-section-tight">
        <div className="v2-wrap-narrow grid gap-6">
          <div className="grid gap-3">
            <p className="v2-kicker">{d.kicker}</p>
            <h1 className="v2-h2 text-foreground">{d.title}</h1>
            <p className="text-sm text-foreground" data-testid="door-state" data-state="unavailable">
              <StateGlyph state="unavailable" label={d.stateWord} />
            </p>
          </div>

          <p className="text-lg leading-relaxed text-[var(--v2-muted)] max-w-2xl">{d.lede}</p>
          <p className="text-sm text-muted">{d.cannotSee}</p>

          <div className="rounded-xl border border-dashed border-border p-5 grid gap-3" data-testid="door-notify">
            <NotifySignup
              topic={d.notify.topic}
              label={d.notify.label}
              note={d.notify.note}
              recordedText={d.notify.recorded}
            />
          </div>

          <div className="grid gap-3">
            <h2 className="text-base font-semibold text-foreground">{d.today.heading}</h2>
            <ul className="grid gap-2 list-none p-0 m-0">
              {d.today.doors.map((door) => (
                <li key={door.href} className="rounded-xl border border-border p-4 grid gap-1">
                  <Link href={door.href} className="inline-flex items-center min-h-6 font-medium text-foreground underline underline-offset-4 decoration-border hover:decoration-foreground">
                    {door.label}
                  </Link>
                  <span className="text-sm text-muted">{door.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>
    </main>
  );
}
