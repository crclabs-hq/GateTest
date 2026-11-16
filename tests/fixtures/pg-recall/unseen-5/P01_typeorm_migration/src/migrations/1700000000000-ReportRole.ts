import { MigrationInterface, QueryRunner } from 'typeorm';

export class ReportRole1700000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE ROLE report_reader NOLOGIN');
    await queryRunner.query('SELECT pg_sleep(0)');
    try {
      await queryRunner.query('GRANT pg_read_all_data TO report_reader');
    } catch (e) {
      await queryRunner.query('DROP ROLE IF EXISTS report_reader');
      throw e;
    }
  }
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP ROLE IF EXISTS report_reader');
  }
}
