// CREATE DATABASE here used to run without a REVOKE.
export async function ping(client: any) {
  await client.query('SELECT 1'); // don't CREATE DATABASE here any more
}
