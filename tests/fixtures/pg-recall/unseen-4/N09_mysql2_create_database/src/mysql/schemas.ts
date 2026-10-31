import mysql from 'mysql2/promise';

const pool = mysql.createPool({ uri: process.env.MYSQL_URL });

export async function createMysqlDatabase(name: string) {
  await pool.query(`CREATE DATABASE IF NOT EXISTS \`${name}\` CHARACTER SET utf8mb4`);
  await pool.query(`GRANT ALL ON \`${name}\`.* TO 'app'@'%'`);
}
