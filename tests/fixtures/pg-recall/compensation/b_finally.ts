async function f(name: string) {
  let ok = false;
  await createRole(name);
  await grantStuff(name);
  try {
    await useRole(name);
    ok = true;
  } finally {
    if (!ok) await dropRole(name);
  }
}
