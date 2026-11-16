export async function provisionDb(client: any, db: string) {
  process.on('exit', () => { void dropDatabase(client, db); });
  await createDatabase(client, db);
  await seed(db);
}
