import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

@Injectable()
export class OrgDbService {
  constructor(private readonly dataSource: DataSource, private readonly audit: { log(x: string): Promise<void> }) {}

  async openOrg(slug: string) {
    try {
      await this.dataSource.query(`CREATE ROLE org_${slug} LOGIN`);
      await this.audit.log(`role for ${slug}`);
      await this.dataSource.query(`GRANT app_base TO org_${slug}`);
    } catch (err) {
      await this.dataSource.query(`DROP ROLE IF EXISTS org_${slug}`);
      throw err;
    }
  }
}
