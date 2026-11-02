/**
 * Database client — Neon serverless Postgres, or the box's own PostgreSQL.
 *
 * Each call to getDb() returns a tagged-template SQL function bound to
 * DATABASE_URL. The URL picks the driver (app/lib/db-driver.js, the one
 * definition): a Neon host uses @neondatabase/serverless over HTTP, any other
 * postgres:// URL uses a bounded `pg` Pool. The interface is Neon's either
 * way, so a URL flip moves the site and the flip back undoes it.
 */

import type { NeonQueryFunction } from "@neondatabase/serverless";
import { createSql } from "./db-driver.js";

export function getDb(): NeonQueryFunction<false, false> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Add it to your environment variables."
    );
  }
  return createSql(url) as NeonQueryFunction<false, false>;
}
