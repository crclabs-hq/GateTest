import { newDb } from 'pg-mem';
import { test } from 'node:test';

test('provisions a tenant', async () => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  await pool.query('CREATE DATABASE tenant_a');
  await pool.query('CREATE ROLE tenant_a');
  await pool.query('SELECT 1');
  try {
    await pool.query('CREATE SCHEMA tenant_a');
  } catch (e) {
    await pool.query('DROP ROLE tenant_a');
    throw e;
  }
});
