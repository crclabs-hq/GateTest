async function f(db: any, name: string) {
  await db.query(`CREATE ROLE ${name} LOGIN`);
  await db.query(`GRANT x TO ${name}`);
  try {
    await db.query(`CREATE DATABASE d OWNER ${name}`);
  } catch (e) {
    await cleanupTenant(name);
    throw e;
  }
}
