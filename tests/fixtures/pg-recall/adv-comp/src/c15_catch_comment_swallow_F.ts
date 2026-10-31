export async function provision(name: string) {
  const role = await createRole(name);
  try {
    await useRole(role);
  } catch (e) {
    try {
      await dropRole(role);
    } catch {
      // ignore
    }
    throw e;
  }
}
