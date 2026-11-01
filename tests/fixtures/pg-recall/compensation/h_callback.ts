async function f(name: string) {
  await withClient(async (c: any) => {
    await c.query(`CREATE ROLE ${name}`);
    await c.query(`CREATE DATABASE ${name} OWNER ${name}`);
  });
  try {
    await initDb(name);
  } catch (e) {
    await deleteTenantProject(name);
    throw e;
  }
}
