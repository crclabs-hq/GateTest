export async function provision(name: string) {
  const role = await createRole(name);
  try {
    await useRole(role);
  } catch (e) {
    await dropRole(role).catch((_e) => undefined);
    throw e;
  }
}
