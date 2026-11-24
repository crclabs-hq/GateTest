import type { ReactNode } from "react";
import { Atmosphere } from "./Atmosphere";
import { SceneBackdrop } from "./SceneBackdrop";
import type { SceneKey } from "./scenes";
import "./scene.css";

/**
 * A full-bleed photographic hero. The image is the page's LCP, so it loads
 * with `priority`. Navy scrims sit between the picture and the copy so body
 * text keeps at least 4.5:1 (tests/scenes.test.js pins the scrim strength).
 * The slow drift is switched off under prefers-reduced-motion (scene.css).
 */
export function SceneHero({
  scene,
  children,
  side = "start",
  motion = "drift",
  tall = false,
  className = "",
  as: Tag = "header",
}: {
  scene: SceneKey;
  children: ReactNode;
  side?: "start" | "end" | "center" | "wash" | "veil";
  motion?: "drift" | "still";
  /** The flagship treatment: taller, with the picture given more room. */
  tall?: boolean;
  className?: string;
  as?: "header" | "section" | "div";
}) {
  return (
    <Tag className={`scn scn-hero ${className}`.trim()} data-scene={scene} data-tall={tall ? "" : undefined}>
      <SceneBackdrop scene={scene} priority side={side} motion={motion} />
      <Atmosphere variant="contour" />
      <div className="scn-in">{children}</div>
    </Tag>
  );
}
