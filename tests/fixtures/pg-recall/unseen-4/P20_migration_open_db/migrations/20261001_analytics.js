/** @param {import('knex').Knex} knex */
exports.up = async function up(knex) {
  await knex.raw('CREATE DATABASE analytics_warehouse'); // @expect pg-open-connect
};

/** @param {import('knex').Knex} knex */
exports.down = async function down(knex) {
  await knex.raw('DROP DATABASE IF EXISTS analytics_warehouse');
};
