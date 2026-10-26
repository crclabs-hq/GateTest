"use client";

/**
 * The free suite's modules, as the ENGINE lists them, handed from the server
 * layout (layout.tsx → `hostedModulesForTier`) to the client page.
 *
 * Why: /playground's page is a client component and cannot read the engine's
 * suite table, so until 2026-10-16 it kept its own typed list of four
 * ("syntax, lint, secrets, codeQuality") and its copy said "4 modules" and
 * "the four checks" while the hosted engine runs three (lint loads customer
 * config and never runs on the host). One definition, imported (Doctrine
 * #4); generated over typed (Doctrine #7).
 *
 * `null` when the engine could not be read on the server: the page then
 * names the free suite without a count rather than guess one.
 */

import { createContext, useContext, type ReactNode } from "react";

const FreeSuiteModulesContext = createContext<readonly string[] | null>(null);

export function FreeSuiteModulesProvider({
  modules,
  children,
}: {
  modules: readonly string[] | null;
  children: ReactNode;
}) {
  return <FreeSuiteModulesContext.Provider value={modules}>{children}</FreeSuiteModulesContext.Provider>;
}

/** The engine's free-suite module names, or null when the engine was not readable. */
export function useFreeSuiteModules(): readonly string[] | null {
  return useContext(FreeSuiteModulesContext);
}
