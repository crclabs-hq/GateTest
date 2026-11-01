import mysql from 'mysql2/promise';
const conn = await mysql.createConnection({});

export async function makeDb(name: string) {
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${name}\``);
  await conn.query(`GRANT ALL ON \`${name}\`.* TO 'app'@'%'`);
}
