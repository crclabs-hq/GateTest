const knex = require('../db/knex');

async function addRole(role) {
  await knex.raw('CREATE ROLE ?? NOLOGIN', [role]);
  try {
    await knex.raw('GRANT reader TO ??', [role]);
    await knex('roles').insert({ role });
  } catch (err) {
    await knex.raw('DROP ROLE IF EXISTS ??', [role]);
    throw err;
  }
}
module.exports = { addRole };
