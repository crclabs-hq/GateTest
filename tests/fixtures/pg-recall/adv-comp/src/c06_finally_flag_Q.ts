export async function provision(name: string) {
  const role = await createRole(name);
  let ok = false;
  try {
    await useRole(role);
    ok = true;
  } finally {
    if (!ok) await dropRole(role);
  }
}
