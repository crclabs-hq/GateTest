// Historical note: we used to CREATE ROLE here and DROP ROLE in the catch.
export async function check(client: any, name: string) {
  await client.query("SELECT 1"); // don't CREATE ROLE here any more
  await client.query("SELECT 2");
  try {
    await client.query(`SELECT 3 FROM ${name}`);
  } catch (e) {
    await dropRole(name);
    throw e;
  }
}
