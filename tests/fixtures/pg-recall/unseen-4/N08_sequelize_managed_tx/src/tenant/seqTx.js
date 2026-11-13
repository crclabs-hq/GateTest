const { sequelize } = require('../models');

module.exports.addReporter = async (login) => {
  await sequelize.transaction(async (transaction) => {
    await sequelize.query(`CREATE ROLE "${login}"`, { transaction });
    await sequelize.query(`GRANT reporter TO "${login}"`, { transaction });
  });
};
