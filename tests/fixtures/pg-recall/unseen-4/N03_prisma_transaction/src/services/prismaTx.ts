import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

export async function addTenantSchema(schema: string) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await tx.tenant.create({ data: { schema } });
  });
}
