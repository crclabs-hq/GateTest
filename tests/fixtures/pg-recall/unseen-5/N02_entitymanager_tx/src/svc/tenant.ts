import { EntityManager } from 'typeorm';

export async function tenantRole(entityManager: EntityManager, id: string) {
  await entityManager.transaction(async (m) => {
    try {
      await m.query(`CREATE ROLE t_${id}`);
      await m.query(`GRANT app TO t_${id}`);
    } catch (e) {
      await m.query(`DROP ROLE IF EXISTS t_${id}`);
      throw e;
    }
  });
}
