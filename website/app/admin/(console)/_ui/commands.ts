import { GO_SEQUENCES } from "./lib/shortcuts";

/** The typed command registry for the palette. Navigation is static; actions arrive from the server. */
export interface NavCommand {
  kind: "navigate";
  id: string;
  label: string;
  href: string;
  hint?: string;
}

export interface ActionCommand {
  kind: "action";
  id: string;
  label: string;
  role: string;
  stepUp: boolean;
  /** Where the action is performed; an action without one cannot be run from the palette. */
  href?: string;
}

export type Command = NavCommand | ActionCommand;

export const ACTIONS_URL = "/api/control/actions";

const KEY_OF: Record<string, string> = Object.fromEntries(
  Object.entries(GO_SEQUENCES).map(([key, t]) => [t.id, `g ${key}`]),
);

const PILLARS: ReadonlyArray<{ id: string; label: string; href: string }> = [
  { id: "overview", label: "Overview", href: "/admin" },
  { id: "fleet", label: "Fleet", href: "/admin/fleet" },
  { id: "modules", label: "Modules", href: "/admin/modules" },
  { id: "triad", label: "Triad", href: "/admin/triad" },
  { id: "tenants", label: "Tenants", href: "/admin/tenants" },
  { id: "security", label: "Security", href: "/admin/security" },
  { id: "secrets", label: "Secrets", href: "/admin/secrets" },
];

export const NAV_COMMANDS: ReadonlyArray<NavCommand> = PILLARS.map((p) => ({
  kind: "navigate",
  id: `nav:${p.id}`,
  label: `Go to ${p.label}`,
  href: p.href,
  hint: KEY_OF[p.id],
}));

/** Parse the /api/control/actions body defensively; a malformed entry is dropped, not guessed. */
export function parseActions(body: unknown): ActionCommand[] {
  const list = (body as { actions?: unknown } | null)?.actions;
  if (!Array.isArray(list)) return [];
  const out: ActionCommand[] = [];
  for (const raw of list) {
    const a = raw as Record<string, unknown>;
    if (typeof a?.id !== "string" || typeof a?.label !== "string") continue;
    out.push({
      kind: "action",
      id: `action:${a.id}`,
      label: a.label,
      role: typeof a.role === "string" ? a.role : "owner",
      stepUp: a.stepUp === true,
      href: typeof a.href === "string" && a.href.startsWith("/admin") ? a.href : undefined,
    });
  }
  return out;
}
