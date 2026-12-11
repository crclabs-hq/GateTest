/**
 * Renders every module from MODULE_CATEGORIES as a card, grouped by
 * category. Hover (desktop) and tap (mobile) reveals the example finding
 * via a native <details> element — zero JavaScript framework overhead.
 */

import { publicModuleName } from "../../lib/module-label";
import { MODULE_CATEGORIES, totalModuleCount } from "./modules-data";
import { QUICK_TIER_MODULES } from "@/app/lib/public-facts";
import { price } from "../../lib/product-catalog.ts";

export default function ModuleGrid() {
  const total = totalModuleCount();
  return (
    <div className="space-y-14">
      <p className="text-sm text-muted mt-2">
        {total} modules total. Every Full scan runs the developer suite. URL scans run the
        live-site subset. The {price("quick")} Quick Scan runs {QUICK_TIER_MODULES} of them.
      </p>

      {MODULE_CATEGORIES.map((category) => (
        <div key={category.id} id={`modules-${category.id}`} className="scroll-mt-24">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2 mb-4">
            <h3 className="text-xl font-semibold text-foreground">
              {category.title}
              <span className="ml-2 text-sm text-muted font-normal font-mono">
                {category.modules.length} {category.modules.length === 1 ? "module" : "modules"}
              </span>
              {category.comingSoon && (
                <span className="ml-2 text-2xs uppercase font-bold tracking-wider px-2 py-0.5 rounded-full border border-amber-400/30 bg-amber-400/10 text-amber-700 font-mono align-middle">
                  Not available
                </span>
              )}
            </h3>
            <p className="text-sm text-muted max-w-md">{category.blurb}</p>
          </div>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {category.modules.map((mod) => (
              <details
                key={mod.name}
                className="group rounded-xl border border-border bg-surface-light p-4 transition-colors hover:border-border-strong hover:bg-accent/5 open:border-accent/20 open:bg-accent/10"
              >
                <summary className="cursor-pointer list-none flex items-start justify-between gap-3">
                  <div>
                    <div className="font-mono text-sm font-semibold text-foreground">{publicModuleName(mod.name)}</div>
                    <p className="text-xs text-muted mt-1 leading-relaxed">{mod.description}</p>
                  </div>
                  <span
                    aria-hidden="true"
                    className="text-muted text-xs font-mono shrink-0 mt-0.5 group-open:rotate-45 transition-transform"
                  >
                    +
                  </span>
                </summary>
                <div className="mt-3 pt-3 border-t border-border">
                  <div className="text-2xs uppercase tracking-wider text-accent font-semibold mb-1.5">
                    Illustrative example finding
                  </div>
                  <code className="block text-xs text-foreground-secondary font-mono leading-relaxed break-words">
                    {mod.example}
                  </code>
                </div>
              </details>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
