import postgres from 'postgres'

const admin = postgres(process.env.ADMIN_URL, { max: 1 })

export async function createWorkspaceDatabase(workspaceId) {
  const dbName = `ws_${workspaceId.replace(/-/g, '_')}`
  await admin`CREATE DATABASE ${admin(dbName)} TEMPLATE template0` // @expect pg-open-connect
  await admin`GRANT CONNECT ON DATABASE ${admin(dbName)} TO app_rw`
  return dbName
}
