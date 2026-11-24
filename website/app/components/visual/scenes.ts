import registry from "./scenes.json";

/**
 * The one registry of photographic scenes (imagery system, 2026-11-24).
 * scenes.json is the single definition: this file types it, and
 * tests/scenes.test.js and scripts/build-scene-images.js read the same JSON.
 * Every scene is mood imagery only: no people, no logos, no text baked in,
 * no invented dashboards. Product visuals stay real (a report, the CLI, a proof).
 */
export type SceneKey = keyof typeof registry.scenes;

export interface Scene {
  readonly source: string;
  /** Describes the render. Used when a scene is shown as content (`describe`); backdrops are decorative and render an empty alt. */
  readonly alt: string;
  /** CSS object-position: where the subject sits, so a crop keeps it. */
  readonly focal: string;
  readonly decorative: boolean;
}

export const SCENE_WIDTHS: readonly number[] = registry.widths;
export const SCENES: Readonly<Record<SceneKey, Scene>> = registry.scenes;
export const SCENE_KEYS = Object.keys(registry.scenes) as SceneKey[];

/** The smallest rendition that is at least `want` wide (the largest when none is). */
export function nearestWidth(want: number): number {
  return SCENE_WIDTHS.find((w) => w >= want) ?? SCENE_WIDTHS[SCENE_WIDTHS.length - 1];
}

export function sceneSrc(key: SceneKey, width: number): string {
  return `/images/scenes/${key}-${nearestWidth(width)}.webp`;
}
