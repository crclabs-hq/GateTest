import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export async function createOrgRole(orgId: string, password: string) {
  const roleName = `org_${orgId}`;
  await prisma.$executeRawUnsafe(`CREATE ROLE ${roleName} LOGIN PASSWORD '${password}'`); // @expect compensation-between
  await prisma.organization.update({ where: { id: orgId }, data: { dbRole: roleName } });
  try {
    await prisma.$executeRawUnsafe(`GRANT org_member TO ${roleName}`);
  } catch (error) {
    await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS ${roleName}`);
    throw error;
  }
}
