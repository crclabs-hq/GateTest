import * as F from "../_facts";

type Required = "registeredName" | "registrationNumber" | "registeredOffice" | "countryOfRegistration" | "responsiblePerson";
/** The registered-company record once every required fact is present. */
export type Company = Omit<typeof F.COMPANY, Required> & Record<Required, string>;

/**
 * Narrow the record, or throw naming what is missing. The pages are gated on
 * the same list (`_pages.js`), so this only throws if someone renders a
 * document around the gate; it never lets a gap reach a reader.
 */
export function requireCompany(company: typeof F.COMPANY): Company {
  const held = company as Record<string, string | null>;
  const missing = (F.COMPANY_REQUIRED as string[]).filter((k) => !held[k] || !String(held[k]).trim());
  if (missing.length) throw new Error(`legal: company facts missing from _facts.js COMPANY: ${missing.join(", ")}`);
  return company as Company;
}
