import type { ReactNode } from "react";
import "./scene.css";

export type AtmosphereVariant = "glow" | "grid" | "contour" | "streaks";

/**
 * A pure-CSS background layer so no section is a flat colour: radial glows,
 * a fine grid or contour lines, a grain of noise and, for "streaks", slow
 * light. Place it as the first child of a `position: relative` section (or
 * give the section the `atm-host` class). It takes no pointer events and is
 * hidden from assistive technology.
 */
export function Atmosphere({ variant = "glow", className = "" }: { variant?: AtmosphereVariant; className?: string }) {
  return <div className={`atm ${className}`.trim()} data-v={variant} aria-hidden="true" />;
}

/** A run of sections sharing one atmosphere, for pages whose sections are components of their own. */
export function AtmosphereGroup({ variant = "glow", children }: { variant?: AtmosphereVariant; children: ReactNode }) {
  return (
    <div className="atm-host">
      <Atmosphere variant={variant} />
      {children}
    </div>
  );
}
