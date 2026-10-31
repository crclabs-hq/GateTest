// Minimised from Tallrig services/managed-databases provisioners.ts (main 4878dd37):
// the REVOKE after the compensating try can fail and leaves the database open
// to PUBLIC with nothing to undo it.
async function provision(role: string, database: string) {
  await this.exec(`CREATE ROLE ${quoteIdent(role)} LOGIN`);
  try {
    await this.exec(`CREATE DATABASE ${quoteIdent(database)} OWNER ${quoteIdent(role)}`);
  } catch (err) {
    await this.exec(`DROP ROLE IF EXISTS ${quoteIdent(role)}`);
    throw err;
  }
  await this.exec(`REVOKE ALL ON DATABASE ${quoteIdent(database)} FROM PUBLIC`);
  await this.exec(`GRANT ALL ON DATABASE ${quoteIdent(database)} TO ${quoteIdent(role)}`);
}
