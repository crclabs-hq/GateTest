const mysql = require('mysql2');
const pool = mysql.createPool({});

async function tenant(name) {
  await pool.promise().query(`CREATE DATABASE ${name}`);
  await pool.promise().query(`CREATE USER '${name}'@'%'`);
}
module.exports = { tenant };
