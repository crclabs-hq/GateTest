export async function mk(client: any, db: string) {
  await client.query(`CREATE DATABASE ${db}`);
}
