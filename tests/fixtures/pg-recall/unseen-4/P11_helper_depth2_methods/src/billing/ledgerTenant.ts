import type { Pool } from 'pg';

export class LedgerTenant {
  constructor(private pool: Pool) {}

  async open(accountId: string) {
    await this.pool.query(`CREATE ROLE ledger_${accountId}`); // @expect compensation-between
    await this.reserveQuota(accountId);
    try {
      await this.pool.query(`CREATE SCHEMA ledger_${accountId}`);
    } catch (e) {
      await this.unwind(accountId);
      throw e;
    }
  }

  private async unwind(accountId: string) {
    await this.forgetRole(accountId);
  }

  private async forgetRole(accountId: string) {
    await this.pool.query(`DROP ROLE IF EXISTS ledger_${accountId}`);
  }

  private async reserveQuota(_id: string) {}
}
