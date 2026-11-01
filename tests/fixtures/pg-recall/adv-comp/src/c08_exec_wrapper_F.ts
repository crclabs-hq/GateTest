export class Prov {
  async runSql(text: string): Promise<void> { await this.pool.query(text); }
  async provision(role: string, db: string) {
    await this.runSql(`CREATE ROLE ${role} LOGIN`);
    await this.runSql(`GRANT ${role} TO CURRENT_USER`);
    try {
      await this.runSql(`CREATE DATABASE ${db} OWNER ${role}`);
    } catch (e) {
      await this.runSql(`DROP ROLE IF EXISTS ${role}`);
      throw e;
    }
  }
}
