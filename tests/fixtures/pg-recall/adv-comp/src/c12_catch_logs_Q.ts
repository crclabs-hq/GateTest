export async function provision(name: string) {
  const role = await createRole(name);
  try {
    await useRole(role);
  } catch (e) {
    await dropRole(role).catch((err) => logger.error("dropRole failed", { role, err }));
    throw e;
  }
}
