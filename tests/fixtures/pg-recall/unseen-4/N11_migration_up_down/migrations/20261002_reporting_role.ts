import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
  await knex.raw('CREATE ROLE reporting NOLOGIN');
  await knex.raw('GRANT SELECT ON ALL TABLES IN SCHEMA public TO reporting');
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('REVOKE SELECT ON ALL TABLES IN SCHEMA public FROM reporting');
  await knex.raw('DROP ROLE IF EXISTS reporting');
}
