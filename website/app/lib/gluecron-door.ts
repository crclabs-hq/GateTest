/**
 * The Gluecron door — one definition of where it lives and what it says
 * (docs/onboarding-audit/05-synthesis.md §1, §7 PR 9). Read by the header
 * action (components/site-nav.ts), the page (app/connect/gluecron/page.tsx)
 * and the browser journey (e2e/onboarding-gluecron-door.spec.ts), so the
 * proof asserts the same words the visitor reads.
 *
 * Copy status: drafted from docs/onboarding-audit/mock-final.html §4. New
 * Gluecron copy needs Gluecron's agreement and Craig's approval (§5 rule 5);
 * "better together", never "needs". No Tallrig on onboarding pages.
 */

/** The on-site route the header's "Install Gluecron" opens. */
export const GLUECRON_DOOR_PATH = "/connect/gluecron";

/** The notify-me topic: must be in lib/notify-store.js VALID_TOPICS. */
export const GLUECRON_NOTIFY_TOPIC = "gluecron";

export const GLUECRON_DOOR = {
  kicker: "Connect · Gluecron",
  title: "GateTest on Gluecron",
  /** The word beside the unavailable glyph. */
  stateWord: "Not available yet",
  lede:
    "Better together: one install on your Gluecron repository, and a native merge check instead of a status. GateTest works on its own today through the GitHub App and the CLI.",
  cannotSee: "Cannot see: everything, until this door opens. Use the GitHub App or the CLI today.",
  notify: {
    topic: GLUECRON_NOTIFY_TOPIC,
    label: "Email me once when this door opens",
    note: "Stored only to send this one email; reply to remove.",
    recorded: "Recorded. We will write once, when it opens.",
  },
  today: {
    heading: "Doors that work today",
    doors: [
      { label: "GitHub App", href: "/github/setup", detail: "Checks every push and pull request. Starts in advisory mode." },
      { label: "CLI", href: "/quickstart", detail: "One npx command on your machine. No account." },
    ],
  },
} as const;
