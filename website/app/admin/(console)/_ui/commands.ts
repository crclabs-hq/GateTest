import { GO_SEQUENCES } from "./lib/shortcuts";

/**
 * The typed command registry for the palette. Navigation only until the control
 * API publishes action metadata (GET /api/control/actions does not exist yet), so
 * the palette never calls it. A pillar whose page is not built is listed disabled
 * with its stage and leads nowhere.
 */
export interface NavCommand {
  kind: "navigate";
  id: string;
  label: string;
  href: string;
  hint?: string;
  /** Set (e.g. "Stage 2") while the page does not exist: the entry is shown but cannot be opened. */
  stage: string | null;
}

export const ACTIONS_NOTE = "Navigation only: actions arrive with Stage 1.";

const PILLARS: ReadonlyArray<{ id: string; label: string; href: string; stage: string | null; key?: string }> = [
  ...Object.entries(GO_SEQUENCES).map(([key, t]) => ({ id: t.id, label: t.label, href: t.href, stage: t.stage, key })),
  { id: "community", label: "Community", href: "/admin/launch?view=community", stage: null },
  // The vault is a legacy page that already exists; it has no sequence.
  { id: "secrets", label: "Secrets", href: "/admin/secrets", stage: null },
];

export const NAV_COMMANDS: ReadonlyArray<NavCommand> = PILLARS.map((p) => ({
  kind: "navigate",
  id: `nav:${p.id}`,
  label: `Go to ${p.label}`,
  href: p.href,
  hint: p.key && p.stage === null ? `g ${p.key}` : undefined,
  stage: p.stage,
}));

export type Command = NavCommand;
