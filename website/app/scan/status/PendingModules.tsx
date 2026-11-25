"use client";

import REGISTRY_MODULES from "@/app/lib/mcp-remote-modules.json";
import { ModuleRows } from "./ScanStatusPanels";
import type { ModuleResult } from "./scan-state";

/** The Quick tier's four modules; every other tier runs the registry's list (the hosted MCP manifest, generated from src/core/registry.js). */
const QUICK_MODULES = ["syntax", "lint", "secrets", "codeQuality"];

/**
 * The modules this scan will run, every one pending. The engine reports every module together when it finishes, so
 * nothing here moves: no timer, no percentage, no row ticking to passed.
 */
export function PendingModules({ tier }: { tier: string }) {
  const names = tier === "quick" ? QUICK_MODULES : (REGISTRY_MODULES.modules as Array<{ name: string }>).map((m) => m.name);
  const rows: ModuleResult[] = names.map((name) => ({ name, status: "pending", checks: 0, issues: 0, duration: 0 }));
  return <ModuleRows modules={rows} pending />;
}
