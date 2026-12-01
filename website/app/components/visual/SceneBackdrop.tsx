import { SceneImage } from "./SceneImage";
import type { SceneKey } from "./scenes";
import "./scene.css";

/**
 * The photographic layer on its own: image, then the navy scrims that keep
 * text readable. Put it as the first child of a `position: relative` section
 * (the page heroes and SceneBand do). `side` says where the copy sits, so the
 * heavier scrim goes behind it and the picture's subject stays clear.
 */
export function SceneBackdrop({
  scene,
  priority = false,
  side = "start",
  motion = "drift",
  sizes,
}: {
  scene: SceneKey;
  priority?: boolean;
  side?: "start" | "end" | "center" | "wash" | "veil";
  motion?: "drift" | "still";
  sizes?: string;
}) {
  return (
    <div className="scn-back" aria-hidden="true">
      <div className="scn-media" data-motion={motion}>
        <SceneImage scene={scene} priority={priority} sizes={sizes} />
      </div>
      <div className="scn-scrim" data-side={side} />
      <div className="scn-floor" />
    </div>
  );
}
