import { readSalesState } from "../sales-state";
import { tierPrice } from "../format-price";

/**
 * JSON-LD `offers` only while paid plans are on sale.
 *
 * A schema.org Offer tells a search engine "this can be bought". While sales
 * are paused (or the switch cannot be read) that is false, so the property is
 * left out entirely (undefined is dropped by JSON.stringify) rather than
 * published with an availability flag a crawler may ignore. Prices come from
 * lib/checkout-tiers.ts through tierPrice, never typed here.
 */
export function offersWhenOpen<T>(offers: T): T | undefined {
  return readSalesState() === "open" ? offers : undefined;
}

/** A tier's price as a schema.org `price` string ("29"), from its one home. */
export function schemaPrice(tier: string): string {
  return tierPrice(tier).replace(/^\$/, "");
}
