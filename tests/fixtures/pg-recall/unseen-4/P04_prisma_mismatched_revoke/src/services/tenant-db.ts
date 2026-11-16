import { Prisma, PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export async function createTenantDatabase(name: string) {
  await prisma.$executeRaw`CREATE DATABASE ${Prisma.raw(name)}`; // @expect pg-open-connect-unchecked
}

export async function lockDownDatabase(target: string) {
  await prisma.$executeRaw`REVOKE ALL ON DATABASE ${Prisma.raw(target)} FROM PUBLIC`;
}
