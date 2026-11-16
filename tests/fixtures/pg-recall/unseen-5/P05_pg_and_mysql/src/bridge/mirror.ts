import { Pool } from 'pg';
import mysql from 'mysql2/promise';
const pg = new Pool();
const my = mysql.createPool({});

export async function mirrorTenant(t: string) {
  await pg.query(`CREATE ROLE tenant_${t} LOGIN`);
  await my.query('SELECT 1');
  try {
    await pg.query(`GRANT app TO tenant_${t}`);
  } catch (e) {
    await pg.query(`DROP ROLE IF EXISTS tenant_${t}`);
    throw e;
  }
  await pg.query(`CREATE DATABASE tenant_${t}`);
}
