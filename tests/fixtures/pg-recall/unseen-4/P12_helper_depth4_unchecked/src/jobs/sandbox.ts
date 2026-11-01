import { pool } from '../db';

export async function startSandbox(id: string) {
  await pool.query(`CREATE ROLE sbx_${id} LOGIN`); // @expect compensation-unchecked
  await warmUp(id);
  try {
    await pool.query(`CREATE SCHEMA sbx_${id}`);
  } catch (e) {
    await onSandboxFailure(id);
    throw e;
  }
}

async function onSandboxFailure(id: string) { await stageOne(id); }
async function stageOne(id: string) { await stageTwo(id); }
async function stageTwo(id: string) { await stageThree(id); }
async function stageThree(id: string) { await pool.query(`DROP ROLE sbx_${id}`); }
async function warmUp(_id: string) {}
