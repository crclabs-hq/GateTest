async function f(name: string) {
  const role = await createRole(name);
  try {
    await useRole(role);
  } catch (e) {
    await dropRole(role);
    throw e;
  }
}
