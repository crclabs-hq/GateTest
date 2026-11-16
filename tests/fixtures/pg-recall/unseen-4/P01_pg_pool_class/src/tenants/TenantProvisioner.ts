import { Pool } from 'pg';
import type { Metrics } from '../metrics';

export class TenantProvisioner {
  constructor(private readonly pool: Pool, private readonly metrics: Metrics) {}

  async onboard(slug: string): Promise<void> {
    const client = await this.pool.connect();
    await client.query(`CREATE ROLE "${slug}" NOLOGIN`); // @expect compensation-between
    await this.metrics.increment('tenant.role.created', { slug });
    try {
      await client.query(`CREATE SCHEMA "${slug}" AUTHORIZATION "${slug}"`);
    } catch (err) {
      await client.query(`DROP ROLE IF EXISTS "${slug}"`);
      throw err;
    } finally {
      client.release();
    }
  }
}
