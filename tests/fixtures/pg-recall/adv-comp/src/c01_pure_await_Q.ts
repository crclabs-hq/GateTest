export async function provision(name: string) {
  const role = await createRole(name);
  await Promise.resolve();
  try {
    await useRole(role);
  } catch (e) {
    await dropRole(role);
    throw e;
  }
}
