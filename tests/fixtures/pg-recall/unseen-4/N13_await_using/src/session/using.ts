import type { Pool } from 'pg';

class TempSchema implements AsyncDisposable {
  private constructor(private readonly db: Pool, readonly name: string) {}

  static async open(db: Pool, name: string) {
    await db.query(`CREATE SCHEMA ${name}`);
    return new TempSchema(db, name);
  }

  async [Symbol.asyncDispose]() {
    await this.db.query(`DROP SCHEMA IF EXISTS ${this.name} CASCADE`);
  }
}

export async function importCsv(db: Pool, batch: string) {
  await using scratch = await TempSchema.open(db, `import_${batch}`);
  await db.query(`SET search_path TO ${scratch.name}`);
  try {
    await db.query('SELECT load_csv()');
  } catch (e) {
    console.error('import failed', e);
    throw e;
  }
}
