import { AppDataSource } from '../data-source';

export async function createTenantDb(id: string) {
  await AppDataSource.query(`CREATE DATABASE tenant_${id}`); // @expect pg-open-connect
}
