const knex = require('../db/knex');

async function provisionTenant(tenant) {
  await knex.raw('CREATE ROLE ?? NOLOGIN', [tenant.role]); // @expect compensation-between
  await knex('tenants').insert({ id: tenant.id, role: tenant.role });
  try {
    await knex.raw('CREATE SCHEMA ?? AUTHORIZATION ??', [tenant.role, tenant.role]);
  } catch (e) {
    await knex.raw('DROP ROLE IF EXISTS ??', [tenant.role]);
    throw e;
  }
}

module.exports = { provisionTenant };
