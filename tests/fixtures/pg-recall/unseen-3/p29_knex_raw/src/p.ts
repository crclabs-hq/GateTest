export async function createTenantDb(knex: any, name: string) {
  await knex.raw('CREATE DATABASE ??', [name]);
}
