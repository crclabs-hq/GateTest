import { permanentRedirect } from "next/navigation";
import { GLUECRON_DOOR_PATH } from "@/app/lib/gluecron-door";

/**
 * The retired route. The host is Merjax (renamed 2026-11-10) and its door
 * lives at /connect/merjax; an old link or bookmark lands there.
 */
export default function LegacyGluecronDoorPage() {
  permanentRedirect(GLUECRON_DOOR_PATH);
}
