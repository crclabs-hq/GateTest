import mysql from 'mysql2/promise';

export async function createMysqlAccount(user: string, pass: string) {
  const conn = await mysql.createConnection({ uri: process.env.MYSQL_ADMIN_URL });
  await conn.query(`CREATE USER '${user}'@'%' IDENTIFIED BY '${pass}'`); // @expect compensation-between
  await conn.query('FLUSH PRIVILEGES');
  try {
    await conn.query(`GRANT SELECT ON app.* TO '${user}'@'%'`);
  } catch (e) {
    await conn.query(`DROP USER '${user}'@'%'`);
    throw e;
  } finally {
    await conn.end();
  }
}
