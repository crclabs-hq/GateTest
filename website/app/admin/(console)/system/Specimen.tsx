"use client";

import { useState } from "react";
import { ActionButton } from "../_ui/ActionButton";

/** A destructive action that does nothing but report that its confirmation passed. */
export function Specimen() {
  const [done, setDone] = useState(false);
  return (
    <div>
      <ActionButton label="Specimen action" action="specimen.noop" inputSha256="" role="owner" stepUp={false} confirmPhrase="CONFIRM" onRun={() => setDone(true)} />
      <p role="status">{done ? "Confirmation passed. No action was taken." : "Not confirmed."}</p>
    </div>
  );
}
