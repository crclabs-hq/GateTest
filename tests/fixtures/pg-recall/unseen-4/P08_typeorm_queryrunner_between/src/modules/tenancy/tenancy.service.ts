import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Injectable()
export class TenancyService {
  constructor(private readonly dataSource: DataSource) {}

  async createTenantUser(username: string, secret: string) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.query(`CREATE USER ${username} WITH PASSWORD '${secret}'`); // @expect compensation-between
    await this.notifyBilling(username);
    try {
      await queryRunner.query(`GRANT tenant_base TO ${username}`);
    } catch (err) {
      await queryRunner.query(`DROP USER IF EXISTS ${username}`);
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  private async notifyBilling(_u: string) {}
}
