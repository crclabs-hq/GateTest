'use strict';
const { sequelize } = require('../models');
const mailer = require('../mailer');

exports.createAnalyst = async function createAnalyst(login) {
  await sequelize.query(`CREATE ROLE "${login}" LOGIN`); // @expect compensation-between
  await mailer.sendWelcome(login);
  try {
    await sequelize.query(`GRANT analyst TO "${login}"`);
  } catch (e) {
    await sequelize.query(`DROP ROLE "${login}"`);
    throw e;
  }
};
