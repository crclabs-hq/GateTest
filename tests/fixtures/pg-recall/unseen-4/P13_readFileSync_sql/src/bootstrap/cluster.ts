import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';

export async function bootstrapCluster(url: string) {
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query(readFileSync(join(__dirname, 'sql', 'cluster.sql'), 'utf8')); // @expect pg-sql-file-unchecked
  await client.end();
}
