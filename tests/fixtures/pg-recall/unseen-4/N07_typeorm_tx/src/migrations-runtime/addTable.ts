import { DataSource, Table } from 'typeorm';

export async function addAuditTable(ds: DataSource) {
  const queryRunner = ds.createQueryRunner();
  await queryRunner.connect();
  await queryRunner.startTransaction();
  try {
    await queryRunner.createTable(new Table({ name: 'audit', columns: [{ name: 'id', type: 'int' }] }));
    await queryRunner.commitTransaction();
  } catch (err) {
    await queryRunner.rollbackTransaction();
    throw err;
  } finally {
    await queryRunner.release();
  }
}
