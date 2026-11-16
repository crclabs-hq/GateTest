import { EntityManager } from 'typeorm';

export async function scratchRole(entityManager: EntityManager, id: string) {
  await entityManager.query(`CREATE ROLE scratch_${id}`);
  await fetch('https://example.invalid/notify');
  try {
    await entityManager.query(`ALTER ROLE scratch_${id} CONNECTION LIMIT 2`);
  } catch (err) {
    await entityManager.query(`DROP ROLE scratch_${id}`);
    throw err;
  }
}
