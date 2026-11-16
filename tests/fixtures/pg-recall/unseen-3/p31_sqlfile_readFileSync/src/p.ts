import { readFileSync } from 'node:fs';
export async function createTenantDb(client: any) {
  await client.query(readFileSync(new URL('../sql/tenant.sql', import.meta.url), 'utf8'));
}
