import postgres from 'postgres'
const sql = postgres()

export async function addMember(role) {
  await sql.begin(async (tx) => {
    await tx`CREATE ROLE ${tx(role)} NOLOGIN`
    await tx`GRANT member TO ${tx(role)}`
  })
}
