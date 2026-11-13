import { pool } from '../db';
export async function createTenant(name: string) {
  await pool.query(`CREATE DATABASE ${name}`); // @expect pg-open-connect
}
