export async function provision(pool: any, role: string) {
  const ddl = `CREATE ROLE ${role} LOGIN`;
  const undo = `DROP ROLE IF EXISTS ${role}`;
  await pool.query(ddl);
  await notify(role);
  try {
    await pool.query(`GRANT app TO ${role}`);
  } catch (e) {
    await pool.query(undo);
    throw e;
  }
}
