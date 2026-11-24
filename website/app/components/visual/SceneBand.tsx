import type { ReactNode } from "react";
import { SceneBackdrop } from "./SceneBackdrop";
import type { SceneKey } from "./scenes";
import "./scene.css";

/**
 * A photo-backed band for the middle of a page: a stat row, a quote, a call.
 * Lazy and still (one moving picture per page is enough).
 */
export function SceneBand({
  scene,
  children,
  side = "start",
  className = "",
  label,
}: {
  scene: SceneKey;
  children: ReactNode;
  side?: "start" | "end" | "center" | "wash" | "veil";
  className?: string;
  /** Accessible name when the band holds a self-contained message. */
  label?: string;
}) {
  return (
    <section className={`scn scn-band ${className}`.trim()} data-scene={scene} aria-label={label}>
      <SceneBackdrop scene={scene} side={side} motion="still" sizes="100vw" />
      <div className="scn-in">{children}</div>
    </section>
  );
}
