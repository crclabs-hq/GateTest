import type { ReactNode } from "react";
import { SceneBand } from "./SceneBand";
import type { SceneKey } from "./scenes";

/**
 * A SceneBand with one heading and a row of figures. Every figure the page
 * passes in must come from a generated or measured source (never typed here):
 * the band is the picture, the numbers are the claim.
 */
export function SceneFigures({
  scene,
  heading,
  figures,
  note,
  side = "wash",
  label,
}: {
  scene: SceneKey;
  heading: ReactNode;
  figures: { value: ReactNode; label: ReactNode }[];
  note?: ReactNode;
  side?: "start" | "end" | "center" | "wash" | "veil";
  label?: string;
}) {
  return (
    <SceneBand scene={scene} side={side} label={label}>
      <h2 className="scn-h">{heading}</h2>
      <div className="scn-figs">
        {figures.map((f, i) => (
          <div key={i}>
            <span className="scn-fig">{f.value}</span>
            <span className="scn-fig-l">{f.label}</span>
          </div>
        ))}
      </div>
      {note && <p className="scn-note">{note}</p>}
    </SceneBand>
  );
}
