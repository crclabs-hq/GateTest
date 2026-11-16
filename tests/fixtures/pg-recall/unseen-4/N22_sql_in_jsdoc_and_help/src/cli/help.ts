import { pool } from '../db';

/**
 * Prints the manual setup. The operator runs, by hand:
 *   CREATE DATABASE app;
 *   REVOKE ALL ON DATABASE app FROM PUBLIC;
 */
export const HELP = `
Manual setup:
  CREATE DATABASE app;
  CREATE EXTENSION plpython3u;
`;

export async function ping() {
  await pool.query('SELECT 1');
  console.log(HELP);
}
