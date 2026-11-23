import { permanentRedirect } from "next/navigation";
<<<<<<< Updated upstream

/**
 * /connect/gluecron: the host was renamed Merjax (2026-11-10) and its page is
 * /connect/merjax. Old links, bookmarks and the header's earlier path keep
 * working through this permanent redirect, kept in the route folder rather
 * than in next.config.ts.
 */
export default function GluecronDoorMoved(): never {
  permanentRedirect("/connect/merjax");
=======
import { GLUECRON_DOOR_PATH } from "@/app/lib/gluecron-door";

/**
 * The retired route. The host is Merjax (renamed 2026-11-10) and its door
 * lives at /connect/merjax; an old link or bookmark lands there.
 */
export default function LegacyGluecronDoorPage() {
  permanentRedirect(GLUECRON_DOOR_PATH);
>>>>>>> Stashed changes
}
