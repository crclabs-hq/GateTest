import { permanentRedirect } from "next/navigation";

/**
 * /connect/gluecron: the host was renamed Merjax (2026-11-10) and its page is
 * /connect/merjax. Old links, bookmarks and the header's earlier path keep
 * working through this permanent redirect, kept in the route folder rather
 * than in next.config.ts.
 */
export default function GluecronDoorMoved(): never {
  permanentRedirect("/connect/merjax");
}
