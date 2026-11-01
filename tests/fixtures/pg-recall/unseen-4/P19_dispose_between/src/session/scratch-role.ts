import type { Pool } from 'pg';

export class ScratchRole {
  private name = '';
  constructor(private readonly db: Pool) {}

  async start(name: string) {
    this.name = name;
    await this.db.query(`CREATE ROLE ${name} NOLOGIN`); // @expect compensation-between
    await this.db.query('SELECT pg_sleep(0.1)');
    try {
      await this.db.query(`GRANT scratch TO ${name}`);
    } catch (e) {
      await this.dispose();
      throw e;
    }
  }

  async dispose() {
    await this.db.query(`DROP ROLE IF EXISTS ${this.name}`);
  }
}
