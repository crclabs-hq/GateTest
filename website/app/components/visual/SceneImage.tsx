"use client";

import Image from "next/image";
import { SCENES, sceneSrc, type SceneKey } from "./scenes";

/**
 * A scene as a next/image `fill` image. The loader maps each requested width
 * onto one of the three renditions on disk (960, 1600, 2400), so the browser
 * gets a real srcset with no optimiser in the path. A client file because a
 * loader function cannot cross from a server component.
 */
const loader = ({ src, width }: { src: string; width: number }) => sceneSrc(src as SceneKey, width);

export function SceneImage({
  scene,
  priority = false,
  sizes = "100vw",
  describe = false,
}: {
  scene: SceneKey;
  priority?: boolean;
  sizes?: string;
  /** Show the alt text instead of treating the image as decoration. */
  describe?: boolean;
}) {
  const s = SCENES[scene];
  return (
    <Image
      className="scn-img"
      loader={loader}
      src={scene}
      alt={describe || !s.decorative ? s.alt : ""}
      fill
      sizes={sizes}
      preload={priority}
      fetchPriority={priority ? "high" : undefined}
      style={{ objectPosition: s.focal }}
    />
  );
}
