export async function provision(prisma: any, role: string) {
  const ddl = `CREATE ROLE ${role} LOGIN`;
  await prisma.$executeRawUnsafe(ddl);
  await notify(role);
  try {
    await prisma.$executeRawUnsafe(`GRANT app TO ${role}`);
  } catch (e) {
    await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS ${role}`);
    throw e;
  }
}
