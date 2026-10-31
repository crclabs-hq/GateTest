export async function provision(prisma: any, role: string) {
  await prisma.$executeRaw`CREATE ROLE ${role} LOGIN`;
  await notify(role);
  try {
    await prisma.$executeRaw`GRANT app TO ${role}`;
  } catch (e) {
    await prisma.$executeRaw`DROP ROLE ${role}`;
    throw e;
  }
}
