import { MigrationInterface, QueryRunner } from 'typeorm';

export class Writer1700000000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    try {
      await queryRunner.query('CREATE ROLE writer NOLOGIN');
      await queryRunner.query('GRANT INSERT ON ALL TABLES IN SCHEMA public TO writer');
    } catch (e) {
      await queryRunner.query('DROP ROLE IF EXISTS writer');
      throw e;
    }
  }
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP ROLE IF EXISTS writer');
  }
}
