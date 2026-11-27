import type { CountryProfile } from "./types";
import { usa } from "./usa";
import { uk } from "./uk";
import { eu } from "./eu";
import { australia } from "./australia";
import { newZealand } from "./new-zealand";
import { singapore } from "./singapore";
import { canada } from "./canada";

export type { CountryProfile } from "./types";

/** One profile per country slug in ../countries.ts (tests/marketing-country-pages.test.js keeps them paired). */
export const PROFILES: CountryProfile[] = [usa, uk, eu, australia, newZealand, singapore, canada];

export function getProfile(slug: string): CountryProfile | undefined {
  return PROFILES.find((p) => p.slug === slug);
}

/** A date in the reader's own format: "November 24, 2026" or "24 November 2026". UTC so server and browser agree. */
export function formatDate(iso: string, locale: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(d);
}
