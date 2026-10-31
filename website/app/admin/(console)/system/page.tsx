import { Kbd } from "../_ui/Kbd";
import { Sparkline } from "../_ui/Sparkline";
import { StatusDot } from "../_ui/StatusDot";
import { TILE_STATES } from "../_ui/states";
import { Tile } from "../_ui/Tile";
import { Specimen } from "./Specimen";

/** The design system, shown with its real components. Not in the nav; reached by URL. */
export default function SystemPage() {
  return (
    <>
      <h1 className="mc-h1">Design system</h1>
      <p className="mc-sub">
        Specimens of the console primitives. Nothing on this page is operational data, and its buttons act on nothing.
      </p>
      <h2>States</h2>
      <p>
        {TILE_STATES.map((s) => (
          <span key={s}><StatusDot state={s} />{" "}</span>
        ))}
      </p>
      <h2>Tile</h2>
      <div className="mc-grid">
        <Tile title="Specimen" state="EMPTY" reason="An EMPTY tile says why it has nothing." />
      </div>
      <h2>Sparkline with no data</h2>
      <Sparkline data={[]} label="Specimen series" />
      <h2>Keys</h2>
      <p><Kbd>g f</Kbd> Fleet, <Kbd>?</Kbd> help</p>
      <h2>Confirmation</h2>
      <Specimen />
    </>
  );
}
