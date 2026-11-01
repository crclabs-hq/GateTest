import { DataSource } from 'typeorm';

export class TxService {
  constructor(private readonly dataSource: DataSource) {}
  async run(slug: string) {
    await this.dataSource.transaction(async (manager) => {
      await manager.query(`CREATE SCHEMA s_${slug}`);
      await manager.query(`CREATE TABLE s_${slug}.t (id int)`);
    });
  }
}
