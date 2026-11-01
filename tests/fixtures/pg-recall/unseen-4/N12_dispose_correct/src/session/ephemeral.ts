import type { Pool } from 'pg';

export class EphemeralRole {
  constructor(private readonly db: Pool, private readonly name: string) {}

  async start() {
    try {
      await this.db.query(`CREATE ROLE ${this.name} NOLOGIN`);
      await this.db.query(`GRANT scratch TO ${this.name}`);
    } catch (e) {
      await this.dispose();
      throw e;
    }
  }

  async dispose() {
    await this.db.query(`DROP ROLE IF EXISTS ${this.name}`);
  }
}
